import { mkdtempDisposable } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { UsageEvent } from '../../../src/core/types';

const ts = Date.parse('2026-11-20T03:00:00Z');
const event = (key: string, sessionId: string): UsageEvent => ({
  tool: 'codex', key, sessionId, ts, model: 'gpt-fake', uncachedInput: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 5, reasoning: 0,
});

it('旧版（第 1 版）的库打开时升级：删旧键的 Codex 老格式记录、清 Codex 读取进度、标题重新去邮箱（审查第 1 轮跟进）', async () => {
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
  expect(store.listCursors().map((c) => c.tool)).toEqual(['claude']);
  store.close();

  const check = new DatabaseSync(file, { readOnly: true });
  expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
  const title = (check.prepare("SELECT title FROM sessions WHERE sessionId = 'claude-s1'").get() as { title: string }).title;
  expect(title).not.toContain('@');
  expect(title).toContain('修');
  check.close();
});

it('新建的库直接是第 2 版，再次打开不重复升级', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-migrate-'));
  const file = join(dir.path, 'usage.db');
  const a = UsageStore.open(file);
  a.upsertEvents([event('codex:resp_keep', 'root-b')]);
  a.close();
  const b = UsageStore.open(file);
  expect(b.sumByTool(0, ts + 1).codex).toMatchObject({ events: 1 });
  b.close();
});
