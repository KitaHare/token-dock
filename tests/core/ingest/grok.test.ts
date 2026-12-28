import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    await expect(ingest.poll()).resolves.toEqual({ inserted: 0, activityChanged: false });
  });

  it('命令行版每轮按模型各记一笔，输入扣掉缓存，自动选的模型不当成具体模型；重读只记新的一轮', async () => {
    const first = turn('t1', 10, { default: [100, 40, 5], 'claude-opus-5-6': [50, 0, 7] });
    await session(1, [first]);
    expect(await ingest.poll()).toEqual({ inserted: 2, activityChanged: true });
    expect(await ingest.poll()).toEqual({ inserted: 0, activityChanged: false });
    await session(1, [first, turn('t2', 20, { 'grok-4.7': [30, 10, 2] })]);
    expect((await ingest.poll()).inserted).toBe(1);
    expect(events()).toEqual([
      ['1', 10, 'claude-opus-5-6', 50, 0, 7], ['1', 10, 'grok-default', 60, 40, 5], ['1', 20, 'grok-4.7', 20, 10, 2],
    ]);
  });

  it('分叉带来的旧轮次、子代理汇总进父会话的用量都不重复算', async () => {
    const shared = turn('t1', 10, { 'grok-4.7': [100, 0, 5] });
    await session(1, [shared, turn(`usage:${id(3)}:0`, 30, { 'grok-4.7': [70, 0, 1] }), turn(`usage:${id(4)}:0`, 31, { 'grok-4.7': [80, 0, 1] })]);
    await session(2, [shared, turn('t2', 25, { 'grok-4.7': [20, 0, 1] })], 20);
    await session(3, [turn('t3', 29, { 'grok-4.7': [70, 0, 1] })], 5);
    await ingest.poll();
    expect(events().map(([s, ts, , input]) => [s, ts, input])).toEqual([['1', 10, 100], ['2', 25, 20], ['3', 29, 70], ['1', 31, 80]]);
  });

  it('usage.json 正在写、读到半截时下次再读', async () => {
    await session(1, []);
    const file = join(dir, 'agent-host', 'sessions', id(1), 'usage.json');
    await writeFile(file, '{"turns":[');
    expect((await ingest.poll()).inserted).toBe(0);
    await session(1, [turn('t1', 10, { 'grok-4.7': [100, 0, 5] })]);
    expect((await ingest.poll()).inserted).toBe(1);
  });

  it('桌面版从日志逐次请求读，按轮次归到会话；没写完的一行留到下次', async () => {
    await desktop(`agent-host-daemon entered\n${routing(id(5), id(8))}${invocation(id(8), 0)}${details(1, 100, 30, 9)}`);
    const next = details(2, 200, 100, 4);
    await desktop(invocation(id(8), 1) + next.slice(0, 60));
    expect((await ingest.poll()).inserted).toBe(1);
    await desktop(next.slice(60) + routing(id(6), id(9)) + invocation(id(9), 0) + details(3, 10, 0, 1));
    expect((await ingest.poll()).inserted).toBe(2);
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
    expect((await ingest.poll()).inserted).toBe(1);
    expect(events().map(([, ts]) => ts)).toEqual([1, 5]);
  });
});
