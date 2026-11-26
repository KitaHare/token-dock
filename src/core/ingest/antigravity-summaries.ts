import { DatabaseSync } from 'node:sqlite';
import type { UsageStore } from '../storage/usage-store';
import { antigravityFingerprint } from './antigravity';
import { sanitizeTitle } from './title';

export interface AntigravitySummariesOptions { store: UsageStore; file: string; log?: (line: string) => void }

interface Summary { title: string | null; parentSessionId: string | null }
interface SyncResult { opened: boolean; updated: number }

function topLevelId(id: string, rows: ReadonlyMap<string, Summary>, roots: Map<string, string | null>): string | null {
  const visited = new Set<string>();
  let current = id;
  while (!roots.has(current) && !visited.has(current)) {
    visited.add(current);
    const parent = rows.get(current)?.parentSessionId;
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

function readSummaries(db: DatabaseSync): Map<string, Summary> {
  const rows = new Map<string, Summary>();
  for (const { conversation_id, title, parent_conversation_id } of db.prepare(
    'SELECT conversation_id, title, parent_conversation_id FROM conversation_summaries',
  ).iterate()) {
    if (typeof conversation_id !== 'string' || conversation_id === '') continue;
    rows.set(conversation_id, {
      title: typeof title === 'string' ? sanitizeTitle(title) : null,
      parentSessionId: typeof parent_conversation_id === 'string' ? parent_conversation_id || null : null,
    });
  }
  const roots = new Map<string, string | null>();
  // 解析完每个会话的根之后再替换上级，保证原始关系在整次解析中一致。
  return new Map([...rows].map(([id, { title }]) => [id, { title, parentSessionId: topLevelId(id, rows, roots) }]));
}

export class AntigravitySummaries {
  private lastFingerprint: string | null = null;
  private lastRows = new Map<string, Summary>();
  private inFlight: Promise<SyncResult> | null = null;

  constructor(private readonly options: AntigravitySummariesOptions) {}

  sync(): Promise<SyncResult> {
    return this.inFlight ??= this.read().finally(() => { this.inFlight = null; });
  }

  private async read(): Promise<SyncResult> {
    const { store, file, log } = this.options;
    let opened = false;
    try {
      const stamps = await antigravityFingerprint(file);
      if (!stamps) {
        this.lastFingerprint = null;
        return { opened, updated: 0 };
      }
      const fingerprint = JSON.stringify(stamps);
      if (this.lastFingerprint === fingerprint) return { opened, updated: 0 };

      const db = new DatabaseSync(file, { readOnly: true });
      opened = true;
      let rows: Map<string, Summary>;
      try {
        db.exec('PRAGMA busy_timeout = 50; PRAGMA query_only = ON');
        rows = readSummaries(db);
      } finally {
        db.close();
      }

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
      this.lastFingerprint = fingerprint;
      this.lastRows = rows;
      return { opened, updated: changes.length };
    } catch (error) {
      try {
        log?.(`Antigravity summaries: ${error instanceof Error ? error.name : typeof error}`);
      } catch {
        // 日志不可写时保留本轮结果，下一轮仍可重试。
      }
      return { opened, updated: 0 };
    }
  }
}
