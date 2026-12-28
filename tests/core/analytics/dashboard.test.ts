import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getOverview, getShare, getTrends, usedModels, type DashboardDeps } from '../../../src/core/analytics/dashboard';
import { PricingService } from '../../../src/core/pricing';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { PricingLookup } from '../../../src/core/types';
import type { TrendsQuery } from '../../../src/shared/contracts';
import { billableTokens, event, fakePricing, withThreshold } from './fixtures';

let store: UsageStore;

const november = (day: number, hour = 12, minute = 0) => +new Date(2026, 10, day, hour, minute);

function deps(pricing = fakePricing(), now = november(25, 18)): DashboardDeps {
  return { store, pricing, now: () => now, gemini: { included: true, reason: null } };
}

function sharedTrend(options: DashboardDeps, query: Omit<TrendsQuery, 'chart'>) {
  const bars = getTrends(options, { ...query, chart: 'bars' });
  const lineQuery: TrendsQuery = { ...query, chart: 'line' };
  const line = getTrends(options, lineQuery);
  expect(line).toEqual({ ...bars, query: lineQuery });
  return line;
}

beforeEach(() => { store = UsageStore.open(':memory:'); });
afterEach(() => {
  store.close();
  vi.unstubAllEnvs();
});

it('从全部历史算概览、热力图、占比，退路同时排除 Gemini 的用量和活动', () => {
  store.upsertEvents([
    event('old', +new Date(2025, 9, 4), 'claude-alpha', 9),
    event('sun', november(22), 'neon', 40, { tool: 'antigravity' }),
    event('mon', november(23, 23, 56), 'claude-alpha', 79, {
      cacheWrite5m: 5, cacheWrite1h: 3, cacheRead: 7, output: 6, reasoning: 4,
    }),
    event('unknown', november(23, 23, 58), 'codex-auto-review', 20, { tool: 'codex' }),
    event('midnight', november(24, 0, 2), 'gpt', 50, { tool: 'codex' }),
    event('five-minute-gap', november(24, 0, 7), 'neon', 70, { tool: 'antigravity' }),
    event('six-minute-gap', november(24, 0, 13), 'claude-alpha', 10),
  ]);
  const pricing = fakePricing({ cost: (model, counts) => {
    if (model === 'codex-auto-review') return null;
    return billableTokens(counts) * (model === 'claude-alpha' ? 2 : model === 'neon' ? 3 : 1);
  } });
  const options = deps(pricing);
  const overview = getOverview(options);
  expect(overview).toMatchObject({
    generatedAt: new Date(november(25, 18)).toISOString(),
    totalTokens: 299, totalCost: { usd: 618, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
    messages: 7, activeDays: 4, currentStreakDays: 3, activeMinutes: 11,
    peakDay: { date: '2026-11-24', tokens: 130 },
    topModel: { model: 'claude-alpha', tool: 'claude', tokens: 119 },
  });
  expect(overview.byModel).toEqual([
    { id: 'claude-alpha', tool: 'claude', tokens: 119, sharePercent: 11900 / 299, costUsd: 238, unpricedModels: [], unknownTokens: 0 },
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
  expect(sharedTrend(options, { range: 'all', groupBy: 'tool' }).bars.at(-1)).toEqual({
    start: '2026-11-23', totalTokens: 250, costUsd: 480,
    bySeries: { claude: 110, codex: 70, gemini: 70 },
    costBySeries: { claude: 220, codex: 50, gemini: 210 },
  });

  const gemini = { included: false, reason: '合成退路' };
  const fallback = getOverview({ ...options, gemini });
  expect(fallback).toMatchObject({
    gemini, totalTokens: 189, totalCost: { usd: 288, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
    messages: 5, activeDays: 3, currentStreakDays: 2, activeMinutes: 6,
    peakDay: { date: '2026-11-23', tokens: 120 },
  });
  expect(fallback.byModel.map(({ id }) => id)).toEqual(['claude-alpha', 'gpt', 'codex-auto-review']);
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
  const cost = vi.fn<PricingLookup['cost']>((model, counts, { longContext: long }) =>
    model === 'unlisted' ? null : billableTokens(counts) * (long ? 3 : 1));
  const options = deps(fakePricing({ periods: (model) => withThreshold(model === 'tiered' ? 100 : null), cost }));
  expect(getOverview(options).totalCost).toEqual({ usd: 1940, unpricedModels: ['unlisted'], unknownTokens: 0 });
  expect(cost.mock.calls.filter((call) => call[0] === 'tiered')).toEqual([
    ['tiered', { uncachedInput: 100, cacheWrite5m: 6, cacheWrite1h: 4, cacheRead: 8, output: 1012 }, { period: 0, longContext: false, offPeak: false }],
    ['tiered', { uncachedInput: 211, cacheWrite5m: 12, cacheWrite1h: 3, cacheRead: 5, output: 39 }, { period: 0, longContext: true, offPeak: false }],
  ]);
  expect(getShare(options, '7d')).toMatchObject({
    totalTokens: 1511, totalCost: { usd: 1940, unpricedModels: ['unlisted'] },
    byTool: [{ id: 'codex', costUsd: 1940, costSharePercent: 100 }],
    byModel: [{ id: 'tiered', costSharePercent: 100 }, { id: 'unlisted', costSharePercent: null }],
  });
  const query = { range: '7d', groupBy: 'model' } as const;
  const { bars } = sharedTrend(options, query);
  expect(bars.slice(-3)).toEqual([
    { start: '2026-11-23', totalTokens: 111, costUsd: null, bySeries: { unlisted: 111 }, costBySeries: { unlisted: null } },
    { start: '2026-11-24', totalTokens: 1400, costUsd: 1940, bySeries: { tiered: 1400 }, costBySeries: { tiered: 1940 } },
    { start: '2026-11-25', totalTokens: 0, costUsd: 0, bySeries: {}, costBySeries: {} },
  ]);
  expect(getOverview(deps(fakePricing({ cost: () => null }))).totalCost).toEqual({
    usd: null, unpricedModels: ['tiered', 'unlisted'], unknownTokens: 0,
  });
  expect(getOverview(deps(fakePricing({ cost: () => 0 }))).totalCost).toEqual({ usd: 0, unpricedModels: [], unknownTokens: 0 });
  expect(sharedTrend(deps(fakePricing({ cost: () => 0 })), query).bars.at(-3)?.costBySeries).toEqual({ unlisted: 0 });
});

it('空库显示零费用和零消息，仍有空热力图和请求范围的空桶', () => {
  const overview = getOverview(deps());
  expect(overview).toMatchObject({
    totalTokens: 0, totalCost: { usd: 0, unpricedModels: [], unknownTokens: 0 }, activeDays: 0, currentStreakDays: 0,
    activeMinutes: 0, peakDay: null, topModel: null, messages: 0, byTool: [], byModel: [],
  });
  expect(overview.heatmap.every((day) => day.tokens === 0 && day.costUsd === 0)).toBe(true);
  expect(overview.modelTiers).toEqual({});
  expect(getShare(deps(), 'all')).toEqual({
    range: 'all', generatedAt: overview.generatedAt, from: '2026-11-25', gemini: overview.gemini,
    totalTokens: 0, totalCost: { usd: 0, unpricedModels: [], unknownTokens: 0 },
    byTool: [], byHarness: [], byChannel: [], byModel: [],
  });
  const trend = sharedTrend(deps(), { range: '7d', groupBy: 'tool' });
  expect(trend.series).toEqual([]);
  expect(trend.bars).toHaveLength(7);
  expect(trend.bars.at(-1)).toEqual({
    start: '2026-11-25', totalTokens: 0, costUsd: 0, bySeries: {}, costBySeries: {},
  });
  const all = sharedTrend(deps(), { range: 'all', groupBy: 'tool' });
  expect(all.granularity).toBe('week');
  expect(all.bars).toEqual([{ start: '2026-11-23', totalTokens: 0, costUsd: 0, bySeries: {}, costBySeries: {} }]);
});

type BucketUsage = [date: string, tokens: number];
const last7Days: BucketUsage[] = [['2026-11-19', 20], ['2026-11-23', 18], ['2026-11-25', 5]];
const last30Days: BucketUsage[] = [['2026-10-27', 10], ['2026-11-18', 11], ...last7Days];
const last90Days: BucketUsage[] = [['2026-08-28', 8], ['2026-10-26', 6], ...last30Days];
const busyWeeks: BucketUsage[] = [['2026-08-24', 15], ['2026-10-26', 16], ['2026-11-16', 31], ['2026-11-23', 23]];

interface TrendFixture {
  range: TrendsQuery['range'];
  granularity: 'day' | 'week';
  count: number;
  first: string;
  last: string;
  used: BucketUsage[];
  alpha: number;
}

const trendFixtures: TrendFixture[] = [
  {
    range: '7d', alpha: 43, granularity: 'day',
    count: 7, first: '2026-11-19', last: '2026-11-25', used: last7Days,
  },
  {
    range: '30d', alpha: 64, granularity: 'day',
    count: 30, first: '2026-10-27', last: '2026-11-25', used: last30Days,
  },
  {
    range: '90d', alpha: 78, granularity: 'day',
    count: 90, first: '2026-08-28', last: '2026-11-25', used: last90Days,
  },
  {
    range: '1y', alpha: 89, granularity: 'week',
    count: 53, first: '2025-11-24', last: '2026-11-23', used: [['2025-11-24', 4], ...busyWeeks],
  },
  {
    range: 'all', alpha: 111, granularity: 'week',
    count: 54, first: '2025-11-17', last: '2026-11-23', used: [['2025-11-17', 13], ['2025-11-24', 13], ...busyWeeks],
  },
];

it.each(trendFixtures)('$range 柱状和折线按本地日或周统计全部系列的用量和费用', ({ range, granularity, count, first, last, used, alpha }) => {
  const samples: [number, number][] = [
    [+new Date(2025, 10, 19, 12), 13], [+new Date(2025, 10, 24, 12), 9], [+new Date(2025, 10, 26, 12), 4],
    [+new Date(2026, 7, 27, 12), 7], [+new Date(2026, 7, 28), 8],
    [+new Date(2026, 9, 26, 12), 6], [+new Date(2026, 9, 27), 10],
    [november(18), 11], [november(19, 0), 20],
    [november(23, 9), 5], [november(23, 9, 59), 7], [november(23, 11), 6],
    [november(25, 8, 40), 2], [november(25, 11), 3],
  ];
  store.upsertEvents([
    ...samples.map(([ts, tokens], index) => event(String(index), ts, 'claude-alpha', tokens)),
    event('beta-first', november(23, 7), 'beta', 100, { tool: 'codex' }),
    event('beta-last', november(25, 12), 'beta', 150, { tool: 'codex' }),
    event('gamma', november(23, 11), 'gamma', 80, { tool: 'antigravity' }),
    event('out-of-range', november(26, 0), 'claude-alpha', 999),
  ]);
  const options = deps(fakePricing({ cost: (model, counts) =>
    model === 'beta' ? null : billableTokens(counts) * (model === 'gamma' ? 3 : 2) }));
  const trend = sharedTrend(options, { range, groupBy: 'model' });
  const legend = [{ id: 'claude-alpha', tokens: alpha }, { id: 'beta', tokens: 250 }, { id: 'gamma', tokens: 80 }]
    .sort((a, b) => b.tokens - a.tokens);
  expect(trend.series.map(({ id, tokens }) => ({ id, tokens }))).toEqual(legend);
  expect(trend.series.find(({ id }) => id === 'beta')).toMatchObject({ costUsd: null, unpricedModels: ['beta'], unknownTokens: 0 });
  expect(trend.bars).toHaveLength(count);
  expect(trend.bars[0]?.start).toBe(first);
  expect(trend.bars.at(-1)?.start).toBe(last);
  expect(trend.granularity).toBe(granularity);
  if (granularity === 'week') {
    expect(trend.bars.every(({ start }) => new Date(start + 'T00:00:00Z').getUTCDay() === 1)).toBe(true);
  }
  expect(trend.bars.filter(({ totalTokens }) => totalTokens > 0)).toEqual(used.map(([start, tokens]) => {
    if (start === '2026-11-23') {
      const beta = granularity === 'week' ? 250 : 100;
      return {
        start, totalTokens: tokens + beta + 80, costUsd: tokens * 2 + 240,
        bySeries: { 'claude-alpha': tokens, beta, gamma: 80 }, costBySeries: { 'claude-alpha': tokens * 2, beta: null, gamma: 240 },
      };
    }
    if (start === '2026-11-25') {
      return {
        start, totalTokens: tokens + 150, costUsd: tokens * 2,
        bySeries: { 'claude-alpha': tokens, beta: 150 }, costBySeries: { 'claude-alpha': tokens * 2, beta: null },
      };
    }
    return { start, totalTokens: tokens, costUsd: tokens * 2, bySeries: { 'claude-alpha': tokens }, costBySeries: { 'claude-alpha': tokens * 2 } };
  }));
  expect(trend.bars.filter(({ totalTokens }) => totalTokens === 0)
    .every(({ costUsd, bySeries, costBySeries }) =>
      costUsd === 0 && Object.keys(bySeries).length === 0 && Object.keys(costBySeries).length === 0)).toBe(true);
});

it('工具图例使用 gemini id，退路后全部范围从仍计入的最早一天开始', () => {
  store.upsertEvents([
    event('first', november(1), 'same-name', 40, { tool: 'antigravity' }),
    event('last', november(25, 12), 'same-name', 20, { tool: 'codex' }),
  ]);
  const query: TrendsQuery = { range: 'all', chart: 'bars', groupBy: 'tool' };
  const withGemini = getTrends(deps(), query);
  expect(withGemini.bars[0]).toEqual({
    start: '2026-10-26', totalTokens: 40, costUsd: 40, bySeries: { gemini: 40 }, costBySeries: { gemini: 40 },
  });
  expect(withGemini.series.map(({ id }) => id)).toEqual(['gemini', 'codex']);
  expect(getOverview(deps()).byModel).toEqual([
    { id: 'same-name', tool: 'gemini', tokens: 60, sharePercent: 100, costUsd: 60, unpricedModels: [], unknownTokens: 0 },
  ]);
  const gemini = { included: false, reason: '合成退路' };
  const fallback = getTrends({ ...deps(), gemini }, query);
  expect(getShare({ ...deps(), gemini }, 'all')).toMatchObject({
    from: '2026-11-25', gemini, totalTokens: 20, totalCost: { usd: 20 },
    byTool: [{ id: 'codex', tokens: 20, costSharePercent: 100 }],
    byModel: [{ id: 'same-name', tool: 'codex', tokens: 20, sharePercent: 100 }],
  });
  expect(getOverview(deps()).modelTiers['same-name']?.tool).toBe('gemini');
  expect(getOverview({ ...deps(), gemini }).modelTiers).toEqual({
    'same-name': { tool: 'codex', rank: 0, count: 1, priced: false, pos: 0, steps: 0 },
  });
  expect(fallback.gemini).toEqual(gemini);
  expect(fallback.series.map(({ id, tokens }) => ({ id, tokens }))).toEqual([{ id: 'codex', tokens: 20 }]);
  expect(fallback.bars).toEqual([{
    start: '2026-11-23', totalTokens: 20, costUsd: 20, bySeries: { codex: 20 }, costBySeries: { codex: 20 },
  }]);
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
    event('before', start - 1, 'claude-fixture', 100),
    ...Array.from({ length: hours }, (_, index) =>
      event(String(index), start + index * 3_600_000, 'claude-fixture', index + 1)),
    event('after', nextDay, 'claude-fixture', 200),
  ]);
  const options = deps(fakePricing(), +new Date(2026, month, day + 1, 12));
  expect(getShare(deps(fakePricing(), nextDay - 1), '1d')).toMatchObject({
    from: label, totalTokens: tokens, byTool: [{ id: 'claude', tokens }], byModel: [{ id: 'claude-fixture', tokens }],
  });
  expect(getShare(deps(fakePricing(), nextDay), '1d').totalTokens).toBe(200);
  expect(getOverview(options).heatmap.slice(-3).map((cell) => cell.tokens)).toEqual([100, tokens, 200]);
  const trend = sharedTrend(options, { range: '30d', groupBy: 'tool' });
  expect(trend.bars.slice(-3).map((bar) => bar.totalTokens)).toEqual([100, tokens, 200]);
  expect(trend.bars.at(-2)).toEqual({
    start: label, totalTokens: tokens, costUsd: tokens, bySeries: { claude: tokens }, costBySeries: { claude: tokens },
  });
});

it('半小时时区按本地午夜分桶', () => {
  // 默认 Vitest fork 可在测试内切换时区。线程模式则从启动进程继承 TZ。
  vi.stubEnv('TZ', 'Asia/Kolkata');
  const start = november(25, 0);
  expect(new Date(start).getTimezoneOffset()).toBe(-330);
  store.upsertEvents([
    event('yesterday', start - 1, 'claude-fixture', 100),
    event('zero', start, 'claude-fixture', 2),
    event('after-midnight', november(25, 0, 45), 'claude-fixture', 3),
    event('one', november(25, 1), 'claude-fixture', 7),
  ]);
  expect(getOverview(deps()).heatmap.slice(-2).map((cell) => cell.tokens)).toEqual([100, 12]);
  expect(getShare(deps(), '1d')).toMatchObject({ from: '2026-11-25', totalTokens: 12 });
  const trend = sharedTrend(deps(), { range: '7d', groupBy: 'tool' });
  expect(trend.bars.slice(-2)).toEqual([
    { start: '2026-11-24', totalTokens: 100, costUsd: 100, bySeries: { claude: 100 }, costBySeries: { claude: 100 } },
    { start: '2026-11-25', totalTokens: 12, costUsd: 12, bySeries: { claude: 12 }, costBySeries: { claude: 12 } },
  ]);
});

it('Claude Code 用不同模型时，概览和趋势都按模型名归厂商', () => {
  store.upsertEvents([
    event('cc-ds', november(24), 'deepseek-v4-flash', 50),
    event('cc-claude', november(24), 'claude-opus-5-5', 30),
    event('cc-glm', november(24), 'glm-5', 10),
  ]);
  const byVendor = [
    { id: 'deepseek', tool: 'deepseek', tokens: 50 },
    { id: 'claude', tool: 'claude', tokens: 30 },
    { id: 'glm', tool: 'glm', tokens: 10 },
  ];
  const overview = getOverview(deps());
  expect(overview.byTool).toMatchObject(byVendor);
  expect(overview.byModel.find(({ id }) => id === 'deepseek-v4-flash')?.tool).toBe('deepseek');
  const trends = sharedTrend(deps(), { groupBy: 'tool', range: '7d' });
  expect(trends.series).toMatchObject(byVendor);
  expect(trends.bars.at(-2)?.bySeries).toEqual({ deepseek: 50, claude: 30, glm: 10 });
});

it('按工具按模型厂商分：Zed 的用量按模型名归到 DeepSeek、Claude、GPT、通义千问等，认不出的算其他，趋势图同样分', () => {
  store.upsertEvents([
    event('cc', november(24), 'claude-opus-5-5', 100),
    event('z-ds', november(24), 'deepseek/deepseek-v4-flash', 50, { tool: 'zed' }),
    event('z-claude', november(24), 'claude-sonnet-4-6', 30, { tool: 'zed' }),
    event('z-gpt', november(24), 'gpt-5.5', 20, { tool: 'zed' }),
    event('z-gemini', november(24), 'gemini-3.1-pro-preview', 10, { tool: 'zed' }),
    event('z-qwen', november(24), 'qwen/qwen3-coder', 5, { tool: 'zed' }),
    event('z-other', november(24), 'zed-unknown', 2, { tool: 'zed' }),
  ]);
  const overview = getOverview(deps());
  expect(overview.byTool.map(({ id, tool, tokens }) => [id, tool, tokens])).toEqual([
    ['claude', 'claude', 130], ['deepseek', 'deepseek', 50], ['codex', 'codex', 20], ['gemini', 'gemini', 10], ['qwen', 'qwen', 5], ['other', 'other', 2],
  ]);
  expect(overview.byModel.find(({ id }) => id === 'deepseek/deepseek-v4-flash')?.tool).toBe('deepseek');
  const trends = sharedTrend(deps(), { groupBy: 'tool', range: '7d' });
  expect(trends.series.map(({ id }) => id)).toEqual(['claude', 'deepseek', 'codex', 'gemini', 'qwen', 'other']);
  expect(trends.bars.at(-2)).toEqual({
    start: '2026-11-24', totalTokens: 217, costUsd: 217,
    bySeries: { claude: 130, deepseek: 50, codex: 20, gemini: 10, qwen: 5, other: 2 },
    costBySeries: { claude: 130, deepseek: 50, codex: 20, gemini: 10, qwen: 5, other: 2 },
  });
  expect(usedModels(store)).toContainEqual({ tool: 'zed', model: 'deepseek/deepseek-v4-flash', tokens: 50 });
});

it('没写模型名的用量照常计入，但不算「没单价的模型」，单独记 token 数，设置里也不列', () => {
  store.upsertEvents([
    event('priced', november(24), 'claude-alpha', 100),
    event('codex-unknown', november(24, 13), 'unknown', 30, { tool: 'codex' }),
    event('gemini-unknown', november(24, 14), 'gemini-model-0', 20, { tool: 'antigravity' }),
    event('unpriced', november(24, 15), 'unlisted', 10, { tool: 'codex' }),
  ]);
  const pricing = fakePricing({ cost: (model, counts) => (model === 'claude-alpha' ? billableTokens(counts) : null) });
  const overview = getOverview(deps(pricing));
  expect(overview.totalTokens).toBe(160);
  expect(overview.totalCost).toEqual({ usd: 100, unpricedModels: ['unlisted'], unknownTokens: 50 });
  // 两家的占位名合成一行 unknown
  expect(overview.byModel.find(({ id }) => id === 'unknown')).toMatchObject({ tokens: 50, costUsd: null, unpricedModels: [], unknownTokens: 50 });
  expect(overview.byModel.some(({ id }) => id === 'gemini-model-0')).toBe(false);
  expect(overview.byTool.find(({ id }) => id === 'codex')).toMatchObject({ costUsd: null, unpricedModels: ['unlisted'], unknownTokens: 30 });
  const trends = getTrends(deps(pricing), { groupBy: 'model', chart: 'bars', range: '7d' });
  expect(trends.series.find(({ id }) => id === 'unknown')).toMatchObject({ tokens: 50, unknownTokens: 50 });
  expect(usedModels(store).map(({ model }) => model).sort()).toEqual(['claude-alpha', 'unlisted']);
});

it.each([
  ['1d', '2026-11-25', 1], ['7d', '2026-11-19', 3], ['30d', '2026-10-27', 7],
  ['90d', '2026-08-28', 15], ['1y', '2025-11-26', 31], ['all', '2025-11-19', 63],
] as const)('百分比 %s 从本地起点算到明天零点，按模型、按厂商分别核对用量和费用', (range, from, alpha) => {
  store.upsertEvents([
    event('old', +new Date(2025, 10, 19, 12), 'claude-alpha', 32),
    event('year', +new Date(2025, 10, 26), 'claude-alpha', 16),
    event('quarter', +new Date(2026, 7, 28), 'claude-alpha', 8),
    event('month', +new Date(2026, 9, 27), 'claude-alpha', 4),
    event('week', november(19, 0), 'claude-alpha', 2),
    event('day', november(25, 0), 'claude-alpha', 1),
    event('zed', november(25), 'gpt', 25, { tool: 'zed', cacheRead: 15, output: 10, reasoning: 5 }),
    event('codex', november(25), 'gpt', 20, { tool: 'codex' }),
    event('unpriced', november(25), 'codex-auto-review', 10, { tool: 'codex' }),
    event('tomorrow', november(26, 0), 'claude-alpha', 1000),
  ]);
  const options = deps(fakePricing({ cost: (model, counts) =>
    model === 'codex-auto-review' ? null : billableTokens(counts) * (model === 'gpt' ? 1 : 2) }));
  const share = getShare(options, range);
  const tokens = alpha + 80;
  const cost = 2 * alpha + 70;
  expect(share).toMatchObject({
    range, from, generatedAt: new Date(november(25, 18)).toISOString(), gemini: options.gemini,
    totalTokens: tokens, totalCost: { usd: cost, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
    byTool: [
      { id: 'codex', tokens: 80, costUsd: 70, sharePercent: 8000 / tokens, costSharePercent: 7000 / cost },
      { id: 'claude', tokens: alpha, costUsd: 2 * alpha, sharePercent: 100 * alpha / tokens, costSharePercent: 200 * alpha / cost },
    ],
  });
  expect(share.byModel).toHaveLength(3);
  expect(share.byModel).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'gpt', tool: 'codex', tokens: 70, costUsd: 70, sharePercent: 7000 / tokens, costSharePercent: 7000 / cost }),
    expect.objectContaining({ id: 'claude-alpha', tokens: alpha, costUsd: 2 * alpha, costSharePercent: 200 * alpha / cost }),
    expect.objectContaining({ id: 'codex-auto-review', tokens: 10, costUsd: null, costSharePercent: null }),
  ]));
  for (const items of [share.byTool, share.byModel]) {
    expect(items.reduce((sum, item) => sum + item.sharePercent, 0)).toBeCloseTo(100, 10);
    expect(items.reduce((sum, item) => sum + (item.costSharePercent ?? 0), 0)).toBeCloseTo(100, 10);
  }
  if (range !== '1d') {
    const trend = getTrends(options, { chart: 'bars', groupBy: 'model', range });
    expect(share.byModel.map(({ costSharePercent, ...row }) => row)).toEqual(trend.series);
  }
});

it('百分比没有用量、全部缺价或费用总计为零时，不产生费用占比', () => {
  store.upsertEvents([
    event('unpriced', november(24), 'unlisted', 10),
    event('unknown', november(24), 'unknown', 20, { tool: 'codex' }),
    event('gemini', november(24), 'gemini-model-0', 5, { tool: 'antigravity' }),
    event('empty', november(25), 'claude-alpha', 0),
  ]);
  expect(getShare(deps(), '1d')).toMatchObject({ totalTokens: 0, totalCost: { usd: 0 }, byTool: [], byModel: [] });
  const missing = getShare(deps(fakePricing({ cost: () => null })), '7d');
  expect(missing.totalCost).toEqual({ usd: null, unpricedModels: ['unlisted'], unknownTokens: 25 });
  expect(missing.byModel).toMatchObject([
    { id: 'unknown', tool: 'codex', tokens: 25, unknownTokens: 25, costUsd: null },
    { id: 'unlisted', tokens: 10, costUsd: null },
  ]);
  const free = getShare(deps(fakePricing({ cost: () => 0 })), '7d');
  expect(free.totalCost.usd).toBe(0);
  for (const data of [missing, free]) {
    expect([...data.byModel, ...data.byTool].every((item) => item.costSharePercent === null)).toBe(true);
  }
});

it('费用合计为正时免费项占 0%，返回的明细只含聚合字段', () => {
  store.upsertEvents([
    event('paid', november(25), 'claude-alpha', 60, { sessionId: 'synthetic-id' }),
    event('free', november(25), 'deepseek-v4-flash', 40, { tool: 'zed' }),
  ]);
  const options = deps(fakePricing({ cost: (model, counts) => model === 'claude-alpha' ? billableTokens(counts) : 0 }));
  const paid = { tool: 'claude', tokens: 60, sharePercent: 60, costUsd: 60, costSharePercent: 100, unpricedModels: [], unknownTokens: 0 };
  const free = { tool: 'deepseek', tokens: 40, sharePercent: 40, costUsd: 0, costSharePercent: 0, unpricedModels: [], unknownTokens: 0 };
  expect(getShare(options, '1d')).toEqual({
    range: '1d', generatedAt: new Date(options.now()).toISOString(), from: '2026-11-25', gemini: options.gemini,
    totalTokens: 100, totalCost: { usd: 60, unpricedModels: [], unknownTokens: 0 },
    byTool: [{ id: 'claude', ...paid }, { id: 'deepseek', ...free }],
    byHarness: [{ id: 'claude', ...paid }, { id: 'zed', ...free }],
    byChannel: [{ id: 'direct:claude', ...paid }, { id: 'direct:zed', ...free }],
    byModel: [{ id: 'claude-alpha', ...paid }, { id: 'deepseek-v4-flash', ...free }],
  });
});

it('解耦维度：同一客户端跑多厂商模型、同一工具混用官方和外接通道时，按客户端/按通道/按厂商均精确分摊', () => {
  store.upsertEvents([
    event('cc', november(25), 'claude-opus-4-6', 100, { tool: 'claude' }),
    event('dsh-ds', november(25), 'deepseek/deepseek-v4.1-flash', 200, { tool: 'dsh', channel: 'commandcode' }),
    event('dsh-kimi', november(25), 'moonshot/kimi-k2', 50, { tool: 'dsh', channel: 'commandcode' }),
    event('dsh-direct', november(25), 'deepseek/deepseek-v4.1-flash', 50, { tool: 'dsh' }),
  ]);
  const options = deps(fakePricing({ cost: (_model, counts) => billableTokens(counts) }));
  const overview = getOverview(options);
  expect(overview.byTool.map(({ id, tokens }) => [id, tokens])).toEqual([
    ['deepseek', 250],
    ['claude', 100],
    ['kimi', 50],
  ]);
  expect(overview.byHarness.map(({ id, tokens }) => [id, tokens])).toEqual([
    ['dsh', 300],
    ['claude', 100],
  ]);
  expect(overview.byChannel.map(({ id, tokens }) => [id, tokens])).toEqual([
    ['commandcode', 250],
    ['direct:claude', 100],
    ['direct:dsh', 50],
  ]);

  const trends = sharedTrend(options, { range: '7d', groupBy: 'harness' });
  expect(trends.series.map(({ id, tokens }) => [id, tokens])).toEqual([
    ['dsh', 300],
    ['claude', 100],
  ]);
  expect(trends.bars.at(-1)?.bySeries).toEqual({ dsh: 300, claude: 100 });

  const share = getShare(options, '1d');
  expect(share.byHarness.map(({ id, tokens }) => [id, tokens])).toEqual([
    ['dsh', 300],
    ['claude', 100],
  ]);
  expect(share.byChannel.map(({ id, tokens }) => [id, tokens])).toEqual([
    ['commandcode', 250],
    ['direct:claude', 100],
    ['direct:dsh', 50],
  ]);

  expect(usedModels(store)).toEqual([
    { tool: 'dsh', model: 'deepseek/deepseek-v4.1-flash', tokens: 250, channels: ['commandcode'] },
    { tool: 'claude', model: 'claude-opus-4-6', tokens: 100 },
    { tool: 'dsh', model: 'moonshot/kimi-k2', tokens: 50, channels: ['commandcode'] },
  ]);
});

it('概览按全部历史排位，手填单价生效后重新排，未知模型始终没单价', () => {
  store.upsertEvents([
    event('old', +new Date(2025, 9, 4), 'claude-alpha', 100),
    event('new', november(25), 'claude-fixture', 50),
    event('missing', november(25), 'claude-x', 200),
    event('codex', november(25), 'unknown', 15, { tool: 'codex' }),
    event('gemini', november(25), 'gemini-model-0', 20, { tool: 'antigravity' }),
  ]);
  const pricing = new PricingService({
    store, now: () => november(25), cacheFile: 'unused', http: { request: vi.fn() },
  });
  const rates = { output: 10e-6, input: 2e-6, cacheRead: null, cacheWrite: null, cacheWrite1h: null };
  for (const id of ['claude-alpha', 'claude-fixture', 'unknown']) pricing.setOverride(id, rates);
  const options = deps(pricing);
  const { modelTiers } = getOverview(options);
  expect(modelTiers).toMatchObject({
    'claude-alpha': { tool: 'claude', rank: 0, count: 3, priced: true, pos: 0, steps: 1.35 },
    'claude-fixture': { tool: 'claude', rank: 1, count: 3, priced: true, steps: 1.35 },
    'claude-x': { tool: 'claude', rank: 2, count: 3, priced: false, pos: 1, steps: 1.35 },
    unknown: { tool: 'gemini', rank: 0, count: 1, priced: false, pos: 0, steps: 0 },
  });
  expect(modelTiers['claude-fixture']!.pos).toBeCloseTo(0.35 / 1.35, 12);
  expect(modelTiers).not.toHaveProperty('gemini-model-0');
  expect(getShare(options, '1d').byModel.map(({ id }) => id)).not.toContain('claude-alpha');
  expect(getShare(options, 'all').byModel.map(({ id }) => id)).toContain('claude-alpha');
  expect(getOverview(options).modelTiers).toEqual(modelTiers);
  pricing.setOverride('claude-x', { ...rates, output: 20e-6 });
  expect(getOverview(options).modelTiers).toMatchObject({
    'claude-x': { rank: 0, priced: true }, 'claude-alpha': { rank: 1 }, 'claude-fixture': { rank: 2 },
  });
});

it('同名模型按总用量最多的厂商归家，按用量最多的原始工具查价，同量取字母序靠前的', () => {
  store.upsertEvents([
    event('first', november(20), 'claude-alpha', 25),
    event('second', november(21), 'claude-alpha', 15, { tool: 'zed' }),
    event('gpt-1', november(22), 'claude-alpha', 20, { tool: 'codex' }),
    event('gpt-2', november(25), 'claude-alpha', 10, { tool: 'codex' }),
    event('tie-z', november(25), 'claude-fixture', 5, { tool: 'zed' }),
    event('tie-c', november(25), 'claude-fixture', 5),
  ]);
  const pricing = fakePricing({ resolve: (model) => {
    const base = { output: 1, input: 1, cacheRead: null, cacheWrite: null, cacheWrite1h: null };
    return { source: 'litellm', matchedKey: model, price: { base, maxInputTokens: null, longContext: null } };
  } });
  const overview = getOverview(deps(pricing));
  expect(overview.byModel).toMatchObject([{ tool: 'claude', tokens: 70 }, { tool: 'claude', tokens: 10 }]);
  expect(overview.modelTiers).toEqual({
    'claude-alpha': { tool: 'claude', rank: 0, count: 2, priced: true, pos: 0, steps: 0.35 },
    'claude-fixture': { tool: 'claude', rank: 1, count: 2, priced: true, pos: 1, steps: 0.35 },
  });
});

it('自定义日期区间支持单日、多日与超 90 天按周汇总，并拒绝非法区间', () => {
  store.upsertEvents([
    event('before', november(20), 'claude-alpha', 50),
    event('d1', november(22), 'claude-alpha', 30),
    event('d2', november(23), 'codex-beta', 20, { tool: 'codex' }),
    event('d3', november(24), 'claude-alpha', 10),
    event('after', november(25), 'claude-alpha', 90),
  ]);
  const options = deps(fakePricing({ cost: (model, counts) => (model === 'claude-alpha' ? 2 : 3) * billableTokens(counts) }));

  // 3 天自定义区间：只含 22–24 日，不含 20 日和 25 日
  const share3 = getShare(options, 'custom', { from: '2026-11-22', to: '2026-11-24' });
  expect(share3.range).toBe('custom');
  expect(share3.from).toBe('2026-11-22');
  expect(share3.to).toBe('2026-11-24');
  expect(share3.totalTokens).toBe(60);
  expect(share3.totalCost.usd).toBe(40 * 2 + 20 * 3);
  expect(share3.byTool.map(({ id, tokens }) => [id, tokens])).toEqual([['claude', 40], ['codex', 20]]);

  // 单日区间
  const share1 = getShare(options, 'custom', { from: '2026-11-23', to: '2026-11-23' });
  expect(share1.from).toBe('2026-11-23');
  expect(share1.to).toBe('2026-11-23');
  expect(share1.totalTokens).toBe(20);

  // 趋势：<= 90 天按天
  const trend3 = getTrends(options, { groupBy: 'tool', chart: 'bars', range: 'custom', from: '2026-11-22', to: '2026-11-24' });
  expect(trend3.granularity).toBe('day');
  expect(trend3.bars.map((b) => [b.start, b.totalTokens])).toEqual([
    ['2026-11-22', 30],
    ['2026-11-23', 20],
    ['2026-11-24', 10],
  ]);

  // 趋势：> 90 天按周
  const trendLong = getTrends(options, { groupBy: 'tool', chart: 'line', range: 'custom', from: '2026-08-01', to: '2026-11-25' });
  expect(trendLong.granularity).toBe('week');
  // 2026-08-01（周六）所在周的周一是 07-27，到 11-23 那周共 18 个周桶，每桶从周一开始，合计等于同区间的百分比合计
  expect(trendLong.bars).toHaveLength(18);
  expect(trendLong.bars[0]!.start).toBe('2026-07-27');
  expect(trendLong.bars.at(-1)!.start).toBe('2026-11-23');
  expect(trendLong.bars.every((b) => new Date(`${b.start}T00:00:00`).getDay() === 1)).toBe(true);
  const longShare = getShare(options, 'custom', { from: '2026-08-01', to: '2026-11-25' });
  expect(trendLong.bars.reduce((sum, b) => sum + b.totalTokens, 0)).toBe(longShare.totalTokens);

  // 90 天按天、91 天按周（切换边界）
  const trend90 = getTrends(options, { groupBy: 'tool', chart: 'bars', range: 'custom', from: '2026-08-28', to: '2026-11-25' });
  expect(trend90.granularity).toBe('day');
  expect(trend90.bars).toHaveLength(90);
  const trend91 = getTrends(options, { groupBy: 'tool', chart: 'bars', range: 'custom', from: '2026-08-27', to: '2026-11-25' });
  expect(trend91.granularity).toBe('week');

  // 非法自定义区间抛错
  expect(() => getShare(options, 'custom')).toThrow();
  expect(() => getShare(options, 'custom', { from: '2026-11-25', to: '2026-11-22' })).toThrow();
  expect(() => getTrends(options, { groupBy: 'tool', chart: 'bars', range: 'custom', from: '2026-02-30', to: '2026-03-01' })).toThrow();
});

it('调过价、分高峰低谷的模型，概览、趋势、百分比、按通道算出的费用一致', () => {
  const until = Date.UTC(2026, 10, 24);
  // 2026-11-23 是周一、24 是周二；按 UTC 取时刻，和本机时区无关
  const at = (day: number, hour: number) => Date.UTC(2026, 10, day, hour);
  const rows: [string, number, number, number][] = [
    // 键、时间、token、应得单价（旧价 1、新价 10，低谷减半）
    ['old-off', at(22, 12), 100, 0.5],
    ['old-peak', at(23, 7), 10, 1],
    ['new-peak', at(24, 7), 20, 10],
    ['new-off', at(24, 5), 40, 5],
  ];
  store.upsertEvents(rows.flatMap(([key, ts, tokens]) => [
    event(key, ts, 'deepseek-x', tokens, { tool: 'dsh' }),
    event(`${key}-relay`, ts, 'deepseek-x', tokens, { tool: 'dsh', channel: 'relay' }),
  ]));
  const pricing = fakePricing({
    periods: () => [{ until, threshold: null, offPeak: true }, { until: null, threshold: null, offPeak: true }],
    cost: (_model, counts, { period, offPeak }) => billableTokens(counts) * (period === 0 ? 1 : 10) * (offPeak ? 0.5 : 1),
  });
  const half = rows.reduce((sum, [, , tokens, rate]) => sum + tokens * rate, 0);
  const options = deps(pricing);
  const overview = getOverview(options);
  const share = getShare(options, '7d');
  const trends = getTrends(options, { range: '7d', groupBy: 'model', chart: 'bars' });
  for (const usd of [overview.totalCost.usd, share.totalCost.usd, trends.series[0]!.costUsd, trends.bars.reduce((sum, bar) => sum + (bar.costUsd ?? 0), 0)]) {
    expect(usd).toBeCloseTo(half * 2, 9);
  }
  for (const { byChannel } of [overview, share]) {
    expect(byChannel.map(({ id, costUsd }) => [id, costUsd]).sort()).toEqual([['direct:dsh', half], ['relay', half]]);
  }
});
