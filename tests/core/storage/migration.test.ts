import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { UsageEvent } from '../../../src/core/types';
import { sanitizeTitle as sanitizeLegacyTitle } from '../../fixtures/usage/legacy-title-v4';

const ts = Date.parse('2026-11-20T03:00:00Z');
const event = (key: string, sessionId: string): UsageEvent => ({
  tool: 'codex', key, sessionId, ts, model: 'gpt-fake', uncachedInput: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 5, reasoning: 0,
});

it('旧版（第 1 版）的库打开时一路升到第 4 版：删旧键的 Codex 老格式记录、清 Codex 和 Claude 的读取进度（审查第 1 轮跟进；第二期）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  const old = UsageStore.open(file);
  old.upsertEvents([event('codex:resp_fake1', 'root-a'), event('codex:root-a:1500', 'root-a')]);
  old.writeClaudeTitle('claude-s1', '修 名字@例子.中国 的问题');
  old.setCursor({ path: 'C:/fake/rollout-1.jsonl', tool: 'codex', headHash: 'h', offset: 10, size: 10, mtimeMs: 1, state: null, lastEventTs: ts });
  old.setCursor({ path: 'C:/fake/claude.jsonl', tool: 'claude', headHash: 'h', offset: 10, size: 10, mtimeMs: 1, state: null, lastEventTs: ts });
  old.close();
  // 退回到第 1 版
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 1;');
  raw.close();

  const store = UsageStore.open(file);
  expect(store.sumByTool(0, ts + 1).codex).toMatchObject({ total: 15, events: 1 });
  // 第 2 版清了 Codex 的进度，第 4 版清了 Claude 的进度（Claude 子代理要重读）
  expect(store.listCursors()).toEqual([]);
  store.close();

  const check = new DatabaseSync(file, { readOnly: true });
  expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4);
  // 第 2 版去过邮箱的 Claude 标题，在第 4 版随 Claude 会话行一起清掉，下次导入时从日志重读（重读时同样去邮箱）
  expect(check.prepare("SELECT COUNT(*) AS n FROM sessions WHERE tool = 'claude'").get()).toEqual({ n: 0 });
  check.close();
});

it('第 3 版的库升到第 4 版：只清 Claude 的会话和读取进度，Codex 的照旧；用量记录一条不少；新表能用', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  const old = UsageStore.open(file);
  old.upsertEvents([event('codex:resp_keep', 'root-c')]);
  old.upsertSession({ tool: 'codex', sessionId: 'root-c', parentSessionId: null, title: null, firstTs: ts, lastTs: ts, lastModel: 'gpt-fake', contextTokens: 10, contextLimit: 100 });
  old.upsertSession({ tool: 'claude', sessionId: 'claude-root', parentSessionId: null, title: null, firstTs: ts, lastTs: ts, lastModel: 'claude-fake', contextTokens: 999, contextLimit: null });
  old.setCursor({ path: 'C:/fake/rollout-2.jsonl', tool: 'codex', headHash: 'h', offset: 10, size: 10, mtimeMs: 1, state: null, lastEventTs: ts });
  old.setCursor({ path: 'C:/fake/claude-2.jsonl', tool: 'claude', headHash: 'h', offset: 10, size: 10, mtimeMs: 1, state: null, lastEventTs: ts });
  old.close();
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 3;');
  raw.close();

  const store = UsageStore.open(file);
  expect(store.sumByTool(0, ts + 1).codex).toMatchObject({ events: 1 });
  expect(store.listCursors().map((c) => c.tool)).toEqual(['codex']);
  expect(store.sessionsActiveSince(0).map((s) => s.tool)).toEqual(['codex']);

  store.setPriceOverride('codex-auto-review', { input: 2e-6, output: 1e-5, cacheRead: null, cacheWrite: null, cacheWrite1h: null }, ts);
  expect(store.listPriceOverrides()).toEqual([
    { model: 'codex-auto-review', updatedAt: ts, rates: { input: 2e-6, output: 1e-5, cacheRead: null, cacheWrite: null, cacheWrite1h: null } },
  ]);
  store.setPriceOverride('codex-auto-review', null, ts);
  expect(store.listPriceOverrides()).toEqual([]);
  store.close();
});

it('新建的库直接升到最新版，再次打开不重复升级', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  const a = UsageStore.open(file);
  a.upsertEvents([event('codex:resp_keep', 'root-b')]);
  a.close();
  const b = UsageStore.open(file);
  expect(b.sumByTool(0, ts + 1).codex).toMatchObject({ events: 1 });
  b.close();
});

it('每次打开第 4 版库时重洗三家的旧标题，保留正常标题和版本号', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  UsageStore.open(file).close();
  const tools = ['antigravity', 'claude', 'codex'];
  const token = 'sk-' + 'a1b2c3d4'.repeat(2); // 合成令牌
  const plainTitle = '账号体系重构';
  {
    using raw = new DatabaseSync(file);
    const insert = raw.prepare('INSERT INTO sessions (tool, sessionId, title) VALUES (?, ?, ?)');
    for (const tool of tools) insert.run(tool, 'legacy', `排查 ${token} 账号：synthetic-${tool}`);
    insert.run('claude', 'private-only', token);
    insert.run('codex', 'plain', plainTitle);
  }

  for (let i = 0; i < 2; i++) {
    UsageStore.open(file).close();
    using check = new DatabaseSync(file, { readOnly: true });
    expect(check.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
    expect(check.prepare('SELECT tool, title FROM sessions WHERE sessionId = ? ORDER BY tool').all('legacy'))
      .toEqual(tools.map((tool) => ({ tool, title: '排查 … 账号：…' })));
    expect(check.prepare('SELECT title FROM sessions WHERE sessionId = ?').get('private-only')).toEqual({ title: null });
    expect(check.prepare('SELECT title FROM sessions WHERE sessionId = ?').get('plain')).toEqual({ title: plainTitle });
  }
});

it('打开第 4 版库时清掉旧标题末尾的令牌碎片，保留普通词和较短标题', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  UsageStore.open(file).close();
  const heading = '字'.repeat(35) + ' ';
  // 6d82f29 的 sanitizeTitle 对 heading 和合成令牌的实际输出，截断后只余前缀和 9 位。
  const legacyTitle = heading + 'sk-' + 'a1b2c3d4a';
  const legacyMarkdownTitle = heading + '_sk-' + 'a1b2c3d4';
  const legacySlackTitle = heading + 'xoxb-a1b2c3d';
  const legacyGitHubTitle = heading + 'ghp_a1b2c3d4';
  expect(Array.from(legacySlackTitle)).toHaveLength(48);
  expect(Array.from(legacyGitHubTitle)).toHaveLength(48);
  const plainTitle = '字'.repeat(41) + ' ask-me';
  const shortTitle = '讨论 sk-';
  const tools = ['claude', 'codex', 'antigravity'] as const;
  {
    using raw = new DatabaseSync(file);
    const insert = raw.prepare('INSERT INTO sessions (tool, sessionId, title) VALUES (?, ?, ?)');
    for (const tool of tools) {
      insert.run(tool, 'clipped', legacyTitle);
      insert.run(tool, 'clipped-markdown', legacyMarkdownTitle);
    }
    insert.run('codex', 'clipped-slack', legacySlackTitle);
    insert.run('codex', 'clipped-github', legacyGitHubTitle);
    insert.run('codex', 'plain', plainTitle);
    insert.run('codex', 'short', shortTitle);
  }

  const store = UsageStore.open(file);
  try {
    for (const tool of tools) {
      expect.soft(store.rootSessionDetails(tool, 'clipped').title, tool).toBe(heading + '…');
      expect.soft(store.rootSessionDetails(tool, 'clipped-markdown').title, tool).toBe(heading + '_…');
    }
    expect(store.rootSessionDetails('codex', 'clipped-slack').title).toBe(heading + '…');
    expect(store.rootSessionDetails('codex', 'clipped-github').title).toBe(heading + '…');
    expect(store.rootSessionDetails('codex', 'plain').title).toBe(plainTitle);
    expect(store.rootSessionDetails('codex', 'short').title).toBe(shortTitle);
  } finally {
    store.close();
  }
});

const legacyToken = 'sk-' + 'a1b2c3d4'.repeat(4); // 合成令牌

function seedLegacyTitles(db: DatabaseSync): void {
  db.exec('PRAGMA secure_delete = OFF; BEGIN IMMEDIATE');
  const insert = db.prepare("INSERT INTO sessions (tool, sessionId, title) VALUES ('codex', ?, ?)");
  for (let i = 0; i < 100; i++) {
    const title = i < 20 ? `合成标题 ${legacyToken}` : `普通标题 ${i}`;
    insert.run(`synthetic-${i}`, sanitizeLegacyTitle(title));
  }
  // 让旧标题同时留在主库及 WAL，保留打开的连接以便关掉 UsageStore 后仍能读 WAL。
  db.exec('COMMIT; PRAGMA wal_checkpoint(PASSIVE)');
}

it('重洗旧标题后，主库和 WAL 的原始字节里都没有合成令牌', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  UsageStore.open(file).close();
  using raw = new DatabaseSync(file);
  seedLegacyTitles(raw);
  const containsToken = async (path: string) => (await readFile(path)).includes(legacyToken);
  expect(await containsToken(file)).toBe(true);
  expect(await containsToken(file + '-wal')).toBe(true);

  UsageStore.open(file).close();

  expect(raw.prepare('SELECT count(*) AS n FROM sessions WHERE instr(title, ?) > 0').get(legacyToken)).toEqual({ n: 0 });
  expect(raw.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 100 });
  expect.soft(await containsToken(file), '主库').toBe(false);
  expect(await readFile(file + '-wal')).toHaveLength(0);
});

it.each([
  '普通标题',
  'Review the default email preview for footer_xoxo',
])('重开没有待重洗标题的库时原样保留标题和空闲页（%s）', async (title) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  UsageStore.open(file).close();
  using raw = new DatabaseSync(file);
  raw.prepare("INSERT INTO sessions (tool, sessionId, title) VALUES ('codex', 'plain', ?)").run(title);
  raw.exec(`
    CREATE TABLE discarded (payload BLOB);
    INSERT INTO discarded VALUES (zeroblob(131072));
    DROP TABLE discarded;
  `);
  const before = raw.prepare('PRAGMA freelist_count').get();
  expect(before?.freelist_count).toBeGreaterThan(0);

  UsageStore.open(file).close();

  expect.soft(raw.prepare("SELECT title FROM sessions WHERE sessionId = 'plain'").get()).toEqual({ title });
  expect(raw.prepare('PRAGMA freelist_count').get()).toEqual(before);
});

it('VACUUM 失败时仍打开库，下一次打开能清除旧页', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  UsageStore.open(file).close();
  using raw = new DatabaseSync(file);
  seedLegacyTitles(raw);

  const exec = DatabaseSync.prototype.exec;
  const failVacuum = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    if (sql === 'VACUUM') throw new Error('synthetic busy database');
    exec.call(this, sql);
  });
  try {
    UsageStore.open(file).close();
  } finally {
    failVacuum.mockRestore();
  }
  expect(raw.prepare('SELECT count(*) AS n FROM sessions WHERE instr(title, ?) > 0').get(legacyToken)).toEqual({ n: 0 });
  expect((await readFile(file + '-wal')).includes(legacyToken)).toBe(true);

  UsageStore.open(file).close();

  expect((await readFile(file)).includes(legacyToken)).toBe(false);
  expect(await readFile(file + '-wal')).toHaveLength(0);
});

it('重新打开第 4 版用量库时只清除越界的开始和活动时间', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  UsageStore.open(file).close();
  const min = Date.UTC(2000, 0, 1);
  const max = 8_640_000_000_000_000;
  {
    using raw = new DatabaseSync(file);
    const insert = raw.prepare('INSERT INTO sessions (tool, sessionId, firstTs, lastTs) VALUES (?, ?, ?, ?)');
    insert.run('claude', 'before-min', min - 1, min - 1);
    insert.run('codex', 'after-max', max + 1, max + 1);
    insert.run('claude', 'first-valid', min, max + 1);
    insert.run('codex', 'last-valid', min - 1, max);
    insert.run('antigravity', 'normal', ts - 30_000, ts);
    insert.run('antigravity', 'no-times', null, null);
  }

  const now = vi.spyOn(Date, 'now').mockReturnValue(ts);
  try {
    UsageStore.open(file).close();
  } finally {
    now.mockRestore();
  }

  using check = new DatabaseSync(file, { readOnly: true });
  expect(check.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
  expect(check.prepare('SELECT sessionId, firstTs, lastTs FROM sessions ORDER BY sessionId').all()).toEqual([
    { sessionId: 'after-max', firstTs: null, lastTs: null },
    { sessionId: 'before-min', firstTs: null, lastTs: null },
    { sessionId: 'first-valid', firstTs: min, lastTs: null },
    { sessionId: 'last-valid', firstTs: null, lastTs: max },
    { sessionId: 'no-times', firstTs: null, lastTs: null },
    { sessionId: 'normal', firstTs: ts - 30_000, lastTs: ts },
  ]);
});

it('打开库时把 Antigravity 内部别名下存的用量改到基础模型上，其他工具的同名记录不动', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-alias-'));
  const file = join(dir.path, 'usage.db');
  const old = UsageStore.open(file);
  old.upsertEvents([
    { ...event('antigravity:s:1', 's'), tool: 'antigravity', model: 'gemini-4-neon-control' },
    { ...event('antigravity:s:2', 's'), tool: 'antigravity', model: 'gemini-4-argon-trial' },
    { ...event('antigravity:s:3', 's'), tool: 'antigravity', model: 'gemini-4-neon' },
    { ...event('antigravity:s:4', 's'), tool: 'antigravity', model: 'gemini-4-neon-b' },
    { ...event('antigravity:s:5', 's'), tool: 'antigravity', model: 'gemini-4-neon-s' },
    { ...event('zed:s:1', 's'), tool: 'zed', model: 'gemini-4-neon-control' },
  ]);
  old.close();
  const store = UsageStore.open(file);
  expect(store.modelTokenTotals()).toEqual([
    { tool: 'antigravity', model: 'gemini-4-neon', tokens: 60 },
    { tool: 'antigravity', model: 'gemini-4-argon', tokens: 15 },
    { tool: 'zed', model: 'gemini-4-neon-control', tokens: 15 },
  ]);
  store.close();
});
