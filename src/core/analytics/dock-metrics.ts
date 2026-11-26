import type { CostSummary } from '../../shared/contracts';
import type { UsageStore } from '../storage/usage-store';
import type { PricingLookup, Tool } from '../types';
import { priceUsageBuckets, summarizeUsage } from './dashboard';
import { runningRoots } from './sessions';

export interface DockMetrics {
  todayTokens: number;
  todayByTool: Record<Tool, number>;
  monthByTool: Record<Tool, number>;
  todayCost: CostSummary;
  todayCostByTool: Record<Tool, number | null>;
  monthCostByTool: Record<Tool, number | null>;
  activeSessions: { total: number; byTool: Record<Tool, number> };
  tokensPerSecond: number;
}

function byTool(rows: ReturnType<typeof priceUsageBuckets>, pricingAvailable: boolean): {
  tokens: Record<Tool, number>;
  costs: Record<Tool, number | null>;
} {
  const claude = summarizeUsage(rows.filter((row) => row.tool === 'claude'));
  const codex = summarizeUsage(rows.filter((row) => row.tool === 'codex'));
  const antigravity = summarizeUsage(rows.filter((row) => row.tool === 'antigravity'));
  return {
    tokens: { claude: claude.tokens, codex: codex.tokens, antigravity: antigravity.tokens },
    costs: {
      claude: pricingAvailable ? claude.cost.usd : null,
      codex: pricingAvailable ? codex.cost.usd : null,
      antigravity: pricingAvailable ? antigravity.cost.usd : null,
    },
  };
}

export function getDockMetrics(
  store: UsageStore,
  t: { now: number; todayStart: number; monthStart: number },
  opts: { pricing: PricingLookup | null; geminiIncluded: boolean },
): DockMetrics {
  const { now, todayStart, monthStart } = t;
  const pricing = opts?.pricing ?? null;
  const geminiIncluded = opts?.geminiIncluded ?? true;
  const boundaries = [...new Set([todayStart, monthStart])].sort((a, b) => a - b).concat(now);
  const usage = priceUsageBuckets(store, boundaries, pricing, geminiIncluded);
  const todayRows = usage.filter(({ bucket }) => boundaries[bucket]! >= todayStart);
  const monthRows = usage.filter(({ bucket }) => boundaries[bucket]! >= monthStart);
  const today = summarizeUsage(todayRows);
  const todayTools = byTool(todayRows, pricing !== null);
  const monthTools = byTool(monthRows, pricing !== null);
  const active = {
    claude: runningRoots(store, 'claude', now).length, codex: runningRoots(store, 'codex', now).length, antigravity: 0,
  };
  const recent = store.sumByTool(now - 60_000, now);

  return {
    todayTokens: today.tokens, todayByTool: todayTools.tokens, monthByTool: monthTools.tokens,
    todayCost: pricing === null ? { usd: null, unpricedModels: [] } : today.cost,
    todayCostByTool: todayTools.costs, monthCostByTool: monthTools.costs,
    activeSessions: { total: active.claude + active.codex, byTool: active },
    // 小条上显示整数（一期就是取整的；主控审派活单 06 时补回）
    tokensPerSecond: Math.round((recent.claude.output + recent.codex.output) / 60),
  };
}
