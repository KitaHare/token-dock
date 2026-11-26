import { expect, it } from 'vitest';
import { getActiveSessions } from '../../../src/core/analytics/sessions';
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

it('按最近的根或子会话活动排序，列表限 5 个且保留全部运行数', () => {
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
    expect(result.list.map(({ sessionId }) => sessionId)).toEqual(['newest', 'with-child', 'explicit', 'fallback', 'missing']);
    expect(result.list[1]).toEqual({
      sessionId: 'with-child', title: '根会话标题', startedAt: new Date(firstTs).toISOString(),
      lastActiveAt: new Date(now - 20).toISOString(), modelsCount: 2, primaryModel: 'child-model',
      subagents: 2, isRunning: true, totalTokens: 150, contextPercent: 12,
    });
    expect(result.list[2]).toMatchObject({ sessionId: 'explicit', title: null, contextPercent: 46 });
    expect(result.list[3]).toMatchObject({ sessionId: 'fallback', contextPercent: 52 });
    expect(result.list[4]).toMatchObject({ sessionId: 'missing', title: null, contextPercent: null });
    expect(getActiveSessions(store, null, 'claude', now).list[1]?.contextPercent).toBe(62);
  } finally {
    store.close();
  }
});

it('只有子会话先入库时仍能汇总根会话的用量和活动', () => {
  const store = UsageStore.open(':memory:');
  try {
    store.upsertSession(session('child', now - 10, { tool: 'codex', parentSessionId: 'root', contextTokens: 400 }));
    store.upsertEvents([event('reply', now - 10, 'gpt-fixture', 40, { tool: 'codex' })]);
    expect(getActiveSessions(store, null, 'codex', now)).toEqual({
      total: 1,
      list: [{
        sessionId: 'root', title: null, startedAt: new Date(firstTs).toISOString(), modelsCount: 1,
        primaryModel: 'gpt-fixture', subagents: 1, lastActiveAt: new Date(now - 10).toISOString(),
        isRunning: true, totalTokens: 40, contextPercent: null,
      }],
    });
  } finally {
    store.close();
  }
});
