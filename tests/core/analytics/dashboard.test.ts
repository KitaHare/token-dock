import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getOverview, getTrends, usedModels, type DashboardDeps } from '../../../src/core/analytics/dashboard';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { PricingLookup } from '../../../src/core/types';
import type { TrendsQuery } from '../../../src/shared/contracts';
import { billableTokens, event, fakePricing } from './fixtures';

let store: UsageStore;

const november = (day: number, hour = 12, minute = 0) => +new Date(2026, 10, day, hour, minute);

function deps(pricing = fakePricing(), now = november(25, 18)): DashboardDeps {
  return { store, pricing, now: () => now, gemini: { included: true, reason: null } };
}

beforeEach(() => { store = UsageStore.open(':memory:'); });
afterEach(() => {
  store.close();
  vi.unstubAllEnvs();
});

it('从全部历史算概览、热力图、占比，退路同时排除 Gemini 的用量和活动', () => {
  store.upsertEvents([
    event('old', +new Date(2025, 9, 4), 'alpha', 9),
    event('sun', november(22), 'neon', 40, { tool: 'antigravity' }),
    event('mon', november(23, 23, 56), 'alpha', 79, {
      cacheWrite5m: 5, cacheWrite1h: 3, cacheRead: 7, output: 6, reasoning: 4,
    }),
    event('unknown', november(23, 23, 58), 'codex-auto-review', 20, { tool: 'codex' }),
    event('midnight', november(24, 0, 2), 'gpt', 50, { tool: 'codex' }),
    event('five-minute-gap', november(24, 0, 7), 'neon', 70, { tool: 'antigravity' }),
    event('six-minute-gap', november(24, 0, 13), 'alpha', 10),
  ]);
  const pricing = fakePricing({ cost: (_tool, model, counts) => {
    if (model === 'codex-auto-review') return null;
    return billableTokens(counts) * (model === 'alpha' ? 2 : model === 'neon' ? 3 : 1);
  } });
  const options = deps(pricing);
  const overview = getOverview(options);
  expect(overview).toMatchObject({
    generatedAt: new Date(november(25, 18)).toISOString(),
    totalTokens: 299, totalCost: { usd: 618, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
    messages: 7, activeDays: 4, currentStreakDays: 3, activeMinutes: 11,
    peakDay: { date: '2026-11-24', tokens: 130 },
    topModel: { model: 'alpha', tool: 'claude', tokens: 119 },
  });
  expect(overview.byModel).toEqual([
    { id: 'alpha', tool: 'claude', tokens: 119, sharePercent: 11900 / 299, costUsd: 238, unpricedModels: [], unknownTokens: 0 },
    { id: 'neon', tool: 'gemini', tokens: 110, sharePercent: 11000 / 299, costUsd: 330, unpricedModels: [], unknownTokens: 0 },
    { id: 'gpt', tool: 'codex', tokens: 50, sharePercent: 5000 / 299, costUsd: 50, unpricedModels: [], unknownTokens: 0 },
    { id: 'codex-auto-review', tool: 'codex', tokens: 20, sharePercent: 2000 / 299, costUsd: null, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
  ]);
  expect(overview.byTool).toEqual([
    { id: 'claude', tool: 'claude', tokens: 119, sharePercent: 11900 / 299, costUsd: 238, unpricedModels: [], unknownTokens: 0 },
    { id: 'gemini', tool: 'gemini', tokens: 110, sharePercent: 11000 / 299, costUsd: 330, unpricedModels: [], unknownTokens: 0 },
    { id: 'codex', tool: 'codex', tokens: 70, sharePercent: 7000 / 299, costUsd: 50, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
  ]);
  expect(overview.heatmap).toHaveLength(367);
  expect(overview.heatmap[0]).toEqual({ date: '2025-11-24', tokens: 0, costUsd: 0 });
  expect(overview.heatmap.slice(-4)).toEqual([
    { date: '2026-11-22', tokens: 40, costUsd: 120 },
    { date: '2026-11-23', tokens: 120, costUsd: 200 },
    { date: '2026-11-24', tokens: 130, costUsd: 280 },
    { date: '2026-11-25', tokens: 0, costUsd: 0 },
  ]);

  const gemini = { included: false, reason: '合成退路' };
  const fallback = getOverview({ ...options, gemini });
  expect(fallback).toMatchObject({
    gemini, totalTokens: 189, totalCost: { usd: 288, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
    messages: 5, activeDays: 3, currentStreakDays: 2, activeMinutes: 6,
    peakDay: { date: '2026-11-23', tokens: 120 },
  });
  expect(fallback.byModel.map(({ id }) => id)).toEqual(['alpha', 'gpt', 'codex-auto-review']);
  expect(fallback.byTool.map(({ id }) => id)).toEqual(['claude', 'codex']);
  expect(fallback.heatmap.at(-4)).toEqual({ date: '2026-11-22', tokens: 0, costUsd: 0 });
  expect(usedModels(store)).toContainEqual({ tool: 'antigravity', model: 'neon', tokens: 110 });
});

it('先按每个请求的输入分档，再按组加总五类 token 并使用当前单价', () => {
  const tool = 'codex';
  const sameDay = november(24, 8);
  store.upsertEvents([
    event('equal', sameDay, 'tiered', 90, { tool, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 5, output: 12 }),
    event('above', sameDay + 200, 'tiered', 91, { tool, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 5, output: 37 }),
    event('large-output', sameDay + 300, 'tiered', 10, {
      tool, cacheWrite5m: 4, cacheWrite1h: 1, cacheRead: 3, output: 1000, reasoning: 500,
    }),
    event('above-again', sameDay + 400, 'tiered', 120, { tool, cacheWrite5m: 10, output: 2 }),
    event('unpriced', november(23), 'unlisted', 111, { tool }),
  ]);
  const cost = vi.fn<PricingLookup['cost']>((_tool, model, counts, long) =>
    model === 'unlisted' ? null : billableTokens(counts) * (long ? 3 : 1));
  const options = deps(fakePricing({ threshold: (_tool, model) => model === 'tiered' ? 100 : null, cost }));
  expect(getOverview(options).totalCost).toEqual({ usd: 1940, unpricedModels: ['unlisted'], unknownTokens: 0 });
  expect(cost.mock.calls.filter((call) => call[1] === 'tiered')).toEqual([
    ['codex', 'tiered', { uncachedInput: 100, cacheWrite5m: 6, cacheWrite1h: 4, cacheRead: 8, output: 1012 }, false],
    ['codex', 'tiered', { uncachedInput: 211, cacheWrite5m: 12, cacheWrite1h: 3, cacheRead: 5, output: 39 }, true],
  ]);
  const bars = getTrends(options, { range: '7d', chart: 'bars', groupBy: 'model', include: ['unlisted'] }).bars;
  expect(bars?.slice(-3)).toEqual([
    { start: '2026-11-23', totalTokens: 111, costUsd: null, bySeries: { unlisted: 111 } },
    { start: '2026-11-24', totalTokens: 0, costUsd: 0, bySeries: {} },
    { start: '2026-11-25', totalTokens: 0, costUsd: 0, bySeries: {} },
  ]);
  expect(getOverview(deps(fakePricing({ cost: () => null }))).totalCost).toEqual({
    usd: null, unpricedModels: ['tiered', 'unlisted'], unknownTokens: 0,
  });
  expect(getOverview(deps(fakePricing({ cost: () => 0 }))).totalCost).toEqual({ usd: 0, unpricedModels: [], unknownTokens: 0 });
});

it('空库显示零费用和零消息，仍有空热力图和请求范围的空桶', () => {
  const overview = getOverview(deps());
  expect(overview).toMatchObject({
    totalTokens: 0, totalCost: { usd: 0, unpricedModels: [], unknownTokens: 0 }, activeDays: 0, currentStreakDays: 0,
    activeMinutes: 0, peakDay: null, topModel: null, messages: 0, byTool: [], byModel: [],
  });
  expect(overview.heatmap.every((day) => day.tokens === 0 && day.costUsd === 0)).toBe(true);
  const trend = getTrends(deps(), { range: '7d', chart: 'kline', groupBy: 'tool', include: null });
  expect(trend.series).toEqual([]);
  expect(trend.kline).toHaveLength(7);
  expect(trend.kline?.at(-1)).toEqual({
    start: '2026-11-25', open: 0, high: 0, low: 0, close: 0, activeSlots: 0, totalTokens: 0, costUsd: 0,
  });
});

type Slot = [date: string, tokens: number[]];
const last7Days: Slot[] = [['2026-11-19', [20]], ['2026-11-23', [12, 6]], ['2026-11-25', [2, 3]]];
const last30Days: Slot[] = [['2026-10-27', [10]], ['2026-11-18', [11]], ...last7Days];
const last90Days: Slot[] = [['2026-08-28', [8]], ['2026-10-26', [6]], ...last30Days];
const busyWeeks: Slot[] = [['2026-10-26', [6, 10]], ['2026-11-16', [11, 20]], ['2026-11-23', [18, 5]]];
const yearWeeks: Slot[] = [['2025-11-24', [4]], ['2026-08-24', [7, 8]], ...busyWeeks];

interface TrendFixture {
  range: TrendsQuery['range'];
  bars: { count: number; first: string; last: string; used: Slot[] };
  kline: { count: number; first: string; last: string; used: Slot[] };
  alpha: number;
}

const trendFixtures: TrendFixture[] = [
  {
    range: '7d', alpha: 43,
    bars: { count: 7, first: '2026-11-19', last: '2026-11-25', used: last7Days },
    kline: { count: 7, first: '2026-11-19', last: '2026-11-25', used: last7Days },
  },
  {
    range: '30d', alpha: 64,
    bars: { count: 30, first: '2026-10-27', last: '2026-11-25', used: last30Days },
    kline: { count: 30, first: '2026-10-27', last: '2026-11-25', used: last30Days },
  },
  {
    range: '90d', alpha: 78,
    bars: { count: 90, first: '2026-08-28', last: '2026-11-25', used: last90Days },
    kline: { count: 14, first: '2026-08-24', last: '2026-11-23', used: [['2026-08-24', [8]], ...busyWeeks] },
  },
  {
    range: '1y', alpha: 89,
    bars: { count: 53, first: '2025-11-24', last: '2026-11-23', used: yearWeeks },
    kline: { count: 53, first: '2025-11-24', last: '2026-11-23', used: yearWeeks },
  },
  {
    range: 'all', alpha: 111,
    bars: { count: 54, first: '2025-11-17', last: '2026-11-23', used: [
      ['2025-11-17', [13]], ['2025-11-24', [9, 4]], ...yearWeeks.slice(1),
    ] },
    kline: { count: 54, first: '2025-11-17', last: '2026-11-23', used: [
      ['2025-11-17', [13]], ['2025-11-24', [9, 4]], ...yearWeeks.slice(1),
    ] },
  },
];

it.each(trendFixtures)('$range 柱状和 K 线按本地日或周分桶，图例保留未选中的组', ({ range, bars, kline, alpha }) => {
  const samples: [number, number][] = [
    [+new Date(2025, 10, 19, 12), 13], [+new Date(2025, 10, 24, 12), 9], [+new Date(2025, 10, 26, 12), 4],
    [+new Date(2026, 7, 27, 12), 7], [+new Date(2026, 7, 28), 8],
    [+new Date(2026, 9, 26, 12), 6], [+new Date(2026, 9, 27), 10],
    [november(18), 11], [november(19, 0), 20],
    [november(23, 9), 5], [november(23, 9, 59), 7], [november(23, 11), 6],
    [november(25, 8, 40), 2], [november(25, 11), 3],
  ];
  store.upsertEvents([
    ...samples.map(([ts, tokens], index) => event(String(index), ts, 'alpha', tokens)),
    event('beta-first', november(23, 7), 'beta', 100, { tool: 'codex' }),
    event('beta-last', november(25, 12), 'beta', 150, { tool: 'codex' }),
    event('gamma', november(23, 11), 'gamma', 80, { tool: 'antigravity' }),
    event('out-of-range', november(26, 0), 'alpha', 999),
  ]);
  const options = deps(fakePricing({ cost: (_tool, model, counts) =>
    model === 'beta' ? null : billableTokens(counts) * 2 }));
  const query = { range, groupBy: 'model' as const, include: ['alpha'] };
  const barData = getTrends(options, { ...query, chart: 'bars' });
  const candleData = getTrends(options, { ...query, chart: 'kline' });
  const legend = [{ id: 'alpha', tokens: alpha }, { id: 'beta', tokens: 250 }, { id: 'gamma', tokens: 80 }]
    .sort((a, b) => b.tokens - a.tokens);
  expect(barData.series.map(({ id, tokens }) => ({ id, tokens }))).toEqual(legend);
  expect(barData.series.find(({ id }) => id === 'beta')).toMatchObject({ costUsd: null, unpricedModels: ['beta'], unknownTokens: 0 });
  expect(candleData.series).toEqual(barData.series);
  expect(barData.kline).toBeNull();
  expect(candleData.bars).toBeNull();
  for (const [data, fixture, points] of [[barData, bars, barData.bars], [candleData, kline, candleData.kline]] as const) {
    expect(points).toHaveLength(fixture.count);
    expect(points?.[0]?.start).toBe(fixture.first);
    expect(points?.at(-1)?.start).toBe(fixture.last);
    expect(data.granularity).toBe(fixture.last === '2026-11-25' ? 'day' : 'week');
    if (data.granularity === 'week') {
      expect(points?.every(({ start }) => new Date(start + 'T00:00:00Z').getUTCDay() === 1)).toBe(true);
    }
  }
  expect(barData.bars?.filter(({ totalTokens }) => totalTokens > 0)).toEqual(bars.used.map(([start, slots]) => {
    const tokens = slots.reduce((sum, value) => sum + value, 0);
    return { start, totalTokens: tokens, costUsd: tokens * 2, bySeries: { alpha: tokens } };
  }));
  expect(barData.bars?.filter(({ totalTokens }) => totalTokens === 0)
    .every(({ costUsd, bySeries }) => costUsd === 0 && Object.keys(bySeries).length === 0)).toBe(true);
  expect(candleData.kline?.filter(({ totalTokens }) => totalTokens > 0)).toEqual(kline.used.map(([start, slots]) => {
    const tokens = slots.reduce((sum, value) => sum + value, 0);
    return {
      start, totalTokens: tokens, costUsd: tokens * 2, activeSlots: slots.length,
      open: slots[0], high: Math.max(...slots), low: Math.min(...slots), close: slots.at(-1),
    };
  }));
  expect(candleData.kline?.filter(({ totalTokens }) => totalTokens === 0)
    .every(({ costUsd, open, high, low, close, activeSlots }) =>
      [costUsd, open, high, low, close, activeSlots].every((n) => n === 0))).toBe(true);
});

it('工具图例使用 gemini id，退路后全部范围从仍计入的最早一天开始', () => {
  store.upsertEvents([
    event('first', november(1), 'same-name', 40, { tool: 'antigravity' }),
    event('last', november(25, 12), 'same-name', 20, { tool: 'codex' }),
  ]);
  const query: TrendsQuery = { range: 'all', chart: 'bars', groupBy: 'tool', include: ['gemini'] };
  const withGemini = getTrends(deps(), query);
  expect(withGemini.bars?.[0]).toEqual({
    start: '2026-10-26', totalTokens: 40, costUsd: 40, bySeries: { gemini: 40 },
  });
  expect(withGemini.series.map(({ id }) => id)).toEqual(['gemini', 'codex']);
  expect(getOverview(deps()).byModel).toEqual([
    { id: 'same-name', tool: 'gemini', tokens: 60, sharePercent: 100, costUsd: 60, unpricedModels: [], unknownTokens: 0 },
  ]);
  const gemini = { included: false, reason: '合成退路' };
  const fallback = getTrends({ ...deps(), gemini }, query);
  expect(fallback.gemini).toEqual(gemini);
  expect(fallback.series.map(({ id, tokens }) => ({ id, tokens }))).toEqual([{ id: 'codex', tokens: 20 }]);
  expect(fallback.bars).toEqual([{ start: '2026-11-23', totalTokens: 0, costUsd: 0, bySeries: {} }]);
});

it.each([
  { month: 2, day: 8, label: '2026-03-08', hours: 23, tokens: 276 },
  { month: 10, day: 1, label: '2026-11-01', hours: 25, tokens: 325 },
])('纽约 $label 的本地日有 $hours 个实际小时', ({ month, day, label, hours, tokens }) => {
  vi.stubEnv('TZ', 'America/New_York');
  const start = +new Date(2026, month, day);
  const nextDay = +new Date(2026, month, day + 1);
  expect(nextDay - start).toBe(hours * 3_600_000);
  store.upsertEvents([
    event('before', start - 1, 'fixture', 100),
    ...Array.from({ length: hours }, (_, index) =>
      event(String(index), start + index * 3_600_000, 'fixture', index + 1)),
    event('after', nextDay, 'fixture', 200),
  ]);
  const options = deps(fakePricing(), +new Date(2026, month, day + 1, 12));
  expect(getOverview(options).heatmap.slice(-3).map((cell) => cell.tokens)).toEqual([100, tokens, 200]);
  const trend = getTrends(options, { range: '30d', chart: 'kline', groupBy: 'tool', include: null });
  expect(trend.kline?.at(-2)).toEqual({
    start: label, totalTokens: tokens, costUsd: tokens, activeSlots: hours, open: 1, low: 1, high: hours, close: hours,
  });
});

it('按本地整点和午夜分桶（支持半小时时区）', () => {
  // 默认 Vitest fork 可在测试内切换时区。线程模式则从启动进程继承 TZ。
  vi.stubEnv('TZ', 'Asia/Kolkata');
  const start = november(25, 0);
  store.upsertEvents([
    event('yesterday', start - 1, 'fixture', 100),
    event('zero', start, 'fixture', 2),
    event('same-hour', november(25, 0, 45), 'fixture', 3),
    event('one', november(25, 1), 'fixture', 7),
  ]);
  expect(getOverview(deps()).heatmap.slice(-2).map((cell) => cell.tokens)).toEqual([100, 12]);
  expect(getTrends(deps(), { range: '7d', chart: 'kline', groupBy: 'tool', include: null }).kline?.at(-1)).toEqual({
    start: '2026-11-25', totalTokens: 12, costUsd: 12, activeSlots: 2, open: 5, low: 5, high: 7, close: 7,
  });
});

it('按工具按模型厂商分：Zed 的用量按模型名归到 DeepSeek、Claude、GPT、Gemini 或其他，趋势图同样分', () => {
  store.upsertEvents([
    event('cc', november(24), 'claude-opus-5-5', 100),
    event('z-ds', november(24), 'deepseek/deepseek-v4-flash', 50, { tool: 'zed' }),
    event('z-claude', november(24), 'claude-sonnet-4-6', 30, { tool: 'zed' }),
    event('z-gpt', november(24), 'gpt-5.5', 20, { tool: 'zed' }),
    event('z-gemini', november(24), 'gemini-3.1-pro-preview', 10, { tool: 'zed' }),
    event('z-other', november(24), 'qwen/qwen3-coder', 5, { tool: 'zed' }),
  ]);
  const overview = getOverview(deps());
  expect(overview.byTool.map(({ id, tool, tokens }) => [id, tool, tokens])).toEqual([
    ['claude', 'claude', 130], ['deepseek', 'deepseek', 50], ['codex', 'codex', 20], ['gemini', 'gemini', 10], ['other', 'other', 5],
  ]);
  expect(overview.byModel.find(({ id }) => id === 'deepseek/deepseek-v4-flash')?.tool).toBe('deepseek');
  const trends = getTrends(deps(), { groupBy: 'tool', chart: 'bars', range: '7d', include: null });
  expect(trends.series.map(({ id }) => id)).toEqual(['claude', 'deepseek', 'codex', 'gemini', 'other']);
  expect(usedModels(store)).toContainEqual({ tool: 'zed', model: 'deepseek/deepseek-v4-flash', tokens: 50 });
});

it('没写模型名的用量照常计入，但不算「没单价的模型」，单独记 token 数，设置里也不列', () => {
  store.upsertEvents([
    event('priced', november(24), 'alpha', 100),
    event('codex-unknown', november(24, 13), 'unknown', 30, { tool: 'codex' }),
    event('gemini-unknown', november(24, 14), 'gemini-model-0', 20, { tool: 'antigravity' }),
    event('unpriced', november(24, 15), 'unlisted', 10, { tool: 'codex' }),
  ]);
  const pricing = fakePricing({ cost: (_tool, model, counts) => (model === 'alpha' ? billableTokens(counts) : null) });
  const overview = getOverview(deps(pricing));
  expect(overview.totalTokens).toBe(160);
  expect(overview.totalCost).toEqual({ usd: 100, unpricedModels: ['unlisted'], unknownTokens: 50 });
  // 两家的占位名合成一行 unknown
  expect(overview.byModel.find(({ id }) => id === 'unknown')).toMatchObject({ tokens: 50, costUsd: null, unpricedModels: [], unknownTokens: 50 });
  expect(overview.byModel.some(({ id }) => id === 'gemini-model-0')).toBe(false);
  expect(overview.byTool.find(({ id }) => id === 'codex')).toMatchObject({ costUsd: null, unpricedModels: ['unlisted'], unknownTokens: 30 });
  const trends = getTrends(deps(pricing), { groupBy: 'model', chart: 'bars', range: '7d', include: null });
  expect(trends.series.find(({ id }) => id === 'unknown')).toMatchObject({ tokens: 50, unknownTokens: 50 });
  expect(usedModels(store).map(({ model }) => model).sort()).toEqual(['alpha', 'unlisted']);
});
