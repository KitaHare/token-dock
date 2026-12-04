import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseZedTime, ZedThreadsIngest } from '../../../src/core/ingest/zed-threads';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

interface Thread {
  id: string;
  summary?: string;
  updatedAt: string;
  createdAt?: string;
  parentId?: string | null;
  json: Record<string, unknown>;
  dataType?: 'zstd' | 'json';
}

const deepseek = { provider: 'deepseek', model: 'deepseek-v4-flash' };

describe('ZedThreadsIngest', () => {
  let directory: string;
  let file: string;
  let store: UsageStore;
  let zed: DatabaseSync;
  let ingest: ZedThreadsIngest;

  function save(thread: Thread): void {
    const text = JSON.stringify({ version: '0.3.0', title: '不入库的标题字段', messages: [{ User: { id: 'm', content: ['对话内容不入库'] } }], ...thread.json });
    const data = thread.dataType === 'json' ? Buffer.from(text) : zstdCompressSync(Buffer.from(text));
    zed.prepare(`
      INSERT INTO threads (id, summary, updated_at, data_type, data, parent_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at, data_type = excluded.data_type, data = excluded.data
    `).run(thread.id, thread.summary ?? '', thread.updatedAt, thread.dataType ?? 'zstd', data, thread.parentId ?? null, thread.createdAt ?? thread.updatedAt);
  }

  function events() {
    const db = new DatabaseSync(join(directory, 'usage.db'), { readOnly: true });
    try {
      return db.prepare(`
        SELECT key, sessionId, ts, model, uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output, reasoning
        FROM usage_events WHERE tool = 'zed' ORDER BY ts, key
      `).all();
    } finally {
      db.close();
    }
  }

  beforeEach(() => {
    directory = makeTempDirectory();
    file = join(directory, 'threads.db');
    store = UsageStore.open(join(directory, 'usage.db'));
    zed = new DatabaseSync(file);
    zed.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at TEXT NOT NULL, data_type TEXT NOT NULL, data BLOB NOT NULL,
        parent_id TEXT, folder_paths TEXT, folder_paths_order TEXT, created_at TEXT
      );
    `);
    ingest = new ZedThreadsIngest({ store, file });
  });

  afterEach(() => {
    if (zed.isOpen) zed.close();
    store.close();
    removeTempDirectory(directory);
  });

  it('按累计用量记一笔，时间取更新时间；模型带上提供方，标题过隐私过滤', async () => {
    save({
      id: 't1', summary: '修 bug 给 someone@example.com', createdAt: '2026-08-16T11:21:00.276988700+00:00', updatedAt: '2026-08-16T11:25:39.361290900+00:00',
      json: { model: deepseek, cumulative_token_usage: { input_tokens: 439_727, output_tokens: 22_351, cache_read_input_tokens: 100 } },
    });

    expect(await ingest.poll()).toEqual({ inserted: 1, activityChanged: true });
    expect(events()).toEqual([{
      key: 'zed:t1:0', sessionId: 't1', ts: Date.parse('2026-08-16T11:25:39.361Z'), model: 'deepseek/deepseek-v4-flash',
      uncachedInput: 439_727, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 100, output: 22_351, reasoning: 0,
    }]);
    const session = store.sessionsActiveSince(0).find((s) => s.sessionId === 't1');
    expect(session).toMatchObject({
      tool: 'zed', parentSessionId: null, firstTs: Date.parse('2026-08-16T11:21:00.276Z'), lastTs: Date.parse('2026-08-16T11:25:39.361Z'),
      lastModel: 'deepseek/deepseek-v4-flash',
    });
    expect(session?.title).not.toContain('someone@example.com');
    expect(JSON.stringify(events())).not.toContain('对话内容');
  });

  it('接着用时只把多出来的部分按新的更新时间记一笔；库没变不重读', async () => {
    save({ id: 't1', updatedAt: '2026-08-16T11:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 1000, output_tokens: 10 } } });
    await ingest.poll();
    expect(await ingest.poll()).toEqual({ inserted: 0, activityChanged: false });

    save({ id: 't1', updatedAt: '2026-08-17T09:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 1500, output_tokens: 40 } } });
    expect(await ingest.poll()).toEqual({ inserted: 1, activityChanged: true });
    expect(events()).toMatchObject([
      { key: 'zed:t1:0', ts: Date.parse('2026-08-16T11:00:00Z'), uncachedInput: 1000, output: 10 },
      { key: 'zed:t1:1010', ts: Date.parse('2026-08-17T09:00:00Z'), uncachedInput: 500, output: 30 },
    ]);
    expect(store.sumByTool(0, Date.parse('2027-01-01')).zed).toMatchObject({ total: 1540, events: 2 });
  });

  it('游标丢了从头重读也不会重复记', async () => {
    save({ id: 't1', updatedAt: '2026-08-16T11:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 1000, output_tokens: 10 } } });
    await ingest.poll();
    save({ id: 't1', updatedAt: '2026-08-17T09:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 1500, output_tokens: 40 } } });
    await ingest.poll();

    const cursors = new DatabaseSync(join(directory, 'usage.db'));
    cursors.exec("DELETE FROM file_cursors WHERE tool = 'zed'");
    cursors.close();
    expect(await new ZedThreadsIngest({ store, file }).poll()).toEqual({ inserted: 0, activityChanged: false });
    expect(store.sumByTool(0, Date.parse('2027-01-01')).zed).toMatchObject({ total: 1540, events: 2 });
  });

  it('旧版本没记累计值时取各轮最后一次请求之和；Zed 托管的模型用原名；不压缩的 JSON 也读', async () => {
    save({
      id: 'old', updatedAt: '2026-03-18T13:28:26.337799800+00:00', dataType: 'json',
      json: {
        model: { provider: 'zed.dev', model: 'claude-sonnet-4-6' }, cumulative_token_usage: {},
        request_token_usage: { a: { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 7 }, b: { input_tokens: 200, output_tokens: 6 } },
      },
    });

    await ingest.poll();
    expect(events()).toMatchObject([{ key: 'zed:old:0', model: 'claude-sonnet-4-6', uncachedInput: 300, cacheWrite5m: 7, output: 11 }]);
  });

  it('子代理的对话归到根对话，会话记下上级', async () => {
    save({ id: 'root', updatedAt: '2026-09-01T00:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 10 } } });
    save({ id: 'child', parentId: 'root', updatedAt: '2026-09-01T00:01:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 20 } } });
    save({ id: 'grandchild', parentId: 'child', updatedAt: '2026-09-01T00:02:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 30 } } });

    await ingest.poll();
    expect(events().map(({ key, sessionId }) => [key, sessionId])).toEqual([
      ['zed:root:0', 'root'], ['zed:child:0', 'root'], ['zed:grandchild:0', 'root'],
    ]);
    const sessions = store.sessionsActiveSince(0).filter((s) => s.tool === 'zed');
    expect(Object.fromEntries(sessions.map((s) => [s.sessionId, s.parentSessionId]))).toEqual({ root: null, child: 'root', grandchild: 'child' });
  });

  it('对话 id 里的 _ 和 % 不会让已记用量算到别的对话上', async () => {
    save({ id: 'a_b', updatedAt: '2026-09-01T00:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 10 } } });
    save({ id: 'aXb', updatedAt: '2026-09-01T00:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 10 } } });

    expect(await ingest.poll()).toMatchObject({ inserted: 2 });
  });

  it('解不开的行跳过，其他照读；没有对话库时什么都不做', async () => {
    zed.prepare("INSERT INTO threads (id, summary, updated_at, data_type, data) VALUES ('bad', '', '2026-09-01T00:00:00Z', 'zstd', X'00010203')").run();
    save({ id: 'good', updatedAt: '2026-09-01T00:00:00Z', json: { model: deepseek, cumulative_token_usage: { input_tokens: 10 } } });
    expect(await ingest.poll()).toMatchObject({ inserted: 1 });

    const missing = new ZedThreadsIngest({ store, file: join(directory, 'missing', 'threads.db') });
    expect(await missing.poll()).toEqual({ inserted: 0, activityChanged: false });
  });

  it('解析 9 位小数秒的时间', () => {
    expect(parseZedTime('2026-03-12T02:19:56.029677100+00:00')).toBe(Date.parse('2026-03-12T02:19:56.029Z'));
    expect(parseZedTime('2026-09-21T09:41:58+08:00')).toBe(Date.parse('2026-09-21T01:41:58Z'));
    expect(parseZedTime('不是时间')).toBeNull();
    expect(parseZedTime(null)).toBeNull();
  });
});
