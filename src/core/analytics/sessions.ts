import type { ActiveSession } from '../../shared/contracts';
import type { UsageStore } from '../storage/usage-store';
import type { PricingLookup, Tool } from '../types';

const activeWindow = 120_000;
/** 每家最多列几个运行中的会话（各家的悬停卡只显示前 5 个，小条「会话」的悬停卡合起来显示）。 */
export const SESSION_LIST_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const maxFutureActivityMs = 86_400_000;

/** @internal 小条的会话数和悬停卡的列表使用同一批活跃根会话。 */
export function runningRoots(store: UsageStore, tool: Tool, now: number) {
  const until = now + maxFutureActivityMs;
  return store.activeSessionRoots(tool, now - activeWindow, until).filter(({ lastActiveAt }) =>
    lastActiveAt <= until && Number.isFinite(new Date(lastActiveAt).getTime()));
}

/**
 * recentOutput：最近 1 分钟各个会话的输出 token。不给就从库里按用量时间算。
 * Gemini 传入按导入时间摊算的输出，在这里把子对话的输出并到直接父会话。
 */
export function getActiveSessions(
  store: UsageStore, pricing: PricingLookup | null, tool: Tool, now: number, recentOutput?: ReadonlyMap<string, number>,
): { total: number; list: ActiveSession[] } {
  const roots = runningRoots(store, tool, now);
  if (roots.length === 0) return { total: 0, list: [] };

  let output = recentOutput ?? store.outputByRoot(tool, now - RATE_WINDOW_MS, now);
  if (tool === 'antigravity' && recentOutput) {
    const byRoot = new Map<string, number>();
    for (const [sessionId, tokens] of recentOutput) {
      const rootId = store.sessionRootId(tool, sessionId);
      byRoot.set(rootId, (byRoot.get(rootId) ?? 0) + tokens);
    }
    output = byRoot;
  }
  const list = roots.slice(0, SESSION_LIST_LIMIT).map(({ sessionId, lastActiveAt }): ActiveSession => {
    const { title, firstTs, lastModel, contextTokens, contextLimit, subagents } = store.rootSessionDetails(tool, sessionId);
    const lastActive = new Date(lastActiveAt);
    const first = new Date(firstTs ?? lastActiveAt);
    const startedAt = Number.isNaN(first.getTime()) ? lastActive : first;
    const models = store.sessionModelTotals(tool, sessionId);
    let contextPercent: number | null = null;
    if (contextTokens !== null) {
      const limit = contextLimit ?? (lastModel === null ? null : pricing?.contextLimit(tool, lastModel))
        ?? (tool === 'antigravity' ? null : 200_000);
      if (limit !== null && limit > 0) contextPercent = Math.round(contextTokens / limit * 100);
    }
    return {
      sessionId, title, startedAt: startedAt.toISOString(),
      modelsCount: models.length, primaryModel: models[0]?.model ?? 'unknown', subagents,
      lastActiveAt: lastActive.toISOString(), isRunning: true,
      totalTokens: models.reduce((total, model) => total + model.tokens, 0), contextPercent,
      tokensPerSecond: Math.round((output.get(sessionId) ?? 0) / (RATE_WINDOW_MS / 1_000)),
    };
  });
  return { total: roots.length, list };
}
