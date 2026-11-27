import type { ActiveSession } from '../../shared/contracts';
import type { UsageStore } from '../storage/usage-store';
import type { PricingLookup, Tool } from '../types';

const activeWindow = 120_000;
const maxFutureActivityMs = 86_400_000;

/** @internal 小条的会话数和悬停卡的列表使用同一批活跃根会话。 */
export function runningRoots(store: UsageStore, tool: Tool, now: number) {
  const until = now + maxFutureActivityMs;
  return store.activeSessionRoots(tool, now - activeWindow, until).filter(({ lastActiveAt }) =>
    lastActiveAt <= until && Number.isFinite(new Date(lastActiveAt).getTime()));
}

export function getActiveSessions(store: UsageStore, pricing: PricingLookup | null, tool: Tool, now: number):
  { total: number; list: ActiveSession[] } {
  const roots = runningRoots(store, tool, now);
  const list = roots.slice(0, 5).map(({ sessionId, lastActiveAt }): ActiveSession => {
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
    };
  });
  return { total: roots.length, list };
}
