import { DatabaseSync } from 'node:sqlite';
import type { UsageStore } from '../storage/usage-store';
import { antigravityFingerprint } from './antigravity';
import { sanitizeTitle } from './title';

export interface AntigravitySummariesOptions { store: UsageStore; file: string; log?: (line: string) => void }

interface Summary { title: string | null; parentSessionId: string | null }
interface SummaryRead { rows: Map<string, Summary>; statuses: Map<string, string | null> }
interface SyncResult { opened: boolean; updated: number }

function topLevelId(
  id: string, rows: ReadonlyMap<string, Summary>, lastRows: ReadonlyMap<string, Summary>, roots: Map<string, string | null>,
): string | null {
  const visited = new Set<string>();
  let current = id;
  while (!roots.has(current) && !visited.has(current)) {
    visited.add(current);
    const parent = (rows.get(current) ?? lastRows.get(current))?.parentSessionId;
    if (parent == null) {
      roots.set(current, current);
      break;
    }
    current = parent;
  }
  // 碰到环时，这条链上已访问的会话都按顶层处理。
  const root = roots.get(current) ?? null;
  for (const sessionId of visited) roots.set(sessionId, root);
  return root === id ? null : root;
}

function readSummaryRows(db: DatabaseSync, sql: string, lastRows: ReadonlyMap<string, Summary>): SummaryRead {
  const rows = new Map<string, Summary>();
  const statuses = new Map<string, string | null>();
  for (const { conversation_id, title, parent_conversation_id, status } of db.prepare(sql).iterate()) {
    if (typeof conversation_id !== 'string' || conversation_id === '') continue;
    rows.set(conversation_id, {
      title: typeof title === 'string' ? sanitizeTitle(title) : null,
      parentSessionId: typeof parent_conversation_id === 'string' ? parent_conversation_id || null : null,
    });
    statuses.set(conversation_id, typeof status === 'string' ? status : null);
  }
  const roots = new Map<string, string | null>();
  // 解析完每个会话的根之后再替换上级，保证原始关系在整次解析中一致。
  return {
    rows: new Map([...rows].map(([id, row]) => [id, { ...row, parentSessionId: topLevelId(id, rows, lastRows, roots) }])),
    statuses,
  };
}

function readSummaries(db: DatabaseSync, lastRows: ReadonlyMap<string, Summary>): SummaryRead {
  try {
    return readSummaryRows(db,
      'SELECT conversation_id, title, parent_conversation_id, status FROM conversation_summaries', lastRows);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'no such column: status') throw error;
    return readSummaryRows(db, 'SELECT conversation_id, title, parent_conversation_id FROM conversation_summaries', lastRows);
  }
}

export class AntigravitySummaries {
  private lastRead: { fingerprint: string; statuses: ReadonlyMap<string, string | null> } | null = null;
  private readonly lastRows = new Map<string, Summary>();
  private inFlight: Promise<SyncResult> | null = null;

  constructor(private readonly options: AntigravitySummariesOptions) {}

  sync(): Promise<SyncResult> {
    return this.inFlight ??= this.read().finally(() => { this.inFlight = null; });
  }

  /** true = 摘要库说已经停了；false = 在跑；undefined = 不知道。 */
  isIdle(conversationId: string): boolean | undefined {
    const status = this.lastRead?.statuses.get(conversationId);
    if (!status) return undefined;
    if (/IDLE|ERROR|FAIL|CANCEL/i.test(status)) return true;
    if (/RUNNING/i.test(status)) return false;
    return undefined;
  }

  private async read(): Promise<SyncResult> {
    const { store, file, log } = this.options;
    let opened = false;
    try {
      const stamps = await antigravityFingerprint(file);
      if (!stamps) {
        this.lastRead = null;
        return { opened, updated: 0 };
      }
      const fingerprint = JSON.stringify(stamps);
      if (this.lastRead?.fingerprint === fingerprint) return { opened, updated: 0 };

      const db = new DatabaseSync(file, { readOnly: true });
      opened = true;
      let summaryRead: SummaryRead;
      try {
        db.exec('PRAGMA busy_timeout = 50; PRAGMA query_only = ON');
        summaryRead = readSummaries(db, this.lastRows);
      } finally {
        db.close();
      }

      const { rows, statuses } = summaryRead;
      const changes = [...rows].filter(([id, row]) => {
        const prev = this.lastRows.get(id);
        return prev?.title !== row.title || prev?.parentSessionId !== row.parentSessionId;
      });
      if (changes.length > 0) store.transaction(() => {
        for (const [id, row] of changes) {
          const prev = this.lastRows.get(id);
          if (prev?.title !== row.title) store.writeSessionTitle('antigravity', id, row.title);
          if (prev?.parentSessionId !== row.parentSessionId) store.writeSessionParent('antigravity', id, row.parentSessionId);
        }
      });
      // 摘要行消失后保留最后读到的标题和上级，供后续同步使用。
      for (const [id, row] of rows) this.lastRows.set(id, row);
      this.lastRead = { fingerprint, statuses };
      return { opened, updated: changes.length };
    } catch (error) {
      this.lastRead = null;
      try {
        log?.(`Antigravity summaries: ${error instanceof Error ? error.name : typeof error}`);
      } catch {
        // 日志不可写时保留本轮结果，下一轮仍可重试。
      }
      return { opened, updated: 0 };
    }
  }
}
