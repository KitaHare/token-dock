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
import { open, readdir, stat } from 'node:fs/promises';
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

const SESSION_FILE_RE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd?)?$/;
const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const HEAD_BYTES = 4096;
const ZSTD_MAGIC = 0xfd2fb528;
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

/** 解压字节片段里所有完整的拼接 zstd 帧，返回已消费字节数与拼好的 UTF-8 文本。 */
export function decodeZstdFrames(buf: Buffer): { consumed: number; text: string } {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const end = nextZstdFrameEnd(buf, offset);
    if (end === -1) break; // 尾部半帧，等下次写完再读
    if (end <= offset) break; // 非法数据，停止消费
    const magic = buf.readUInt32LE(offset);
    if (magic === ZSTD_MAGIC) {
      try {
        chunks.push(zstdDecompressSync(buf.subarray(offset, end)));
      } catch {
        // 单帧解压失败时跳过该帧继续读后续帧
      }
    }
    offset = end;
  }
  return { consumed: offset, text: chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '' };
}

function decodePlainLines(buf: Buffer): { consumed: number; text: string } {
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline < 0) return { consumed: 0, text: '' };
  const consumed = lastNewline + 1;
  return { consumed, text: buf.subarray(0, consumed).toString('utf8') };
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

function parseSavedState(raw: string | null | undefined, fallbackSessionId: string): DshCursorState {
  if (!raw) return emptyState(fallbackSessionId);
  try {
    const parsed = JSON.parse(raw) as Partial<DshCursorState>;
    return {
      sessionId: typeof parsed.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : fallbackSessionId,
      parentSessionId: typeof parsed.parentSessionId === 'string' && parsed.parentSessionId ? parsed.parentSessionId : null,
      firstTs: typeof parsed.firstTs === 'number' && Number.isFinite(parsed.firstTs) ? parsed.firstTs : null,
      lastTs: typeof parsed.lastTs === 'number' && Number.isFinite(parsed.lastTs) ? parsed.lastTs : null,
      title: typeof parsed.title === 'string' ? parsed.title : null,
      lastModel: typeof parsed.lastModel === 'string' ? parsed.lastModel : null,
      contextTokens: typeof parsed.contextTokens === 'number' && Number.isFinite(parsed.contextTokens) ? parsed.contextTokens : null,
      contextLimit: typeof parsed.contextLimit === 'number' && Number.isFinite(parsed.contextLimit) ? parsed.contextLimit : null,
    };
  } catch {
    return emptyState(fallbackSessionId);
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

function parseLines(text: string, state: DshCursorState): { events: UsageEvent[]; touched: boolean } {
  const events: UsageEvent[] = [];
  let touched = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== 'object') continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = obj['type'];
    if (type === 'session') {
      if (typeof obj['id'] === 'string' && obj['id'].trim()) state.sessionId = obj['id'].trim();
      const parent = obj['parentSession'];
      if (obj['origin'] === 'subagent' && typeof parent === 'string' && parent.trim() && parent.trim() !== state.sessionId) {
        state.parentSessionId = parent.trim();
      }
      const created = validTs(obj['createdAt']) ?? validTs(obj['time']);
      if (created !== null && (state.firstTs === null || created < state.firstTs)) state.firstTs = created;
      touched = true;
      continue;
    }

    const data = obj['data'] !== null && typeof obj['data'] === 'object' ? obj['data'] as Record<string, unknown> : null;
    if (!data) continue;

    if (type === 'session/title') {
      if (typeof data['title'] === 'string') {
        const clean = sanitizeTitle(data['title']);
        if (clean) {
          state.title = clean;
          touched = true;
        }
      }
      continue;
    }

    if (type === 'model/selection') {
      const selected = normalizeModel(data['model']);
      if (selected) state.lastModel = selected;
      continue;
    }

    if (type === 'request/context') {
      const contextWindow = count(data['contextWindow']);
      if (contextWindow > 0) state.contextLimit = contextWindow;
      continue;
    }

    if (type === 'assistant/message') {
      const usage = data['usage'] !== null && typeof data['usage'] === 'object' ? data['usage'] as Record<string, unknown> : null;
      if (!usage) continue;
      const ts = validTs(obj['time']) ?? validTs(obj['timestamp']);
      if (ts === null) continue;

      const uncachedInput = count(usage['inputTokens'] ?? usage['uncachedInputTokens']);
      const cacheRead = count(usage['cacheReadTokens']);
      const cacheWrite5m = count(usage['cacheWrite5mTokens'] ?? usage['cacheWriteTokens']);
      const cacheWrite1h = count(usage['cacheWrite1hTokens']);
      const output = count(usage['outputTokens']);
      const reasoning = count(usage['reasoningTokens']);
      if (uncachedInput + cacheRead + cacheWrite5m + cacheWrite1h + output <= 0) continue;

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

      events.push({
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
      touched = true;
    }
  }
  return { events, touched };
}

export class DshSessionsIngest {
  private lastPoll?: Promise<DshPollResult>;

  constructor(private readonly options: DshIngestOptions) {}

  /** 定时和手动刷新排队读，避免并发重读同一文件。 */
  poll(): Promise<DshPollResult> {
    const scan = () => this.scan();
    this.lastPoll = this.lastPoll ? this.lastPoll.then(scan, scan) : scan();
    return this.lastPoll;
  }

  private async scan(): Promise<DshPollResult> {
    const result: DshPollResult = { inserted: 0, activityChanged: false };
    const { store, dir } = this.options;
    const changed: { file: string; info: Stats; cursor: FileCursor | null }[] = [];
    for (const file of await listSessionFiles(dir)) {
      let info;
      try {
        info = await stat(file);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size === 0) continue;
      const cursor = store.getCursor(file);
      if (cursor && cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) continue;
      changed.push({ file, info, cursor });
    }
    // 先建的先读：共用的历史记在原会话上，子代理读到时父会话已经在库里
    changed.sort((a, b) => a.info.birthtimeMs - b.info.birthtimeMs);

    for (const { file, info, cursor } of changed) {
      let headHash: string;
      let chunk: Buffer;
      let startOffset = 0;
      const handle = await open(file, 'r').catch(() => null);
      if (!handle) continue;
      try {
        const headLen = Math.min(HEAD_BYTES, info.size);
        const headBuf = Buffer.allocUnsafe(headLen);
        const headRead = await handle.read(headBuf, 0, headLen, 0);
        headHash = createHash('sha256').update(headBuf.subarray(0, headRead.bytesRead)).digest('hex');

        const canAppend = Boolean(cursor && cursor.headHash === headHash && cursor.offset > 0 && info.size >= cursor.offset);
        startOffset = canAppend ? cursor!.offset : 0;
        const toRead = info.size - startOffset;
        if (toRead <= 0) {
          if (cursor && (cursor.size !== info.size || cursor.mtimeMs !== info.mtimeMs)) {
            store.setCursor({ ...cursor, size: info.size, mtimeMs: info.mtimeMs });
          }
          continue;
        }
        chunk = Buffer.allocUnsafe(toRead);
        let filled = 0;
        while (filled < toRead) {
          const r = await handle.read(chunk, filled, toRead - filled, startOffset + filled);
          if (r.bytesRead <= 0) break;
          filled += r.bytesRead;
        }
        if (filled < toRead) chunk = chunk.subarray(0, filled);
      } finally {
        await handle.close();
      }

      const isZstd = file.endsWith('.zstd') || file.endsWith('.zst');
      const { consumed, text } = isZstd ? decodeZstdFrames(chunk) : decodePlainLines(chunk);
      const nextOffset = startOffset + consumed;
      const fallbackId = fallbackIdOf(file);
      const state = startOffset > 0 ? parseSavedState(cursor?.state, fallbackId) : emptyState(fallbackId);
      const { events, touched } = text ? parseLines(text, state) : { events: [], touched: false };

      let lastEventTs = startOffset > 0 ? (cursor?.lastEventTs ?? null) : null;
      store.transaction(() => {
        // 子代理再派子代理时，直接并到最上层的会话
        const rootParentId = state.parentSessionId ? store.sessionRootId('dsh', state.parentSessionId) : null;
        if (events.length > 0) {
          const rootSessionId = rootParentId ?? state.sessionId ?? fallbackId;
          const normalizedEvents = rootSessionId === events[0]!.sessionId
            ? events
            : events.map((ev) => ({ ...ev, sessionId: rootSessionId }));
          result.inserted += store.upsertEvents(normalizedEvents);
          for (const ev of normalizedEvents) {
            lastEventTs = lastEventTs === null ? ev.ts : Math.max(lastEventTs, ev.ts);
          }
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
        store.setCursor({
          path: file,
          tool: 'dsh',
          headHash,
          offset: nextOffset,
          size: info.size,
          mtimeMs: info.mtimeMs,
          state: JSON.stringify(state),
          lastEventTs,
        });
      });
      if (touched && state.title !== null && events.length === 0) result.activityChanged = true;
    }

    if (result.inserted > 0) {
      result.activityChanged = true;
      try {
        this.options.log?.(`DSH：新记 ${result.inserted} 笔用量`);
      } catch {
        // 记日志出错不影响导入
      }
    }
    return result;
  }
}
