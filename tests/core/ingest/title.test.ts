import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CodexTitles } from '../../../src/core/ingest/codex-titles';
import { createLogDecoder } from '../../../src/core/ingest/log-records';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { jsonl, makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

const titles = [
  { id: 'private-title', input: 'Check account_id=123456789 org-id: abc123', expected: 'Check … …' },
  { id: 'only-account', input: 'account_uuid = 9f3e…', expected: null },
  { id: 'accounting', input: '修复 accounting 报表', expected: '修复 accounting 报表' },
  { id: 'organize', input: 'organize 文件', expected: 'organize 文件' },
];

it('Claude 导入清洗账号和组织字段的值，保留普通文字', () => {
  const store = UsageStore.open(':memory:');
  try {
    const decoder = createLogDecoder(store, 'claude', 'synthetic.jsonl', null);
    for (const { id, input } of titles) decoder.consume({ type: 'custom-title', sessionId: id, customTitle: input });
    decoder.flush();

    for (const { id, expected } of titles) expect(store.rootSessionDetails('claude', id).title).toBe(expected);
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

    for (const { id, expected } of titles) expect(store.rootSessionDetails('codex', id).title).toBe(expected);
  } finally {
    store.close();
    removeTempDirectory(directory);
  }
});
