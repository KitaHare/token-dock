import { appendFile, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrokIngest } from '../../../src/core/ingest/grok';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const DAY = Date.UTC(2026, 11, 28);
const at = (seconds: number) => new Date(DAY + seconds * 1000).toISOString();

function turn(turnId: string, seconds: number, modelUsage: Record<string, [input: number, cached: number, output: number]>) {
  return {
    turnId, endedAt: at(seconds),
    modelUsage: Object.fromEntries(Object.entries(modelUsage).map(([model, [inputTokens, cachedReadTokens, outputTokens]]) =>
      [model, { inputTokens, cachedReadTokens, cacheCreationTokens: 0, outputTokens, reasoningTokens: 3 }])),
  };
}
const routing = (session: string, turnId: string) =>
  `@anysphere/agent-host:turn-routing: Selected Agent Host turn runtime {"runtime":"managed-local","conversationId":"${session}","generationUUID":"${turnId}"}\n`;
const invocation = (turnId: string, n: number) => `[agent-harness] gen static: RunInference invocation=${turnId}-${n}-abcd\n`;
const details = (seconds: number, input: number, cached: number, output: number) =>
  `${at(seconds)} DEBUG Setting token details for client token ring meta={modelName: "grok-4.7", usedTokens: ${input + output}, maxTokens: 256000, inputTokens: ${input}, outputTokens: ${output}, cacheReadTokens: ${cached}, cacheWriteTokens: 0}\n`;

describe('Grok Build 用量导入', () => {
  let dir: string;
  let store: UsageStore;
  let ingest: GrokIngest;

  function rows(sql: string): Record<string, string | number | null>[] {
    const db = new DatabaseSync(join(dir, 'usage.db'), { readOnly: true });
    try {
      return db.prepare(sql).all() as Record<string, string | number | null>[];
    } finally {
      db.close();
    }
  }
  const events = () => rows('SELECT * FROM usage_events ORDER BY ts, model').map((e) =>
    [String(e['sessionId'])[0], (Number(e['ts']) - DAY) / 1000, e['model'], e['uncachedInput'], e['cacheRead'], e['output']]);
  async function session(n: number, turns: unknown[], createdAt = 0, title = '整理日志') {
    const folder = join(dir, 'agent-host', 'sessions', id(n));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'meta.json'), JSON.stringify({ title, createdAtMs: DAY + createdAt * 1000 }));
    await writeFile(join(folder, 'usage.json'), JSON.stringify({ sessionId: id(n), turns }));
  }
  async function desktop(text: string) {
    await mkdir(join(dir, 'agent-host-daemon'), { recursive: true });
    await appendFile(join(dir, 'agent-host-daemon', 'daemon.log'), text);
  }

  beforeEach(() => {
    dir = makeTempDirectory();
    store = UsageStore.open(join(dir, 'usage.db'));
    ingest = new GrokIngest({ store, home: dir });
  });
  afterEach(() => {
    store.close();
    removeTempDirectory(dir);
  });

  it('没装 Grok 时什么都不记', async () => {
    await expect(ingest.poll()).resolves.toEqual({ changed: 0, activityChanged: false });
  });

  it('命令行版每轮按模型各记一笔，输入扣掉缓存，自动选的模型不当成具体模型；重读只记新的一轮', async () => {
    const first = turn('t1', 10, { default: [100, 40, 5], 'claude-opus-5-6': [50, 0, 7] });
    await session(1, [first]);
    expect(await ingest.poll()).toEqual({ changed: 2, activityChanged: true });
    expect(await ingest.poll()).toEqual({ changed: 0, activityChanged: false });
    await session(1, [first, turn('t2', 20, { 'grok-4.7': [30, 10, 2] })]);
    expect((await ingest.poll()).changed).toBe(1);
    expect(events()).toEqual([
      ['1', 10, 'claude-opus-5-6', 50, 0, 7], ['1', 10, 'grok-default', 60, 40, 5], ['1', 20, 'grok-4.7', 20, 10, 2],
    ]);
  });

  const child = (n: number, seconds: number, input: number) => turn(`usage:${id(n)}:14:0:${DAY + seconds}`, seconds, { 'grok-4.7': [input, 0, 1] });
  const sessions = () => rows('SELECT sessionId, parentSessionId FROM sessions ORDER BY sessionId').map((s) =>
    [String(s['sessionId'])[0], s['parentSessionId'] === null ? null : String(s['parentSessionId'])[0]]);

  it('分叉带来的旧轮次不重复算；没有 meta.json 时也只算一次', async () => {
    const shared = turn('t1', 10, { 'grok-4.7': [100, 0, 5] });
    await session(1, [shared]);
    await session(2, [shared, turn('t2', 25, { 'grok-4.7': [20, 0, 1] })], 20);
    await session(3, [shared, turn('t3', 26, { 'grok-4.7': [30, 0, 1] })]);
    await rm(join(dir, 'agent-host', 'sessions', id(3), 'meta.json'));
    await ingest.poll();
    expect(events().map(([s, ts, , input]) => [s, ts, input])).toEqual([['1', 10, 100], ['2', 25, 20], ['3', 26, 30]]);
  });

  it('子代理的用量记到子会话名下，再开的子代理也归到最上层的会话；本会话后补的用量不算子代理', async () => {
    const own = id(9);
    await session(2, [turn('t2', 20, { 'grok-4.7': [20, 0, 1] }), child(3, 21, 30)]);
    await session(1, [turn(own, 10, {}), turn(`usage:${own}`, 10, { 'grok-4.7': [10, 0, 1] }), child(2, 22, 20)]);
    await ingest.poll();
    expect(events().map(([s, , , input]) => [s, input])).toEqual([['1', 10], ['2', 20], ['3', 30]]);
    expect(sessions()).toEqual([['1', null], ['2', '1'], ['3', '1']]);
    expect(store.rootSessionDetails('grok', id(1)).subagents).toBe(2);
  });

  it('子会话自己的记录晚到时换成它那份，父会话再写也不重复；子会话的文件是空的、坏的时算父会话那份', async () => {
    const own = turn('t1', 10, { 'grok-4.7': [100, 0, 5] });
    await session(1, [own, child(3, 30, 70)]);
    await ingest.poll();
    await session(3, []);
    await ingest.poll();
    await writeFile(join(dir, 'agent-host', 'sessions', id(3), 'usage.json'), '坏的');
    await ingest.poll();
    expect(events().map(([, , , input]) => input)).toEqual([100, 70]);
    await session(3, [turn('t3', 29, { 'grok-4.7': [70, 0, 1] })]);
    await ingest.poll();
    await session(1, [own, child(3, 30, 70), turn('t2', 32, { 'grok-4.7': [5, 0, 1] })]);
    await ingest.poll();
    const expected = [['1', 10, 100], ['3', 29, 70], ['1', 32, 5]];
    expect(events().map(([s, ts, , input]) => [s, ts, input])).toEqual(expected);
    // 子会话的文件又变成空数组，父会话再写一次，也不多算
    await session(3, []);
    await ingest.poll();
    await session(1, [own, child(3, 30, 70), turn('t2', 33, { 'grok-4.7': [5, 0, 1] })]);
    await ingest.poll();
    expect(events().map(([, , , input]) => input)).toEqual([100, 70, 5]);
  });

  it.each([['父会话先写', false], ['子会话先写', true]])('子会话自己只写出一部分时不少算，写全后换成它那份：%s', async (_name, childFirst) => {
    const total = () => events().reduce((sum, [, , , input]) => sum + Number(input), 0);
    const parts = [turn('c1', 20, { 'grok-4.7': [70, 0, 1] }), turn('c2', 21, { 'grok-4.7': [30, 0, 1] })];
    const steps = [() => session(1, [child(3, 20, 70), child(3, 21, 30)]), () => session(3, parts.slice(0, 1))];
    for (const step of childFirst ? steps.reverse() : steps) {
      await step();
      await ingest.poll();
    }
    expect(total()).toBe(100);
    await session(3, parts);
    await ingest.poll();
    expect(total()).toBe(100);
    expect(rows('SELECT key FROM usage_events').every(({ key }) => String(key).startsWith('grok:turn:'))).toBe(true);
  });

  it('一轮被取消：先写在原来那轮，再清零挪到 usage:<轮次> 下，只算一次', async () => {
    const zero = { inputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 };
    await session(1, [turn(id(9), 10, { 'grok-4.7': [70, 0, 1] })]);
    await ingest.poll();
    await session(1, [{ turnId: id(9), endedAt: at(10), ...zero }, turn(`usage:${id(9)}`, 10, { 'grok-4.7': [70, 0, 1] })]);
    await ingest.poll();
    expect(events()).toEqual([['1', 10, 'grok-4.7', 70, 0, 1]]);
  });

  it('同一轮改写成 0 时清掉；没写用量的一轮不清', async () => {
    await session(1, [turn('t1', 10, { 'grok-4.7': [100, 0, 1] })]);
    await ingest.poll();
    await session(1, [{ turnId: 't1', endedAt: at(11) }]);
    await ingest.poll();
    expect(events()).toHaveLength(1);
    await session(1, [turn('t1', 12, { 'grok-4.7': [0, 0, 0] })]);
    expect((await ingest.poll()).changed).toBe(1);
    expect(events()).toEqual([]);
  });

  it('第一轮还没结束、只有子代理的用量时，会话也有标题', async () => {
    await session(1, [child(3, 30, 70)]);
    await ingest.poll();
    expect(store.rootSessionDetails('grok', id(1))).toMatchObject({ title: '整理日志', firstTs: DAY, subagents: 1 });
    expect(sessions()).toEqual([['1', null], ['3', '1']]);
  });

  it('同一轮被改写时整轮替换，包括模型名变了', async () => {
    await session(1, [turn('t1', 10, { default: [100, 0, 1] })]);
    await ingest.poll();
    await session(1, [turn('t1', 11, { default: [100, 70, 1] })]);
    expect((await ingest.poll()).changed).toBe(1);
    expect(events()).toEqual([['1', 11, 'grok-default', 30, 70, 1]]);
    await session(1, [turn('t1', 11, { 'grok-4.7': [100, 70, 1] })]);
    await ingest.poll();
    expect(events()).toEqual([['1', 11, 'grok-4.7', 30, 70, 1]]);
  });

  it('一个会话读出错时，别的会话和桌面版日志照常读，下次再试', async () => {
    const log = vi.fn();
    ingest = new GrokIngest({ store, home: dir, log });
    await session(1, [turn('t1', 10, { 'grok-4.7': [100, 0, 5] })]);
    await session(2, [turn('t2', 20, { 'grok-4.7': [20, 0, 1] })]);
    await desktop(details(30, 10, 0, 1));
    const write = store.writeNestedSession.bind(store);
    const broken = vi.spyOn(store, 'writeNestedSession').mockImplementation((s) => {
      if (s.sessionId === id(1)) throw new RangeError('someone@example.com');
      write(s);
    });
    await ingest.poll();
    await ingest.poll();
    expect(events().map(([, ts]) => ts)).toEqual([20, 30]);
    expect(log.mock.calls.flat().filter((line: string) => line.includes('出错'))).toEqual(['Grok：读会话出错：RangeError']);
    broken.mockRestore();
    await ingest.poll();
    expect(events().map(([, ts]) => ts)).toEqual([10, 20, 30]);
  });

  it('13 万轮、没有 meta.json 的会话也读得完', async () => {
    await session(1, Array.from({ length: 130_000 }, (_, i) => turn(`t${i}`, i / 10, { 'grok-4.7': [1, 0, 0] })));
    await rm(join(dir, 'agent-host', 'sessions', id(1), 'meta.json'));
    expect((await ingest.poll()).changed).toBe(130_000);
  }, 60_000);

  it('库里不留轮次和模型名的原文；旧写法记的清掉重读', async () => {
    await session(1, [turn('someone@example.com', 10, { 'bad name <a@b.c>': [100, 0, 5], 'other <a@b.c>': [50, 0, 5] })]);
    const file = join(dir, 'agent-host', 'sessions', id(1), 'usage.json');
    const old = { tool: 'grok' as const, key: 'grok:someone@example.com:bad name <a@b.c>', sessionId: id(1), ts: DAY + 10_000, model: 'grok-unknown', uncachedInput: 100, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 5, reasoning: 0 };
    store.upsertEvents([old]);
    store.setCursor({ path: file, tool: 'grok', headHash: '', offset: 0, size: 1, mtimeMs: 1, state: null, lastEventTs: old.ts });
    await ingest.poll();
    expect(events()).toEqual([['1', 10, 'grok-unknown', 100, 0, 5], ['1', 10, 'grok-unknown', 50, 0, 5]]);
    expect(JSON.stringify([rows('SELECT * FROM usage_events'), rows('SELECT * FROM file_cursors')])).not.toMatch(/@/);
  });

  it('usage.json 正在写、读到半截时下次再读', async () => {
    await session(1, []);
    const file = join(dir, 'agent-host', 'sessions', id(1), 'usage.json');
    await writeFile(file, '{"turns":[');
    expect((await ingest.poll()).changed).toBe(0);
    await session(1, [turn('t1', 10, { 'grok-4.7': [100, 0, 5] })]);
    expect((await ingest.poll()).changed).toBe(1);
  });

  it('桌面版从日志逐次请求读，按轮次归到会话；没写完的一行留到下次', async () => {
    await desktop(`agent-host-daemon entered\n${routing(id(5), id(8))}${invocation(id(8), 0)}${details(1, 100, 30, 9)}`);
    const next = details(2, 200, 100, 4);
    await desktop(invocation(id(8), 1) + next.slice(0, 60));
    expect((await ingest.poll()).changed).toBe(1);
    await desktop(next.slice(60) + routing(id(6), id(9)) + invocation(id(9), 0) + details(3, 10, 0, 1));
    expect((await ingest.poll()).changed).toBe(2);
    expect(events()).toEqual([['5', 1, 'grok-4.7', 70, 30, 9], ['5', 2, 'grok-4.7', 100, 100, 4], ['6', 3, 'grok-4.7', 10, 0, 1]]);
    expect(rows('SELECT contextTokens, contextLimit FROM sessions ORDER BY sessionId')).toEqual([
      { contextTokens: 200, contextLimit: 256_000 }, { contextTokens: 10, contextLimit: 256_000 },
    ]);
  });

  it('桌面版日志被清空重写后从头读，记过的不重复', async () => {
    const start = routing(id(5), id(8)) + invocation(id(8), 0);
    await desktop(start + details(1, 100, 30, 9));
    await ingest.poll();
    await writeFile(join(dir, 'agent-host-daemon', 'daemon.log'), `重新开始\n${details(1, 100, 30, 9)}${details(5, 50, 0, 2)}`);
    expect((await ingest.poll()).changed).toBe(1);
    expect(events().map(([, ts]) => ts)).toEqual([1, 5]);
  });

  it('桌面版日志重写后开头一样、也不更短时，从头读', async () => {
    const start = '同样的开头'.repeat(40) + '\n';
    const file = join(dir, 'agent-host-daemon', 'daemon.log');
    await desktop(start + invocation(id(8), 0) + details(1, 100, 30, 9));
    await ingest.poll();
    await writeFile(file, start + invocation(id(9), 0) + details(5, 50, 0, 2) + invocation(id(9), 1) + details(6, 60, 0, 2));
    expect((await ingest.poll()).changed).toBe(2);
    expect(events().map(([, ts]) => ts)).toEqual([1, 5, 6]);
  });

  it('桌面版日志分块读到一半退出，文件没再变，下次也接着读完', async () => {
    const noise = `${'x'.repeat(1023)}\n`.repeat(4 * 1024);
    await desktop(details(1, 100, 30, 9) + noise + details(2, 50, 0, 2));
    await utimes(join(dir, 'agent-host-daemon', 'daemon.log'), 1_798_000_000, 1_798_000_000);
    const setCursor = store.setCursor.bind(store);
    let saves = 0;
    const broken = vi.spyOn(store, 'setCursor').mockImplementation((cursor) => {
      if (++saves > 1) throw new Error('退出');
      setCursor(cursor);
    });
    await ingest.poll();
    expect(events().map(([, ts]) => ts)).toEqual([1]);
    broken.mockRestore();
    await new GrokIngest({ store, home: dir }).poll();
    expect(events().map(([, ts]) => ts)).toEqual([1, 2]);
  });

  it('桌面版同一毫秒结束、token 数相同的两次请求都算；同一次请求重读不重复', async () => {
    await desktop(invocation(id(8), 0) + invocation(id(9), 0) + details(1, 100, 30, 9) + details(1, 100, 30, 9));
    expect((await ingest.poll()).changed).toBe(2);
    store.setCursor({ ...store.listCursors('grok')[0]!, headHash: '变了', size: 1 });
    expect((await ingest.poll()).changed).toBe(0);
  });
});
