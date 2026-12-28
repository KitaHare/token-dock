import { expect, it } from 'vitest';
import { getDockMetrics } from '../../../src/core/analytics/dock-metrics';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { SessionInfo, Tool, UsageEvent } from '../../../src/core/types';
import { billableTokens, event as usageEvent, fakePricing } from './fixtures';

it('按传入的日月边界汇总 token 和费用，Gemini 只计用量', () => {
  const store = UsageStore.open(':memory:');
  try {
    const now = Date.UTC(2026, 10, 25, 3);
    const todayStart = now - 5 * 60 * 60_000;
    const monthStart = todayStart - 24 * 24 * 60 * 60_000;
    const event = (tool: Tool, ts: number, output: number, reasoning = 0): UsageEvent => ({
      tool, key: String(ts), sessionId: 'root', ts, model: `${tool}-fixture`,
      uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output, reasoning,
    });
    store.upsertEvents([
      event('claude', monthStart - 1, 90),
      event('codex', monthStart, 7),
      event('claude', todayStart - 1, 20),
      event('antigravity', todayStart - 1, 30),
      event('claude', todayStart, 30),
      event('codex', now - 60_001, 60),
      event('codex', now - 60_000, 120, 25),
      event('claude', now - 1, 30, 10),
      event('antigravity', now - 1, 600),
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
    store.upsertSession(session('antigravity', 'root', now - 1));

    const time = { now, todayStart, monthStart };
    const pricing = fakePricing({ cost: (model, counts) =>
      model === 'codex-fixture' ? null : billableTokens(counts) * (model === 'antigravity-fixture' ? 3 : 2) });
    expect(getDockMetrics(store, time, { pricing, geminiIncluded: true })).toEqual({
      todayTokens: 840,
      todayByTool: { claude: 60, codex: 180, antigravity: 600, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      monthByTool: { claude: 80, codex: 187, antigravity: 630, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      todayCost: { usd: 1920, unpricedModels: ['codex-fixture'], unknownTokens: 0 },
      todayCostByTool: { claude: 120, codex: null, antigravity: 1800, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      monthCostByTool: { claude: 160, codex: null, antigravity: 1890, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      todayUnpricedByTool: { claude: [], codex: ['codex-fixture'], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      monthUnpricedByTool: { claude: [], codex: ['codex-fixture'], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      activeSessions: { total: 3, byTool: { claude: 1, codex: 2, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } },
      tokensPerSecond: 3, // 150 ÷ 60 = 2.5，四舍五入
    });
    expect(getDockMetrics(store, time, { pricing, geminiIncluded: false })).toEqual({
      todayTokens: 240,
      todayByTool: { claude: 60, codex: 180, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      monthByTool: { claude: 80, codex: 187, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      todayCost: { usd: 120, unpricedModels: ['codex-fixture'], unknownTokens: 0 },
      todayCostByTool: { claude: 120, codex: null, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      monthCostByTool: { claude: 160, codex: null, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      todayUnpricedByTool: { claude: [], codex: ['codex-fixture'], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      monthUnpricedByTool: { claude: [], codex: ['codex-fixture'], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      activeSessions: { total: 3, byTool: { claude: 1, codex: 2, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } },
      tokensPerSecond: 3, // 150 ÷ 60 = 2.5，四舍五入
    });
    expect(getDockMetrics(store, time, { pricing: null, geminiIncluded: true })).toMatchObject({
      todayTokens: 840, todayCost: { usd: null, unpricedModels: [], unknownTokens: 0 },
      todayCostByTool: { claude: null, codex: null, antigravity: null, zed: null, dsh: null, grok: null, kimi: null, glm: null, minimax: null },
      monthCostByTool: { claude: null, codex: null, antigravity: null, zed: null, dsh: null, grok: null, kimi: null, glm: null, minimax: null },
      todayUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      monthUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
    });
  } finally {
    store.close();
  }
});

it('按工具列出今日和本月有用量的缺价模型，排序并去重', () => {
  const store = UsageStore.open(':memory:');
  try {
    const monthStart = Date.UTC(2026, 10, 1);
    const todayStart = Date.UTC(2026, 10, 25);
    const time = { now: todayStart + 60_000, todayStart, monthStart };
    const codex = { tool: 'codex' } as const;
    store.upsertEvents([
      usageEvent('today-priced', todayStart, 'priced', 10, codex),
      usageEvent('today-unpriced', todayStart, 'missing-z', 10, codex),
      usageEvent('month-duplicate', monthStart, 'missing-z', 20, codex),
      usageEvent('month-unpriced', monthStart, 'missing-a', 30, codex),
      usageEvent('previous-month', monthStart - 1, 'missing-previous', 40, codex),
      usageEvent('zero-usage', todayStart, 'missing-zero', 0, codex),
      usageEvent('claude-priced', todayStart, 'priced', 10),
      usageEvent('gemini-unpriced', todayStart, 'missing-gemini', 10, { tool: 'antigravity' }),
    ]);
    const pricing = fakePricing({ cost: (model, counts) =>
      model === 'priced' ? billableTokens(counts) : null });

    expect(getDockMetrics(store, time, { pricing, geminiIncluded: true })).toMatchObject({
      todayUnpricedByTool: { claude: [], codex: ['missing-z'], antigravity: ['missing-gemini'], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      monthUnpricedByTool: { claude: [], codex: ['missing-a', 'missing-z'], antigravity: ['missing-gemini'], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
    });
  } finally {
    store.close();
  }
});

it('Gemini 会话需要两个开关，速率只受用量开关影响', () => {
  const store = UsageStore.open(':memory:');
  try {
    const now = Date.UTC(2026, 10, 25, 3);
    const time = { now, todayStart: now - 3 * 60 * 60_000, monthStart: Date.UTC(2026, 10, 1) };
    for (const tool of ['claude', 'codex', 'antigravity'] as const) {
      store.upsertSession({
        tool, sessionId: 'root', parentSessionId: null, firstTs: now - 600_000, lastTs: now - 1,
        title: null, lastModel: null, contextTokens: null, contextLimit: null,
      });
    }
    store.upsertEvents([
      usageEvent('recent-claude', now - 59_000, 'claude-fixture', 0, { output: 60 }),
      usageEvent('recent-codex', now - 60_000, 'codex-fixture', 0, { tool: 'codex', output: 120 }),
      usageEvent('recent-gemini', now - 1, 'gemini-fixture', 0, { tool: 'antigravity', output: 18_000 }),
    ]);

    const metrics = (geminiIncluded: boolean, geminiSessions: boolean) => getDockMetrics(store, time, {
      pricing: null, geminiIncluded, geminiSessions, geminiRecentOutput: 6000,
    });
    const all = { total: 3, byTool: { claude: 1, codex: 1, antigravity: 1, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } };
    const withoutGemini = { total: 2, byTool: { claude: 1, codex: 1, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } };
    expect(metrics(true, true)).toMatchObject({ activeSessions: all, tokensPerSecond: 103 });
    expect(metrics(true, false)).toMatchObject({ activeSessions: withoutGemini, tokensPerSecond: 103 });
    expect(metrics(false, true)).toMatchObject({ activeSessions: withoutGemini, tokensPerSecond: 3 });
    expect(metrics(false, false)).toMatchObject({ activeSessions: withoutGemini, tokensPerSecond: 3 });
  } finally {
    store.close();
  }
});

it('今天也是本月第一天时，今日和本月的空费用都是零', () => {
  const store = UsageStore.open(':memory:');
  try {
    const todayStart = +new Date(2026, 10, 1);
    const time = { now: todayStart, todayStart, monthStart: todayStart };
    expect(getDockMetrics(store, time, { pricing: fakePricing(), geminiIncluded: true })).toMatchObject({
      todayTokens: 0, todayCost: { usd: 0, unpricedModels: [], unknownTokens: 0 },
      todayCostByTool: { claude: 0, codex: 0, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      monthCostByTool: { claude: 0, codex: 0, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
    });
  } finally {
    store.close();
  }
});

it('DSH 用量计入今日总计、tok/s 与跨客户端活跃会话数', () => {
  const store = UsageStore.open(':memory:');
  try {
    const now = Date.UTC(2026, 11, 26, 12);
    const todayStart = Date.UTC(2026, 11, 26, 0);
    const monthStart = Date.UTC(2026, 11, 1, 0);
    store.upsertEvents([
      usageEvent('dsh-1', now - 10_000, 'deepseek/deepseek-v4.1-flash', 1000, { tool: 'dsh', output: 180 }),
    ]);
    store.upsertSession({
      tool: 'dsh', sessionId: 's1', parentSessionId: null, firstTs: now - 30_000, lastTs: now - 10_000,
      title: 'DSH 测试', lastModel: 'deepseek/deepseek-v4.1-flash', contextTokens: 1000, contextLimit: null,
    });
    expect(getDockMetrics(store, { now, todayStart, monthStart }, { pricing: fakePricing(), geminiIncluded: true })).toMatchObject({
      todayTokens: 1180,
      todayByTool: { claude: 0, codex: 0, antigravity: 0, zed: 0, dsh: 1180 },
      activeSessions: { total: 1, byTool: { claude: 0, codex: 0, antigravity: 0, zed: 0, dsh: 1 } },
      tokensPerSecond: 3, // 180 / 60
    });
  } finally {
    store.close();
  }
});

it('本月合计沿用算好的部分，但早于今天的用量、改名和单价变了都要跟上', () => {
  const store = UsageStore.open(':memory:');
  try {
    const monthStart = Date.UTC(2026, 10, 1);
    const todayStart = Date.UTC(2026, 10, 25);
    const time = { now: todayStart + 60_000, todayStart, monthStart };
    let price = 1;
    const pricing = fakePricing({ cost: (model, counts) => billableTokens(counts) * (model === 'renamed' ? 100 : price) });
    const month = () => {
      const { monthByTool, monthCostByTool, todayTokens } = getDockMetrics(store, time, { pricing, geminiIncluded: true });
      return [monthByTool.claude, monthCostByTool.claude, todayTokens];
    };
    store.upsertEvents([usageEvent('old', todayStart - 1000, 'm', 10), usageEvent('new', todayStart, 'm', 1)]);
    expect(month()).toEqual([11, 11, 1]);
    store.upsertEvents([usageEvent('new-2', todayStart + 1, 'm', 2)]);
    expect(month()).toEqual([13, 13, 3]);
    // 补读到昨天的用量
    store.upsertEvents([usageEvent('late', todayStart - 1, 'm', 5)]);
    expect(month()).toEqual([18, 18, 3]);
    // 同一条回复过了午夜才写全：新的一行时间是今天，用量仍算在昨天
    store.upsertEvents([usageEvent('old', todayStart + 2, 'm', 40)]);
    expect(month()).toEqual([48, 48, 3]);
    price = 2;
    expect(month()).toEqual([48, 96, 3]);
    store.renameSessionModel('claude', 'root', 'm', 'renamed');
    expect(month()).toEqual([48, 4800, 3]);
  } finally {
    store.close();
  }
});
