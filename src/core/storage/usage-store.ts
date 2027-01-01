import { DatabaseSync } from 'node:sqlite';
import { MIN_EVENT_TS } from '../event-time';
import { sanitizeStoredTitle, sanitizeTitle } from '../ingest/title';
import { TOOLS, type Tool } from '../types';
import type { BalanceReading, PriceOverride, PriceRule, PriceTier, PriceRates, QuotaProvider, QuotaReading, QuotaStore, ResetCreditsReading, SessionInfo, TokenCounts, UsageEvent } from '../types';
import { MODEL_ALIASES } from '../../shared/models';
import { offPeakSql } from '../pricing/off-peak';

export interface FileCursor {
  path: string;
  tool: Tool;
  headHash: string;
  offset: number;
  size: number;
  mtimeMs: number;
  state: string | null;
  lastEventTs: number | null;
}

export interface TokenSums {
  uncachedInput: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
  reasoning: number;
  total: number;
  events: number;
}

type UsageModel = { tool: Tool; model: string };

/** 要按长上下文或高峰低谷分档计价的模型。 */
export type PriceSplit = UsageModel & PriceRule;

interface UsageScope {
  from: number;
  to: number;
  geminiIncluded: boolean;
  fullHistory?: boolean;
}

interface UsageBucket extends UsageModel, TokenCounts {
  bucket: number;
  tier: PriceTier;
  events: number;
}

export interface UsageChannelRow extends UsageModel, TokenCounts {
  channel: string;
  tier: PriceTier;
  events: number;
}

export interface UsageNullChannelRow extends UsageModel, TokenCounts {
  tier: PriceTier;
  events: number;
}

const inputTokens = '(uncachedInput + cacheWrite5m + cacheWrite1h + cacheRead)';

type SqlParams = Record<string, number | bigint | string>;

/** 档位编码 = 低谷 × 2 + 长上下文。id 用来区分参数名。 */
function tierSql({ threshold, offPeak }: PriceRule, id: string, params: SqlParams): string {
  let code = offPeak ? `2 * ${offPeakSql('ts')}` : '0';
  if (threshold !== null) {
    params[`threshold${id}`] = threshold;
    code += ` + (${inputTokens} > :threshold${id})`;
  }
  return code;
}

/** 同一句 SQL 里有多个模型时，按模型各用各的分档。 */
function tierSqlOf(splits: readonly PriceSplit[], params: SqlParams): string {
  if (splits.length === 0) return '0';
  const whens = splits.map((split, i) => {
    params[`splitTool${i}`] = split.tool;
    params[`splitModel${i}`] = split.model;
    return `WHEN tool = :splitTool${i} AND model = :splitModel${i} THEN (${tierSql(split, String(i), params)})`;
  });
  return `CASE ${whens.join(' ')} ELSE 0 END`;
}

const FLAT_TIER: PriceTier = { longContext: false, offPeak: false };

function withTier<T extends { tierCode: number }>(row: T): Omit<T, 'tierCode'> & { tier: PriceTier } {
  const { tierCode, ...rest } = row;
  return { ...rest, tier: { longContext: (tierCode & 1) !== 0, offPeak: (tierCode & 2) !== 0 } };
}

function usageRange(geminiIncluded: boolean, fullHistory = false): string {
  // 扫全部历史时按 (工具, 模型, 时间) 的覆盖索引读：分组前的排序快三成（30 万行压测，审查第 1 轮后加）
  const scan = fullHistory ? ' INDEXED BY usage_events_model_ts' : '';
  const filter = geminiIncluded ? '' : " AND tool != 'antigravity'";
  return `FROM usage_events${scan} WHERE ts >= :from AND ts < :to${filter}`;
}

const tokenColumns = ['uncachedInput', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'output', 'reasoning'] as const;
const billableTokenSums = tokenColumns.filter((column) => column !== 'reasoning')
  .map((column) => `SUM(${column}) AS ${column}`).join(', ');
const eventColumns = ['key', 'sessionId', 'ts', 'model', ...tokenColumns].join(', ');
/** 以 prefix（冒号结尾）开头的键的上下界，能用上主键索引；分号紧跟在冒号后面。 */
const keyRange = (prefix: string): [string, string] => [prefix, `${prefix.slice(0, -1)};`];
const tokenDefinitions = tokenColumns.map((column) => `${column} INTEGER NOT NULL`).join(', ');
const maxTokens = tokenColumns.map((column) => `${column} = MAX(${column}, ?)`).join(', ');

const schema = `
  CREATE TABLE usage_events (
    tool TEXT NOT NULL, key TEXT NOT NULL, sessionId TEXT NOT NULL, ts INTEGER NOT NULL,
    model TEXT NOT NULL, ${tokenDefinitions}, channel TEXT, PRIMARY KEY (tool, key)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX usage_events_ts ON usage_events(ts);

  CREATE TABLE sessions (
    tool TEXT NOT NULL, sessionId TEXT NOT NULL, parentSessionId TEXT, title TEXT,
    firstTs INTEGER, lastTs INTEGER, lastModel TEXT, contextTokens INTEGER, contextLimit INTEGER,
    PRIMARY KEY (tool, sessionId)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX sessions_last_ts ON sessions(lastTs);

  CREATE TABLE file_cursors (
    path TEXT PRIMARY KEY, tool TEXT NOT NULL, headHash TEXT NOT NULL, offset INTEGER NOT NULL,
    size INTEGER NOT NULL, mtimeMs REAL NOT NULL, state TEXT, lastEventTs INTEGER
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE quota_snapshots (
    id INTEGER PRIMARY KEY, provider TEXT NOT NULL, fiveHourUsed REAL, fiveHourReset INTEGER,
    weekUsed REAL, weekReset INTEGER, plan TEXT, seenAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX quota_latest ON quota_snapshots(provider, seenAt DESC, id DESC);

  CREATE TABLE balances (
    id INTEGER PRIMARY KEY, amount REAL NOT NULL, currency TEXT NOT NULL,
    granted REAL, toppedUp REAL, seenAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX balance_latest ON balances(seenAt DESC, id DESC);

  CREATE TABLE codex_sources (
    source TEXT PRIMARY KEY, sessionId TEXT NOT NULL,
    hasRecords INTEGER NOT NULL, lastEventTs INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX codex_sources_session ON codex_sources(sessionId, lastEventTs);

  CREATE TABLE codex_fallback_events (
    source TEXT NOT NULL, key TEXT NOT NULL, sessionId TEXT NOT NULL, ts INTEGER NOT NULL,
    model TEXT NOT NULL, ${tokenDefinitions}, PRIMARY KEY (source, key)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX codex_fallback_key ON codex_fallback_events(key);
`;

type SessionWrite = Omit<SessionInfo, 'firstTs' | 'lastTs'> & {
  firstTs: number | null;
  lastTs: number | null;
};

interface QuotaRow {
  id: number;
  provider: QuotaProvider;
  fiveHourUsed: number | null;
  fiveHourReset: number | null;
  weekUsed: number | null;
  weekReset: number | null;
  plan: string | null;
  seenAt: number;
  /** 第 3 版起：两个窗口各自的读数时间（旧行为 null，按整行的 seenAt）。 */
  fiveHourSeenAt: number | null;
  weekSeenAt: number | null;
}

type BalanceRow = Omit<BalanceReading, 'provider'> & { id: number };
type CodexSource = { hasRecords: number; lastEventTs: number };

const sessionMerge = ['title', 'lastModel', 'contextTokens', 'contextLimit'].map((column) => `
  ${column} = CASE WHEN sessions.lastTs IS NULL OR excluded.lastTs >= sessions.lastTs
    THEN COALESCE(excluded.${column}, sessions.${column})
    ELSE COALESCE(sessions.${column}, excluded.${column}) END`).join(', ');

/**
 * 第 2 版（审查第 1 轮跟进，派活单 03）：
 * - Codex 老格式（token_count）的去重键从「根会话 + 累计数」改成「文件自己的线程 + 累计数」。旧键的记录删掉，
 *   清空 Codex 文件的读取进度，下次导入时重新读（有 token_usage_record 的按 response_id 去重，不会重复）。
 * - 已存的标题按新规则（任何字母表的邮箱）重新去隐私。
 * 只在这一次升级里做；新建的库直接走到第 2 版，删除对空表没有影响。
 */
/**
 * 第 4 版（第二期，plan/04-dashboard/PLAN.md 2.2；plan/05-reset-count/PLAN.md 2.2）：
 * - 两条索引：按工具 + 时间、按工具 + 会话 + 时间（趋势按工具筛、运行中会话求和用）。
 * - price_overrides：用户手填的单价（美元 / token）。
 * - reset_credits：重置卡读数，数字变了才写一行。
 * - Claude 子代理以后单独记一行会话（派活单 06）。旧库里子代理的数据混在父会话那一行，
 *   所以清掉 Claude 的会话行和读取进度，下次启动时全部重读：用量记录按去重键合并，不会重复。
 */
/** 扫全部历史用的覆盖索引（概览、全部柱状；30 万行时分组快三成）。 */
const modelTsIndex = 'CREATE INDEX IF NOT EXISTS usage_events_model_ts ON usage_events(tool, model, ts, uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output);';
/** 外接通道专用部分覆盖索引（仅索引 channel 非空的行，不影响主路径性能与旧版 v4 兼容）。 */
const channelTsIndex = 'CREATE INDEX IF NOT EXISTS usage_events_channel_ts ON usage_events(channel, tool, model, ts, uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output) WHERE channel IS NOT NULL;';

const schemaV4 = `
  CREATE INDEX IF NOT EXISTS usage_events_tool_ts ON usage_events(tool, ts);
  CREATE INDEX IF NOT EXISTS usage_events_session ON usage_events(tool, sessionId, ts);
  CREATE TABLE IF NOT EXISTS price_overrides (
    model TEXT PRIMARY KEY, input REAL NOT NULL, output REAL NOT NULL,
    cacheRead REAL, cacheWrite REAL, cacheWrite1h REAL, updatedAt INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS reset_credits (
    id INTEGER PRIMARY KEY, provider TEXT NOT NULL, count INTEGER NOT NULL,
    expiresAt TEXT NOT NULL, seenAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reset_credits_latest ON reset_credits(provider, seenAt DESC, id DESC);
`;

function migrateToV4(db: DatabaseSync): void {
  db.exec(schemaV4);
  db.exec(`
    DELETE FROM sessions WHERE tool = 'claude';
    DELETE FROM file_cursors WHERE tool = 'claude';
    PRAGMA user_version = 4;
  `);
}

function migrateToV2(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM usage_events WHERE tool = 'codex' AND key LIKE 'codex:%:%';
    DELETE FROM codex_fallback_events;
    DELETE FROM codex_sources;
    DELETE FROM file_cursors WHERE tool = 'codex';
  `);
  const update = db.prepare("UPDATE sessions SET title = ? WHERE tool = 'claude' AND sessionId = ?");
  for (const row of db.prepare("SELECT sessionId, title FROM sessions WHERE tool = 'claude' AND title IS NOT NULL").all()) {
    const { sessionId, title } = row as { sessionId: string; title: string };
    const clean = sanitizeTitle(title);
    if (clean !== title) update.run(clean, sessionId);
  }
  db.exec('PRAGMA user_version = 2;');
}

export class UsageStore implements QuotaStore {
  private readonly statements;
  private transactionDepth = 0;
  /** 已经过去的时段算好的结果，见 cachedPast。 */
  private readonly past = new Map<string, { to: number; value: unknown }>();
  /** 各工具运行中会话的分模型合计；这个工具有新用量、会话归属变了就清掉。 */
  private readonly sessionTotals = new Map<Tool, Map<string, { model: string; tokens: number }[]>>();

  private constructor(private readonly db: DatabaseSync) {
    this.statements = {
      insertEvent: db.prepare(`
        INSERT INTO usage_events (tool, ${eventColumns}, channel) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tool, key) DO NOTHING
      `),
      mergeEvent: db.prepare(`
        UPDATE usage_events SET ts = MIN(ts, ?), ${maxTokens}, channel = COALESCE(usage_events.channel, ?) WHERE tool = ? AND key = ?
        RETURNING ts
      `),
      writeSession: db.prepare(`
        INSERT INTO sessions
          (tool, sessionId, parentSessionId, title, firstTs, lastTs, lastModel, contextTokens, contextLimit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tool, sessionId) DO UPDATE SET
          firstTs = MIN(COALESCE(sessions.firstTs, excluded.firstTs), COALESCE(excluded.firstTs, sessions.firstTs)),
          lastTs = MAX(COALESCE(sessions.lastTs, excluded.lastTs), COALESCE(excluded.lastTs, sessions.lastTs)),
          parentSessionId = COALESCE(excluded.parentSessionId, sessions.parentSessionId),
          ${sessionMerge}
      `),
      writeClaudeTitle: db.prepare(`
        INSERT INTO sessions (tool, sessionId, title) VALUES ('claude', ?, ?)
        ON CONFLICT (tool, sessionId) DO UPDATE SET title = excluded.title
      `),
      writeSessionParent: db.prepare(`
        INSERT INTO sessions (tool, sessionId, parentSessionId) VALUES (?, ?, ?)
        ON CONFLICT (tool, sessionId) DO UPDATE SET parentSessionId = excluded.parentSessionId
      `),
      moveChildren: db.prepare('UPDATE sessions SET parentSessionId = ? WHERE tool = ? AND parentSessionId = ? AND sessionId <> ?'),
      eventsUnder: db.prepare(`SELECT ${eventColumns} FROM usage_events WHERE tool = ? AND key >= ? AND key < ?`),
      eventsOfSession: db.prepare(`
        SELECT ${eventColumns} FROM usage_events INDEXED BY usage_events_session
        WHERE tool = ? AND sessionId = ?
      `),
      deleteEventsUnder: db.prepare('DELETE FROM usage_events WHERE tool = ? AND key >= ? AND key < ?'),
      sessionLastTs: db.prepare('SELECT lastTs FROM sessions WHERE tool = ? AND sessionId = ?'),
      sessionRootId: db.prepare('SELECT COALESCE(parentSessionId, sessionId) AS rootId FROM sessions WHERE tool = ? AND sessionId = ?'),
      getCursor: db.prepare('SELECT * FROM file_cursors WHERE path = ?'),
      setCursor: db.prepare(`
        INSERT INTO file_cursors (path, tool, headHash, offset, size, mtimeMs, state, lastEventTs)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (path) DO UPDATE SET tool = excluded.tool, headHash = excluded.headHash,
          offset = excluded.offset, size = excluded.size, mtimeMs = excluded.mtimeMs,
          state = excluded.state, lastEventTs = excluded.lastEventTs
      `),
      sumByTool: db.prepare(`
        SELECT tool, ${tokenColumns.map((column) => `SUM(${column}) AS ${column}`).join(', ')}, COUNT(*) AS events
        FROM usage_events WHERE ts >= ? AND ts < ? GROUP BY tool
      `),
      sumByKeyPrefix: db.prepare(`
        SELECT ${tokenColumns.map((column) => `COALESCE(SUM(${column}), 0) AS ${column}`).join(', ')}
        FROM usage_events WHERE tool = ? AND key LIKE ? ESCAPE '\\'
      `),
      outputBetween: db.prepare(`
        SELECT COALESCE(SUM(output), 0) AS output FROM usage_events WHERE ts >= ? AND ts < ?
      `),
      activeSessions: db.prepare('SELECT * FROM sessions WHERE lastTs >= ?'),
      latestQuota: db.prepare('SELECT * FROM quota_snapshots WHERE provider = ? ORDER BY seenAt DESC, id DESC LIMIT 1'),
      latestBalance: db.prepare('SELECT * FROM balances ORDER BY seenAt DESC, id DESC LIMIT 1'),
      codexSource: db.prepare('SELECT hasRecords, lastEventTs FROM codex_sources WHERE source = ?'),
      writeCodexSource: db.prepare(`
        INSERT INTO codex_sources (source, sessionId, hasRecords, lastEventTs) VALUES (?, ?, ?, ?)
        ON CONFLICT (source) DO UPDATE SET hasRecords = excluded.hasRecords, lastEventTs = excluded.lastEventTs
      `),
      writeFallback: db.prepare(`
        INSERT INTO codex_fallback_events (source, ${eventColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source, key) DO UPDATE SET ts = MIN(ts, excluded.ts),
          ${tokenColumns.map((column) => `${column} = MAX(${column}, excluded.${column})`).join(', ')}
      `),
    };
  }

  static open(file: string): UsageStore {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout = 250; PRAGMA journal_mode = WAL; PRAGMA cache_size = -1500; PRAGMA mmap_size = 0; BEGIN IMMEDIATE');
      let version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (version === 0) {
        db.exec(`${schema} PRAGMA user_version = 1;`);
        version = 1;
      }
      if (version === 1) {
        migrateToV2(db);
        version = 2;
      }
      if (version === 2) {
        // 第 3 版：额度表存两个窗口各自的读数时间，重启后也能逐窗比新旧（修 bug 分支审查第 1 轮第 3 条）
        const columns = new Set(db.prepare('PRAGMA table_info(quota_snapshots)').all().map((c) => (c as { name: string }).name));
        for (const column of ['fiveHourSeenAt', 'weekSeenAt']) {
          if (!columns.has(column)) db.exec(`ALTER TABLE quota_snapshots ADD COLUMN ${column} INTEGER;`);
        }
        db.exec('PRAGMA user_version = 3;');
        version = 3;
      }
      if (version === 3) {
        migrateToV4(db);
        version = 4;
      }
      if (version !== 4) throw new Error(`Unsupported usage database version: ${version}`);
      // 第 4 版发布前后加的覆盖索引：开发时建的第 4 版库没有它，查全部历史时 INDEXED BY 会报错，所以每次打开都补
      db.exec(modelTsIndex);
      const eventColumnsSet = new Set(db.prepare('PRAGMA table_info(usage_events)').all().map((c) => (c as { name: string }).name));
      if (!eventColumnsSet.has('channel')) db.exec('ALTER TABLE usage_events ADD COLUMN channel TEXT;');
      db.exec(channelTsIndex);
      db.exec('CREATE INDEX IF NOT EXISTS sessions_parent ON sessions (tool, parentSessionId)');
      // 旧库里 Codex 子代理的子代理存的是直接上级，逐层往上挪到根会话（上级绕成圈的不动）
      const liftNested = db.prepare(`
        UPDATE sessions AS child SET parentSessionId = parent.parentSessionId FROM sessions AS parent
        WHERE child.tool = 'codex' AND parent.tool = 'codex' AND parent.sessionId = child.parentSessionId
          AND parent.parentSessionId IS NOT NULL AND parent.parentSessionId NOT IN (parent.sessionId, child.sessionId)
      `);
      for (let level = 0; level < 32 && Number(liftNested.run().changes) > 0; level++);
      // Antigravity 的内部别名并到基础模型上（读入时已经换名），之前按别名存下的用量每次打开都补改一遍，旧版本也能照常打开
      const renameAlias = db.prepare("UPDATE usage_events SET model = ? WHERE tool = 'antigravity' AND model = ?");
      for (const [alias, model] of Object.entries(MODEL_ALIASES)) renameAlias.run(model, alias);
      // 固定范围从 2000-01-01 UTC 到 JS Date 的最大值，系统时钟回拨时也能保留合法时间。
      const minTs = MIN_EVENT_TS;
      const maxTs = 8_640_000_000_000_000;
      db.exec(`
        UPDATE sessions SET lastTs = NULL WHERE lastTs < ${minTs} OR lastTs > ${maxTs};
        UPDATE sessions SET firstTs = NULL WHERE firstTs < ${minTs} OR firstTs > ${maxTs};
        UPDATE file_cursors SET lastEventTs = NULL WHERE lastEventTs < ${minTs} OR lastEventTs > ${maxTs};
      `);
      // 已有的第 4 版库也可能存有旧规则没识别的标题。
      const { secure_delete: secureDelete } = db.prepare('PRAGMA secure_delete').get()!;
      db.exec('PRAGMA secure_delete = ON');
      let titlesChanged = false;
      const updateTitle = db.prepare('UPDATE sessions SET title = ? WHERE tool = ? AND sessionId = ?');
      const titles = db.prepare('SELECT tool, sessionId, title FROM sessions WHERE title IS NOT NULL').all() as
        { tool: Tool; sessionId: string; title: string }[];
      for (const { tool, sessionId, title } of titles) {
        const clean = sanitizeStoredTitle(title);
        if (clean !== title) {
          updateTitle.run(clean, tool, sessionId);
          titlesChanged = true;
        }
      }
      // 随标题更新提交清理标记，开库中断或清理遇到锁时可以重试。
      if (titlesChanged) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS title_cleanup_pending (id INTEGER PRIMARY KEY, generation TEXT NOT NULL) STRICT;
          INSERT OR REPLACE INTO title_cleanup_pending VALUES (1, hex(randomblob(16)));
        `);
      }
      const cleanupTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'title_cleanup_pending'").get();
      const cleanupGeneration = cleanupTable && db.prepare('SELECT generation FROM title_cleanup_pending WHERE id = 1').get()?.generation;
      db.exec('COMMIT');
      if (cleanupGeneration) {
        try {
          db.exec('VACUUM');
          if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0) {
            // 有其他连接在此期间重洗标题时，保留它留下的标记。
            db.prepare('DELETE FROM title_cleanup_pending WHERE id = 1 AND generation = ?').run(cleanupGeneration);
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          }
        } catch { /* VACUUM 或首次截断未完成，留待下次开库重试。 */ }
      }
      db.exec(`PRAGMA secure_delete = ${secureDelete}; PRAGMA shrink_memory`);
      return new UsageStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /** 释放 SQLite 空闲页缓存，降低大库扫描（补历史、仪表盘查询）后的常驻内存。 */
  shrinkMemory(): void {
    this.db.exec('PRAGMA shrink_memory');
  }

  transaction<T>(fn: () => T): T {
    const nested = this.transactionDepth > 0;
    const savepoint = `usage_${this.transactionDepth}`;
    this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const result = fn();
      this.db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  upsertEvents(events: UsageEvent[], onInsert?: (event: UsageEvent) => void): number {
    let inserted = 0;
    for (const event of events) {
      const counts = tokenColumns.map((column) => event[column]);
      const channel = event.channel ?? null;
      const { changes } = this.statements.insertEvent.run(
        event.tool, event.key, event.sessionId, event.ts, event.model, ...counts, channel,
      );
      if (changes === 0) {
        // 合并后的时间取较早的那个：跨过午夜才补全的回复，用量记在昨天
        const merged = this.statements.mergeEvent.get(event.ts, ...counts, channel, event.tool, event.key);
        this.usageChanged(event.tool, merged?.ts as number | undefined ?? event.ts);
      } else {
        this.usageChanged(event.tool, event.ts);
        inserted++;
        onInsert?.(event);
      }
    }
    return inserted;
  }

  /** 去重键以 prefix 开头的用量；prefix 要以冒号结尾。 */
  eventsUnder(tool: Tool, prefix: string): Omit<UsageEvent, 'tool' | 'channel'>[] {
    return this.statements.eventsUnder.all(tool, ...keyRange(prefix)) as unknown as Omit<UsageEvent, 'tool' | 'channel'>[];
  }

  eventsOfSession(tool: Tool, sessionId: string): Omit<UsageEvent, 'tool' | 'channel'>[] {
    return this.statements.eventsOfSession.all(tool, sessionId) as unknown as Omit<UsageEvent, 'tool' | 'channel'>[];
  }

  /**
   * 去重键以 prefix 开头的用量整批换成 events（不逐列取最大值）。和库里一样时什么都不做。返回加、改、删的条数。
   */
  replaceEventsUnder(tool: Tool, prefix: string, events: UsageEvent[]): number {
    const old = new Map(this.eventsUnder(tool, prefix).map((event) => [event.key, event]));
    const changed = events.filter((event) => {
      const saved = old.get(event.key);
      old.delete(event.key);
      return !saved || saved.sessionId !== event.sessionId || saved.ts !== event.ts || saved.model !== event.model
        || tokenColumns.some((column) => saved[column] !== event[column]);
    }).length + old.size;
    if (changed === 0) return 0;
    this.transaction(() => {
      this.deleteEventsUnder(tool, prefix);
      this.upsertEvents(events);
    });
    return changed;
  }

  private deleteEventsUnder(tool: Tool, prefix: string): void {
    this.statements.deleteEventsUnder.run(tool, ...keyRange(prefix));
    this.usageChanged(tool, -Infinity);
  }

  /** 清掉一个工具的用量、会话和读取进度，下次从头导入。 */
  clearTool(tool: Tool): void {
    this.transaction(() => {
      for (const table of ['usage_events', 'sessions', 'file_cursors']) this.db.prepare(`DELETE FROM ${table} WHERE tool = ?`).run(tool);
    });
    this.usageChanged(tool, -Infinity);
  }

  /**
   * 小条每 3 秒要一次本月合计，今天以前的部分几乎不变：算过一次就留着，直到又有早于 to 的用量写进来。
   * key 要包含影响结果的全部条件。
   */
  cachedPast<T>(key: string, to: number, compute: () => T): T {
    const hit = this.past.get(key);
    if (hit) return hit.value as T;
    // 跨天、换价格表后旧条件不会再用到
    if (this.past.size >= 8) this.past.clear();
    const value = compute();
    this.past.set(key, { to, value });
    return value;
  }

  /** 改了用量记录后调用；ts 是受影响的最早时间。 */
  private usageChanged(tool: Tool, ts: number): void {
    this.sessionTotals.delete(tool);
    for (const [key, { to }] of this.past) if (ts < to) this.past.delete(key);
  }

  upsertSession(session: SessionWrite): void {
    this.writeSession(session);
  }

  private writeSession(session: SessionWrite): void {
    this.statements.writeSession.run(
      session.tool, session.sessionId, session.parentSessionId, session.title, session.firstTs,
      session.lastTs, session.lastModel, session.contextTokens, session.contextLimit,
    );
    if (session.parentSessionId !== null) this.sessionTotals.delete(session.tool);
  }

  /**
   * Codex、Grok 的子代理还能再开子代理，日志里只写直接上级。上级一律存最上层的根会话，统计时只用查一层。
   * （Antigravity、DSH 在各自的导入器里已经找到根会话；Claude 只有一层。）
   */
  writeNestedSession(session: SessionWrite): void {
    const { tool, sessionId } = session;
    const parentSessionId = session.parentSessionId === null ? null : this.topSession(tool, session.parentSessionId, sessionId);
    this.writeSession({ ...session, parentSessionId });
    // 下级先入库时只知道直接上级，这时补挂到根会话
    if (parentSessionId !== null && parentSessionId !== sessionId) {
      this.statements.moveChildren.run(parentSessionId, tool, sessionId, parentSessionId);
    }
  }

  /** 顺着上级往上找到根会话；上级绕回自己（坏数据）时停在原处。 */
  private topSession(tool: Tool, parentSessionId: string, sessionId: string): string {
    let top = parentSessionId;
    for (const seen = new Set([sessionId]); !seen.has(top);) {
      seen.add(top);
      const next = this.sessionRootId(tool, top);
      if (next === sessionId) return parentSessionId;
      top = next;
    }
    return top;
  }

  /** @internal A Claude title can arrive before any timestamped usage. */
  writeClaudeTitle(sessionId: string, title: string): void {
    this.statements.writeClaudeTitle.run(sessionId, title);
  }

  /** @internal An empty or fully redacted title replaces the previous title. */
  clearClaudeTitle(sessionId: string): void {
    this.statements.writeClaudeTitle.run(sessionId, null);
  }

  writeSessionTitle(tool: Tool, sessionId: string, title: string | null): void {
    this.db.prepare(`
      INSERT INTO sessions (tool, sessionId, title) VALUES (?, ?, ?)
      ON CONFLICT (tool, sessionId) DO UPDATE SET title = excluded.title
    `).run(tool, sessionId, title);
  }

  writeSessionParent(tool: Tool, sessionId: string, parentSessionId: string | null): void {
    this.statements.writeSessionParent.run(tool, sessionId, parentSessionId);
    this.sessionTotals.delete(tool);
  }

  sessionLastTs(tool: Tool, sessionId: string): number | null {
    return (this.statements.sessionLastTs.get(tool, sessionId)?.lastTs as number | null | undefined) ?? null;
  }

  /**
   * 同一个会话里先记成占位名的用量和会话改成真名（Antigravity 的模型名比用量晚到，审查第 1 轮第 4 条）。
   * 返回改了几行用量。
   */
  renameSessionModel(tool: Tool, sessionId: string, from: string, to: string): number {
    const changed = this.db.prepare('UPDATE usage_events SET model = ? WHERE tool = ? AND sessionId = ? AND model = ?').run(to, tool, sessionId, from);
    this.usageChanged(tool, -Infinity);
    this.db.prepare('UPDATE sessions SET lastModel = ? WHERE tool = ? AND sessionId = ? AND lastModel = ?').run(to, tool, sessionId, from);
    return Number(changed.changes);
  }

  getCursor(path: string): FileCursor | null {
    return (this.statements.getCursor.get(path) as unknown as FileCursor | undefined) ?? null;
  }

  setCursor(cursor: FileCursor): void {
    this.statements.setCursor.run(
      cursor.path, cursor.tool, cursor.headHash, cursor.offset, cursor.size, cursor.mtimeMs,
      cursor.state, cursor.lastEventTs,
    );
  }

  listCursors(tool?: Tool | readonly Tool[]): FileCursor[] {
    if (tool === undefined) return this.db.prepare('SELECT * FROM file_cursors').all() as unknown as FileCursor[];
    if (typeof tool === 'string') return this.db.prepare('SELECT * FROM file_cursors WHERE tool = ?').all(tool) as unknown as FileCursor[];
    if (tool.length === 0) return [];
    const placeholders = tool.map(() => '?').join(', ');
    return this.db.prepare(`SELECT * FROM file_cursors WHERE tool IN (${placeholders})`).all(...tool) as unknown as FileCursor[];
  }

  sumByTool(from: number, to: number): Record<Tool, TokenSums> {
    const sums = {} as Record<Tool, TokenSums>;
    for (const tool of TOOLS) {
      sums[tool] = {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      };
    }
    type SumRow = Omit<TokenSums, 'total'> & { tool: Tool };
    for (const { tool, ...counts } of this.statements.sumByTool.all(from, to) as unknown as SumRow[]) {
      const { uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output } = counts;
      sums[tool] = { ...counts, total: uncachedInput + cacheWrite5m + cacheWrite1h + cacheRead + output };
    }
    return sums;
  }

  /** 某个工具里去重键以 prefix 开头的用量各项合计（Zed 按对话累计用量记增量时，用来算已经记了多少）。 */
  sumByKeyPrefix(tool: Tool, prefix: string): Omit<TokenSums, 'events'> {
    const pattern = prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const row = this.statements.sumByKeyPrefix.get(tool, pattern) as unknown as Omit<TokenSums, 'total' | 'events'>;
    const { uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output } = row;
    return { ...row, total: uncachedInput + cacheWrite5m + cacheWrite1h + cacheRead + output };
  }

  outputBetween(from: number, to: number): number {
    return this.statements.outputBetween.get(from, to)?.output as number;
  }

  sessionsActiveSince(since: number): SessionInfo[] {
    return this.statements.activeSessions.all(since) as unknown as SessionInfo[];
  }

  firstUsageTs(geminiIncluded: boolean): number | null {
    const filter = geminiIncluded ? '' : "WHERE tool != 'antigravity'";
    const row = this.db.prepare(`SELECT ts FROM usage_events ${filter} ORDER BY ts LIMIT 1`).get();
    return (row?.ts as number | undefined) ?? null;
  }

  usageModels({ from, to, geminiIncluded }: UsageScope): UsageModel[] {
    // 借 (tool, model, ts, ...) 覆盖索引做松散索引扫描（skip-scan），只按 DISTINCT 模型数跳页，避免全扫几十万行。
    const toolFilter = geminiIncluded ? '' : " AND tool != 'antigravity'";
    return this.db.prepare(`
      WITH RECURSIVE t(tool) AS (
        SELECT MIN(tool) FROM usage_events INDEXED BY usage_events_model_ts
        UNION ALL
        SELECT (SELECT MIN(tool) FROM usage_events INDEXED BY usage_events_model_ts WHERE tool > t.tool)
        FROM t WHERE t.tool IS NOT NULL
      ),
      m(tool, model) AS (
        SELECT t.tool, (SELECT MIN(model) FROM usage_events INDEXED BY usage_events_model_ts WHERE tool = t.tool)
        FROM t WHERE t.tool IS NOT NULL
        UNION ALL
        SELECT m.tool, (SELECT MIN(model) FROM usage_events INDEXED BY usage_events_model_ts WHERE tool = m.tool AND model > m.model)
        FROM m WHERE m.model IS NOT NULL
      )
      SELECT tool, model FROM m
      WHERE model IS NOT NULL${toolFilter}
        AND EXISTS (
          SELECT 1 FROM usage_events INDEXED BY usage_events_model_ts
          WHERE tool = m.tool AND model = m.model AND ts >= :from AND ts < :to
        )
      ORDER BY tool, model
    `).all({ from, to }) as unknown as UsageModel[];
  }

  modelTokenTotals(): (UsageModel & { tokens: number })[] {
    return this.db.prepare(`
      SELECT tool, model, SUM(${inputTokens} + output) AS tokens
      FROM usage_events INDEXED BY usage_events_model_ts
      GROUP BY tool, model ORDER BY tokens DESC, tool, model
    `).all() as unknown as (UsageModel & { tokens: number })[];
  }

  /** 查所有带外接通道标记的 (tool, model, channel) 组合（走部分覆盖索引，零开销）。 */
  modelChannels(): { tool: Tool; model: string; channel: string }[] {
    return this.db.prepare(`
      SELECT DISTINCT tool, model, channel
      FROM usage_events INDEXED BY usage_events_channel_ts
      WHERE channel IS NOT NULL
      ORDER BY tool, model, channel
    `).all() as unknown as { tool: Tool; model: string; channel: string }[];
  }

  /** 按外接通道（channel 非空）汇总范围用量，走部分覆盖索引，不影响大库主路径性能。 */
  usageByChannel(
    scope: UsageScope,
    splits: readonly PriceSplit[],
  ): UsageChannelRow[] {
    const params: SqlParams = { from: scope.from, to: scope.to };
    const filter = scope.geminiIncluded ? '' : " AND tool != 'antigravity'";
    const rows = this.db.prepare(`
      SELECT channel, tool, model, ${tierSqlOf(splits, params)} AS tierCode, ${billableTokenSums}, COUNT(*) AS events
      FROM usage_events INDEXED BY usage_events_channel_ts
      WHERE channel IS NOT NULL AND ts >= :from AND ts < :to${filter}
      GROUP BY channel, tool, model, tierCode
    `).all(params) as unknown as (Omit<UsageChannelRow, 'tier'> & { tierCode: number })[];
    return rows.map(withTier);
  }

  /** 仅当某个工具在区间内同时存在带通道与未带通道事件时，补查其未带通道部分。 */
  usageNullChannelForTool(
    scope: UsageScope,
    tool: Tool,
    splits: readonly PriceSplit[],
  ): UsageNullChannelRow[] {
    const params: SqlParams = { from: scope.from, to: scope.to, tool };
    const rows = this.db.prepare(`
      SELECT tool, model, ${tierSqlOf(splits.filter((item) => item.tool === tool), params)} AS tierCode, ${billableTokenSums}, COUNT(*) AS events
      FROM usage_events
      WHERE tool = :tool AND channel IS NULL AND ts >= :from AND ts < :to
      GROUP BY model, tierCode
    `).all(params) as unknown as (Omit<UsageNullChannelRow, 'tier'> & { tierCode: number })[];
    return rows.map(withTier);
  }

  /** 调用方按本地日历给出边界，SQLite 按相邻边界和计价档位求和。 */
  usageByBucket(
    scope: UsageScope,
    boundaries: readonly number[],
    splits: readonly PriceSplit[],
    knownModels?: readonly UsageModel[],
  ): UsageBucket[] {
    const { from, to } = scope;
    const segments: { start: number; end: number; size: number; index: number }[] = [];
    for (let index = 0; index < boundaries.length - 1; index++) {
      const start = boundaries[index]!;
      const end = boundaries[index + 1]!;
      const size = end - start;
      if (size <= 0) continue;
      const previous = segments.at(-1);
      if (previous?.size === size && previous.end === start && previous.index + (start - previous.start) / size === index) {
        previous.end = end;
      } else {
        segments.push({ start, end, size, index });
      }
    }
    if (segments.length === 0) return [];

    const models = knownModels ?? this.usageModels(scope);
    if (models.length === 0) return [];

    // 合并等长的桶，只在夏令时等边界切换公式。整数除法取桶编号。
    const baseParams: SqlParams = { from, to };
    const bucketFormulas = segments.map(({ start, size, index }, i) => {
      baseParams[`start${i}`] = BigInt(start);
      baseParams[`size${i}`] = BigInt(size);
      return `(${index} + (ts - :start${i}) / :size${i})`;
    });
    const bucketCases = segments.slice(0, -1).map(({ end }, i) => {
      baseParams[`end${i}`] = end;
      return `WHEN ts < :end${i} THEN ${bucketFormulas[i]}`;
    });
    const lastFormula = bucketFormulas.at(-1)!;
    const bucket = bucketCases.length === 0 ? lastFormula : `CASE ${bucketCases.join(' ')} ELSE ${lastFormula} END`;

    const splitMap = new Map(splits.map((split) => [`${split.tool}\0${split.model}`, split]));

    // 按每个 (tool, model) 分别走 (tool, model, ts, ...) 覆盖索引做区间顺序扫描：
    // 1. 零回表（无论全历史还是近 30 天）；2. 临时分组键仅为整数 bucket（无长字符串比较）；
    // 3. 只有真正要分档算价的模型才逐行算档位，其余省掉。
    type PlainRow = Omit<UsageBucket, 'tool' | 'model' | 'tier'>;
    type TieredRow = PlainRow & { tierCode: number };
    let plainStmt: ReturnType<DatabaseSync['prepare']> | null = null;
    const tieredStmts = new Map<string, ReturnType<DatabaseSync['prepare']>>();
    const out: UsageBucket[] = [];

    for (const { tool, model } of models) {
      const split = splitMap.get(`${tool}\0${model}`);
      if (split === undefined) {
        plainStmt ??= this.db.prepare(`
          SELECT ${bucket} AS bucket, ${billableTokenSums}, COUNT(*) AS events
          FROM usage_events INDEXED BY usage_events_model_ts
          WHERE tool = :tool AND model = :model AND ts >= :from AND ts < :to
          GROUP BY bucket
        `);
        const rows = plainStmt.all({ ...baseParams, tool, model }) as unknown as PlainRow[];
        for (const row of rows) out.push({ ...row, tool, model, tier: FLAT_TIER });
      } else {
        const params: SqlParams = { ...baseParams, tool, model };
        const tier = tierSql(split, '', params);
        let stmt = tieredStmts.get(tier);
        if (!stmt) {
          stmt = this.db.prepare(`
            SELECT ${bucket} AS bucket, ${tier} AS tierCode, ${billableTokenSums}, COUNT(*) AS events
            FROM usage_events INDEXED BY usage_events_model_ts
            WHERE tool = :tool AND model = :model AND ts >= :from AND ts < :to
            GROUP BY bucket, tierCode
          `);
          tieredStmts.set(tier, stmt);
        }
        for (const row of stmt.all(params) as unknown as TieredRow[]) out.push({ ...withTier(row), tool, model });
      }
    }
    return out;
  }

  activeUsageDuration({ from, to, geminiIncluded }: UsageScope): number {
    // 时间索引已排序。把时间戳一次读出，避免逐条创建 SQLite 结果对象。
    const row = this.db.prepare(`
      SELECT json_group_array(ts) AS timestamps FROM (
        SELECT ts ${usageRange(geminiIncluded)} ORDER BY ts
      )
    `).get({ from, to });
    if (typeof row?.timestamps !== 'string') return 0;
    const timestamps = JSON.parse(row.timestamps) as number[];
    let elapsed = 0;
    for (let i = 1; i < timestamps.length; i++) {
      const gap = timestamps[i]! - timestamps[i - 1]!;
      if (gap <= 300_000) elapsed += gap;
    }
    return elapsed;
  }

  /** 查一层父会话；没有父会话或还未入库时用自己的 id。 */
  sessionRootId(tool: Tool, sessionId: string): string {
    return (this.statements.sessionRootId.get(tool, sessionId)?.rootId as string | undefined) ?? sessionId;
  }

  /** 某段时间里各个根会话（子代理的算到父会话上）的输出 token 合计。 */
  outputByRoot(tool: Tool, from: number, to: number): Map<string, number> {
    const rows = this.db.prepare(`
      SELECT COALESCE(s.parentSessionId, e.sessionId) AS rootId, SUM(e.output) AS output
      FROM usage_events AS e
      LEFT JOIN sessions AS s ON s.tool = e.tool AND s.sessionId = e.sessionId
      WHERE e.tool = ? AND e.ts >= ? AND e.ts < ?
      GROUP BY rootId
    `).all(tool, from, to);
    return new Map(rows.map(({ rootId, output }) => [rootId as string, output as number]));
  }

  activeSessionRoots(tool: Tool, since: number, until?: number): { sessionId: string; lastActiveAt: number }[] {
    return this.db.prepare(`
      SELECT COALESCE(parentSessionId, sessionId) AS rootId, MAX(lastTs) AS lastActiveAt
      FROM sessions INDEXED BY sessions_last_ts
      WHERE lastTs >= ? AND tool = ?${until === undefined ? '' : ' AND lastTs <= ?'}
      GROUP BY rootId ORDER BY lastActiveAt DESC, rootId
    `).all(since, tool, ...(until === undefined ? [] : [until])).map(({ rootId, lastActiveAt }) => ({
      sessionId: rootId as string, lastActiveAt: lastActiveAt as number,
    }));
  }

  rootSessionDetails(tool: Tool, sessionId: string):
    Pick<SessionWrite, 'title' | 'firstTs' | 'lastModel' | 'contextTokens' | 'contextLimit'> & { subagents: number } {
    return this.db.prepare(`
      SELECT root.title, COALESCE(root.firstTs, children.firstTs) AS firstTs,
        root.lastModel, root.contextTokens, root.contextLimit, children.subagents
      FROM (
        SELECT COUNT(*) AS subagents, MIN(firstTs) AS firstTs
        FROM sessions WHERE tool = :tool AND parentSessionId = :sessionId
      ) AS children LEFT JOIN sessions AS root
        ON root.tool = :tool AND root.sessionId = :sessionId AND root.parentSessionId IS NULL
    `).get({ tool, sessionId }) as unknown as ReturnType<UsageStore['rootSessionDetails']>;
  }

  sessionModelTotals(tool: Tool, sessionId: string): { model: string; tokens: number }[] {
    let cached = this.sessionTotals.get(tool);
    if (!cached) this.sessionTotals.set(tool, cached = new Map());
    let totals = cached.get(sessionId);
    if (!totals) cached.set(sessionId, totals = this.querySessionModelTotals(tool, sessionId));
    return totals;
  }

  private querySessionModelTotals(tool: Tool, sessionId: string): { model: string; tokens: number }[] {
    // 两个分支都按工具和会话索引读，避免每次算运行中的会话都扫描该工具的全部用量。
    return this.db.prepare(`
      SELECT model, SUM(${inputTokens} + output) AS tokens
      FROM usage_events INDEXED BY usage_events_session
      WHERE (tool = ? AND sessionId = ?)
        OR (tool = ? AND sessionId IN (
          SELECT sessionId FROM sessions WHERE tool = ? AND parentSessionId = ?
        ))
      GROUP BY model ORDER BY tokens DESC, model
    `).all(tool, sessionId, tool, tool, sessionId) as { model: string; tokens: number }[];
  }

  saveQuota(reading: QuotaReading): void {
    this.transaction(() => {
      const latest = this.quotaRow(reading.provider);
      if (latest && reading.seenAt < latest.seenAt) return;
      const fiveHourUsed = reading.fiveHour?.usedPercent ?? null;
      const fiveHourReset = reading.fiveHour?.resetsAt ?? null;
      const weekUsed = reading.week?.usedPercent ?? null;
      const weekReset = reading.week?.resetsAt ?? null;
      const fiveHourSeenAt = reading.fiveHour ? reading.fiveHour.seenAt ?? reading.seenAt : null;
      const weekSeenAt = reading.week ? reading.week.seenAt ?? reading.seenAt : null;
      if (latest && latest.fiveHourUsed === fiveHourUsed && latest.fiveHourReset === fiveHourReset
        && latest.weekUsed === weekUsed && latest.weekReset === weekReset && latest.plan === reading.plan) {
        this.db.prepare('UPDATE quota_snapshots SET seenAt = ?, fiveHourSeenAt = ?, weekSeenAt = ? WHERE id = ?')
          .run(reading.seenAt, fiveHourSeenAt, weekSeenAt, latest.id);
        return;
      }
      this.db.prepare(`
        INSERT INTO quota_snapshots (provider, fiveHourUsed, fiveHourReset, weekUsed, weekReset, plan, seenAt, fiveHourSeenAt, weekSeenAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(reading.provider, fiveHourUsed, fiveHourReset, weekUsed, weekReset, reading.plan, reading.seenAt, fiveHourSeenAt, weekSeenAt);
    });
  }

  latestQuota(provider: QuotaProvider): QuotaReading | null {
    const row = this.quotaRow(provider);
    if (!row) return null;
    return {
      provider: row.provider,
      fiveHour: row.fiveHourUsed === null ? null : { usedPercent: row.fiveHourUsed, resetsAt: row.fiveHourReset, seenAt: row.fiveHourSeenAt ?? row.seenAt },
      week: row.weekUsed === null ? null : { usedPercent: row.weekUsed, resetsAt: row.weekReset, seenAt: row.weekSeenAt ?? row.seenAt },
      plan: row.plan,
      seenAt: row.seenAt,
    };
  }

  private quotaRow(provider: QuotaProvider): QuotaRow | undefined {
    return this.statements.latestQuota.get(provider) as unknown as QuotaRow | undefined;
  }

  saveBalance(reading: BalanceReading): void {
    this.transaction(() => {
      const latest = this.balanceRow();
      if (latest && reading.seenAt < latest.seenAt) return;
      const { amount, currency, granted, toppedUp, seenAt } = reading;
      if (latest && latest.amount === amount && latest.currency === currency
        && latest.granted === granted && latest.toppedUp === toppedUp) {
        this.db.prepare('UPDATE balances SET seenAt = ? WHERE id = ?').run(seenAt, latest.id);
        return;
      }
      this.db.prepare(`
        INSERT INTO balances (amount, currency, granted, toppedUp, seenAt) VALUES (?, ?, ?, ?, ?)
      `).run(amount, currency, granted, toppedUp, seenAt);
    });
  }

  latestBalance(): BalanceReading | null {
    const row = this.balanceRow();
    if (!row) return null;
    const { amount, currency, granted, toppedUp, seenAt } = row;
    return { provider: 'deepseek', amount, currency, granted, toppedUp, seenAt };
  }

  private balanceRow(): BalanceRow | undefined {
    return this.statements.latestBalance.get() as unknown as BalanceRow | undefined;
  }

  // ---------- 第二期：手填单价（派活单 04 调用） ----------

  listPriceOverrides(): PriceOverride[] {
    type Row = PriceRates & { model: string; updatedAt: number };
    return (this.db.prepare('SELECT * FROM price_overrides ORDER BY model').all() as unknown as Row[])
      .map(({ model, updatedAt, input, output, cacheRead, cacheWrite, cacheWrite1h }) => ({
        model, updatedAt, rates: { input, output, cacheRead, cacheWrite, cacheWrite1h },
      }));
  }

  /** rates 为 null 时删掉这个模型的手填单价。 */
  setPriceOverride(model: string, rates: PriceRates | null, now: number): void {
    if (rates === null) {
      this.db.prepare('DELETE FROM price_overrides WHERE model = ?').run(model);
      return;
    }
    this.db.prepare(`
      INSERT INTO price_overrides (model, input, output, cacheRead, cacheWrite, cacheWrite1h, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (model) DO UPDATE SET input = excluded.input, output = excluded.output,
        cacheRead = excluded.cacheRead, cacheWrite = excluded.cacheWrite,
        cacheWrite1h = excluded.cacheWrite1h, updatedAt = excluded.updatedAt
    `).run(model, rates.input, rates.output, rates.cacheRead, rates.cacheWrite, rates.cacheWrite1h, now);
  }

  // ---------- 第二期：重置卡（第 05 轮） ----------

  /** 数字（张数、过期时间）没变时只更新读数时间；比库里最新的还旧就不写。 */
  saveResetCredits(reading: ResetCreditsReading): void {
    this.transaction(() => {
      const latest = this.latestResetCredits(reading.provider);
      if (latest && reading.seenAt < latest.seenAt) return;
      const expiresAt = JSON.stringify(reading.expiresAt);
      if (latest && latest.count === reading.count && JSON.stringify(latest.expiresAt) === expiresAt) {
        this.db.prepare(`
          UPDATE reset_credits SET seenAt = ? WHERE id = (
            SELECT id FROM reset_credits WHERE provider = ? AND count BETWEEN 0 AND 1000 ORDER BY seenAt DESC, id DESC LIMIT 1
          )
        `).run(reading.seenAt, reading.provider);
        return;
      }
      this.db.prepare('INSERT INTO reset_credits (provider, count, expiresAt, seenAt) VALUES (?, ?, ?, ?)')
        .run(reading.provider, reading.count, expiresAt, reading.seenAt);
    });
  }

  latestResetCredits(provider: QuotaProvider): ResetCreditsReading | null {
    // 在 SQL 里过滤，避免 node:sqlite 读取超出安全整数范围的 count 时抛错。
    const row = this.db.prepare(`
      SELECT count, expiresAt, seenAt FROM reset_credits
      WHERE provider = ? AND count BETWEEN 0 AND 1000
      ORDER BY seenAt DESC, id DESC LIMIT 1
    `).get(provider) as { count: number; expiresAt: string; seenAt: number } | undefined;
    if (!row) return null;
    let expiresAt: number[] = [];
    try {
      const parsed: unknown = JSON.parse(row.expiresAt);
      // 只要能转成时间的数（JavaScript 日期上限 ±8.64e15 毫秒），以前存进来的离谱值不让快照出错（审查第 1 轮第 2 条）
      if (Array.isArray(parsed)) expiresAt = parsed.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 8.64e15);
    } catch {
      // 坏了就当没有过期时间
    }
    return { provider, count: row.count, expiresAt, seenAt: row.seenAt };
  }

  /** @internal The rollout keeps its identity when it is moved to the archive. */
  codexSourceHasRecords(source: string): boolean {
    return this.statements.codexSource.get(source)?.hasRecords === 1;
  }

  /** @internal Commit a rollout segment alongside its cursor in the caller's transaction. */
  writeCodexBatch(source: string, session: SessionWrite, hasRecords: boolean, events: UsageEvent[]): number {
    if (events.length > 0) {
      const previous = this.statements.codexSource.get(source) as unknown as CodexSource | undefined;
      const replacedFallbacks = previous?.hasRecords === 0 && hasRecords;
      const lastEventTs = events.reduce((latest, event) => Math.max(latest, event.ts),
        replacedFallbacks ? -Infinity : previous?.lastEventTs ?? -Infinity);

      this.statements.writeCodexSource.run(source, session.sessionId, Number(hasRecords), lastEventTs);
      if (replacedFallbacks) {
        this.discardCodexFallbacks(source);
        this.db.prepare(`
          UPDATE sessions SET lastTs = (
            SELECT MAX(lastEventTs) FROM codex_sources WHERE sessionId = ?
          ) WHERE tool = 'codex' AND sessionId = ? AND lastTs = ?
        `).run(session.sessionId, session.sessionId, previous.lastEventTs);
      }
      if (!hasRecords) {
        for (const event of events) {
          this.statements.writeFallback.run(
            source, event.key, event.sessionId, event.ts, event.model,
            ...tokenColumns.map((column) => event[column]),
          );
        }
      }
    }
    this.writeNestedSession(session);
    return this.upsertEvents(events);
  }

  private discardCodexFallbacks(source: string): void {
    // Several subagents may share a root and cumulative count. Rebuild affected keys
    // from the remaining rollouts so one file changing format leaves their usage intact.
    this.db.prepare(`
      DELETE FROM usage_events WHERE tool = 'codex' AND key IN (
        SELECT key FROM codex_fallback_events WHERE source = ?
      )
    `).run(source);
    this.db.prepare(`
      INSERT INTO usage_events (tool, ${eventColumns})
      SELECT 'codex', key, MIN(sessionId), MIN(ts), MIN(model),
        ${tokenColumns.map((column) => `MAX(${column})`).join(', ')}
      FROM codex_fallback_events WHERE source <> ? AND key IN (
        SELECT key FROM codex_fallback_events WHERE source = ?
      ) GROUP BY key
    `).run(source, source);
    this.db.prepare('DELETE FROM codex_fallback_events WHERE source = ?').run(source);
    this.usageChanged('codex', -Infinity);
  }
}
