import { expect, it } from 'vitest';
import { getActiveSessions, runningRoots } from '../../../src/core/analytics/sessions';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { SessionInfo } from '../../../src/core/types';
import { event, fakePricing } from './fixtures';

const now = +new Date(2026, 10, 25, 12);
const firstTs = now - 700_000;

function session(sessionId: string, lastTs: number, rest: Partial<SessionInfo> = {}): SessionInfo {
  return {
    tool: 'claude', sessionId, parentSessionId: null, firstTs, lastTs,
    title: null, lastModel: 'root-model', contextTokens: null, contextLimit: null,
    ...rest,
  };
}

it('按最近的根或子会话活动排序，列出全部运行中的会话（最多 10 个）', () => {
  const store = UsageStore.open(':memory:');
  try {
    for (const row of [
      session('with-child', now - 300_000, { title: '根会话标题', contextTokens: 124_500 }),
      session('child-active', now - 20, {
        parentSessionId: 'with-child', lastModel: 'child-model', contextTokens: 800_000, firstTs: firstTs + 1000,
      }),
      session('child-stale', now - 180_001, { parentSessionId: 'with-child', firstTs: firstTs + 2000 }),
      session('explicit', now - 40, { contextTokens: 45_678, contextLimit: 100_000 }),
      session('fallback', now - 60, { contextTokens: 103_000, lastModel: 'unpriced' }),
      session('missing', now - 80),
      session('boundary', now - 120_000),
      session('stale', now - 120_001),
      session('newest', now - 1),
      session('other-tool', now, { tool: 'codex', parentSessionId: 'with-child' }),
    ]) store.upsertSession(row);
    store.upsertEvents([
      event('root-reply', now - 300_000, 'root-model', 20, { sessionId: 'with-child', output: 10, reasoning: 9 }),
      event('child-reply', now - 20, 'child-model', 70, { sessionId: 'with-child', cacheRead: 30 }),
      event('older-reply', firstTs, 'root-model', 19, { sessionId: 'with-child', cacheWrite1h: 1 }),
      event('other-tool-reply', now - 40, 'different-model', 400, { tool: 'codex', sessionId: 'with-child' }),
    ]);

    const pricing = fakePricing({ contextLimit: (tool, model) =>
      tool === 'claude' && model === 'root-model' ? 1_000_000 : null });
    const result = getActiveSessions(store, pricing, 'claude', now);
    expect(result.total).toBe(6);
    expect(result.list.map(({ sessionId }) => sessionId)).toEqual(['newest', 'with-child', 'explicit', 'fallback', 'missing', 'boundary']);
    expect(result.list[1]).toEqual({
      sessionId: 'with-child', title: '根会话标题', startedAt: new Date(firstTs).toISOString(),
      lastActiveAt: new Date(now - 20).toISOString(), modelsCount: 2, primaryModel: 'child-model',
      subagents: 2, isRunning: true, totalTokens: 150, contextPercent: 12, tokensPerSecond: 0,
    });
    expect(result.list[2]).toMatchObject({ sessionId: 'explicit', title: null, contextPercent: 46 });
    expect(result.list[3]).toMatchObject({ sessionId: 'fallback', contextPercent: 52 });
    expect(result.list[4]).toMatchObject({ sessionId: 'missing', title: null, contextPercent: null });
    expect(getActiveSessions(store, null, 'claude', now).list[1]?.contextPercent).toBe(62);
  } finally {
    store.close();
  }
});

it('每个会话的速率：最近 1 分钟的输出（子代理算到根会话上）÷ 60，列表最多 10 个', () => {
  const store = UsageStore.open(':memory:');
  try {
    store.upsertSession(session('root', now - 1_000));
    store.upsertSession(session('child', now - 2_000, { parentSessionId: 'root' }));
    for (let i = 0; i < 12; i += 1) store.upsertSession(session(`other-${i}`, now - 10_000 - i));
    store.upsertEvents([
      event('root-new', now - 30_000, 'm', 1, { sessionId: 'root', output: 1_200 }),
      event('child-new', now - 59_000, 'm', 1, { sessionId: 'child', output: 600 }),
      event('root-old', now - 61_000, 'm', 1, { sessionId: 'root', output: 9_000 }),
      event('codex-same-id', now - 1_000, 'm', 1, { tool: 'codex', sessionId: 'root', output: 9_000 }),
      event('other-new', now - 5_000, 'm', 1, { sessionId: 'other-3', output: 59 }),
    ]);
    const result = getActiveSessions(store, null, 'claude', now);
    expect(result.total).toBe(13);
    expect(result.list).toHaveLength(10);
    expect(result.list[0]).toMatchObject({ sessionId: 'root', tokensPerSecond: 30 });
    expect(result.list.find((s) => s.sessionId === 'other-3')?.tokensPerSecond).toBe(1);
    expect(result.list.find((s) => s.sessionId === 'other-0')?.tokensPerSecond).toBe(0);
    // 给了现成的输出（Gemini 按导入时看到的输出摊算）就用给的
    expect(getActiveSessions(store, null, 'claude', now, new Map([['root', 120]])).list[0]?.tokensPerSecond).toBe(2);
  } finally {
    store.close();
  }
});

it('Gemini 最近 1 分钟的输出只归到本工具的直接父会话', () => {
  const store = UsageStore.open(':memory:');
  try {
    const gemini = { tool: 'antigravity' } as const;
    store.upsertSession(session('root', now - 4_000, gemini));
    store.upsertSession(session('child', now - 1_000, { ...gemini, parentSessionId: 'root' }));
    store.upsertSession(session('grandchild', now - 2_000, { ...gemini, parentSessionId: 'child' }));
    store.upsertSession(session('standalone', now - 3_000, gemini));
    store.upsertSession(session('standalone', now - 3_000, { tool: 'codex', parentSessionId: 'root' }));
    const recentOutput = new Map([
      ['root', 449.5], ['child', 269.5], ['grandchild', 300], ['standalone', 180],
    ]);

    expect(getActiveSessions(store, null, 'antigravity', now, recentOutput).list).toMatchObject([
      { sessionId: 'root', tokensPerSecond: 12 },
      { sessionId: 'child', tokensPerSecond: 5 },
      { sessionId: 'standalone', tokensPerSecond: 3 },
    ]);
  } finally {
    store.close();
  }
});

it('只有子会话先入库时仍能汇总根会话的用量和活动', () => {
  const store = UsageStore.open(':memory:');
  try {
    store.upsertSession(session('child', now - 10, { tool: 'codex', parentSessionId: 'root', contextTokens: 400 }));
    store.upsertEvents([
      event('reply', now - 10, 'gpt-fixture', 40, { tool: 'codex' }),
      event('child-reply', now - 10, 'gpt-fixture', 40, { tool: 'codex', sessionId: 'child', output: 120 }),
    ]);
    expect(getActiveSessions(store, null, 'codex', now)).toEqual({
      total: 1,
      list: [{
        sessionId: 'root', title: null, startedAt: new Date(firstTs).toISOString(), modelsCount: 1,
        primaryModel: 'gpt-fixture', subagents: 1, lastActiveAt: new Date(now - 10).toISOString(),
        isRunning: true, totalTokens: 200, contextPercent: null, tokensPerSecond: 2,
      }],
    });
  } finally {
    store.close();
  }
});

it('运行数与会话列表都跳过坏的最后活动时间和三天后的会话', () => {
  const store = UsageStore.open(':memory:');
  try {
    store.upsertSession(session('bad-last', 8_640_000_000_001_000));
    store.upsertSession(session('three-days-later', now + 3 * 86_400_000));
    store.upsertSession(session('one-day-later', now + 86_400_000));
    store.upsertSession(session('normal', now - 10));

    expect(runningRoots(store, 'claude', now)).toEqual([
      { sessionId: 'one-day-later', lastActiveAt: now + 86_400_000 },
      { sessionId: 'normal', lastActiveAt: now - 10 },
    ]);
    const { list, total } = getActiveSessions(store, null, 'claude', now);
    expect(total).toBe(2);
    expect(list.map(({ sessionId }) => sessionId)).toEqual(['one-day-later', 'normal']);
  } finally {
    store.close();
  }
});

it('开始时间无效的会话使用最后活动时间并保留其他行', () => {
  const store = UsageStore.open(':memory:');
  try {
    const lastTs = now - 10;
    store.upsertSession(session('bad-first', lastTs, { firstTs: -8_640_000_000_001_000 }));
    store.upsertSession(session('normal', now - 20));

    expect(getActiveSessions(store, null, 'claude', now)).toMatchObject({
      total: 2,
      list: [
        { sessionId: 'bad-first', startedAt: new Date(lastTs).toISOString() },
        { sessionId: 'normal', startedAt: new Date(firstTs).toISOString() },
      ],
    });
  } finally {
    store.close();
  }
});

it('同一根下的坏时间不会盖掉另一条子会话的正常活动', () => {
  const store = UsageStore.open(':memory:');
  try {
    const child = { tool: 'antigravity', parentSessionId: 'root' } as const;
    const badLastTs = 8_640_000_000_001_000;
    store.upsertSession(session('bad-child', badLastTs, child));
    store.upsertSession(session('active-child', now - 30_000, child));

    expect(store.activeSessionRoots('antigravity', now - 120_000)).toEqual([{ sessionId: 'root', lastActiveAt: badLastTs }]);
    expect(runningRoots(store, 'antigravity', now)).toEqual([{ sessionId: 'root', lastActiveAt: now - 30_000 }]);
  } finally {
    store.close();
  }
});

it('Gemini 孙会话的活动和用量算到根会话，上下文只看根会话', () => {
  const store = UsageStore.open(':memory:');
  try {
    const root = { tool: 'antigravity' } as const;
    const child = { ...root, parentSessionId: 'root' };
    store.upsertSession(session('root', now - 300_000, { ...root, title: 'Gemini 根会话', contextTokens: 250_000 }));
    store.upsertSession(session('child', now - 300_000, { ...child, contextTokens: 900_000, contextLimit: 1_000_000 }));
    store.upsertSession(session('grandchild', now - 1, child));
    store.upsertSession(session('grandchild', now, { tool: 'codex', parentSessionId: 'root' }));
    store.upsertEvents([
      event('reply-root', now - 300_000, 'root-model', 50, { ...root, output: 10 }),
      event('reply-child', now - 300_000, 'child-model', 20, { ...root, sessionId: 'child', cacheRead: 10 }),
      event('reply-grandchild', now - 1, 'child-model', 100, { ...root, sessionId: 'grandchild', output: 10, reasoning: 5 }),
      event('reply-other', now, 'other-model', 200, { tool: 'codex', sessionId: 'grandchild' }),
    ]);

    expect(runningRoots(store, 'antigravity', now)).toEqual([{ sessionId: 'root', lastActiveAt: now - 1 }]);
    const pricing = fakePricing({ contextLimit: (tool, model) => tool === 'antigravity' && model === 'root-model' ? 1_000_000 : null });
    expect(getActiveSessions(store, pricing, 'antigravity', now)).toEqual({
      total: 1,
      list: [{
        sessionId: 'root', title: 'Gemini 根会话', startedAt: new Date(firstTs).toISOString(),
        lastActiveAt: new Date(now - 1).toISOString(), modelsCount: 2, primaryModel: 'child-model',
        subagents: 2, isRunning: true, totalTokens: 200, contextPercent: 25, tokensPerSecond: 0,
      }],
    });
    expect(getActiveSessions(store, null, 'antigravity', now).list[0]?.contextPercent).toBeNull();
    expect(runningRoots(store, 'antigravity', now + 120_000)).toEqual([]);
  } finally {
    store.close();
  }
});

it.each(['claude', 'codex'] as const)('%s 子会话行没有独立用量时，根会话的模型总量照旧', (tool) => {
  const store = UsageStore.open(':memory:');
  try {
    store.upsertSession(session('root', now - 1, { tool, contextTokens: 100_000 }));
    store.upsertEvents([
      event('root-reply', now - 5, 'root-model', 20, { tool, output: 10, reasoning: 9 }),
      event('child-reply-already-on-root', now - 1, 'root-model', 40, { tool, cacheRead: 30 }),
      event('other-tool-child', now - 1, 'other-model', 100, { tool: 'antigravity', sessionId: 'child' }),
    ]);
    const before = store.sessionModelTotals(tool, 'root');
    store.upsertSession(session('child', now - 1, { tool, parentSessionId: 'root' }));
    expect(before).toEqual([{ model: 'root-model', tokens: 100 }]);
    expect(store.sessionModelTotals(tool, 'root')).toEqual(before);
    expect(getActiveSessions(store, null, tool, now).list[0]).toMatchObject({ totalTokens: 100, contextPercent: 50, subagents: 1 });
  } finally {
    store.close();
  }
});

it('会话合计沿用上次算好的，来了新用量、多了子代理就重算', () => {
  const store = UsageStore.open(':memory:');
  try {
    const total = () => getActiveSessions(store, null, 'claude', now).list[0]?.totalTokens;
    store.upsertSession(session('root', now - 1_000));
    store.upsertEvents([event('a', now - 5_000, 'm', 10)]);
    expect(total()).toBe(10);
    store.upsertEvents([event('other-tool', now - 5_000, 'm', 99, { tool: 'codex' })]);
    expect(total()).toBe(10);
    store.upsertEvents([event('b', now - 4_000, 'm', 5), event('c', now - 4_000, 'm', 7, { sessionId: 'child' })]);
    expect(total()).toBe(15);
    store.upsertSession(session('child', now - 1_000, { parentSessionId: 'root' }));
    expect(total()).toBe(22);
    store.upsertEvents([event('b', now - 4_000, 'm', 6)]); // 同一条回复补全
    expect(total()).toBe(23);
  } finally {
    store.close();
  }
});
