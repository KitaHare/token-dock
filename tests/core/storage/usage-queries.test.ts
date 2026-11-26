import { expect, it } from 'vitest';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { UsageEvent } from '../../../src/core/types';

it('按半开时间桶分组，只有单次输入侧过门槛的用量归到长上下文档', () => {
  const store = UsageStore.open(':memory:');
  try {
    const event = (key: string, ts: number, rest: Partial<UsageEvent> = {}): UsageEvent => ({
      tool: 'claude', key, ts, sessionId: 'root', model: 'shared',
      uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 3, output: 20, reasoning: 10,
      ...rest,
    });
    store.upsertEvents([
      event('early-gemini', 999, { tool: 'antigravity' }),
      event('at-threshold', 1000),
      event('at-threshold', 1000),
      event('above-threshold', 1099, { cacheWrite1h: 3 }),
      event('boundary', 1100),
      event('middle-gemini', 1199, { tool: 'antigravity' }),
      event('wider-bucket', 1200, { tool: 'codex' }),
      event('range-end', 1400),
    ]);
    expect(store.firstUsageTs(true)).toBe(999);
    expect(store.firstUsageTs(false)).toBe(1000);
    const scope = { from: 1000, to: 1400, geminiIncluded: false };
    expect(store.usageByBucket(scope, [1000, 1100, 1200, 1400], [{ tool: 'claude', model: 'shared', threshold: 10 }]))
      .toEqual([
        {
          bucket: 0, tool: 'claude', model: 'shared', longContext: 0, events: 1,
          uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 3, output: 20,
        },
        {
          bucket: 0, tool: 'claude', model: 'shared', longContext: 1, events: 1,
          uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 3, output: 20,
        },
        {
          bucket: 1, tool: 'claude', model: 'shared', longContext: 0, events: 1,
          uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 3, output: 20,
        },
        {
          bucket: 2, tool: 'codex', model: 'shared', longContext: 0, events: 1,
          uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 3, output: 20,
        },
      ]);
    expect(store.modelTokenTotals()).toEqual([
      { tool: 'claude', model: 'shared', tokens: 121 },
      { tool: 'antigravity', model: 'shared', tokens: 60 },
      { tool: 'codex', model: 'shared', tokens: 30 },
    ]);
  } finally {
    store.close();
  }
});

it('先写标题可建会话，后续用量保留标题，清空标题不改其他字段', () => {
  const store = UsageStore.open(':memory:');
  try {
    store.writeSessionTitle('codex', 'root', '合成标题');
    expect(store.rootSessionDetails('codex', 'root')).toEqual({
      title: '合成标题', firstTs: null, lastModel: null, contextTokens: null, contextLimit: null, subagents: 0,
    });
    const session = {
      tool: 'codex', sessionId: 'root', parentSessionId: null, title: null,
      firstTs: 1000, lastTs: 2000, lastModel: 'gpt-fixture', contextTokens: 42, contextLimit: 100,
    } as const;
    store.upsertSession(session);
    expect(store.sessionsActiveSince(2000)).toEqual([{ ...session, title: '合成标题' }]);
    store.writeSessionTitle('claude', 'root', '另一家标题');
    store.writeSessionTitle('codex', 'root', null);
    expect(store.sessionsActiveSince(2000)).toEqual([session]);
    expect(store.rootSessionDetails('claude', 'root').title).toBe('另一家标题');
  } finally {
    store.close();
  }
});
