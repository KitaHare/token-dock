import type { CostSummary } from '../../shared/contracts';
import type { UsageStore } from '../storage/usage-store';
import { TOOLS, type PricingLookup, type Tool } from '../types';
import { priceUsageBuckets, summarizeUsage } from './dashboard';
import { runningRoots } from './sessions';

export interface DockMetrics {
  todayTokens: number;
  todayByTool: Record<Tool, number>;
  monthByTool: Record<Tool, number>;
  todayCost: CostSummary;
  todayCostByTool: Record<Tool, number | null>;
  monthCostByTool: Record<Tool, number | null>;
  /** 今日、本月各家有用量但没单价的模型名（排好序、去重）；没有价格服务时是空数组。 */
  todayUnpricedByTool: Record<Tool, string[]>;
  monthUnpricedByTool: Record<Tool, string[]>;
  activeSessions: { total: number; byTool: Record<Tool, number> };
  tokensPerSecond: number;
}

function byTool(rows: ReturnType<typeof priceUsageBuckets>, pricingAvailable: boolean): {
  tokens: Record<Tool, number>;
  costs: Record<Tool, number | null>;
  unpricedModels: Record<Tool, string[]>;
} {
  const usage = TOOLS.map((tool) => [tool, summarizeUsage(rows.filter((row) => row.tool === tool))] as const);
  const each = <T>(pick: (summary: ReturnType<typeof summarizeUsage>) => T) =>
    Object.fromEntries(usage.map(([tool, summary]) => [tool, pick(summary)])) as Record<Tool, T>;
  return {
    tokens: each(({ tokens }) => tokens),
    costs: each(({ cost }) => (pricingAvailable ? cost.usd : null)),
    unpricedModels: each(({ cost }) => (pricingAvailable ? cost.unpricedModels : [])),
  };
}

export function getDockMetrics(
  store: UsageStore,
  t: { now: number; todayStart: number; monthStart: number },
  opts: { pricing: PricingLookup | null; geminiIncluded: boolean; geminiSessions?: boolean; geminiRecentOutput?: number },
): DockMetrics {
  const { now, todayStart, monthStart } = t;
  const pricing = opts?.pricing ?? null;
  const geminiIncluded = opts?.geminiIncluded ?? true;
  const todayRows = priceUsageBuckets(store, [todayStart, now], pricing, geminiIncluded);
  // 本月 1 日到昨天的部分很少再变，不必每 3 秒把整个月重算一遍
  const monthRows = [...priceUsageBuckets(store, [monthStart, todayStart], pricing, geminiIncluded, false, true), ...todayRows];
  const today = summarizeUsage(todayRows);
  const todayTools = byTool(todayRows, pricing !== null);
  const monthTools = byTool(monthRows, pricing !== null);
  const active = Object.fromEntries(TOOLS.map((tool) => {
    // Zed 没有单次回复时间，不计入实时活跃会话数和速率
    const counted = tool === 'antigravity' ? geminiIncluded && opts?.geminiSessions : tool !== 'zed';
    return [tool, counted ? runningRoots(store, tool, now).length : 0];
  })) as Record<Tool, number>;
  const recent = store.sumByTool(now - 60_000, now);
  const output = TOOLS.reduce((sum, tool) => sum + (tool === 'antigravity' || tool === 'zed' ? 0 : recent[tool].output), 0);
  const geminiOutput = geminiIncluded ? (opts?.geminiRecentOutput ?? 0) : 0;

  return {
    todayTokens: today.tokens, todayByTool: todayTools.tokens, monthByTool: monthTools.tokens,
    todayCost: pricing === null ? { usd: null, unpricedModels: [], unknownTokens: 0 } : today.cost,
    todayCostByTool: todayTools.costs, monthCostByTool: monthTools.costs,
    todayUnpricedByTool: todayTools.unpricedModels, monthUnpricedByTool: monthTools.unpricedModels,
    activeSessions: { total: TOOLS.reduce((sum, tool) => sum + active[tool], 0), byTool: active },
    // 小条上显示整数（一期就是取整的；主控审派活单 06 时补回）
    tokensPerSecond: Math.round((output + geminiOutput) / 60),
  };
}
