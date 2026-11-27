import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { AntigravitySummaries } from '../../../src/core/ingest/antigravity-summaries';
import { CodexTitles } from '../../../src/core/ingest/codex-titles';
import { createLogDecoder } from '../../../src/core/ingest/log-records';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { jsonl, makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

const titles = [
  { id: 'private-title', input: 'Check account_id=123456789 org-id: abc123', expected: 'Check … …' },
  { id: 'only-account', input: 'account_uuid = 9f3e…', expected: null },
  { id: 'accounting', input: '修复 accounting 报表', expected: '修复 accounting 报表' },
  { id: 'organize', input: 'organize 文件', expected: 'organize 文件' },
  // Gemini 复核第 3 条：驼峰、带前缀、user / tenant / uid 的「字段=值」，以及路径里的系统用户名
  { id: 'camel', input: 'Check accountId=123 now', expected: 'Check … now' },
  { id: 'prefixed', input: 'AGY_ACCOUNT=foo 修 billing_account: x9', expected: '… 修 …' },
  { id: 'user-keys', input: 'user_id=42 tenant_id: t-9 uid:7 fix', expected: '… … … fix' },
  { id: 'win-path', input: String.raw`打开 C:\Users\someone\proj 看看`, expected: String.raw`打开 …\proj 看看` },
  { id: 'unix-path', input: '看 /home/someone/x 和 /Users/someone/y', expected: '看 …/x 和 …/y' },
  { id: 'plain-words', input: '修复 user 登录 userId 字段 tenant 迁移', expected: '修复 user 登录 userId 字段 tenant 迁移' },
  { id: 'double-quotes', input: 'Check {"account_id":"123456789"}', expected: 'Check {…}' },
  { id: 'quoted-email', input: 'Check {"userId":"someone@example.com abc 123","x":1}', expected: 'Check {…,"x":1}' },
  { id: 'single-quotes', input: "cfg 'org-id' = 'abc 123' ok", expected: 'cfg … ok' },
  { id: 'unquoted-comma', input: '{"userId": 42, "x": 1}', expected: '{…, "x": 1}' },
  { id: 'backticks', input: 'cfg [`billing_account` = `abc 123`, uid=42]', expected: 'cfg […, …]' },
  { id: 'unquoted-brace', input: '{"uid":42}', expected: '{…}' },
  { id: 'quoted-only', input: "'tenant-id' : 'abc 123'", expected: null },
  { id: 'win-quoted-end', input: String.raw`Open "C:\Users\Jane" then read src/utils.ts`, expected: 'Open "…" then read src/utils.ts' },
  { id: 'win-single-quoted-end', input: String.raw`Open 'C:\Users\Jane' then read src/utils.ts`, expected: "Open '…' then read src/utils.ts" },
  { id: 'win-quoted-apostrophe', input: String.raw`Open "C:\Users\Xena'Synthetic\repo"`, expected: String.raw`Open "…\repo"` },
  { id: 'mac-apostrophe', input: "Open /Users/O'Brien/repo", expected: 'Open …/repo' },
  { id: 'win-apostrophe-end', input: String.raw`Open C:\Users\O'Brien`, expected: 'Open …' },
  { id: 'home-single-quote-mixed', input: "Open '/home/Jane\"Doe `Team' then read src/utils.ts", expected: "Open '…' then read src/utils.ts" },
  { id: 'home-backtick-mixed', input: "Open `/Users/O'Brien\"Doe/repo`", expected: 'Open `…/repo`' },
  { id: 'home-single-quote', input: "Open '/home/jane' then read src/utils.ts", expected: "Open '…' then read src/utils.ts" },
  { id: 'home-backtick', input: 'Open `/Users/jane` then read src/utils.ts', expected: 'Open `…` then read src/utils.ts' },
  { id: 'win-space', input: String.raw`Open "C:\Users\Jane Doe\repo"`, expected: String.raw`Open "…\repo"` },
  { id: 'mac-space', input: 'Open /Users/Jane Doe/repo', expected: 'Open …/repo' },
  { id: 'path-email', input: 'Open "/Users/someone@example.com Doe/repo"', expected: 'Open "…/repo"' },
  { id: 'linux-space', input: 'Open /home/jane doe/x', expected: 'Open …/x' },
  { id: 'path-end', input: 'Open /home/jane later today', expected: 'Open … later today' },
  { id: 'home-path-user-id', input: "Open /home/demo user_id='team/synthetic'", expected: 'Open … …' },
  { id: 'win-path-account-id', input: String.raw`Open C:\Users\demo account_id: team/x`, expected: 'Open … …' },
  { id: 'plain-user', input: '修复 user 登录', expected: '修复 user 登录' },
  { id: 'plain-userid', input: 'userId 字段说明', expected: 'userId 字段说明' },
  { id: 'plain-tenant', input: 'tenant 迁移', expected: 'tenant 迁移' },
  { id: 'plain-users', input: 'look at Users guide', expected: 'look at Users guide' },
];

it('Claude 导入清洗账号和组织字段的值，保留普通文字', () => {
  const store = UsageStore.open(':memory:');
  try {
    const decoder = createLogDecoder(store, 'claude', 'synthetic.jsonl', null);
    for (const { id, input } of titles) decoder.consume({ type: 'custom-title', sessionId: id, customTitle: input });
    decoder.flush();

    for (const { id, expected } of titles) expect.soft(store.rootSessionDetails('claude', id).title, id).toBe(expected);
  } finally {
    store.close();
  }
});

it('GPT 标题同步清洗账号和组织字段的值，保留普通文字', async () => {
  const directory = makeTempDirectory();
  const store = UsageStore.open(':memory:');
  try {
    const file = join(directory, 'session_index.jsonl');
    writeFileSync(file, jsonl(...titles.map(({ id, input }) => ({ id, thread_name: input }))), 'utf8');
    expect(await new CodexTitles({ store, file }).sync()).toBe(titles.length);

    for (const { id, expected } of titles) expect.soft(store.rootSessionDetails('codex', id).title, id).toBe(expected);
  } finally {
    store.close();
    removeTempDirectory(directory);
  }
});

it('Gemini 摘要同步清洗带引号的账号字段和带空格的用户目录，保留普通文字', async () => {
  const directory = makeTempDirectory();
  const store = UsageStore.open(':memory:');
  const file = join(directory, 'conversation_summaries.db');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, status TEXT
      )
    `);
    const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)');
    for (const { id, input } of titles) insert.run(id, input);

    expect(await new AntigravitySummaries({ store, file }).sync()).toEqual({ opened: true, updated: titles.length });
    for (const { id, expected } of titles) expect.soft(store.rootSessionDetails('antigravity', id).title, id).toBe(expected);
  } finally {
    db.close();
    store.close();
    removeTempDirectory(directory);
  }
});
