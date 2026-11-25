import type { TokenSums, UsageStore } from '../storage/usage-store';
import type { Tool } from '../types';

export interface DockMetrics {
  todayTokens: number;
  todayByTool: Record<Tool, number>;
  monthByTool: Record<Tool, number>;
  activeSessions: { total: number; byTool: Record<Tool, number> };
  tokensPerSecond: number;
}

function totals(sums: Record<Tool, TokenSums>): Record<Tool, number> {
  return { claude: sums.claude.total, codex: sums.codex.total, antigravity: sums.antigravity.total };
}

export function getDockMetrics(
  store: UsageStore,
  t: { now: number; todayStart: number; monthStart: number },
): DockMetrics {
  const { now, todayStart, monthStart } = t;
  const todayByTool = totals(store.sumByTool(todayStart, now));
  const monthByTool = totals(store.sumByTool(monthStart, now));
  const roots = { claude: new Set<string>(), codex: new Set<string>(), antigravity: new Set<string>() };

  for (const session of store.sessionsActiveSince(now - 120_000)) {
    roots[session.tool].add(session.parentSessionId ?? session.sessionId);
  }
  const byTool = { claude: roots.claude.size, codex: roots.codex.size, antigravity: roots.antigravity.size };

  return {
    todayTokens: todayByTool.claude + todayByTool.codex + todayByTool.antigravity,
    todayByTool,
    monthByTool,
    activeSessions: { total: byTool.claude + byTool.codex + byTool.antigravity, byTool },
    tokensPerSecond: Math.round(store.outputBetween(now - 60_000, now) / 60),
  };
}