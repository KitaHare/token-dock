import { expect, it } from 'vitest';
import { getDockMetrics } from '../../../src/core/analytics/dock-metrics';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { SessionInfo, Tool, UsageEvent } from '../../../src/core/types';

it('按传入的日月边界汇总，合并活跃父会话并四舍五入每秒输出', () => {
  const store = UsageStore.open(':memory:');
  try {
    const now = Date.UTC(2026, 10, 25, 3);
    const todayStart = now - 5 * 60 * 60_000;
    const monthStart = todayStart - 24 * 24 * 60 * 60_000;
    const event = (tool: Tool, ts: number, output: number, reasoning = 0): UsageEvent => ({
      tool, key: String(ts), sessionId: 'root', ts, model: 'fixture',
      uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output, reasoning,
    });
    store.upsertEvents([
      event('claude', monthStart - 1, 90),
      event('codex', monthStart, 7),
      event('claude', todayStart - 1, 20),
      event('claude', todayStart, 30),
      event('codex', now - 60_001, 60),
      event('codex', now - 60_000, 120, 25),
      event('claude', now - 1, 30, 10),
      event('claude', now, 600),
    ]);

    const session = (
      tool: Tool, sessionId: string, lastTs: number, parentSessionId: string | null = null,
    ): SessionInfo => ({
      tool, sessionId, parentSessionId, firstTs: lastTs, lastTs,
      title: null, lastModel: null, contextTokens: null, contextLimit: null,
    });
    store.upsertSession(session('claude', 'root', now - 120_000));
    store.upsertSession(session('claude', 'stale', now - 120_001));
    store.upsertSession(session('codex', 'root', now - 120_001));
    store.upsertSession(session('codex', 'child-a', now - 90, 'root'));
    store.upsertSession(session('codex', 'child-b', now - 80, 'root'));
    store.upsertSession(session('codex', 'active-root', now - 120));
    store.upsertSession(session('codex', 'child-c', now - 60, 'active-root'));

    expect(getDockMetrics(store, { now, todayStart, monthStart })).toEqual({
      todayTokens: 240,
      todayByTool: { claude: 60, codex: 180, antigravity: 0 },
      monthByTool: { claude: 80, codex: 187, antigravity: 0 },
      activeSessions: { total: 3, byTool: { claude: 1, codex: 2, antigravity: 0 } },
      tokensPerSecond: 3,
    });
  } finally {
    store.close();
  }
});