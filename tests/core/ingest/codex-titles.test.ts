import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CodexTitles } from '../../../src/core/ingest/codex-titles';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { jsonl, makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

it('清洗标题，跳过坏行和无关字段，同 id 使用文件内最后一个标题', async () => {
  const directory = makeTempDirectory();
  const store = UsageStore.open(':memory:');
  try {
    const file = join(directory, 'session_index.jsonl');
    const messages: string[] = [];
    const titles = new CodexTitles({ store, file, log: (line) => messages.push(line) });
    expect(await titles.sync()).toBe(0);
    store.writeSessionTitle('codex', 'cleared', '已有标题');
    store.writeSessionTitle('claude', 'first', 'Claude 自己的标题');
    writeFileSync(file,
      jsonl({ id: 'first', thread_name: '旧标题' }, null, { id: 'bad-shape', thread_name: 42 })
      + '{bad json private@example.test\r\n'
      + jsonl(
        { id: 'first', thread_name: '实现 名字@例子.中国', unrelated: { title: '不读取' } },
        { id: 'cleared', thread_name: 'private@example.test' },
      )
      + JSON.stringify({ id: 'long', thread_name: '修'.repeat(55) }),
      'utf8',
    );
    expect(await titles.sync()).toBe(3);
    expect(store.rootSessionDetails('codex', 'first')).toMatchObject({ title: '实现 …', firstTs: null });
    expect(store.rootSessionDetails('codex', 'cleared').title).toBeNull();
    expect(store.rootSessionDetails('codex', 'long').title).toBe('修'.repeat(48));
    expect(store.rootSessionDetails('claude', 'first').title).toBe('Claude 自己的标题');
    expect(messages.join('\n')).not.toContain('private@example.test');
  } finally {
    store.close();
    removeTempDirectory(directory);
  }
});

it('索引文件没变时不重写，大小或修改时间单独变化都会读', async () => {
  const directory = makeTempDirectory();
  const store = UsageStore.open(':memory:');
  try {
    const file = join(directory, 'session_index.jsonl');
    const time = new Date(2026, 10, 25, 12);
    const titles = new CodexTitles({ store, file });
    const write = (thread_name: string, mtime: Date) => {
      writeFileSync(file, jsonl({ id: 'thread', thread_name }), 'utf8');
      utimesSync(file, mtime, mtime);
    };
    write('one', time);
    expect(await titles.sync()).toBe(1);
    store.writeSessionTitle('codex', 'thread', '已是最新');
    expect(await titles.sync()).toBe(0);
    expect(store.rootSessionDetails('codex', 'thread').title).toBe('已是最新');
    write('longer', time);
    expect(await titles.sync()).toBe(1);
    expect(store.rootSessionDetails('codex', 'thread').title).toBe('longer');
    write('change', new Date(time.getTime() + 10_000));
    expect(await titles.sync()).toBe(1);
    expect(store.rootSessionDetails('codex', 'thread').title).toBe('change');
  } finally {
    store.close();
    removeTempDirectory(directory);
  }
});
