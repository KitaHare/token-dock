import { expect, it } from 'vitest';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { ModelPrice, UsageEvent } from '../../../src/core/types';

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
    expect(store.usageByBucket(scope, [1000, 1100, 1200, 1400], [{ tool: 'claude', model: 'shared', periods: [{ until: null, threshold: 10, offPeak: false }] }]))
      .toEqual([
        {
          bucket: 0, tool: 'claude', model: 'shared', tier: { period: 0, longContext: false, offPeak: false }, events: 1,
          uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 3, output: 20,
        },
        {
          bucket: 0, tool: 'claude', model: 'shared', tier: { period: 0, longContext: true, offPeak: false }, events: 1,
          uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 3, output: 20,
        },
        {
          bucket: 1, tool: 'claude', model: 'shared', tier: { period: 0, longContext: false, offPeak: false }, events: 1,
          uncachedInput: 3, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 3, output: 20,
        },
        {
          bucket: 2, tool: 'codex', model: 'shared', tier: { period: 0, longContext: false, offPeak: false }, events: 1,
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

it('按时间段、低谷和长上下文分档，三种查询的分法一致', () => {
  const store = UsageStore.open(':memory:');
  try {
    const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour, minute);
    const until = at(23, 0);
    const usage = (key: string, ts: number, input: number, channel: string | null): UsageEvent => ({
      tool: 'dsh', key, ts, sessionId: 'root', model: 'm', channel,
      uncachedInput: input, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0,
    });
    // 2026-12-21 是周一。每条的 token 数不同，合计能看出分到了哪一档
    const cases: [string, number, number, { period: number; longContext: boolean; offPeak: boolean }][] = [
      ['周一高峰开始', at(21, 1), 1, { period: 0, longContext: false, offPeak: false }],
      ['周一高峰结束', at(21, 4), 2, { period: 0, longContext: false, offPeak: true }],
      ['周二高峰长上下文', at(22, 9, 59), 200, { period: 0, longContext: true, offPeak: false }],
      ['换价那一刻', until, 200, { period: 1, longContext: false, offPeak: true }],
      ['换价后高峰', at(23, 6), 4, { period: 1, longContext: false, offPeak: false }],
      ['周六同一时刻', at(26, 6), 8, { period: 1, longContext: false, offPeak: true }],
      ['周日同一时刻', at(27, 6), 16, { period: 1, longContext: false, offPeak: true }],
    ];
    store.upsertEvents(cases.flatMap(([key, ts, input]) => [usage(key, ts, input, null), usage(`${key}-通道`, ts, input, 'relay')]));
    const splits = [{ tool: 'dsh' as const, model: 'm', periods: [
      { until, threshold: 100, offPeak: true }, { until: null, threshold: null, offPeak: true },
    ] }];
    const scope = { from: at(20, 0), to: at(28, 0), geminiIncluded: true };
    const expected = new Map<string, number>();
    for (const [, , input, tier] of cases) expected.set(JSON.stringify(tier), (expected.get(JSON.stringify(tier)) ?? 0) + input);
    const sums = (rows: { tier: { period: number; longContext: boolean; offPeak: boolean }; uncachedInput: number }[]) =>
      new Map(rows.map(({ tier, uncachedInput }) => [
        JSON.stringify({ period: tier.period, longContext: tier.longContext, offPeak: tier.offPeak }), uncachedInput,
      ]));
    const doubled = new Map([...expected].map(([tier, input]) => [tier, input * 2]));
    expect(sums(store.usageByBucket(scope, [scope.from, scope.to], splits))).toEqual(doubled);
    expect(sums(store.usageByChannel(scope, splits))).toEqual(expected);
    expect(sums(store.usageNullChannelForTool(scope, 'dsh', splits))).toEqual(expected);
  } finally {
    store.close();
  }
});

it('分时段计价从 2026-08-16 16:00（UTC）开始，之前都按高峰价', () => {
  const store = UsageStore.open(':memory:');
  try {
    const start = Date.UTC(2026, 7, 16, 16);
    const usage = (key: string, ts: number): UsageEvent => ({
      tool: 'dsh', key, ts, sessionId: 'root', model: 'm',
      uncachedInput: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0,
    });
    store.upsertEvents([usage('before', start - 1), usage('after', start)]);
    const splits = [{ tool: 'dsh' as const, model: 'm', periods: [{ until: null, threshold: null, offPeak: true }] }];
    expect(store.usageByBucket({ from: 0, to: start + 1, geminiIncluded: true }, [start - 10, start, start + 10], splits)
      .map(({ bucket, tier }) => [bucket, tier.offPeak])).toEqual([[0, false], [1, true]]);
  } finally {
    store.close();
  }
});

it('旧单价按模型存取，同一天只留最早记下的那份', () => {
  const store = UsageStore.open(':memory:');
  try {
    const price = (input: number): ModelPrice => ({
      base: { input, output: 2, cacheRead: null, cacheWrite: null, cacheWrite1h: null }, longContext: null, maxInputTokens: null,
    });
    store.addPriceChange({ model: 'a', until: 200, price: price(2) });
    store.addPriceChange({ model: 'a', until: 100, price: price(1) });
    store.addPriceChange({ model: 'a', until: 200, price: price(9) });
    store.addPriceChange({ model: 'b', until: 100, price: price(3) });
    expect(store.listPriceChanges()).toEqual([
      { model: 'a', until: 100, price: price(1) }, { model: 'a', until: 200, price: price(2) }, { model: 'b', until: 100, price: price(3) },
    ]);
    store.clearPriceChanges('a');
    expect(store.listPriceChanges()).toEqual([{ model: 'b', until: 100, price: price(3) }]);
  } finally {
    store.close();
  }
});
