import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { AntigravitySummaries } from '../../../src/core/ingest/antigravity-summaries';
import { CodexTitles } from '../../../src/core/ingest/codex-titles';
import { createLogDecoder } from '../../../src/core/ingest/log-records';
import { sanitizeTitle } from '../../../src/core/ingest/title';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { jsonl, makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

// 此表中的账号、路径和令牌都是合成数据。
const hex = 'a1b2c3d4'.repeat(4);
const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
const jwtPayload = Buffer.from(JSON.stringify({ sub: 'fake' })).toString('base64url');
const jwtData = `${jwtHeader}.${jwtPayload}`;
const jwtSignature = createHmac('sha256', 'synthetic-signing-key').update(jwtData).digest('base64url');
const jwt = `${jwtData}.${jwtSignature}`;
const shortTokenTitle = '字'.repeat(35) + ' sk-' + hex.slice(0, 9);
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
  { id: 'path-end', input: 'Open /home/jane later today', expected: 'Open …' },
  { id: 'home-path-user-id', input: "Open /home/demo user_id='team/synthetic'", expected: 'Open … …' },
  { id: 'win-path-account-id', input: String.raw`Open C:\Users\demo account_id: team/x`, expected: 'Open … …' },
  { id: 'plain-user', input: '修复 user 登录', expected: '修复 user 登录' },
  { id: 'plain-userid', input: 'userId 字段说明', expected: 'userId 字段说明' },
  { id: 'plain-tenant', input: 'tenant 迁移', expected: 'tenant 迁移' },
  { id: 'plain-users', input: 'look at Users guide', expected: 'look at Users guide' },
  { id: 'sk', input: '修复 sk-' + hex, expected: '修复 …' },
  { id: 'sk-project', input: '修复 sk-proj-' + hex.slice(0, 16), expected: '修复 …' },
  { id: 'sk-anthropic', input: '修复 sk-ant-' + hex.slice(0, 16), expected: '修复 …' },
  { id: 'sk-short', input: '讨论 sk-proj-short12', expected: '讨论 sk-proj-short12' },
  { id: 'sk-short-new-title', input: shortTokenTitle, expected: shortTokenTitle },
  { id: 'github', input: 'ghp_' + 'abc123'.repeat(6) + '的权限', expected: '… 的权限' },
  { id: 'github-short-format', input: '修复 ghs_' + 'abcdef'.repeat(4), expected: '修复 …' },
  { id: 'github-pat', input: '权限 github_pat_' + 'abc_'.repeat(5), expected: '权限 …' },
  { id: 'slack', input: '撤销 xoxb-synthetic-12', expected: '撤销 …' },
  { id: 'aws', input: '撤销 AKIA' + 'A9'.repeat(8), expected: '撤销 …' },
  { id: 'aws-session', input: '撤销 ASIA' + 'A9'.repeat(8), expected: '撤销 …' },
  { id: 'google', input: '撤销 AIza' + 'a1_Z-'.repeat(6), expected: '撤销 …' },
  { id: 'jwt', input: '看 eyJhbGciOi.eyJzdWIiOi.c2ln 过期', expected: '看 … 过期' },
  { id: 'jwt-empty-signature', input: '看 eyJhbGciOi.eyJzdWIiOi. 过期', expected: '看 … 过期' },
  { id: 'jwt-hs256', input: `看 ${jwt} 过期`, expected: '看 … 过期' },
  { id: 'jwt-assignment', input: `看 JWT=${jwt} 过期`, expected: '看 JWT=… 过期' },
  { id: 'jwt-bearer', input: `看 Bearer ${jwt} 过期`, expected: '看 Bearer … 过期' },
  { id: 'jwt-auth', input: `看 auth=${jwt} 过期`, expected: '看 auth=… 过期' },
  { id: 'jwt-markdown-italic', input: `看 _${jwt}_ 过期`, expected: '看 _… 过期' },
  { id: 'jwt-markdown-assignment', input: `看 JWT=_${jwt}_ 过期`, expected: '看 JWT=_… 过期' },
  { id: 'jwt-markdown-star', input: `看 *${jwt}* 过期`, expected: '看 *…* 过期' },
  { id: 'sk-markdown', input: '看 _sk-' + hex.slice(0, 16) + '_ 过期', expected: '看 _… 过期' },
  { id: 'github-markdown', input: '看 **ghp_' + 'abc'.repeat(7) + '** 过期', expected: '看 **…** 过期' },
  { id: 'aws-markdown-strike', input: '看 ~~AKIA' + 'A9'.repeat(8) + '~~ 过期', expected: '看 ~~…~~ 过期' },
  { id: 'aws-markdown-italic', input: '看 _AKIA' + 'A9'.repeat(8) + '_ 过期', expected: '看 _…_ 过期' },
  { id: 'slack-markdown', input: '看 _xoxb-' + 'd5'.repeat(4) + '_ 过期', expected: '看 _… 过期' },
  { id: 'google-markdown', input: '看 _AIza' + 'Ab'.repeat(15) + '_ 过期', expected: '看 _… 过期' },
  { id: 'plain-snake-case', input: 'snake_case_name', expected: 'snake_case_name' },
  { id: 'plain-skill', input: 'my_skill', expected: 'my_skill' },
  { id: 'plain-hyphen', input: 'desk-top', expected: 'desk-top' },
  { id: 'long-token', input: '撤销 ' + 'aB0123456789_Z+-'.repeat(2) + '/=', expected: '撤销 …' },
  { id: 'long-letters', input: '查看 ' + 'abCD'.repeat(8), expected: '查看 ' + 'abCD'.repeat(8) },
  { id: 'clipped-uuid', input: '字'.repeat(11) + ' 00000000-1111-2222-3333-444444444444x', expected: '字'.repeat(11) + ' …' },
  { id: 'zh-account', input: '账号：synthetic-user 登录失败', expected: '账号：… 登录失败' },
  { id: 'zh-org', input: '组织ID=org-42 迁移', expected: '组织ID=… 迁移' },
  { id: 'zh-quote', input: '用户名 = “合成 用户”（失败）', expected: '用户名 = … （失败）' },
  { id: 'account-id', input: 'Account ID: 1234 5678 issue', expected: 'Account ID: … 5678 issue' },
  { id: 'username', input: 'username=synthetic fix', expected: 'username=… fix' },
  { id: 'quoted-user-name', input: 'User_Name = "Synthetic Person", check', expected: 'User_Name = …, check' },
  { id: 'access-key', input: '(ACCESS-KEY = synthetic-1); retry', expected: '(ACCESS-KEY = …); retry' },
  { id: 'api-key-camel', input: '改掉 apiKey=synthetic-1', expected: '改掉 apiKey=…' },
  { id: 'password', input: 'password=synthetic-1；重试', expected: 'password=…；重试' },
  { id: 'win-space-end', input: String.raw`Open C:\Users\Jane Doe`, expected: 'Open …' },
  { id: 'mac-space-end', input: 'Open /Users/Jane Doe', expected: 'Open …' },
  { id: 'linux-space-end', input: 'Open /home/jane doe', expected: 'Open …' },
  { id: 'plain-zh-account', input: '账号体系重构', expected: '账号体系重构' },
  { id: 'plain-zh-username', input: '用户名校验规则', expected: '用户名校验规则' },
  { id: 'plain-token', input: 'token 用量统计', expected: 'token 用量统计' },
  { id: 'plain-source-path', input: 'src/core/ingest/title.ts', expected: 'src/core/ingest/title.ts' },
  { id: 'plain-models', input: 'gpt-6.2-sol 和 claude-opus-5-5 对比', expected: 'gpt-6.2-sol 和 claude-opus-5-5 对比' },
];

it('清洗后的标题再次清洗，结果不变', () => {
  for (const { id, input } of titles) {
    const clean = sanitizeTitle(input);
    expect.soft(clean === null ? null : sanitizeTitle(clean), id).toBe(clean);
  }
});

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
    // 放进一个事务：逐条落盘在 GitHub 的机器上会超过 5 秒
    db.exec('BEGIN');
    for (const { id, input } of titles) insert.run(id, input);
    db.exec('COMMIT');

    expect(await new AntigravitySummaries({ store, file }).sync()).toEqual({ opened: true, updated: titles.length });
    for (const { id, expected } of titles) expect.soft(store.rootSessionDetails('antigravity', id).title, id).toBe(expected);
  } finally {
    db.close();
    store.close();
    removeTempDirectory(directory);
  }
});
