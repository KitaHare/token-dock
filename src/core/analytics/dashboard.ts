import type {
  BreakdownItem, CostSummary, OverviewData, TrendBar, TrendCandle, TrendGroupBy, TrendsData, TrendsQuery, UsageToolId,
} from '../../shared/contracts';
import type { UsageStore } from '../storage/usage-store';
import type { PricingLookup, Tool } from '../types';
import { usageToolId } from './vendor';
import { breakdownModelId, isUnknownModel } from '../../shared/models';

export interface DashboardDeps {
  store: UsageStore;
  pricing: PricingLookup;
  now: () => number;
  /** Q-001 退路：included = false 时，所有统计都不含 tool = 'antigravity'。 */
  gemini: { included: boolean; reason: string | null };
}

const rangeDays = { '7d': 7, '30d': 30, '90d': 90, '1y': 365 } as const;
const minute = 60_000;
const hour = 60 * minute;

interface PricedUsage {
  bucket: number;
  tool: Tool;
  model: string;
  tokens: number;
  events: number;
  usd: number | null;
}

interface UsageTotals {
  tokens: number;
  usd: number | null;
  unpricedModels: Set<string>;
  unknownTokens: number;
}

interface BreakdownTotals extends UsageTotals {
  toolTokens: Map<UsageToolId, number>;
}

/** @internal 把每个时间桶、工具、模型和长上下文档位的用量按当前价格折算。 */
export function priceUsageBuckets(
  store: UsageStore,
  boundaries: readonly number[],
  pricing: PricingLookup | null,
  geminiIncluded: boolean,
  fullHistory = false,
): PricedUsage[] {
  const from = boundaries[0];
  const to = boundaries.at(-1);
  if (from === undefined || to === undefined || from >= to) return [];
  const scope = { from, to, geminiIncluded, fullHistory };
  const models = store.usageModels(scope);
  const thresholds = pricing === null ? [] : models.flatMap(({ tool, model }) => {
    const threshold = pricing.threshold(tool, model);
    return threshold === null ? [] : [{ tool, model, threshold }];
  });
  return store.usageByBucket(scope, boundaries, thresholds, models).map(({ bucket, tool, model, longContext, events, ...counts }) => ({
    bucket, tool, model, events,
    tokens: counts.uncachedInput + counts.cacheWrite5m + counts.cacheWrite1h + counts.cacheRead + counts.output,
    usd: pricing?.cost(tool, model, counts, longContext === 1) ?? null,
  }));
}

function emptyTotals(): UsageTotals {
  return { tokens: 0, usd: null, unpricedModels: new Set(), unknownTokens: 0 };
}

function addUsage(totals: UsageTotals, usage: PricedUsage): void {
  totals.tokens += usage.tokens;
  if (usage.tokens === 0) return;
  if (usage.usd !== null) totals.usd = (totals.usd ?? 0) + usage.usd;
  // 没写模型名的记录没法填单价，单独记 token 数，不算进「没单价的模型」
  else if (isUnknownModel(usage.model)) totals.unknownTokens += usage.tokens;
  else totals.unpricedModels.add(usage.model);
}

function costUsd(totals: UsageTotals): number | null {
  return totals.tokens === 0 ? 0 : totals.usd;
}

function costSummary(totals: UsageTotals): CostSummary {
  return { usd: costUsd(totals), unpricedModels: [...totals.unpricedModels].sort(), unknownTokens: totals.unknownTokens };
}

/** @internal 小条和悬停卡复用仪表盘的费用合计口径。 */
export function summarizeUsage(rows: readonly PricedUsage[]): { tokens: number; cost: CostSummary } {
  const totals = emptyTotals();
  for (const row of rows) addUsage(totals, row);
  return { tokens: totals.tokens, cost: costSummary(totals) };
}

function seriesId(groupBy: TrendGroupBy, usage: PricedUsage): string {
  return groupBy === 'tool' ? usageToolId(usage.tool, usage.model) : breakdownModelId(usage.model);
}

function addBreakdown(groups: Map<string, BreakdownTotals>, id: string, usage: PricedUsage): void {
  let group = groups.get(id);
  if (!group) {
    group = { ...emptyTotals(), toolTokens: new Map() };
    groups.set(id, group);
  }
  addUsage(group, usage);
  const tool = usageToolId(usage.tool, usage.model);
  group.toolTokens.set(tool, (group.toolTokens.get(tool) ?? 0) + usage.tokens);
}

function breakdownItems(groups: Map<string, BreakdownTotals>, totalTokens: number): BreakdownItem[] {
  return Array.from(groups, ([id, group]) => {
    // 模型名是图例的唯一 id。重名时合计用量，取用量最多的工具作为该行的工具。
    const [tool] = [...group.toolTokens].sort(([a, aTokens], [b, bTokens]) =>
      bTokens - aTokens || a.localeCompare(b))[0]!;
    return {
      id, tool, tokens: group.tokens,
      sharePercent: totalTokens === 0 ? 0 : 100 * group.tokens / totalTokens,
      costUsd: costUsd(group), unpricedModels: [...group.unpricedModels].sort(), unknownTokens: group.unknownTokens,
    };
  }).sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
}

function startOfDay(ts: number): Date {
  const day = new Date(ts);
  day.setHours(0, 0, 0, 0);
  return day;
}

function shiftDay(day: Date, offset: number): Date {
  const shifted = new Date(day.getTime());
  shifted.setDate(shifted.getDate() + offset);
  shifted.setHours(0, 0, 0, 0);
  return shifted;
}

function monday(day: Date): Date {
  return shiftDay(day, -((day.getDay() + 6) % 7));
}

function dateLabel(day: Date): string {
  const year = String(day.getFullYear()).padStart(4, '0');
  const month = String(day.getMonth() + 1).padStart(2, '0');
  const date = String(day.getDate()).padStart(2, '0');
  return `${year}-${month}-${date}`;
}

function calendarDays(first: Date, today: Date): Date[] {
  const days: Date[] = [];
  for (let day = first; day <= today; day = shiftDay(day, 1)) days.push(day);
  return days;
}

function nextHourBoundary(start: number, end: number): number {
  const time = new Date(start);
  const elapsed = time.getMinutes() * minute + time.getSeconds() * 1000 + time.getMilliseconds();
  const next = Math.min(start + hour - elapsed, end);
  const offset = time.getTimezoneOffset();
  if (new Date(next).getTimezoneOffset() === offset) return next;

  // 换时处另开一桶，秋季重复的小时按实际先后各算一次。
  let before = start;
  let after = next;
  while (after - before > 1) {
    const middle = before + Math.floor((after - before) / 2);
    if (new Date(middle).getTimezoneOffset() === offset) before = middle;
    else after = middle;
  }
  return after;
}

export function getOverview({ store, pricing, now, gemini }: DashboardDeps): OverviewData {
  const generatedAt = now();
  const today = startOfDay(generatedAt);
  const tomorrow = shiftDay(today, 1).getTime();
  const first = startOfDay(store.firstUsageTs(gemini.included) ?? generatedAt);
  const days = calendarDays(first, today);
  const dates = days.map(dateLabel);
  const boundaries = [...days.map((day) => day.getTime()), tomorrow];
  const totals = emptyTotals();
  const byDate = new Map<string, UsageTotals>();
  const models = new Map<string, BreakdownTotals>();
  const tools = new Map<string, BreakdownTotals>();
  let messages = 0;

  for (const usage of priceUsageBuckets(store, boundaries, pricing, gemini.included, true)) {
    const date = dates[usage.bucket]!;
    let day = byDate.get(date);
    if (!day) {
      day = emptyTotals();
      byDate.set(date, day);
    }
    addUsage(totals, usage);
    addUsage(day, usage);
    addBreakdown(models, breakdownModelId(usage.model), usage);
    addBreakdown(tools, usageToolId(usage.tool, usage.model), usage);
    messages += usage.events;
  }

  let activeDays = 0;
  let peakDay: OverviewData['peakDay'] = null;
  for (const date of dates) {
    const tokens = byDate.get(date)?.tokens ?? 0;
    if (tokens === 0) continue;
    activeDays++;
    if (peakDay === null || tokens > peakDay.tokens) peakDay = { date, tokens };
  }
  let currentStreakDays = 0;
  let streakIndex = dates.length - 1;
  if (!byDate.get(dateLabel(today))?.tokens) streakIndex--;
  for (; streakIndex >= 0 && byDate.get(dates[streakIndex]!)?.tokens; streakIndex--) currentStreakDays++;

  const heatmap = calendarDays(shiftDay(monday(today), -52 * 7), today).map((day) => {
    const date = dateLabel(day);
    const usage = byDate.get(date);
    return { date, tokens: usage?.tokens ?? 0, costUsd: usage ? costUsd(usage) : 0 };
  });
  const byModel = breakdownItems(models, totals.tokens);
  const top = byModel[0];
  const activeMs = store.activeUsageDuration({ from: first.getTime(), to: tomorrow, geminiIncluded: gemini.included });
  return {
    generatedAt: new Date(generatedAt).toISOString(),
    totalTokens: totals.tokens, totalCost: costSummary(totals),
    activeDays, currentStreakDays, activeMinutes: Math.floor(activeMs / minute),
    peakDay, topModel: top ? { model: top.id, tool: top.tool, tokens: top.tokens } : null,
    messages, heatmap, byModel, byTool: breakdownItems(tools, totals.tokens), gemini,
  };
}

function trendBar(start: string, slots: PricedUsage[][], groupBy: TrendGroupBy): TrendBar {
  const totals = emptyTotals();
  const bySeries = new Map<string, number>();
  for (const slot of slots) {
    for (const usage of slot) {
      addUsage(totals, usage);
      const id = seriesId(groupBy, usage);
      bySeries.set(id, (bySeries.get(id) ?? 0) + usage.tokens);
    }
  }
  return { start, totalTokens: totals.tokens, costUsd: costUsd(totals), bySeries: Object.fromEntries(bySeries) };
}

function trendCandle(start: string, slots: PricedUsage[][]): TrendCandle {
  const totals = emptyTotals();
  const active: number[] = [];
  for (const slot of slots) {
    const previous = totals.tokens;
    for (const usage of slot) addUsage(totals, usage);
    const tokens = totals.tokens - previous;
    if (tokens > 0) active.push(tokens);
  }
  return {
    start, open: active[0] ?? 0, high: active.length ? Math.max(...active) : 0,
    low: active.length ? Math.min(...active) : 0, close: active.at(-1) ?? 0,
    totalTokens: totals.tokens, costUsd: costUsd(totals), activeSlots: active.length,
  };
}

export function getTrends({ store, pricing, now, gemini }: DashboardDeps, query: TrendsQuery): TrendsData {
  const timestamp = now();
  const today = startOfDay(timestamp);
  const first = query.range === 'all'
    ? startOfDay(store.firstUsageTs(gemini.included) ?? timestamp)
    : shiftDay(today, 1 - rangeDays[query.range]);
  const byHour = query.chart === 'kline' && (query.range === '7d' || query.range === '30d');
  const granularity = query.range === '7d' || query.range === '30d' || (query.range === '90d' && query.chart === 'bars')
    ? 'day' : 'week';
  const periods = new Map<string, PricedUsage[][]>();
  const slots: PricedUsage[][] = [];
  const boundaries: number[] = [];
  for (const day of calendarDays(first, today)) {
    const label = dateLabel(granularity === 'day' ? day : monday(day));
    let period = periods.get(label);
    if (!period) {
      period = [];
      periods.set(label, period);
    }
    const end = shiftDay(day, 1).getTime();
    for (let start = day.getTime(); start < end; start = byHour ? nextHourBoundary(start, end) : end) {
      const usage: PricedUsage[] = [];
      boundaries.push(start);
      slots.push(usage);
      period.push(usage);
    }
  }
  boundaries.push(shiftDay(today, 1).getTime());

  const groups = new Map<string, BreakdownTotals>();
  const include = query.include === null ? null : new Set(query.include);
  let rangeTokens = 0;
  for (const usage of priceUsageBuckets(store, boundaries, pricing, gemini.included, query.range === 'all')) {
    const id = seriesId(query.groupBy, usage);
    addBreakdown(groups, id, usage);
    rangeTokens += usage.tokens;
    if (include === null || include.has(id)) slots[usage.bucket]!.push(usage);
  }

  return {
    query, granularity, gemini, series: breakdownItems(groups, rangeTokens),
    bars: query.chart === 'bars' ? Array.from(periods, ([start, period]) => trendBar(start, period, query.groupBy)) : null,
    kline: query.chart === 'kline' ? Array.from(periods, ([start, period]) => trendCandle(start, period)) : null,
  };
}

/** 设置里「模型价格」列出的模型；没写模型名的占位名没法填单价，不列。 */
export function usedModels(store: UsageStore): { tool: Tool; model: string; tokens: number }[] {
  return store.modelTokenTotals().filter(({ model }) => !isUnknownModel(model));
}
