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
  const claude = summarizeUsage(rows.filter((row) => row.tool === 'claude'));
  const codex = summarizeUsage(rows.filter((row) => row.tool === 'codex'));
  const antigravity = summarizeUsage(rows.filter((row) => row.tool === 'antigravity'));
  const zed = summarizeUsage(rows.filter((row) => row.tool === 'zed'));
  const dsh = summarizeUsage(rows.filter((row) => row.tool === 'dsh'));
  return {
    tokens: { claude: claude.tokens, codex: codex.tokens, antigravity: antigravity.tokens, zed: zed.tokens, dsh: dsh.tokens },
    costs: {
      claude: pricingAvailable ? claude.cost.usd : null,
      codex: pricingAvailable ? codex.cost.usd : null,
      antigravity: pricingAvailable ? antigravity.cost.usd : null,
      zed: pricingAvailable ? zed.cost.usd : null,
      dsh: pricingAvailable ? dsh.cost.usd : null,
    },
    unpricedModels: pricingAvailable ? {
      claude: claude.cost.unpricedModels,
      codex: codex.cost.unpricedModels,
      antigravity: antigravity.cost.unpricedModels,
      zed: zed.cost.unpricedModels,
      dsh: dsh.cost.unpricedModels,
    } : { claude: [], codex: [], antigravity: [], zed: [], dsh: [] },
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
  const boundaries = [...new Set([todayStart, monthStart])].sort((a, b) => a - b).concat(now);
  const usage = priceUsageBuckets(store, boundaries, pricing, geminiIncluded);
  const todayRows = usage.filter(({ bucket }) => boundaries[bucket]! >= todayStart);
  const monthRows = usage.filter(({ bucket }) => boundaries[bucket]! >= monthStart);
  const today = summarizeUsage(todayRows);
  const todayTools = byTool(todayRows, pricing !== null);
  const monthTools = byTool(monthRows, pricing !== null);
  const active = {
    claude: runningRoots(store, 'claude', now).length,
    codex: runningRoots(store, 'codex', now).length,
    antigravity: geminiIncluded && opts?.geminiSessions ? runningRoots(store, 'antigravity', now).length : 0,
    // Zed 没有单次回复时间，不计入实时活跃会话数；DSH 有精确回复时间，计入跨客户端活跃会话
    zed: 0,
    dsh: runningRoots(store, 'dsh', now).length,
  };
  const recent = store.sumByTool(now - 60_000, now);
  const geminiOutput = geminiIncluded ? (opts?.geminiRecentOutput ?? 0) : 0;

  return {
    todayTokens: today.tokens, todayByTool: todayTools.tokens, monthByTool: monthTools.tokens,
    todayCost: pricing === null ? { usd: null, unpricedModels: [], unknownTokens: 0 } : today.cost,
    todayCostByTool: todayTools.costs, monthCostByTool: monthTools.costs,
    todayUnpricedByTool: todayTools.unpricedModels, monthUnpricedByTool: monthTools.unpricedModels,
    activeSessions: { total: active.claude + active.codex + active.antigravity + active.dsh, byTool: active },
    // 小条上显示整数（一期就是取整的；主控审派活单 06 时补回）
    tokensPerSecond: Math.round((recent.claude.output + recent.codex.output + recent.dsh.output + geminiOutput) / 60),
  };
}
