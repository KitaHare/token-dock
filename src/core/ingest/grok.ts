// Grok Build 的用量，两个来源，都在 ~/.grok 下（支持 GROK_HOME 覆盖）：
// - 命令行版：agent-host/sessions/<会话>/usage.json，每轮对话一条，按模型分开；同一轮重写时按去重键合并。
//   子代理的用量会汇总进父会话（turnId 是 usage:<子会话 id>:…），子会话自己也有 usage.json 时只算子会话那份。
//   分叉出来的会话带着原会话的旧轮次，turnId 不变，按 turnId 去重，不按会话。
// - 桌面版（Cursor 里的 Agents Window）：不写 usage.json，会话库里也没有明细，只有 agent-host-daemon/daemon.log
//   每次请求留一行 “Setting token details …”。它是调试日志，格式变了就读不到，不影响别的来源。
//   这一行没写会话，靠前面的 RunInference（本次请求的轮次）和 turn-routing（轮次属于哪个会话）对上；
//   几个会话同时跑时可能对错会话，token 总数不受影响。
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
  inserted: number;
  activityChanged: boolean;
}

type Json = Record<string, unknown>;

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const SESSION_ID_RE = new RegExp(`^${UUID}$`, 'i');
const ROLLUP_RE = new RegExp(`^usage:(${UUID}):`, 'i');
const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const HEAD_BYTES = 256;
const CHUNK_BYTES = 4 * 1024 * 1024;
/** 记住最近这么多轮对话属于哪个会话。 */
const MAX_TURNS = 64;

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

/** usage.json 里的一轮拆成每个模型一笔。 */
function turnEvents(turn: Json, sessionId: string, ts: number): UsageEvent[] {
  const turnId = typeof turn['turnId'] === 'string' && turn['turnId'] ? turn['turnId'] : `${sessionId}:${String(turn['turnNumber'])}`;
  const byModel = Object.entries(object(turn['modelUsage']) ?? {}).flatMap(([model, value]) => {
    const usage = object(value);
    return usage ? [[model, usage] as const] : [];
  });
  const rows = byModel.length > 0 ? byModel : [[turn['primaryModelId'], turn] as const];
  return rows.flatMap(([model, usage]) => {
    const counts = tokens(count(usage['inputTokens']), count(usage['cachedReadTokens']), count(usage['cacheCreationTokens']),
      count(usage['outputTokens']), count(usage['reasoningTokens']));
    if (counts.uncachedInput + counts.cacheWrite5m + counts.cacheRead + counts.output === 0) return [];
    return [{ tool: 'grok' as const, key: `grok:${turnId}:${String(model)}`, sessionId, ts, model: modelName(model), ...counts, channel: null }];
  });
}

interface LogState {
  /** 轮次 → 会话，最近的在后。 */
  turns: [string, string][];
  /** 最近一次请求属于哪一轮。 */
  turn: string | null;
}

function parseLogState(raw: string | null | undefined): LogState {
  try {
    const saved = object(JSON.parse(raw ?? ''));
    const turns = Array.isArray(saved?.['turns']) ? saved['turns'].filter((t): t is [string, string] =>
      Array.isArray(t) && t.length === 2 && t.every((id) => typeof id === 'string')) : [];
    return { turns, turn: typeof saved?.['turn'] === 'string' ? saved['turn'] : null };
  } catch {
    return { turns: [], turn: null };
  }
}

const ROUTING_RE = new RegExp(`"conversationId":"(${UUID})","generationUUID":"(${UUID})"`, 'i');
const INVOCATION_RE = new RegExp(`RunInference invocation=(${UUID})-`, 'i');
const LOG_TIME_RE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) /;

interface LogEvent { event: UsageEvent; contextTokens: number; contextLimit: number | null }

function parseLogLine(line: string, state: LogState): LogEvent | null {
  if (line.includes('turn-routing:')) {
    const [, conversation, turn] = ROUTING_RE.exec(line) ?? [];
    if (conversation && turn) {
      state.turns = [...state.turns.filter(([id]) => id !== turn), [turn, conversation] as [string, string]].slice(-MAX_TURNS);
    }
    return null;
  }
  if (line.includes('RunInference invocation=')) {
    state.turn = INVOCATION_RE.exec(line)?.[1] ?? state.turn;
    return null;
  }
  if (!line.includes('Setting token details')) return null;
  const ts = time(LOG_TIME_RE.exec(line)?.[1]);
  if (ts === null) return null;
  const field = (name: string) => count(Number(new RegExp(`\\b${name}: (\\d+)`).exec(line)?.[1]));
  const input = field('inputTokens');
  const counts = tokens(input, field('cacheReadTokens'), field('cacheWriteTokens'), field('outputTokens'), 0);
  if (counts.uncachedInput + counts.cacheWrite5m + counts.cacheRead + counts.output === 0) return null;
  const sessionId = state.turns.find(([turn]) => turn === state.turn)?.[1] ?? state.turns.at(-1)?.[1] ?? 'grok-desktop';
  return {
    event: {
      tool: 'grok', key: `grok-desktop:${ts}:${input}:${counts.cacheRead}:${counts.output}`, sessionId, ts,
      model: modelName(/\bmodelName: "([^"]*)"/.exec(line)?.[1]), ...counts, channel: null,
    },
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

  constructor(private readonly options: GrokIngestOptions) {}

  /** 定时和手动刷新排队读，避免并发重读同一文件。 */
  poll(): Promise<GrokPollResult> {
    const scan = () => this.scan();
    this.lastPoll = this.lastPoll ? this.lastPoll.then(scan, scan) : scan();
    return this.lastPoll;
  }

  private async scan(): Promise<GrokPollResult> {
    const inserted = await this.scanSessions(join(this.options.home, 'agent-host', 'sessions'))
      + await this.scanDesktopLog(join(this.options.home, 'agent-host-daemon'));
    if (inserted > 0) {
      try {
        this.options.log?.(`Grok：新记 ${inserted} 笔用量`);
      } catch {
        // 记日志出错不影响导入
      }
    }
    return { inserted, activityChanged: inserted > 0 };
  }

  private async scanSessions(root: string): Promise<number> {
    const { store } = this.options;
    const names = (await readdir(root).catch(() => [])).filter((name) => SESSION_ID_RE.test(name));
    let inserted = 0;
    for (const sessionId of names) {
      const dir = join(root, sessionId);
      const file = join(dir, 'usage.json');
      const info = await statFile(file);
      if (!info) continue;
      const cursor = store.getCursor(file);
      if (cursor && cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) continue;
      const usage = await readJson(file);
      // 正在写、读到半截时不记游标，下次再读
      if (!usage) continue;

      const { title, createdAt } = await readMeta(dir);
      const events: UsageEvent[] = [];
      for (const value of Array.isArray(usage['turns']) ? usage['turns'] : []) {
        const turn = object(value);
        const ts = time(turn?.['endedAt']);
        if (!turn || ts === null || (createdAt !== null && ts < createdAt)) continue;
        const child = typeof turn['turnId'] === 'string' ? ROLLUP_RE.exec(turn['turnId'])?.[1] : undefined;
        if (child && await statFile(join(root, child, 'usage.json'))) continue;
        events.push(...turnEvents(turn, sessionId, ts));
      }

      const last = events.reduce<UsageEvent | null>((a, b) => (a && a.ts >= b.ts ? a : b), null);
      store.transaction(() => {
        inserted += store.upsertEvents(events);
        if (last) {
          store.upsertSession({
            tool: 'grok', sessionId, parentSessionId: null, title, firstTs: createdAt ?? Math.min(...events.map(({ ts }) => ts)),
            lastTs: last.ts, lastModel: last.model, contextTokens: null, contextLimit: null,
          });
        }
        store.setCursor({
          path: file, tool: 'grok', headHash: '', offset: 0, size: info.size, mtimeMs: info.mtimeMs, state: null, lastEventTs: last?.ts ?? null,
        });
      });
    }
    return inserted;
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
    let inserted = 0;
    try {
      const head = await readAt(handle, Math.min(HEAD_BYTES, info.size), 0);
      const headHash = createHash('sha256').update(head).digest('hex');
      const append = cursor && cursor.headHash === headHash && info.size >= cursor.offset;
      let offset = append ? cursor.offset : 0;
      let lastEventTs = append ? cursor.lastEventTs : null;
      const state = parseLogState(append ? cursor.state : null);
      while (offset < info.size) {
        const chunk = await readAt(handle, Math.min(CHUNK_BYTES, info.size - offset), offset);
        const newline = chunk.lastIndexOf(10);
        // 没有换行：文件末尾没写完的一行留到下次；整块都没有换行的坏内容跳过
        if (newline < 0 && chunk.length < CHUNK_BYTES) break;
        const text = newline < 0 ? '' : chunk.toString('utf8', 0, newline);
        const found = text.split('\n').flatMap((line) => parseLogLine(line, state) ?? []);
        const sessions = new Map<string, LogEvent[]>();
        for (const item of found) sessions.set(item.event.sessionId, [...(sessions.get(item.event.sessionId) ?? []), item]);
        const metas = new Map<string, Awaited<ReturnType<typeof readMeta>>>();
        for (const id of sessions.keys()) metas.set(id, await readMeta(join(dir, 'sessions', basename(id))));
        offset += newline < 0 ? chunk.length : newline + 1;
        store.transaction(() => {
          inserted += store.upsertEvents(found.map(({ event }) => event));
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
          store.setCursor({ path: file, tool: 'grok', headHash, offset, size: info.size, mtimeMs: info.mtimeMs, state: JSON.stringify(state), lastEventTs });
        });
      }
    } finally {
      await handle.close();
    }
    return inserted;
  }
}
