// Grok Build 的用量，两个来源，都在 ~/.grok 下（支持 GROK_HOME 覆盖）：
// - 命令行版：agent-host/sessions/<会话>/usage.json，每轮对话一条，按模型分开；同一轮重写时以最后写的为准，整轮替换。
//   子代理的用量写在父会话里（turnId 是 usage:<子会话 id>:…），任务进行中就会写；记到子会话名下，再归到最上层的会话。
//   子会话自己也读出用量时两份只算一份，取合计多的（1.0.116 的子会话没有 usage.json，还碰不到）。
//   usage:<轮次> 是本会话那一轮的用量，不是子代理：一轮被取消时，先写在原来那轮里，约 1 秒后原来那轮清零、
//   同一笔挪到 usage:<轮次> 下（2026-12-31 用 1.0.116 实测），所以改写成 0 的一轮要把记过的清掉。
//   分叉出来的会话带着原会话的旧轮次，turnId 不变，按 turnId 去重，不按会话。
// - 桌面版（Cursor 里的 Agents Window）：不写 usage.json，会话库里也没有明细，只有 agent-host-daemon/daemon.log
//   每次请求留一行 “Setting token details …”。它是调试日志，格式变了就读不到，不影响别的来源。
//   这一行没写会话，靠前面的 RunInference（本次请求的轮次）和 turn-routing（轮次属于哪个会话）对上；
//   几个会话同时跑时可能对错会话，token 总数不受影响。
// 去重键里的轮次、模型名、请求标识都只存摘要，不存原文。
// 两边的 inputTokens 都含缓存。只取数字、时间、模型名和过隐私过滤后的标题；不读 auth.json，不打开 session.sqlite。
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { open, readFile, readdir, stat, type FileHandle } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { MIN_EVENT_TS } from '../event-time';
import type { UsageStore } from '../storage/usage-store';
import type { UsageEvent } from '../types';
import { sanitizeTitle } from './title';

export interface GrokIngestOptions {
  store: UsageStore;
  /** Grok 的数据目录（默认 ~/.grok）。 */
  home: string;
  log?: (line: string) => void;
}

export interface GrokPollResult {
  /** 加、改、删了几笔用量。 */
  changed: number;
  activityChanged: boolean;
}

type Json = Record<string, unknown>;

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const SESSION_ID_RE = new RegExp(`^${UUID}$`, 'i');
const ROLLUP_RE = new RegExp(`^usage:(${UUID}):`, 'i');
const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const HEAD_BYTES = 256;
const CHUNK_BYTES = 4 * 1024 * 1024;
/** 记住最近这么多轮对话属于哪个会话、这么多个还没出用量的请求。 */
const MAX_TURNS = 64;
/**
 * 去重键或读取进度的写法变了就加一，旧写法记的清掉重读。
 * 带 Grok 的版本发布以后不能再这样改：轮换掉的 daemon.log 补不回来，要写迁移。
 */
const STATE_VERSION = 2;

const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex').slice(0, 32);

function object(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function time(value: unknown): number | null {
  const ms = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(ms) && ms >= MIN_EVENT_TS && ms <= 8.64e15 ? Math.trunc(ms) : null;
}

/** default 是 Grok 的自动选模型，本地不写实际用了哪个，不能当成某个模型来计价。 */
function modelName(value: unknown): string {
  if (typeof value !== 'string' || !MODEL_NAME_RE.test(value)) return 'grok-unknown';
  return value === 'default' ? 'grok-default' : value;
}

function tokens(input: number, cacheRead: number, cacheWrite: number, output: number, reasoning: number) {
  return { uncachedInput: Math.max(0, input - cacheRead - cacheWrite), cacheWrite5m: cacheWrite, cacheWrite1h: 0, cacheRead, output, reasoning };
}

async function readJson(file: string): Promise<Json | null> {
  try {
    return object(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

async function statFile(file: string): Promise<Stats | null> {
  try {
    const info = await stat(file);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

async function readMeta(sessionDir: string): Promise<{ title: string | null; createdAt: number | null }> {
  const meta = await readJson(join(sessionDir, 'meta.json'));
  return { title: typeof meta?.['title'] === 'string' ? sanitizeTitle(meta['title']) : null, createdAt: time(meta?.['createdAtMs']) };
}

/** 会话自己的用量，去重键都在这个前缀下。 */
const OWN_PREFIX = 'grok:turn:';
/** 子会话在父会话里的用量，去重键都在这个前缀下。 */
const childPrefix = (sessionId: string) => `grok:sub:${sessionId}:`;

const TOKEN_FIELDS = ['inputTokens', 'cachedReadTokens', 'cacheCreationTokens', 'outputTokens'];

/** usage.json 里的一轮拆成每个模型一笔，去重键都在 prefix 下。写明用量是 0 返回空数组；没写用量（还没写完）返回 null。 */
function turnEvents(turn: Json, prefix: string, sessionId: string, ts: number): UsageEvent[] | null {
  const byModel = Object.entries(object(turn['modelUsage']) ?? {}).flatMap(([model, value]) => {
    const usage = object(value);
    return usage ? [[model, usage] as const] : [];
  });
  if (byModel.length === 0 && !TOKEN_FIELDS.some((field) => typeof turn[field] === 'number')) return null;
  const rows = byModel.length > 0 ? byModel : [[turn['primaryModelId'], turn] as const];
  return rows.flatMap(([model, usage]) => {
    const counts = tokens(count(usage['inputTokens']), count(usage['cachedReadTokens']), count(usage['cacheCreationTokens']),
      count(usage['outputTokens']), count(usage['reasoningTokens']));
    if (counts.uncachedInput + counts.cacheWrite5m + counts.cacheRead + counts.output === 0) return [];
    return [{ tool: 'grok' as const, key: `${prefix}${digest(String(model))}`, sessionId, ts, model: modelName(model), ...counts, channel: null }];
  });
}

interface LogState {
  /** 轮次 → 会话，最近的在后。 */
  turns: [string, string][];
  /** 已经发出、还没看到用量的请求：[请求标识的摘要, 轮次]，最近的在后。 */
  requests: [string, string][];
  /** 最近一次请求属于哪一轮。 */
  turn: string | null;
  /** 读到的位置之前那一小段的摘要，用来认出日志被重写过。 */
  tail: string | null;
}

function pairs(value: unknown): [string, string][] {
  return Array.isArray(value) ? value.filter((t): t is [string, string] =>
    Array.isArray(t) && t.length === 2 && t.every((id) => typeof id === 'string')) : [];
}

function parseLogState(raw: string | null | undefined): LogState {
  let saved: Json | null = null;
  try {
    saved = object(JSON.parse(raw ?? ''));
  } catch {
    // 没存过或存坏了：当成没有
  }
  const text = (name: string) => (typeof saved?.[name] === 'string' ? saved[name] : null);
  return { turns: pairs(saved?.['turns']), requests: pairs(saved?.['requests']), turn: text('turn'), tail: text('tail') };
}

const ROUTING_RE = new RegExp(`"conversationId":"(${UUID})","generationUUID":"(${UUID})"`, 'i');
const INVOCATION_RE = new RegExp(`RunInference invocation=((${UUID})-\\S*)`, 'i');
const LOG_TIME_RE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) /;

interface LogEvent { event: UsageEvent; prefix: string; contextTokens: number; contextLimit: number | null }

function parseLogLine(line: string, state: LogState): LogEvent | null {
  if (line.includes('turn-routing:')) {
    const [, conversation, turn] = ROUTING_RE.exec(line) ?? [];
    if (conversation && turn) {
      state.turns = [...state.turns.filter(([id]) => id !== turn), [turn, conversation] as [string, string]].slice(-MAX_TURNS);
    }
    return null;
  }
  if (line.includes('RunInference invocation=')) {
    const [, request, turn] = INVOCATION_RE.exec(line) ?? [];
    if (request && turn) state.requests = [...state.requests, [digest(request), turn] as [string, string]].slice(-MAX_TURNS);
    return null;
  }
  if (!line.includes('Setting token details')) return null;
  // 几个请求同时跑时分不清是哪个的，取最近一个还没出用量的，保证每个请求只用一次
  const request = state.requests.pop();
  state.turn = request?.[1] ?? state.turn;
  const ts = time(LOG_TIME_RE.exec(line)?.[1]);
  if (ts === null) return null;
  const field = (name: string) => count(Number(new RegExp(`\\b${name}: (\\d+)`).exec(line)?.[1]));
  const input = field('inputTokens');
  const counts = tokens(input, field('cacheReadTokens'), field('cacheWriteTokens'), field('outputTokens'), 0);
  if (counts.uncachedInput + counts.cacheWrite5m + counts.cacheRead + counts.output === 0) return null;
  const sessionId = state.turns.find(([turn]) => turn === state.turn)?.[1] ?? state.turns.at(-1)?.[1] ?? 'grok-desktop';
  const prefix = `grok-desktop:${ts}:${input}:${counts.cacheRead}:${counts.output}:`;
  return {
    event: {
      tool: 'grok', key: `${prefix}${request?.[0] ?? ''}`, sessionId, ts,
      model: modelName(/\bmodelName: "([^"]*)"/.exec(line)?.[1]), ...counts, channel: null,
    },
    prefix,
    contextTokens: input,
    contextLimit: field('maxTokens') || null,
  };
}

async function readAt(handle: FileHandle, length: number, offset: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

export class GrokIngest {
  private lastPoll?: Promise<GrokPollResult>;
  private checkedVersion = false;
  private readonly reported = new Set<string>();

  constructor(private readonly options: GrokIngestOptions) {}

  /** 定时和手动刷新排队读，避免并发重读同一文件。 */
  poll(): Promise<GrokPollResult> {
    const scan = () => this.scan();
    this.lastPoll = this.lastPoll ? this.lastPoll.then(scan, scan) : scan();
    return this.lastPoll;
  }

  private async scan(): Promise<GrokPollResult> {
    this.dropOldFormat();
    const root = join(this.options.home, 'agent-host', 'sessions');
    let changed = 0;
    for (const sessionId of await readdir(root).catch(() => [])) {
      if (SESSION_ID_RE.test(sessionId)) changed += await this.guard('会话', () => this.scanSession(root, sessionId));
    }
    changed += await this.guard('桌面版日志', () => this.scanDesktopLog(join(this.options.home, 'agent-host-daemon')));
    if (changed > 0) this.log(`Grok：更新 ${changed} 笔用量`);
    return { changed, activityChanged: changed > 0 };
  }

  /** 一个文件读出错只影响它自己。同一类错误只记一次日志，下次照样重试。 */
  private async guard(what: string, read: () => Promise<number>): Promise<number> {
    try {
      return await read();
    } catch (err) {
      const line = `Grok：读${what}出错：${err instanceof Error ? err.name : '未知错误'}`;
      if (!this.reported.has(line)) this.log(line);
      this.reported.add(line);
      return 0;
    }
  }

  private log(line: string): void {
    try {
      this.options.log?.(line);
    } catch {
      // 记日志出错不影响导入
    }
  }

  /** 旧写法的去重键带着轮次和模型名原文，和新写法也对不上：清掉重读。 */
  private dropOldFormat(): void {
    if (this.checkedVersion) return;
    const { store } = this.options;
    const current = `{"v":${STATE_VERSION}`;
    if (store.listCursors('grok').some(({ state }) => !state?.startsWith(current))) store.clearTool('grok');
    this.checkedVersion = true;
  }

  private async scanSession(root: string, sessionId: string): Promise<number> {
    const { store } = this.options;
    const file = join(root, sessionId, 'usage.json');
    const info = await statFile(file);
    if (!info) return 0;
    const cursor = store.getCursor(file);
    if (cursor && cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) return 0;
    const usage = await readJson(file);
    // 正在写、读到半截时不记游标，下次再读
    if (!usage) return 0;

    const { title, createdAt } = await readMeta(join(root, sessionId));
    const turns = (Array.isArray(usage['turns']) ? usage['turns'] : []).flatMap((value) => {
      const turn = object(value);
      const ts = time(turn?.['endedAt']);
      if (!turn || ts === null || (createdAt !== null && ts < createdAt)) return [];
      return [{ turn, ts, turnId: typeof turn['turnId'] === 'string' && turn['turnId'] ? turn['turnId'] : `${sessionId}:${String(turn['turnNumber'])}` }];
    });
    const turnIds = new Set(turns.map(({ turnId }) => turnId.toLowerCase()));

    let changed = 0;
    store.transaction(() => {
      /** 这个文件里出现的会话（自己和子代理）→ 最早、最晚的用量。 */
      const seen = new Map<string, { firstTs: number; last: UsageEvent }>();
      for (const { turn, ts, turnId } of turns) {
        const rolledUp = ROLLUP_RE.exec(turnId)?.[1]?.toLowerCase();
        const child = rolledUp && rolledUp !== sessionId.toLowerCase() && !turnIds.has(rolledUp) ? rolledUp : null;
        const owner = child ?? sessionId;
        const prefix = `${child ? childPrefix(child) : OWN_PREFIX}${digest(turnId)}:`;
        const events = turnEvents(turn, prefix, owner, ts);
        if (!events) continue;
        const last = events.at(-1);
        const range = seen.get(owner);
        if (last) seen.set(owner, { firstTs: Math.min(range?.firstTs ?? ts, ts), last: range && range.last.ts > ts ? range.last : last });
        // 没有 meta.json 的分叉分不出旧轮次：先记到哪个会话就算哪个的
        const saved = store.eventsUnder('grok', prefix)[0];
        if (saved && saved.sessionId !== owner) continue;
        changed += store.replaceEventsUnder('grok', prefix, events);
      }

      const own = seen.get(sessionId);
      for (const id of new Set([sessionId, ...seen.keys()])) changed += this.dropSmallerCopy(id);
      // 第一轮还没结束时只有子代理的用量，会话也要有标题
      if (!own && seen.size > 0) {
        store.writeNestedSession({
          tool: 'grok', sessionId, parentSessionId: null, title, firstTs: createdAt, lastTs: null, lastModel: null, contextTokens: null, contextLimit: null,
        });
      }
      for (const [id, { firstTs, last }] of seen) {
        const self = id === sessionId;
        store.writeNestedSession({
          tool: 'grok', sessionId: id, parentSessionId: self ? null : sessionId, title: self ? title : null,
          firstTs: (self ? createdAt : null) ?? firstTs, lastTs: last.ts, lastModel: last.model, contextTokens: null, contextLimit: null,
        });
      }
      store.setCursor({
        path: file, tool: 'grok', headHash: '', offset: 0, size: info.size, mtimeMs: info.mtimeMs,
        state: JSON.stringify({ v: STATE_VERSION }), lastEventTs: own?.last.ts ?? null,
      });
    });
    return changed;
  }

  /** 子会话的用量在父会话和它自己的文件里各有一份时，留合计多的：另一份可能还没写全。 */
  private dropSmallerCopy(sessionId: string): number {
    const { store } = this.options;
    const fromParent = store.eventsUnder('grok', childPrefix(sessionId.toLowerCase()));
    if (fromParent.length === 0) return 0;
    const own = store.eventsOfSession('grok', sessionId).filter(({ key }) => key.startsWith(OWN_PREFIX));
    if (own.length === 0) return 0;
    const total = (events: typeof own) => events.reduce((sum, e) => sum + e.uncachedInput + e.cacheWrite5m + e.cacheRead + e.output, 0);
    const smaller = total(own) >= total(fromParent) ? fromParent : own;
    for (const { key } of smaller) store.replaceEventsUnder('grok', key.slice(0, key.lastIndexOf(':') + 1), []);
    return smaller.length;
  }

  private async scanDesktopLog(dir: string): Promise<number> {
    const { store } = this.options;
    const file = join(dir, 'daemon.log');
    const info = await statFile(file);
    if (!info || info.size === 0) return 0;
    const cursor = store.getCursor(file);
    if (cursor && cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) return 0;

    const handle = await open(file, 'r').catch(() => null);
    if (!handle) return 0;
    let changed = 0;
    try {
      const tailAt = async (end: number) => digest(await readAt(handle, Math.min(HEAD_BYTES, end), Math.max(0, end - HEAD_BYTES)));
      const headHash = digest(await readAt(handle, Math.min(HEAD_BYTES, info.size), 0));
      const saved = parseLogState(cursor?.state);
      // 开头和上次读到的位置都没变才接着读，否则日志被重写过，从头读（记过的按去重键认出来）
      const append = cursor && cursor.headHash === headHash && info.size >= cursor.offset && saved.tail === await tailAt(cursor.offset);
      let offset = append ? cursor.offset : 0;
      let lastEventTs = append ? cursor.lastEventTs : null;
      const state = append ? saved : parseLogState(null);
      // 分块读时先不记文件大小，中途退出后下次接着读；读完才记
      const save = (done: boolean) => store.setCursor({
        path: file, tool: 'grok', headHash, offset, size: done ? info.size : -1, mtimeMs: info.mtimeMs,
        state: JSON.stringify({ v: STATE_VERSION, ...state }), lastEventTs,
      });
      while (offset < info.size) {
        const chunk = await readAt(handle, Math.min(CHUNK_BYTES, info.size - offset), offset);
        const newline = chunk.lastIndexOf(10);
        // 没有换行：文件末尾没写完的一行留到下次；整块都没有换行的坏内容跳过
        if (newline < 0 && chunk.length < CHUNK_BYTES) break;
        const text = newline < 0 ? '' : chunk.toString('utf8', 0, newline);
        const found = text.split('\n').flatMap((line) => parseLogLine(line, state) ?? []);
        const sessions = new Map<string, LogEvent[]>();
        for (const item of found) {
          const list = sessions.get(item.event.sessionId);
          if (list) list.push(item);
          else sessions.set(item.event.sessionId, [item]);
        }
        const metas = new Map<string, Awaited<ReturnType<typeof readMeta>>>();
        for (const id of sessions.keys()) metas.set(id, await readMeta(join(dir, 'sessions', basename(id))));
        offset += newline < 0 ? chunk.length : newline + 1;
        state.tail = await tailAt(offset);
        store.transaction(() => {
          for (const { event, prefix } of found) {
            // 日志重写后可能少了前面的请求行，这时只看时间和 token 数
            if (event.key === prefix && store.eventsUnder('grok', prefix).length > 0) continue;
            changed += store.upsertEvents([event]);
          }
          for (const [sessionId, list] of sessions) {
            const last = list.at(-1)!;
            const meta = metas.get(sessionId)!;
            lastEventTs = Math.max(lastEventTs ?? 0, last.event.ts);
            store.upsertSession({
              tool: 'grok', sessionId, parentSessionId: null, title: meta.title,
              firstTs: Math.min(meta.createdAt ?? Infinity, list[0]!.event.ts), lastTs: last.event.ts, lastModel: last.event.model,
              contextTokens: last.contextTokens, contextLimit: last.contextLimit,
            });
          }
          save(false);
        });
      }
      state.tail ??= await tailAt(offset);
      save(true);
    } finally {
      await handle.close();
    }
    return changed;
  }
}
