import type {
  BreakdownItem, CostSummary, CustomDateRange, OverviewData, ShareData, ShareItem, ShareRange,
  TrendBar, TrendGroupBy, TrendsData, TrendsQuery, UsageToolId,
} from '../../shared/contracts';
import { countRangeDays, parseLocalDate, sanitizeCustomRange } from '../../shared/date-range';
import type { UsageStore } from '../storage/usage-store';
import type { PricingLookup, Tool } from '../types';
import { rankModelTiers } from './model-tiers';
import { usageToolId } from './vendor';
import { breakdownModelId, isUnknownModel } from '../../shared/models';

export interface DashboardDeps {
  store: UsageStore;
  pricing: PricingLookup;
  now: () => number;
  /** Q-001 退路：included = false 时，所有统计都不含 tool = 'antigravity'。 */
  gemini: { included: boolean; reason: string | null };
}

const rangeDays = { '1d': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365 } as const;
const minute = 60_000;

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
  /** 整段都是已经过去的时间：按模型的合计沿用上次算好的，单价照样每次现查。 */
  past = false,
): PricedUsage[] {
  const from = boundaries[0];
  const to = boundaries.at(-1);
  if (from === undefined || to === undefined || from >= to) return [];
  const scope = { from, to, geminiIncluded, fullHistory };
  const read = <T>(what: unknown, compute: () => T): T =>
    past ? store.cachedPast(JSON.stringify([boundaries, geminiIncluded, what]), to, compute) : compute();
  const models = read('models', () => store.usageModels(scope));
  const thresholds = pricing === null ? [] : models.flatMap(({ tool, model }) => {
    const threshold = pricing.threshold(tool, model);
    return threshold === null ? [] : [{ tool, model, threshold }];
  });
  return read(thresholds, () => store.usageByBucket(scope, boundaries, thresholds, models)).map(({ bucket, tool, model, longContext, events, ...counts }) => ({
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
  if (groupBy === 'tool') return usageToolId(usage.tool, usage.model);
  if (groupBy === 'harness') return usage.tool;
  return breakdownModelId(usage.model);
}

/**
 * 计算按通道（byChannel）的分布：
 * - 带外接通道标记（channel 非空）的事件走部分覆盖索引 usageByChannel，零开销；
 * - 未带通道标记的事件直接复用已查出的 buckets（同一工具内混有两类事件时才补查该工具的 channel IS NULL 行）。
 */
function buildChannelBreakdown(
  store: UsageStore,
  scope: { from: number; to: number; geminiIncluded: boolean },
  pricing: PricingLookup | null,
  buckets: readonly PricedUsage[],
  harnesses: ReadonlyMap<string, BreakdownTotals>,
): Map<string, BreakdownTotals> {
  const channels = new Map<string, BreakdownTotals>();
  if (buckets.length === 0) return channels;

  const models = store.usageModels(scope);
  const thresholds = pricing === null ? [] : models.flatMap(({ tool, model }) => {
    const threshold = pricing.threshold(tool, model);
    return threshold === null ? [] : [{ tool, model, threshold }];
  });

  const explicitByTool = new Map<Tool, number>();
  for (const row of store.usageByChannel(scope, thresholds)) {
    const tokens = row.uncachedInput + row.cacheWrite5m + row.cacheWrite1h + row.cacheRead + row.output;
    if (tokens === 0) continue;
    const priced: PricedUsage = {
      bucket: 0,
      tool: row.tool,
      model: row.model,
      events: row.events,
      tokens,
      usd: pricing?.cost(row.tool, row.model, row, row.longContext === 1) ?? null,
    };
    addBreakdown(channels, row.channel, priced);
    explicitByTool.set(row.tool, (explicitByTool.get(row.tool) ?? 0) + tokens);
  }

  for (const usage of buckets) {
    if (usage.tokens === 0 || explicitByTool.has(usage.tool)) continue;
    addBreakdown(channels, `direct:${usage.tool}`, usage);
  }

  for (const [tool, explicitTokens] of explicitByTool) {
    const totalForTool = harnesses.get(tool)?.tokens ?? 0;
    if (explicitTokens >= totalForTool) continue;
    for (const row of store.usageNullChannelForTool(scope, tool, thresholds)) {
      const tokens = row.uncachedInput + row.cacheWrite5m + row.cacheWrite1h + row.cacheRead + row.output;
      if (tokens === 0) continue;
      const priced: PricedUsage = {
        bucket: 0,
        tool: row.tool,
        model: row.model,
        events: row.events,
        tokens,
        usd: pricing?.cost(row.tool, row.model, row, row.longContext === 1) ?? null,
      };
      addBreakdown(channels, `direct:${tool}`, priced);
    }
  }

  return channels;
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

function mostUsedTool<T extends string>(tokens: Map<T, number>): T {
  return [...tokens].sort(([a, aTokens], [b, bTokens]) => bTokens - aTokens || a.localeCompare(b))[0]![0];
}

function breakdownItems(groups: Map<string, BreakdownTotals>, totalTokens: number): BreakdownItem[] {
  return Array.from(groups, ([id, group]) => {
    // 模型名是图例的唯一 id。重名时合计用量，取用量最多的工具作为该行的工具。
    const tool = mostUsedTool(group.toolTokens);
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

function rangeDates(store: UsageStore, geminiIncluded: boolean, timestamp: number, range: ShareRange, custom?: CustomDateRange) {
  const today = startOfDay(timestamp);
  if (range === 'custom') {
    const valid = sanitizeCustomRange(custom?.from, custom?.to);
    if (!valid) throw new Error('自定义日期范围无效');
    return { first: parseLocalDate(valid.from), last: parseLocalDate(valid.to) };
  }
  const first = range === 'all'
    ? startOfDay(store.firstUsageTs(geminiIncluded) ?? timestamp)
    : shiftDay(today, 1 - rangeDays[range]);
  return { first, last: today };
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
  const modelTools = new Map<string, Map<Tool, number>>();
  const tools = new Map<string, BreakdownTotals>();
  const harnesses = new Map<string, BreakdownTotals>();
  let messages = 0;

  const buckets = priceUsageBuckets(store, boundaries, pricing, gemini.included, true);
  for (const usage of buckets) {
    const date = dates[usage.bucket]!;
    let day = byDate.get(date);
    if (!day) {
      day = emptyTotals();
      byDate.set(date, day);
    }
    addUsage(totals, usage);
    addUsage(day, usage);
    const id = breakdownModelId(usage.model);
    addBreakdown(models, id, usage);
    addBreakdown(tools, usageToolId(usage.tool, usage.model), usage);
    addBreakdown(harnesses, usage.tool, usage);
    // 查价要原始工具，和按厂商合并后的图例分别累计。
    const rawTokens = modelTools.get(id) ?? new Map<Tool, number>();
    rawTokens.set(usage.tool, (rawTokens.get(usage.tool) ?? 0) + usage.tokens);
    modelTools.set(id, rawTokens);
    messages += usage.events;
  }
  const channels = buildChannelBreakdown(store, { from: first.getTime(), to: tomorrow, geminiIncluded: gemini.included }, pricing, buckets, harnesses);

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
  const modelTiers = rankModelTiers(byModel.filter(({ tokens }) => tokens > 0).map(({ id, tool, tokens }) => {
    const price = isUnknownModel(id) ? null : pricing.resolve(mostUsedTool(modelTools.get(id)!), id)?.price.base ?? null;
    return { id, tool, tokens, price };
  }));
  const top = byModel[0];
  const activeMs = store.activeUsageDuration({ from: first.getTime(), to: tomorrow, geminiIncluded: gemini.included });
  return {
    generatedAt: new Date(generatedAt).toISOString(),
    totalTokens: totals.tokens, totalCost: costSummary(totals),
    activeDays, currentStreakDays, activeMinutes: Math.floor(activeMs / minute),
    peakDay, topModel: top ? { model: top.id, tool: top.tool, tokens: top.tokens } : null,
    messages, heatmap, byModel, byTool: breakdownItems(tools, totals.tokens),
    byHarness: breakdownItems(harnesses, totals.tokens),
    byChannel: breakdownItems(channels, totals.tokens),
    modelTiers, gemini,
  };
}

function shareItems(groups: Map<string, BreakdownTotals>, totalTokens: number): ShareItem[] {
  const items = breakdownItems(groups, totalTokens);
  const costTotal = items.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
  return items.map((item) => ({
    ...item,
    costSharePercent: item.costUsd !== null && costTotal > 0 ? 100 * item.costUsd / costTotal : null,
  }));
}

export function getShare({ store, pricing, now, gemini }: DashboardDeps, range: ShareRange, custom?: CustomDateRange): ShareData {
  const timestamp = now();
  const { first, last } = rangeDates(store, gemini.included, timestamp, range, custom);
  const boundaries = [first.getTime(), shiftDay(last, 1).getTime()];
  const totals = emptyTotals();
  const tools = new Map<string, BreakdownTotals>();
  const harnesses = new Map<string, BreakdownTotals>();
  const models = new Map<string, BreakdownTotals>();
  const buckets = priceUsageBuckets(store, boundaries, pricing, gemini.included, range === 'all');
  for (const usage of buckets) {
    if (usage.tokens === 0) continue;
    addUsage(totals, usage);
    addBreakdown(tools, usageToolId(usage.tool, usage.model), usage);
    addBreakdown(harnesses, usage.tool, usage);
    addBreakdown(models, breakdownModelId(usage.model), usage);
  }
  const channels = buildChannelBreakdown(
    store,
    { from: boundaries[0]!, to: boundaries[1]!, geminiIncluded: gemini.included },
    pricing,
    buckets,
    harnesses,
  );
  return {
    range, generatedAt: new Date(timestamp).toISOString(), from: dateLabel(first),
    ...(range === 'custom' ? { to: dateLabel(last) } : {}),
    totalTokens: totals.tokens, totalCost: costSummary(totals),
    byTool: shareItems(tools, totals.tokens),
    byHarness: shareItems(harnesses, totals.tokens),
    byChannel: shareItems(channels, totals.tokens),
    byModel: shareItems(models, totals.tokens),
    gemini,
  };
}

function trendBar(start: string, days: PricedUsage[][], groupBy: TrendGroupBy): TrendBar {
  let totalTokens = 0;
  let totalUsd: number | null = null;
  const seriesTotals = new Map<string, { tokens: number; usd: number | null }>();
  for (const day of days) {
    for (const usage of day) {
      const id = seriesId(groupBy, usage);
      let series = seriesTotals.get(id);
      if (!series) {
        series = { tokens: 0, usd: null };
        seriesTotals.set(id, series);
      }
      totalTokens += usage.tokens;
      series.tokens += usage.tokens;
      if (usage.tokens !== 0 && usage.usd !== null) {
        totalUsd = (totalUsd ?? 0) + usage.usd;
        series.usd = (series.usd ?? 0) + usage.usd;
      }
    }
  }
  const bySeries: TrendBar['bySeries'] = Object.create(null);
  const costBySeries: TrendBar['costBySeries'] = Object.create(null);
  for (const [id, series] of seriesTotals) {
    if (series.tokens <= 0) continue;
    bySeries[id] = series.tokens;
    costBySeries[id] = series.usd;
  }
  return { start, totalTokens, costUsd: totalTokens === 0 ? 0 : totalUsd, bySeries, costBySeries };
}

export function getTrends({ store, pricing, now, gemini }: DashboardDeps, query: TrendsQuery): TrendsData {
  const custom = query.range === 'custom' ? { from: query.from ?? '', to: query.to ?? '' } : undefined;
  const { first, last } = rangeDates(store, gemini.included, now(), query.range, custom);
  const spanDays = query.range === 'custom' ? countRangeDays(dateLabel(first), dateLabel(last)) : 0;
  const granularity = query.range === '7d' || query.range === '30d' || query.range === '90d'
    || (query.range === 'custom' && spanDays <= 90)
    ? 'day' : 'week';
  const periods = new Map<string, PricedUsage[][]>();
  const usageByDay: PricedUsage[][] = [];
  const boundaries: number[] = [];
  for (const day of calendarDays(first, last)) {
    const label = dateLabel(granularity === 'day' ? day : monday(day));
    let period = periods.get(label);
    if (!period) {
      period = [];
      periods.set(label, period);
    }
    // 同一周内的日桶汇入同一个周期，首周只统计查询范围内的日期。
    const usage: PricedUsage[] = [];
    boundaries.push(day.getTime());
    usageByDay.push(usage);
    period.push(usage);
  }
  boundaries.push(shiftDay(last, 1).getTime());

  const groups = new Map<string, BreakdownTotals>();
  let rangeTokens = 0;
  for (const usage of priceUsageBuckets(store, boundaries, pricing, gemini.included, query.range === 'all')) {
    addBreakdown(groups, seriesId(query.groupBy, usage), usage);
    rangeTokens += usage.tokens;
    usageByDay[usage.bucket]!.push(usage);
  }

  return {
    query, granularity, gemini, series: breakdownItems(groups, rangeTokens),
    bars: Array.from(periods, ([start, period]) => trendBar(start, period, query.groupBy)),
  };
}

/** 设置里「模型价格」列出的模型；没写模型名的占位名没法填单价，不列。附带出现过的外接通道列表。 */
export function usedModels(store: UsageStore): { tool: Tool; model: string; tokens: number; channels?: string[] }[] {
  const channelMap = new Map<string, string[]>();
  for (const { tool, model, channel } of store.modelChannels()) {
    const key = `${tool}\0${model}`;
    let list = channelMap.get(key);
    if (!list) channelMap.set(key, (list = []));
    list.push(channel);
  }
  return store.modelTokenTotals()
    .filter(({ model }) => !isUnknownModel(model))
    .map((row) => {
      const channels = channelMap.get(`${row.tool}\0${row.model}`);
      return channels && channels.length > 0 ? { ...row, channels } : row;
    });
}
