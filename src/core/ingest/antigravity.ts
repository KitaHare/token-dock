import { createHash } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UsageStore } from '../storage/usage-store';
import type { UsageEvent } from '../types';
import { readWireFields } from './protobuf-wire';
import { canonicalModel } from '../../shared/models';

export const SEEN_MAX_AGE_MS = 10 * 60_000;
export const WAKE_GAP_MS = 2 * 60_000;
/** 超过这么久没变化且未标为运行中的对话库转入冷分层，减少闲置期每 5 秒对几百个旧库的 stat 开销。 */
export const ANTIGRAVITY_HOT_WINDOW_MS = 30 * 60_000;
/** 冷对话库抽查间隔（与 IngestEngine 保持一致，45 秒内兜底拾起无摘要变化的旧会话续写）。 */
export const ANTIGRAVITY_COLD_CHECK_MS = 45_000;
export const IN_PROGRESS_STATUS: ReadonlySet<number> = new Set([1, 2, 8]);

export interface AntigravityIngestOptions {
  store: UsageStore;
  /**
   * 应用的对话库在 ~/.gemini/antigravity/conversations，编辑器经 ACP 调用时在 ~/.gemini/antigravity-acp/conversations，
   * Antigravity CLI 的对话库在 ~/.gemini/antigravity-cli/conversations。
   * 给多个时都读，不存在的跳过。
   */
  dir: string | readonly string[];
  now?: () => number;
  log?: (line: string) => void;
  conversationIdle?: (sessionId: string) => boolean | undefined;
}

export interface AntigravityPollResult {
  /** Newly inserted usage records. Merged records do not count. */
  inserted: number;
  /** Source databases opened for reading during this poll. */
  opened: number;
  /** Source databases skipped on open, read, or write errors. */
  skipped: number;
  /** At least one session advanced to the current time, or usage was inserted. */
  activityChanged: boolean;
}

interface ConversationBatch {
  events: UsageEvent[];
  offset: number;
  firstTs: number | null;
  lastStepTs: number | undefined;
  maxIdx: bigint | undefined;
  inProgress: boolean;
  latest: UsageEvent | undefined;
}

interface SeenOutput { sessionId: string; ts: number; seenAt: number; output: number }

const modelNamePattern = /^[a-zA-Z0-9._:/-]{1,80}$/;
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

interface FileStamp { size: number; mtimeMs: number }

async function fileStamp(path: string): Promise<FileStamp | null> {
  try {
    const { size, mtimeMs } = await fs.stat(path);
    return { size, mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

/** @internal Sample before opening so any racing commit can be detected on the next read. */
export async function antigravityFingerprint(path: string) {
  const [db, wal] = await Promise.all([fileStamp(path), fileStamp(`${path}-wal`)]);
  return db ? { db, wal } : null;
}

/**
 * 每个库的「模型编号 → 名字」表。只读上次之后新增的 gen_metadata 行（大的对话库几十 MB，不每次全读；主控审派活单 05 时加）。
 * byStep：用量里没有模型编号的库（Zed 等编辑器经 ACP 调 Antigravity 时，所有模型都走同一个 BYOM 编号）按步骤序号记名字：
 * gen_metadata 里 last_step_index 为 L 的那条对应序号 L + 1 的用量行（本机实测桌面版 1886/1886、ACP 版 3315/3317 条的 token 数逐一对得上）。
 */
interface ModelNameCache { lastIdx: number; names: Map<number, string>; byStep: Map<number, string> }
interface CommittedConversation { fingerprint: string; maxIdx?: bigint; modelNames?: ModelNameCache }
interface ConversationState {
  observedFingerprint: string;
  committed?: CommittedConversation;
  /** 逻辑时间（now）：超过此时刻且已提交、未标记运行中的对话库转为冷文件，改为按冷检查间隔抽查。 */
  hotUntil: number;
}

function readCursorState(state: string | null | undefined): CommittedConversation | undefined {
  if (!state) return;
  try {
    const saved = JSON.parse(state) as { db?: FileStamp; wal?: FileStamp | null; maxIdx?: unknown } | null;
    // 带 shm 的旧游标重新读库，补建最大步序号的基线。
    if (!saved?.db || saved.wal === undefined || Object.hasOwn(saved, 'shm')) return;
    const { db, wal, maxIdx } = saved;
    if (maxIdx != null && (typeof maxIdx !== 'string' || !/^-?\d+$/.test(maxIdx))) return;
    return {
      fingerprint: JSON.stringify({
        db: { size: db.size, mtimeMs: db.mtimeMs },
        wal: wal === null ? null : { size: wal.size, mtimeMs: wal.mtimeMs },
      }),
      maxIdx: maxIdx == null ? undefined : BigInt(maxIdx),
    };
  } catch {
    return undefined;
  }
}

function readModelNames(db: DatabaseSync, cache: ModelNameCache | undefined): ModelNameCache {
  const maxRow = db.prepare('SELECT MAX(idx) AS m FROM gen_metadata').get() as { m: number | bigint | null } | undefined;
  const maxIdx = maxRow?.m === null || maxRow?.m === undefined ? -1 : Number(maxRow.m);
  // 库被删了又建（行号变小）就从头建表
  const base = cache && maxIdx >= cache.lastIdx ? cache : { lastIdx: -1, names: new Map<number, string>(), byStep: new Map<number, string>() };
  const names = new Map(base.names);
  const byStep = new Map(base.byStep);
  let lastIdx = base.lastIdx;
  for (const { idx, data } of db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').iterate(base.lastIdx)) {
    const rowIdx = Number(idx);
    if (Number.isFinite(rowIdx)) lastIdx = Math.max(lastIdx, rowIdx);
    if (!(data instanceof Uint8Array)) continue;
    try {
      const generation = readWireFields(data, { bytes: [1] }).bytes.get(1);
      if (!generation) continue;
      const { bytes, repeatedBytes } = readWireFields(generation, { bytes: [4, 19], repeatedBytes: [20] });
      const usage = bytes.get(4);
      const modelName = bytes.get(19);
      if (!usage || !modelName || modelName.length > 80) continue;
      const name = canonicalModel(utf8.decode(modelName));
      if (!modelNamePattern.test(name)) continue;
      const id = readWireFields(usage, { varints: [1] }).varints.get(1);
      if (id !== undefined) {
        names.set(id, name);
        continue;
      }
      const step = lastStepIndex(repeatedBytes.get(20));
      if (step !== undefined) byStep.set(step + 1, name);
    } catch {
      // A malformed model row has no mapping. Other rows may still supply one.
    }
  }
  return { lastIdx, names, byStep };
}

/** gen_metadata 第 20 号字段是一串「键 = 值」（都是字符串），取 last_step_index。 */
function lastStepIndex(entries: readonly Uint8Array[] | undefined): number | undefined {
  for (const entry of entries ?? []) {
    const { bytes } = readWireFields(entry, { bytes: [1, 2] });
    const key = bytes.get(1);
    const value = bytes.get(2);
    if (!key || !value || utf8.decode(key) !== 'last_step_index') continue;
    const text = utf8.decode(value);
    if (!/^\d{1,15}$/.test(text)) return undefined;
    return Number(text);
  }
  return undefined;
}

const minStepTs = Date.UTC(2000, 0, 1);
const maxFutureStepMs = 86_400_000;

function validTimestamp(ts: number | null | undefined, maxTs: number): number | undefined {
  return ts != null && Number.isSafeInteger(ts) && ts >= minStepTs && ts <= maxTs ? ts : undefined;
}

function timestampMs(timestamp: Uint8Array | undefined, maxTs: number): number | undefined {
  if (!timestamp) return;
  const seconds = readWireFields(timestamp, { varints: [1] }).varints.get(1);
  if (seconds === undefined) return;
  return validTimestamp(seconds * 1000, maxTs);
}

function stepTime(metadata: unknown, maxTs: number): number | undefined {
  if (!(metadata instanceof Uint8Array)) return;
  try {
    return timestampMs(readWireFields(metadata, { bytes: [1] }).bytes.get(1), maxTs);
  } catch {
    return undefined;
  }
}

/** 有用量时返回记录，待补时返回时间戳，解码失败或没有有效时间时返回 undefined。 */
function readStep(
  metadata: Uint8Array,
  sessionId: string,
  idx: number,
  modelNames: Pick<ModelNameCache, 'names' | 'byStep'>,
  now: number,
): UsageEvent | number | undefined {
  try {
    const { bytes } = readWireFields(metadata, { bytes: [1, 9] });
    const ts = timestampMs(bytes.get(1), now + maxFutureStepMs);
    if (ts === undefined) return;

    const usage = bytes.get(9);
    if (!usage) return ts;
    const tokens = readWireFields(usage, { varints: [1, 2, 3, 5, 9] }).varints;
    const uncachedInput = tokens.get(2);
    if (uncachedInput === undefined) return ts;

    const modelId = tokens.get(1);
    let model = modelId === undefined ? modelNames.byStep.get(idx) : modelNames.names.get(modelId);
    if (model === undefined) {
      // 按步骤序号记名字的库，名字在同一次生成的 gen_metadata 里；那一行可能还没写完，最近的先等一等再读
      if (modelId === undefined && modelNames.byStep.size > 0 && now - ts < PENDING_WAIT_MS) return ts;
      model = `gemini-model-${modelId ?? 0}`;
    }
    return {
      tool: 'antigravity',
      key: `antigravity:${sessionId}:${idx}`,
      sessionId,
      ts,
      model,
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

/**
 * 「还在进行中」看最后这么多步：并行调用工具时，序号最大的那一步可能先结束、前面的还在跑；
 * 开始于 30 分钟以前、还标着进行中的不算：生成被强行中断时状态可能留在进行中（Gemini 复核 1.1.2、1.2.1，主控上机核实后补）。
 */
export const IN_PROGRESS_LOOKBACK = 10;
export const IN_PROGRESS_MAX_AGE_MS = 30 * 60_000;

function readRecentSteps(db: DatabaseSync) {
  const select = (columns: string) => {
    const query = db.prepare(`SELECT ${columns} FROM steps ORDER BY idx DESC LIMIT ${IN_PROGRESS_LOOKBACK}`);
    query.setReadBigInts(true);
    return query.all();
  };
  try {
    return { recent: select('idx, step_type, status, metadata'), hasStepType: true };
  } catch {
    try {
      return { recent: select('idx, step_type, metadata'), hasStepType: true };
    } catch {
      return { recent: select('idx, metadata'), hasStepType: false };
    }
  }
}

function readConversation(
  db: DatabaseSync, sessionId: string, offset: number, modelNames: Pick<ModelNameCache, 'names' | 'byStep'>, now: number,
): ConversationBatch {
  const { recent, hasStepType } = readRecentSteps(db);
  const lastStep = recent[0];
  const maxTs = now + maxFutureStepMs;
  const inProgress = recent.some(({ status, metadata }) => typeof status === 'bigint' && IN_PROGRESS_STATUS.has(Number(status))
    && (stepTime(metadata, maxTs) ?? -Infinity) >= now - IN_PROGRESS_MAX_AGE_MS);
  const firstStep = db.prepare('SELECT metadata FROM steps ORDER BY idx ASC LIMIT 1').get();
  // 缺少 step_type 时无法识别用量行，仍可更新会话的步骤序号和时间。
  const steps = hasStepType ? db.prepare('SELECT idx, metadata FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx DESC') : undefined;
  steps?.setReadBigInts(true);
  const events: UsageEvent[] = [];
  let firstTs = stepTime(firstStep?.metadata, maxTs) ?? Infinity;
  let latest: UsageEvent | undefined;
  let nextOffset = offset;
  // 倒序读取时，latest 是当前行之后时间最新的用量。每条仍需等待的行都把游标往前留一行。
  for (const { idx, metadata } of steps?.iterate(offset - 3) ?? []) {
    const index = typeof idx === 'bigint' ? Number(idx) : NaN;
    if (!Number.isSafeInteger(index) || !(metadata instanceof Uint8Array)) continue;
    const step = readStep(metadata, sessionId, index, modelNames, now);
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

  return {
    events: events.reverse(), offset: nextOffset, latest,
    firstTs: Number.isFinite(firstTs) ? firstTs : null,
    lastStepTs: stepTime(lastStep?.metadata, maxTs),
    maxIdx: typeof lastStep?.idx === 'bigint' ? lastStep.idx : undefined,
    inProgress,
  };
}

type CatchUp = 'startup' | 'wake';

export class AntigravityIngest {
  private lastPoll?: Promise<AntigravityPollResult>;
  private lastPollAt?: number;
  private firstAttemptAt?: number;
  private lastAttemptAt?: number;
  private wakeCatchUpPending = false;
  private coldCheckDueAt = -Infinity;
  private readonly conversations = new Map<string, ConversationState>();
  private readonly pendingCatchUp = new Map<string, CatchUp>();
  private seenOutput: SeenOutput[] = [];

  constructor(private readonly options: AntigravityIngestOptions) {}

  /** Serialize timer and manual polls so each sees the cursor committed by the previous poll. */
  poll(options?: { force?: boolean }): Promise<AntigravityPollResult> {
    const attemptAt = this.options.now?.() ?? Date.now();
    const wokeSinceAttempt = this.lastAttemptAt !== undefined && attemptAt - this.lastAttemptAt > WAKE_GAP_MS;
    this.firstAttemptAt ??= attemptAt;
    this.lastAttemptAt = attemptAt;
    const force = options?.force === true;
    const scan = () => this.scan(wokeSinceAttempt, force);
    this.lastPoll = this.lastPoll ? this.lastPoll.then(scan) : scan();
    return this.lastPoll;
  }

  recentOutput(now: number, windowMs = 60_000): number {
    let total = 0;
    for (const output of this.recentOutputBySession(now, windowMs).values()) total += output;
    return total;
  }

  /** 和 recentOutput 一样算，按对话分开（小条「会话」悬停卡上每个会话的速率）。 */
  recentOutputBySession(now: number, windowMs = 60_000): Map<string, number> {
    const since = now - windowMs;
    const bySession = new Map<string, number>();
    for (const { sessionId, ts, seenAt, output } of this.seenOutput) {
      if (seenAt > now || seenAt <= since) continue;
      const duration = seenAt - ts;
      const overlap = seenAt - Math.max(since, ts);
      bySession.set(sessionId, (bySession.get(sessionId) ?? 0) + (duration <= 0 ? output : output * overlap / duration));
    }
    return bySession;
  }

  private async scan(wokeSinceAttempt: boolean, force: boolean): Promise<AntigravityPollResult> {
    const result: AntigravityPollResult = { inserted: 0, opened: 0, skipped: 0, activityChanged: false };
    const now = this.options.now?.() ?? Date.now();
    this.wakeCatchUpPending ||= wokeSinceAttempt;
    let catchUp: CatchUp | undefined;
    if (this.wakeCatchUpPending) catchUp = 'wake';
    else if (this.lastPollAt === undefined) catchUp = 'startup';
    else if (now - this.lastPollAt > WAKE_GAP_MS) catchUp = 'wake';
    this.seenOutput = this.seenOutput.filter(({ seenAt }) => seenAt >= now - WAKE_GAP_MS);
    const files: { path: string; sessionId: string }[] = [];
    let listed = false;
    for (const dir of typeof this.options.dir === 'string' ? [this.options.dir] : this.options.dir) {
      let entries: Dirent[];
      const directory = resolve(dir);
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      listed = true;
      for (const { name } of entries.filter((entry) => entry.isFile() && entry.name.endsWith('.db'))) {
        files.push({ path: join(directory, name), sessionId: name.slice(0, -3) });
      }
    }
    // 至少列出一个目录才推进 lastPollAt。
    if (!listed) return result;
    this.lastPollAt = now;
    if (catchUp) {
      this.pendingCatchUp.clear();
      for (const { path } of files) this.pendingCatchUp.set(path, catchUp);
      this.wakeCatchUpPending = false;
    }

    const present = new Set(files.map((file) => file.path));
    for (const path of this.conversations.keys()) if (!present.has(path)) this.conversations.delete(path);

    const checkCold = force || Boolean(catchUp) || now >= this.coldCheckDueAt;
    if (checkCold) this.coldCheckDueAt = now + ANTIGRAVITY_COLD_CHECK_MS;

    for (const { path, sessionId } of files) {
      const remembered = this.conversations.get(path);
      const pendingCatchUp = this.pendingCatchUp.get(path);
      if (
        !checkCold
        && !pendingCatchUp
        && remembered?.committed !== undefined
        && remembered.observedFingerprint === remembered.committed.fingerprint
        && remembered.hotUntil <= now
        && this.options.conversationIdle?.(sessionId) !== false
      ) {
        continue;
      }
      try {
        const completed = await this.importFile(path, sessionId, now, pendingCatchUp, result);
        if (completed) this.pendingCatchUp.delete(path);
      } catch {
        result.skipped++;
      }
    }

    // 只在有新用量或有库打不开时记一行，免得日志里每天几千行「inserted=0」。
    if (result.inserted > 0 || result.skipped > 0) {
      try {
        this.options.log?.(`Antigravity: inserted=${result.inserted} opened=${result.opened} skipped=${result.skipped}`);
      } catch {
        // Logging failures must not interrupt polling.
      }
    }
    return result;
  }

  private async importFile(
    path: string, sessionId: string, now: number, catchUp: CatchUp | undefined, result: AntigravityPollResult,
  ): Promise<boolean> {
    const fingerprint = await antigravityFingerprint(path);
    if (!fingerprint) return false;
    const fingerprintJson = JSON.stringify(fingerprint);
    const fileMtime = Math.max(fingerprint.db.mtimeMs, fingerprint.wal?.mtimeMs ?? 0);
    const nextHotUntil = fileMtime >= now - ANTIGRAVITY_HOT_WINDOW_MS
      ? (fileMtime > now ? now : fileMtime) + ANTIGRAVITY_HOT_WINDOW_MS
      : 0;
    const remembered = this.conversations.get(path);
    if (remembered?.observedFingerprint === fingerprintJson && remembered.committed?.fingerprint === fingerprintJson) {
      remembered.hotUntil = Math.max(remembered.hotUntil, nextHotUntil);
      return true;
    }
    const { store, conversationIdle } = this.options;
    const cursor = store.getCursor(path);
    const previous = remembered?.committed ?? readCursorState(cursor?.state);
    const previouslyObserved = remembered?.observedFingerprint ?? previous?.fingerprint;
    const changed = previouslyObserved !== undefined && previouslyObserved !== fingerprintJson;
    // 指纹观测独立于导入事务，重试同一个指纹时仍可读库，但不会重复计为变化。
    const lastTs = cursor?.lastEventTs ?? -Infinity;
    const initialHotUntil = Math.max(
      nextHotUntil,
      lastTs >= now - ANTIGRAVITY_HOT_WINDOW_MS ? lastTs + ANTIGRAVITY_HOT_WINDOW_MS : 0,
    );
    const conversation: ConversationState = {
      observedFingerprint: fingerprintJson,
      committed: previous,
      hotUntil: remembered?.hotUntil ?? initialHotUntil,
    };
    this.conversations.set(path, conversation);
    if (previous?.fingerprint === fingerprintJson) return true;
    // 空文件（刚建还没建表，或编辑器留下的空库）没有可读的，不算出错，也不每次重开；写进东西后指纹会变，再读
    if (fingerprint.db.size === 0 && !fingerprint.wal?.size) {
      conversation.committed = { fingerprint: fingerprintJson };
      conversation.hotUntil = now + ANTIGRAVITY_HOT_WINDOW_MS;
      return true;
    }

    const db = new DatabaseSync(path, { readOnly: true });
    result.opened++;
    let batch: ConversationBatch;
    let names: ModelNameCache;
    const named: [number, string][] = [];
    try {
      db.exec('PRAGMA busy_timeout = 50; PRAGMA query_only = ON; BEGIN');
      const before = previous?.modelNames;
      names = readModelNames(db, before);
      // 这次新配上的编号（启动后第一次读时是全部）：之前按占位名记的用量要改成真名
      for (const [id, name] of names.names) if (before?.names.get(id) !== name) named.push([id, name]);
      // 还没有游标时从 -1 起：第 0 行也可能是还在生成的行
      batch = readConversation(db, sessionId, cursor?.offset ?? -1, names, now);
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    // 只有启动追平时，第一步发生在启动秒及之后的库才按实时处理。
    const live = catchUp === undefined || (catchUp === 'startup' && this.firstAttemptAt !== undefined
      && batch.firstTs !== null && batch.firstTs >= Math.floor(this.firstAttemptAt / 1000) * 1000);
    const seen: SeenOutput[] = [];
    const maxTs = now + maxFutureStepMs;
    const cursorLastTs = validTimestamp(cursor?.lastEventTs, maxTs);
    const lastEventTs = Math.max(batch.latest?.ts ?? -Infinity, cursorLastTs ?? -Infinity);
    const { inserted, movedToNow } = store.transaction(() => {
      for (const [id, name] of named) store.renameSessionModel('antigravity', sessionId, `gemini-model-${id}`, name);
      const inserted = store.upsertEvents(batch.events, live ? ({ ts, output }) => {
        if (ts >= now - SEEN_MAX_AGE_MS && ts <= now + 60_000) seen.push({ sessionId, ts, seenAt: now, output });
      } : undefined);

      let movedToNow = false;
      if (batch.maxIdx !== undefined) {
        const previousLastTs = validTimestamp(store.sessionLastTs('antigravity', sessionId), maxTs) ?? null;
        // 旧游标没有最大步序号，第一次读到变化时先补基线。全新的库从第一步起算。
        const newStep = previous?.maxIdx !== undefined ? batch.maxIdx > previous.maxIdx : !cursor;
        const active = live && (newStep || inserted > 0
          || (batch.inProgress && changed && conversationIdle?.(sessionId) !== true));
        const recordedTs = Math.max(batch.lastStepTs ?? -Infinity, lastEventTs);
        const lastTs = Math.max(previousLastTs ?? -Infinity, live ? (active ? now : -Infinity) : recordedTs);
        // 比用量时间而不是活动时间：尾部重读里较旧的回复不能替换最新模型和上下文。
        const latest = batch.latest?.ts === lastEventTs ? batch.latest : undefined;
        store.upsertSession({
          tool: 'antigravity', sessionId, parentSessionId: null, title: null, firstTs: batch.firstTs,
          lastTs: Number.isFinite(lastTs) ? lastTs : null,
          lastModel: latest?.model ?? null,
          contextTokens: latest ? latest.uncachedInput + latest.cacheRead : null,
          contextLimit: null,
        });
        movedToNow = active && (previousLastTs === null || now > previousLastTs);
      }
      store.setCursor({
        path,
        tool: 'antigravity',
        headHash: createHash('sha256').update(fingerprintJson).digest('hex'),
        offset: batch.offset,
        size: fingerprint.db.size,
        mtimeMs: fingerprint.db.mtimeMs,
        // 空表记 -1（已知没有步骤），和旧游标的「不知道」分开：之后的第一步一定算新的一步（Gemini 复核 2.1）
        state: JSON.stringify({ ...fingerprint, maxIdx: (batch.maxIdx ?? -1n).toString() }),
        lastEventTs: Number.isFinite(lastEventTs) ? lastEventTs : null,
      });
      return { inserted, movedToNow };
    });
    for (const entry of seen) this.seenOutput.push(entry);
    conversation.committed = { fingerprint: fingerprintJson, maxIdx: batch.maxIdx ?? -1n, modelNames: names };
    conversation.hotUntil = now + ANTIGRAVITY_HOT_WINDOW_MS;
    result.inserted += inserted;
    result.activityChanged ||= movedToNow || inserted > 0;
    return true;
  }
}
