import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getActiveSessions } from '../../../src/core/analytics/sessions';
import { AntigravitySummaries } from '../../../src/core/ingest/antigravity-summaries';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

const privateContent = 'SUMMARY_PRIVACY_SENTINEL_86b8';

let dir: string;
let file: string;
let usageFile: string;
let store: UsageStore;
let writer: DatabaseSync | undefined;
let summaries: AntigravitySummaries;
let logs: string[];

beforeEach(() => {
  dir = makeTempDirectory();
  file = join(dir, 'conversation_summaries.db');
  usageFile = join(dir, 'usage.db');
  store = UsageStore.open(usageFile);
  logs = [];
  summaries = new AntigravitySummaries({ store, file, log: (line) => logs.push(line) });
});

afterEach(() => {
  if (writer?.isOpen) writer.close();
  writer = undefined;
  store.close();
  removeTempDirectory(dir);
});

function createSummaries(exclusive = false): DatabaseSync {
  const db = new DatabaseSync(file);
  writer = db;
  if (exclusive) db.exec('PRAGMA locking_mode = EXCLUSIVE');
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
      status TEXT, not_fully_idle INTEGER, killed INTEGER, step_count INTEGER,
      last_modified_time DATETIME, last_user_input_time DATETIME,
      parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER,
      preview TEXT, raw_summary BLOB, workspace_uris TEXT, source TEXT,
      project_id TEXT, agent_name TEXT, battle_id TEXT, winning_conversation_id TEXT,
      last_user_input_step_index INTEGER, app_data_dir TEXT, group_id TEXT
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id, user_body, agent_body);
  `);
  return db;
}

function readUsage<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(usageFile, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

it('摘要库只把允许的字段导入用量库，不存预览、摘要或搜索内容', async () => {
  const db = createSummaries();
  db.prepare(`
    INSERT INTO conversation_summaries (conversation_id, title, preview, raw_summary) VALUES (?, ?, ?, ?)
  `).run('gemini-privacy', '合成任务标题', privateContent, Buffer.from(privateContent));
  db.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?)').run('gemini-privacy', privateContent, privateContent);

  expect(await summaries.sync()).toEqual({ opened: true, updated: 1 });
  expect(store.rootSessionDetails('antigravity', 'gemini-privacy').title).toBe('合成任务标题');
  const values = readUsage((usage) => usage.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
    .flatMap(({ name }) => usage.prepare(`SELECT * FROM ${quoteIdentifier(String(name))}`).all())
    .flatMap((row) => Object.values(row)));
  for (const value of [...values, ...logs]) {
    const content = value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value);
    expect(content).not.toContain(privateContent);
  }
});

it('摘要读取源码使用明确的列投影', () => {
  const source = readFileSync(new URL('../../../src/core/ingest/antigravity-summaries.ts', import.meta.url), 'utf8');
  expect(source).toContain('SELECT conversation_id, title, parent_conversation_id, status FROM conversation_summaries');
  expect(source).not.toMatch(/\b(?:preview|raw_summary|user_body|agent_body)\b|conversations_fts|\bSELECT\s*\*/i);
});

it('摘要状态只留在内存，指纹不变时沿用上次状态', async () => {
  const db = createSummaries();
  const statuses = [
    ['idle', 'CASCADE_RUN_STATUS_idle', true],
    ['error', 'CASCADE_RUN_STATUS_ERROR', true],
    ['failed', 'cascade_run_status_failed', true],
    ['cancelled', 'CASCADE_RUN_STATUS_CANCELLED', true],
    ['running', 'CASCADE_RUN_STATUS_Running', false],
    ['unknown', 'CASCADE_RUN_STATUS_PENDING', undefined],
    ['empty', '', undefined],
    ['unset', null, undefined],
  ] as const;
  const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, status) VALUES (?, ?)');
  for (const [id, status] of statuses) insert.run(id, status);
  const checkStatuses = () => {
    for (const [id, , idle] of statuses) expect(summaries.isIdle(id), id).toBe(idle);
    expect(summaries.isIdle('absent')).toBeUndefined();
  };
  expect(await summaries.sync()).toEqual({ opened: true, updated: statuses.length });
  checkStatuses();
  expect(readFileSync(usageFile).includes('CASCADE_RUN_STATUS')).toBe(false);
  expect(readFileSync(`${usageFile}-wal`).includes('CASCADE_RUN_STATUS')).toBe(false);
  expect(logs).toEqual([]);

  expect(await summaries.sync()).toEqual({ opened: false, updated: 0 });
  checkStatuses();
});

it('摘要表缺 status 时照常同步标题和上级，状态未知', async () => {
  const db = new DatabaseSync(file);
  writer = db;
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT
    );
    INSERT INTO conversation_summaries VALUES ('root', '合成顶层', NULL), ('child', '合成子对话', 'root');
  `);
  const now = Date.now();
  store.upsertSession({
    tool: 'antigravity', sessionId: 'child', parentSessionId: null, title: null,
    firstTs: now - 60_000, lastTs: now - 30_000, lastModel: null, contextTokens: null, contextLimit: null,
  });

  expect.soft(await summaries.sync()).toEqual({ opened: true, updated: 2 });
  expect.soft(getActiveSessions(store, null, 'antigravity', now)).toMatchObject({
    total: 1,
    list: [{ sessionId: 'root', title: '合成顶层', subagents: 1 }],
  });
  expect(summaries.isIdle('child')).toBeUndefined();
  expect(logs).toEqual([]);
});

it('清洗与更新标题，归并多层上级，成环时归为顶层', async () => {
  const db = createSummaries();
  const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, parent_conversation_id) VALUES (?, ?, ?)');
  insert.run('root', '长'.repeat(53), '');
  insert.run('child', '任务 someone@example.com 12345678-1234-5678-abcd-123456789012 完成', 'root');
  insert.run('grandchild', 'someone@example.com', 'child');
  insert.run('missing', '', 'absent-root');
  insert.run('cycle-a', '', 'cycle-b');
  insert.run('cycle-b', '', 'cycle-a');

  expect(await summaries.sync()).toEqual({ opened: true, updated: 6 });
  const read = () => readUsage((usage) => usage.prepare(`
    SELECT sessionId, title, parentSessionId FROM sessions WHERE tool = 'antigravity' ORDER BY sessionId
  `).all());
  expect(read()).toEqual([
    { sessionId: 'child', title: '任务 … … 完成', parentSessionId: 'root' },
    { sessionId: 'cycle-a', title: null, parentSessionId: null },
    { sessionId: 'cycle-b', title: null, parentSessionId: null },
    { sessionId: 'grandchild', title: null, parentSessionId: 'root' },
    { sessionId: 'missing', title: null, parentSessionId: 'absent-root' },
    { sessionId: 'root', title: '长'.repeat(48), parentSessionId: null },
  ]);

  expect(await summaries.sync()).toEqual({ opened: false, updated: 0 });
  db.exec("UPDATE conversation_summaries SET status = 'RUNNING' WHERE conversation_id = 'root'");
  expect(await summaries.sync()).toEqual({ opened: true, updated: 0 });

  db.exec("UPDATE conversation_summaries SET title = '改名', parent_conversation_id = '' WHERE conversation_id = 'child'");
  expect(await summaries.sync()).toEqual({ opened: true, updated: 2 });
  expect(read()).toEqual([
    { sessionId: 'child', title: '改名', parentSessionId: null },
    { sessionId: 'cycle-a', title: null, parentSessionId: null },
    { sessionId: 'cycle-b', title: null, parentSessionId: null },
    { sessionId: 'grandchild', title: null, parentSessionId: 'child' },
    { sessionId: 'missing', title: null, parentSessionId: 'absent-root' },
    { sessionId: 'root', title: '长'.repeat(48), parentSessionId: null },
  ]);

  db.exec("UPDATE conversation_summaries SET title = '' WHERE conversation_id = 'child'");
  expect(await summaries.sync()).toEqual({ opened: true, updated: 1 });
  expect(store.rootSessionDetails('antigravity', 'child').title).toBeNull();
});

it('Gemini 摘要同步清洗账号和组织字段的值，保留普通文字', async () => {
  const db = createSummaries();
  const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)');
  insert.run('private-title', 'org-id: abc123 修复 account_id=123456789');
  insert.run('plain-title', '修复 accounting 报表');

  expect(await summaries.sync()).toEqual({ opened: true, updated: 2 });
  expect(store.rootSessionDetails('antigravity', 'private-title').title).toBe('… 修复 …');
  expect(store.rootSessionDetails('antigravity', 'plain-title').title).toBe('修复 accounting 报表');
});

it('库不存在、损坏或缺列时安全返回，日志只记类型', async () => {
  expect(await summaries.sync()).toEqual({ opened: false, updated: 0 });
  expect(logs).toEqual([]);
  writeFileSync(file, privateContent);
  expect(await summaries.sync()).toMatchObject({ updated: 0 });
  expect(logs).toHaveLength(1);

  const missingColumnFile = join(dir, 'missing-column.db');
  const db = new DatabaseSync(missingColumnFile);
  writer = db;
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('not-imported', privateContent);
  const missingColumn = new AntigravitySummaries({ store, file: missingColumnFile, log: (line) => logs.push(line) });
  expect(await missingColumn.sync()).toMatchObject({ updated: 0 });
  expect(logs).toHaveLength(2);
  for (const line of logs) {
    expect(line).toMatch(/\bError$/);
    expect(line).not.toContain(privateContent);
  }
  expect(readUsage((usage) => usage.prepare('SELECT COUNT(*) AS count FROM sessions').get()?.count)).toBe(0);
});

it('库被独占时安全返回，解锁后可重试', async () => {
  const db = createSummaries(true);
  db.exec('BEGIN EXCLUSIVE');
  db.exec("INSERT INTO conversation_summaries (conversation_id, title) VALUES ('locked', '待解锁')");
  expect(await summaries.sync()).toMatchObject({ updated: 0 });
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(/\bError$/);
  db.exec('COMMIT');
  db.close();
  expect(await summaries.sync()).toEqual({ opened: true, updated: 1 });
  expect(store.rootSessionDetails('antigravity', 'locked').title).toBe('待解锁');
});
