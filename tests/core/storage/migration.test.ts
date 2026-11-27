import { mkdtempDisposable } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { UsageEvent } from '../../../src/core/types';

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
  const plainTitle = '字'.repeat(41) + ' ask-me';
  const shortTitle = '讨论 sk-';
  const tools = ['claude', 'codex', 'antigravity'] as const;
  {
    using raw = new DatabaseSync(file);
    const insert = raw.prepare('INSERT INTO sessions (tool, sessionId, title) VALUES (?, ?, ?)');
    for (const tool of tools) insert.run(tool, 'clipped', legacyTitle);
    insert.run('codex', 'plain', plainTitle);
    insert.run('codex', 'short', shortTitle);
  }

  const store = UsageStore.open(file);
  try {
    for (const tool of tools) expect.soft(store.rootSessionDetails(tool, 'clipped').title, tool).toBe(heading + '…');
    expect(store.rootSessionDetails('codex', 'plain').title).toBe(plainTitle);
    expect(store.rootSessionDetails('codex', 'short').title).toBe(shortTitle);
  } finally {
    store.close();
  }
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
