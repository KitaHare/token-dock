// DeepSeek Harness（DSH）的会话日志：默认在 ~/.dsh/sessions/<工作区>/session-<id>/session.v4.jsonl.zstd
// （支持环境变量 DSH_HOME 覆盖）。每个会话是按帧拼接的 Zstandard 压缩 JSONL（也兼容未压缩 .jsonl）：
// - 每次追加写入都是独立的 zstd 帧，因此可以按字节偏移量（file_cursors）增量续读，不重解旧内容。
// - 若尾部有尚未写完的半帧，停在上一帧边界，下轮再读，不丢数据也不报坏帧。
// - assistant/message 里的 data.usage 自带精确毫秒时间（time）、模型名（data.message.source.model）和
//   未缓存输入（inputTokens）、缓存读（cacheReadTokens）、缓存写（cacheWriteTokens）、输出（outputTokens）。
// - 分叉出来的会话（isSeeded）开头是原会话历史的原样副本，消息 id 和时间都不变：按消息去重，不按会话 + 序号，否则同一笔记两次。
// - 会话头里的 parentSession 分叉和子代理都会写，只有 origin 为 subagent 的才算子代理、并到父会话。
// - 只取数字、时间、模型名和过隐私过滤后的标题，绝不入库对话内容或凭据。
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { MIN_EVENT_TS } from '../event-time';
import type { FileCursor, UsageStore } from '../storage/usage-store';
import type { UsageEvent } from '../types';
import { sanitizeTitle } from './title';

export interface DshIngestOptions {
  store: UsageStore;
  /** DSH 的 sessions 目录（默认 ~/.dsh/sessions）。 */
  dir: string;
  log?: (line: string) => void;
  /** @internal 测试用，只允许调低上限。 */
  limits?: Partial<typeof DEFAULT_LIMITS>;
}

export interface DshPollResult {
  inserted: number;
  activityChanged: boolean;
}

interface DshCursorState {
  sessionId: string | null;
  parentSessionId: string | null;
  firstTs: number | null;
  lastTs: number | null;
  title: string | null;
  lastModel: string | null;
  contextTokens: number | null;
  contextLimit: number | null;
}

// 已读到文件末尾（包括等待续写）与中途提交、搜索预算用完要分开，后两种下次仍需续读。
interface SavedState extends DshCursorState {
  tailHash: string;
  done: boolean;
  recovery?: Recovery;
}

interface Recovery {
  at: number;
  next: number;
  pending: number[];
  reported: boolean;
  tail?: string;
}

const MiB = 1024 * 1024;
const DEFAULT_LIMITS = {
  compressedBytes: 8 * MiB,
  decodedBytes: 32 * MiB,
  frameBytes: 64 * MiB,
  lineBytes: 64 * MiB,
  searchBytes: 8 * MiB,
};
const READ_BYTES = MiB;
const RETRY_MS = 5 * 60_000;
const MAX_PENDING_FRAMES = 8;
const SESSION_FILE_RE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd?)?$/;
const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const HEAD_BYTES = 4096;
const ZSTD_MAGIC = 0xfd2fb528;
const MAGIC_BYTES = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f;
const MAX_TS = 8_640_000_000_000_000;

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function validTs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= MIN_EVENT_TS && value <= MAX_TS) {
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms >= MIN_EVENT_TS && ms <= MAX_TS) return ms;
  }
  return null;
}

/**
 * 按 RFC 8878 3.1.1 计算从 start 开始的单个 zstd 帧（或 skippable 帧）的结束字节位置。
 * 返回 -1 表示帧不完整（例如正在写入中），返回 -2 表示魔数或块头损坏。
 */
export function nextZstdFrameEnd(buf: Uint8Array, start: number): number {
  const len = buf.length;
  if (start + 4 > len) return -1;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.getUint32(start, true);
  if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
    if (start + 8 > len) return -1;
    const end = start + 8 + view.getUint32(start + 4, true);
    return end <= len ? end : -1;
  }
  if (magic !== ZSTD_MAGIC) return -2;

  let pos = start + 4;
  if (pos >= len) return -1;
  const fhd = buf[pos++]!;
  if (fhd & 0x08) return -2; // 保留位
  const fcsFlag = (fhd >> 6) & 3;
  const singleSegment = (fhd >> 5) & 1;
  const contentChecksum = (fhd >> 2) & 1;
  const dictIdFlag = fhd & 3;

  if (!singleSegment) pos += 1; // Window_Descriptor
  pos += dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (pos > len) return -1;

  while (true) {
    if (pos + 3 > len) return -1;
    const bh = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
    pos += 3;
    const lastBlock = bh & 1;
    const blockType = (bh >> 1) & 3;
    const blockSize = bh >> 3;
    if (blockSize > 128 * 1024) return -2;
    if (blockType === 0 || blockType === 2) pos += blockSize;
    else if (blockType === 1) pos += 1;
    else return -2;
    if (pos > len) return -1;
    if (lastBlock) break;
  }
  if (contentChecksum) {
    pos += 4;
    if (pos > len) return -1;
  }
  return pos;
}

async function readBytes(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  for (let n = 0; n < length;) {
    const { bytesRead } = await handle.read(buf, n, length - n, offset + n);
    if (!bytesRead) throw new Error(); // stat 后被截断，不能把本轮当作已读完
    n += bytesRead;
  }
  return buf;
}

function hash(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function tailHash(handle: FileHandle, offset: number): Promise<string> {
  const length = Math.min(HEAD_BYTES, offset);
  return hash(await readBytes(handle, offset - length, length));
}

interface Frame {
  end: number;
  data: Buffer | null; // null 表示已知帧尾，但解压输出超过上限
}

type FrameResult = Frame | 'broken' | 'partial';

/** 常规小帧共用一个读窗口。只有当前帧跨窗口时才加倍，不能让异常块头使缓冲区无限增长。 */
class ZstdReader {
  private start = 0;
  private buf: Buffer = Buffer.alloc(0);
  private searchLeft: number;
  private probesLeft = 128;
  private outputLeft = DEFAULT_LIMITS.frameBytes;

  constructor(private readonly handle: FileHandle, private readonly size: number, private readonly limits: typeof DEFAULT_LIMITS) {
    this.searchLeft = limits.searchBytes;
  }

  private async window(offset: number, needed: number): Promise<Buffer> {
    const remaining = this.size - offset;
    if (offset < this.start || offset + Math.min(remaining, needed) > this.start + this.buf.length) {
      this.start = offset;
      this.buf = await readBytes(this.handle, offset, Math.min(remaining, Math.max(READ_BYTES, needed)));
    }
    return this.buf.subarray(offset - this.start);
  }

  async frameAt(offset: number): Promise<FrameResult> {
    let bytes = await this.window(offset, 8);
    if (bytes.length >= 8) {
      const magic = bytes.readUInt32LE();
      if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
        const end = offset + 8 + bytes.readUInt32LE(4);
        return end <= this.size ? { end, data: Buffer.alloc(0) } : 'partial';
      }
    }
    // 给不可压缩的块留出帧头和块头余量。损坏的超长输入也要能进入恢复流程。
    const maxInput = DEFAULT_LIMITS.frameBytes + MiB;
    for (;;) {
      const end = nextZstdFrameEnd(bytes, 0);
      if (end === -2) return 'broken';
      if (end === -1) {
        if (bytes.length >= maxInput) return 'broken';
        if (offset + bytes.length === this.size) return 'partial';
        bytes = await this.window(offset, Math.min(maxInput, bytes.length * 2));
        continue;
      }
      // 无校验和的 raw 块可能吞入下一帧的前 1–3 个字节，解压仍能成功。
      // 只检查跨越帧尾的魔数，正常下一帧从 end 开始，不会落入这 6 字节。
      const boundary = bytes.length >= end + 3 || offset + bytes.length === this.size
        ? bytes.subarray(end - 3, end + 3)
        : (await this.window(offset + end - 3, 6)).subarray(0, 6);
      if (boundary.includes(MAGIC_BYTES)) return 'broken';
      try {
        const data = zstdDecompressSync(bytes.subarray(0, end), { maxOutputLength: this.limits.frameBytes });
        // 吞入完整魔数时也要向后恢复，UTF-8 正文不可能含有该字节串。
        if (data.includes(MAGIC_BYTES)) return 'broken';
        return { end: offset + end, data };
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') return { end: offset + end, data: null };
        return 'broken';
      }
    }
  }

  /** 只有在恢复时才要求新帧以 { 开始，正常续行可以从任何字节开始。 */
  async recover(scan: Recovery, changed: boolean): Promise<(Frame & { start: number }) | 'eof' | 'pause'> {
    // 垃圾后也可能是一帧只写了一半的正常数据。只复查候选，不回退已扫描位置，
    // 否则文件持续追加时，伪造的块长度会让每轮都重复扫描同一段。
    const retry = changed ? scan.pending.splice(0) : [];
    while (retry.length || scan.next + MAGIC_BYTES.length <= this.size) {
      let candidate = retry.shift();
      if (candidate === undefined) {
        if (this.searchLeft <= 0 || this.probesLeft <= 0 || this.outputLeft <= 0) return 'pause';
        const window = await this.window(scan.next, MAGIC_BYTES.length);
        // 末尾 3 字节留给下一窗口，魔数可能刚好跨界。
        const limit = Math.min(window.length - 3, this.searchLeft);
        const index = window.subarray(0, limit + 3).indexOf(MAGIC_BYTES);
        const step = index === -1 ? limit : index + 1;
        scan.next += step;
        this.searchLeft -= step;
        if (index === -1) continue;
        candidate = scan.next - 1;
      }

      this.probesLeft--;
      const result = await this.frameAt(candidate);
      if (result === 'partial') {
        if (scan.pending.length === MAX_PENDING_FRAMES) scan.pending.shift();
        scan.pending.push(candidate);
      }
      if (typeof result === 'string') continue;
      if (result.data === null) {
        scan.next = Math.max(scan.next, result.end);
        this.outputLeft -= this.limits.frameBytes;
        continue;
      }
      this.outputLeft -= result.data.length;
      if (!result.data.length || result.data[0] === 0x7b) return { ...result, start: candidate };
    }
    return 'eof';
  }
}

async function listSessionFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && SESSION_FILE_RE.test(entry.name)) out.push(full);
    }
  };
  await walk(root, 0);
  out.sort();
  return out;
}

function emptyState(fallbackSessionId: string): DshCursorState {
  return {
    sessionId: fallbackSessionId,
    parentSessionId: null,
    firstTs: null,
    lastTs: null,
    title: null,
    lastModel: null,
    contextTokens: null,
    contextLimit: null,
  };
}

function parseSavedState(raw: string | null): SavedState | null {
  if (!raw) return null;
  try {
    const state = JSON.parse(raw) as SavedState;
    if (typeof state.tailHash !== 'string' || typeof state.done !== 'boolean'
        || !state.sessionId || typeof state.sessionId !== 'string') return null;
    for (const key of ['parentSessionId', 'title', 'lastModel'] as const) {
      if (state[key] !== null && typeof state[key] !== 'string') return null;
    }
    for (const key of ['firstTs', 'lastTs', 'contextTokens', 'contextLimit'] as const) {
      if (state[key] !== null && !Number.isFinite(state[key])) return null;
    }
    const scan = state.recovery;
    if (scan && (!Number.isSafeInteger(scan.at) || !Number.isSafeInteger(scan.next) || scan.next <= scan.at
        || !Array.isArray(scan.pending) || scan.pending.length > MAX_PENDING_FRAMES
        || scan.pending.some((n) => !Number.isSafeInteger(n) || n <= scan.at || n >= scan.next)
        || typeof scan.reported !== 'boolean')) return null;
    return state;
  } catch {
    return null;
  }
}

function fallbackIdOf(file: string): string {
  const folder = basename(dirname(file));
  return folder && folder !== '.' ? folder : basename(file);
}

function normalizeModel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return MODEL_NAME_RE.test(trimmed) ? trimmed : null;
}

interface Batch {
  events: UsageEvent[];
  touched: boolean;
}

function processRecord(obj: Record<string, unknown>, state: DshCursorState, batch: Batch): void {
  const type = obj['type'];
  if (type === 'session') {
    if (typeof obj['id'] === 'string' && obj['id'].trim()) state.sessionId = obj['id'].trim();
    const parent = obj['parentSession'];
    if (obj['origin'] === 'subagent' && typeof parent === 'string' && parent.trim() && parent.trim() !== state.sessionId) {
      state.parentSessionId = parent.trim();
    }
    const created = validTs(obj['createdAt']) ?? validTs(obj['time']);
    if (created !== null && (state.firstTs === null || created < state.firstTs)) state.firstTs = created;
    batch.touched = true;
    return;
  }

  const data = obj['data'] !== null && typeof obj['data'] === 'object' ? obj['data'] as Record<string, unknown> : null;
  if (!data) return;

  if (type === 'session/title') {
    if (typeof data['title'] === 'string') {
      const clean = sanitizeTitle(data['title']);
      if (clean) {
        state.title = clean;
        batch.touched = true;
      }
    }
    return;
  }

  if (type === 'model/selection') {
    const selected = normalizeModel(data['model']);
    if (selected) state.lastModel = selected;
    return;
  }

  if (type === 'request/context') {
    const contextWindow = count(data['contextWindow']);
    if (contextWindow > 0) state.contextLimit = contextWindow;
    return;
  }

  if (type === 'assistant/message') {
    const usage = data['usage'] !== null && typeof data['usage'] === 'object' ? data['usage'] as Record<string, unknown> : null;
    if (!usage) return;
    const ts = validTs(obj['time']) ?? validTs(obj['timestamp']);
    if (ts === null) return;

    const uncachedInput = count(usage['inputTokens'] ?? usage['uncachedInputTokens']);
    const cacheRead = count(usage['cacheReadTokens']);
    const cacheWrite5m = count(usage['cacheWrite5mTokens'] ?? usage['cacheWriteTokens']);
    const cacheWrite1h = count(usage['cacheWrite1hTokens']);
    const output = count(usage['outputTokens']);
    const reasoning = count(usage['reasoningTokens']);
    if (uncachedInput + cacheRead + cacheWrite5m + cacheWrite1h + output <= 0) return;

    const message = data['message'] !== null && typeof data['message'] === 'object' ? data['message'] as Record<string, unknown> : null;
    const source = message?.['source'] !== null && typeof message?.['source'] === 'object' ? message['source'] as Record<string, unknown> : null;
    const model = normalizeModel(source?.['model']) ?? normalizeModel(data['model']) ?? state.lastModel ?? 'dsh-unknown';
    const channel = normalizeModel(source?.['provider']) ?? normalizeModel(data['provider']);
    const sessionId = state.sessionId ?? 'dsh-session';
    const seq = obj['seq'];
    const msgId = typeof message?.['id'] === 'string' && message['id'] ? message['id'] : null;
    const key = msgId !== null
      ? `dsh:${msgId}:${ts}`
      : `dsh:${sessionId}:${typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : ts}`;

    batch.events.push({
      tool: 'dsh',
      key,
      sessionId,
      ts,
      model,
      uncachedInput,
      cacheWrite5m,
      cacheWrite1h,
      cacheRead,
      output,
      reasoning,
      channel,
    });

    state.firstTs ??= ts; // 有会话头时已经是创建时间；分叉带来的旧消息更早，不算这个会话的开始
    state.lastTs = state.lastTs === null ? ts : Math.max(state.lastTs, ts);
    state.lastModel = model;
    state.contextTokens = uncachedInput + cacheWrite5m + cacheWrite1h + cacheRead;
    batch.touched = true;
  }
}

/** 换行在字节上找，UTF-8 字符也能跨帧。只缓存一条未完的行，超长后只计长度直到下一次换行。 */
class JsonLines {
  private buf: Buffer = Buffer.alloc(0);
  pending = 0;

  constructor(private readonly limit: number, private readonly state: DshCursorState, private readonly batch: Batch) {}

  private append(part: Buffer): void {
    const start = this.pending;
    this.pending += part.length;
    if (this.pending > this.limit) {
      if (this.buf.length) this.buf = Buffer.alloc(0);
      return;
    }
    if (this.pending > this.buf.length) {
      const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(this.pending, this.buf.length * 2)));
      this.buf.copy(next, 0, 0, start);
      this.buf = next;
    }
    part.copy(this.buf, start);
  }

  private parse(line: Buffer): boolean {
    if (!line.length || line.length > this.limit) return false;
    const text = line.toString('utf8').trim();
    if (!text) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    if (parsed && typeof parsed === 'object') processRecord(parsed as Record<string, unknown>, this.state, this.batch);
    return true;
  }

  push(bytes: Buffer): void {
    let start = 0;
    for (let nl = bytes.indexOf(0x0a); nl >= 0; nl = bytes.indexOf(0x0a, start)) {
      const part = bytes.subarray(start, nl);
      if (this.pending) {
        this.append(part);
        this.finish();
        this.pending = 0;
      } else {
        this.parse(part);
      }
      start = nl + 1;
    }
    if (start < bytes.length) this.append(bytes.subarray(start));
  }

  /** 文件尾没有换行时，只有完整的 JSON 才能推进游标。 */
  finish(): boolean {
    return this.pending <= this.limit && this.parse(this.buf.subarray(0, this.pending));
  }
}

function commitBatch(store: UsageStore, cursor: FileCursor, state: DshCursorState, { events, touched }: Batch): number {
  return store.transaction(() => {
    let inserted = 0;
    // 子代理再派子代理时，直接并到最上层的会话
    const rootParentId = state.parentSessionId ? store.sessionRootId('dsh', state.parentSessionId) : null;
    if (events.length > 0) {
      const rootSessionId = rootParentId ?? state.sessionId ?? fallbackIdOf(cursor.path);
      const normalizedEvents = rootSessionId === events[0]!.sessionId
        ? events
        : events.map((ev) => ({ ...ev, sessionId: rootSessionId }));
      inserted = store.upsertEvents(normalizedEvents);
    }
    if (touched && state.sessionId && (state.lastTs !== null || state.firstTs !== null)) {
      const lastTs = state.lastTs ?? state.firstTs!;
      const firstTs = state.firstTs ?? lastTs;
      store.upsertSession({
        tool: 'dsh',
        sessionId: state.sessionId,
        parentSessionId: rootParentId,
        title: state.title,
        firstTs: firstTs <= lastTs ? firstTs : lastTs,
        lastTs,
        lastModel: state.lastModel,
        contextTokens: state.contextTokens,
        contextLimit: state.contextLimit,
      });
    }
    store.setCursor(cursor);
    return inserted;
  });
}

export class DshSessionsIngest {
  private lastPoll?: Promise<DshPollResult>;

  private readonly failed = new Map<string, { info?: Stats; retryAt: number }>();
  private readonly limits = { ...DEFAULT_LIMITS };

  constructor(private readonly options: DshIngestOptions) {
    for (const key of Object.keys(this.limits) as (keyof typeof DEFAULT_LIMITS)[]) {
      const limit = options.limits?.[key];
      if (limit && Number.isSafeInteger(limit) && limit > 0) this.limits[key] = Math.min(limit, this.limits[key]);
    }
  }

  /** 定时和手动刷新排队读，避免并发重读同一文件。 */
  poll(): Promise<DshPollResult> {
    const scan = () => this.scan();
    this.lastPoll = this.lastPoll ? this.lastPoll.then(scan, scan) : scan();
    return this.lastPoll;
  }

  private log(line: string): void {
    try {
      this.options.log?.(line);
    } catch {
      // 记日志出错不影响导入
    }
  }

  private fail(file: string, info: Stats | undefined, error: unknown): void {
    this.failed.set(file, { info, retryAt: Date.now() + RETRY_MS });
    const name = error instanceof Error ? error.name : 'Error';
    this.log('DSH：' + (/^[A-Za-z]{0,40}Error$/.test(name) ? name : 'Error'));
  }

  private async scan(): Promise<DshPollResult> {
    const result: DshPollResult = { inserted: 0, activityChanged: false };
    const changed: { file: string; info: Stats }[] = [];
    for (const file of await listSessionFiles(this.options.dir)) {
      const failure = this.failed.get(file);
      const waiting = failure && Date.now() < failure.retryAt;
      if (waiting && !failure.info) continue;
      try {
        const info = await stat(file);
        if (waiting && failure.info?.size === info.size && failure.info.mtimeMs === info.mtimeMs) continue;
        this.failed.delete(file);
        if (info.isFile()) changed.push({ file, info });
      } catch (error) {
        this.fail(file, undefined, error);
      }
    }
    // 先建的先读：共用的历史记在原会话上，子代理读到时父会话已经在库里
    changed.sort((a, b) => a.info.birthtimeMs - b.info.birthtimeMs);
    for (const { file, info } of changed) {
      try {
        const cursor = this.options.store.getCursor(file);
        const saved = cursor && parseSavedState(cursor.state);
        if (cursor && saved?.done && cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) continue;
        if (!cursor && info.size === 0) continue;
        const handle = await open(file, 'r');
        try {
          await this.ingest(handle, file, info, cursor, saved, result);
        } finally {
          await handle.close();
        }
      } catch (error) {
        this.fail(file, info, error);
      }
    }

    if (result.inserted > 0) {
      result.activityChanged = true;
      this.log('DSH：新记 ' + result.inserted + ' 笔用量');
    }
    return result;
  }

  private async ingest(handle: FileHandle, file: string, info: Stats, cursor: FileCursor | null,
    saved: SavedState | null, result: DshPollResult): Promise<void> {
    const head = await readBytes(handle, 0, Math.min(HEAD_BYTES, info.size));
    const headHash = hash(head);
    let position = 0;
    let state = emptyState(fallbackIdOf(file));
    let resume: Recovery | undefined;
    // 小文件只比对上次已有的前缀。等长改写也要核对已读位置前的指纹。
    if (cursor && saved && info.size >= cursor.size && cursor.offset <= cursor.size
        && cursor.headHash === hash(head.subarray(0, cursor.size))
        && saved.tailHash === await tailHash(handle, cursor.offset)) {
      const { done, tailHash: previousHash, recovery, ...session } = saved;
      state = session;
      position = cursor.offset;
      if (recovery && recovery.tail === await tailHash(handle, recovery.next)) resume = recovery;
    }

    const reader = /\.zstd?$/.test(file) ? new ZstdReader(handle, info.size, this.limits) : null;
    const batch: Batch = { events: [], touched: false };
    const lines = new JsonLines(this.limits.lineBytes, state, batch);
    let safeOffset = position;
    let safeState = { ...state };
    let segmentStart = position;
    let decoded = 0;
    let badFrames = 0;
    let recovery: Recovery | undefined;
    let done = true;

    // 半行所在帧中已结束的记录也照常提交，但重读必须用该帧之前的会话状态。
    const checkpoint = (offset: number) => {
      safeOffset = offset;
      safeState = { ...state };
    };
    const flush = async (finished: boolean) => {
      const snapshot: SavedState = { ...safeState, tailHash: await tailHash(handle, safeOffset), done: finished, recovery };
      result.inserted += commitBatch(this.options.store, {
        path: file, tool: 'dsh', headHash, offset: safeOffset, size: info.size, mtimeMs: info.mtimeMs,
        state: JSON.stringify(snapshot), lastEventTs: safeState.lastTs,
      }, state, batch);
      if (batch.touched && state.title !== null && !batch.events.length) result.activityChanged = true;
      for (let i = 0; i < badFrames; i++) this.log('DSH：ZstdFrameError');
      badFrames = 0;
      batch.events = [];
      batch.touched = false;
      decoded = 0;
      segmentStart = reader ? position : safeOffset;
    };

    while (position < info.size) {
      if (reader) {
        const hint = resume?.at === position ? resume : undefined;
        // 搜索跨轮时不用重新解压已确认的坏帧。文件有变化时坏处可能已被改写，要重新验证；next 之前的指纹（tail）对不上就从坏处重找。
        const unchanged = cursor?.size === info.size && cursor.mtimeMs === info.mtimeMs;
        let frame: FrameResult = hint && unchanged ? (hint.reported ? 'broken' : 'partial') : await reader.frameAt(position);
        if (typeof frame === 'string') {
          const scan = hint ?? { at: position, next: position + 1, pending: [], reported: false };
          const recovered = await reader.recover(scan, !unchanged);
          if (!scan.reported && (frame === 'broken' || typeof recovered !== 'string')) {
            badFrames++;
            scan.reported = true;
          }
          if (typeof recovered === 'string') {
            recovery = { ...scan, tail: await tailHash(handle, scan.next) };
            done = recovered === 'eof';
            break;
          }
          // 坏帧两边的半行不能拼在一起。
          lines.pending = 0;
          checkpoint(recovered.start);
          frame = recovered;
        }
        if (frame.data === null) {
          // 超限帧的边界是确定的，直接跳过，不耗费查找下一帧的预算。
          lines.pending = 0;
          badFrames++;
        } else {
          lines.push(frame.data);
          decoded += frame.data.length;
        }
        position = frame.end;
        if (!lines.pending) checkpoint(position);
      } else {
        const length = Math.min(READ_BYTES, this.limits.decodedBytes, info.size - position);
        lines.push(await readBytes(handle, position, length));
        position += length;
        checkpoint(position - lines.pending);
        decoded = safeOffset - segmentStart;
      }

      if (position < info.size && (decoded >= this.limits.decodedBytes
          || (reader && position - segmentStart >= this.limits.compressedBytes))) await flush(false);
    }

    if (lines.pending && lines.finish()) checkpoint(position);
    await flush(done);
  }
}
