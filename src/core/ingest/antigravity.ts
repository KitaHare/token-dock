import { createHash } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UsageStore } from '../storage/usage-store';
import type { SessionInfo, UsageEvent } from '../types';
import { readWireFields } from './protobuf-wire';

export interface AntigravityIngestOptions {
  store: UsageStore;
  /** ~/.gemini/antigravity/conversations */
  dir: string;
  now?: () => number;
  log?: (line: string) => void;
}

export interface AntigravityPollResult {
  /** Newly inserted usage records. Merged records do not count. */
  inserted: number;
  /** Source databases opened for reading during this poll. */
  opened: number;
  /** Source databases skipped on open, read, or write errors. */
  skipped: number;
}

interface ConversationBatch {
  events: UsageEvent[];
  session: SessionInfo | null;
  offset: number;
}

const modelNamePattern = /^[a-zA-Z0-9._:/-]{1,80}$/;
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

async function fileStamp(path: string): Promise<{ size: number; mtimeMs: number }> {
  try {
    const { size, mtimeMs } = await fs.stat(path);
    return { size, mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { size: 0, mtimeMs: 0 };
  }
}

/** 每个库的「模型编号 → 名字」表。只读上次之后新增的 gen_metadata 行（大的对话库几十 MB，不每次全读；主控审派活单 05 时加）。 */
interface ModelNameCache { lastIdx: number; names: Map<number, string> }

function readModelNames(db: DatabaseSync, cache: ModelNameCache | undefined): ModelNameCache {
  const maxRow = db.prepare('SELECT MAX(idx) AS m FROM gen_metadata').get() as { m: number | bigint | null } | undefined;
  const maxIdx = maxRow?.m === null || maxRow?.m === undefined ? -1 : Number(maxRow.m);
  // 库被删了又建（行号变小）就从头建表
  const base = cache && maxIdx >= cache.lastIdx ? cache : { lastIdx: -1, names: new Map<number, string>() };
  const names = new Map(base.names);
  let lastIdx = base.lastIdx;
  for (const { idx, data } of db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').iterate(base.lastIdx)) {
    const rowIdx = Number(idx);
    if (Number.isFinite(rowIdx)) lastIdx = Math.max(lastIdx, rowIdx);
    if (!(data instanceof Uint8Array)) continue;
    try {
      const generation = readWireFields(data, { bytes: [1] }).bytes.get(1);
      if (!generation) continue;
      const { bytes } = readWireFields(generation, { bytes: [4, 19] });
      const usage = bytes.get(4);
      const modelName = bytes.get(19);
      if (!usage || !modelName || modelName.length > 80) continue;
      const id = readWireFields(usage, { varints: [1] }).varints.get(1);
      if (id === undefined) continue;
      const name = utf8.decode(modelName);
      if (modelNamePattern.test(name)) names.set(id, name);
    } catch {
      // A malformed model row has no mapping. Other rows may still supply one.
    }
  }
  return { lastIdx, names };
}

/** 有用量时返回记录，待补时返回时间戳，解码失败或没有有效时间时返回 undefined。 */
function readStep(
  metadata: Uint8Array,
  sessionId: string,
  idx: number,
  modelNames: ReadonlyMap<number, string>,
): UsageEvent | number | undefined {
  try {
    const { bytes } = readWireFields(metadata, { bytes: [1, 9] });
    const timestamp = bytes.get(1);
    if (!timestamp) return;
    const seconds = readWireFields(timestamp, { varints: [1] }).varints.get(1);
    if (seconds === undefined) return;
    const ts = seconds * 1000;
    if (!Number.isSafeInteger(ts)) return;

    const usage = bytes.get(9);
    if (!usage) return ts;
    const tokens = readWireFields(usage, { varints: [1, 2, 3, 5, 9] }).varints;
    const uncachedInput = tokens.get(2);
    if (uncachedInput === undefined) return ts;

    const modelId = tokens.get(1) ?? 0;
    return {
      tool: 'antigravity',
      key: `antigravity:${sessionId}:${idx}`,
      sessionId,
      ts,
      model: modelNames.get(modelId) ?? `gemini-model-${modelId}`,
      uncachedInput,
      cacheRead: tokens.get(5) ?? 0,
      output: tokens.get(3) ?? 0,
      reasoning: tokens.get(9) ?? 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    };
  } catch {
    return undefined;
  }
}

/** 还没带用量的行最多等多久：生成几分钟就结束，过了这么久还没用量多半是中途取消的。 */
export const PENDING_WAIT_MS = 30 * 60_000;

function readConversation(db: DatabaseSync, sessionId: string, offset: number, modelNames: ReadonlyMap<number, string>): ConversationBatch {
  const steps = db.prepare('SELECT idx, metadata FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx DESC');
  steps.setReadBigInts(true);
  const events: UsageEvent[] = [];
  let firstTs = Infinity;
  let latest: UsageEvent | undefined;
  let nextOffset = offset;
  // 倒序读取时，latest 是当前行之后时间最新的用量。每条仍需等待的行都把游标往前留一行。
  for (const { idx, metadata } of steps.iterate(offset - 3)) {
    const index = typeof idx === 'bigint' ? Number(idx) : NaN;
    if (!Number.isSafeInteger(index) || !(metadata instanceof Uint8Array)) continue;
    const step = readStep(metadata, sessionId, index, modelNames);
    if (step === undefined) continue;
    if (typeof step === 'number') {
      if (index > offset && latest && latest.ts - step < PENDING_WAIT_MS) nextOffset = index - 1;
      continue;
    }
    events.push(step);
    nextOffset = Math.max(nextOffset, index);
    firstTs = Math.min(firstTs, step.ts);
    if (!latest || step.ts > latest.ts) latest = step;
  }

  const session: SessionInfo | null = latest ? {
    tool: 'antigravity',
    sessionId,
    parentSessionId: null,
    title: null,
    firstTs,
    lastTs: latest.ts,
    lastModel: latest.model,
    contextTokens: latest.uncachedInput + latest.cacheRead,
    contextLimit: null,
  } : null;
  return { events: events.reverse(), session, offset: nextOffset };
}

export class AntigravityIngest {
  private lastPoll?: Promise<AntigravityPollResult>;
  private readonly modelNames = new Map<string, ModelNameCache>();

  constructor(private readonly options: AntigravityIngestOptions) {}

  /** Serialize timer and manual polls so each sees the cursor committed by the previous poll. */
  poll(): Promise<AntigravityPollResult> {
    this.lastPoll = this.lastPoll ? this.lastPoll.then(() => this.scan()) : this.scan();
    return this.lastPoll;
  }

  private async scan(): Promise<AntigravityPollResult> {
    const result: AntigravityPollResult = { inserted: 0, opened: 0, skipped: 0 };
    let directory: string;
    let entries: Dirent[];
    try {
      directory = resolve(this.options.dir);
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return result;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      try {
        await this.importFile(join(directory, entry.name), entry.name.slice(0, -3), result);
      } catch {
        result.skipped++;
      }
    }

    // 30 秒读一次：只在有新用量或有库打不开时记一行，免得日志里每天几千行「inserted=0」
    if (result.inserted > 0 || result.skipped > 0) {
      try {
        this.options.log?.(`Antigravity: inserted=${result.inserted} opened=${result.opened} skipped=${result.skipped}`);
      } catch {
        // Logging failures must not interrupt polling.
      }
    }
    return result;
  }

  private async importFile(path: string, sessionId: string, result: AntigravityPollResult): Promise<void> {
    // Sample before reading so a commit racing the read leaves a changed fingerprint for the next poll.
    const [main, wal, shm] = await Promise.all([fileStamp(path), fileStamp(`${path}-wal`), fileStamp(`${path}-shm`)]);
    const state = JSON.stringify({ db: main, wal, shm });
    const { store } = this.options;
    const cursor = store.getCursor(path);
    if (cursor?.state === state) return;

    const db = new DatabaseSync(path, { readOnly: true });
    result.opened++;
    let batch: ConversationBatch;
    let names: ModelNameCache;
    const named: [number, string][] = [];
    try {
      db.exec('PRAGMA busy_timeout = 50; PRAGMA query_only = ON; BEGIN');
      const before = this.modelNames.get(path);
      names = readModelNames(db, before);
      // 这次新配上的编号（启动后第一次读时是全部）：之前按占位名记的用量要改成真名
      for (const [id, name] of names.names) if (before?.names.get(id) !== name) named.push([id, name]);
      // 还没有游标时从 -1 起：第 0 行也可能是还在生成的行
      batch = readConversation(db, sessionId, cursor?.offset ?? -1, names.names);
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    result.inserted += store.transaction(() => {
      for (const [id, name] of named) store.renameSessionModel('antigravity', sessionId, `gemini-model-${id}`, name);
      const inserted = store.upsertEvents(batch.events);
      if (batch.session) store.upsertSession(batch.session);
      const previousTs = cursor?.lastEventTs ?? null;
      store.setCursor({
        path,
        tool: 'antigravity',
        headHash: createHash('sha256').update(state).digest('hex'),
        offset: batch.offset,
        size: main.size,
        mtimeMs: main.mtimeMs,
        state,
        lastEventTs: batch.session ? Math.max(batch.session.lastTs, previousTs ?? -Infinity) : previousTs,
      });
      return inserted;
    });
    this.modelNames.set(path, names);
  }
}
