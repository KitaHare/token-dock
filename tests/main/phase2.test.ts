// 第二期：快照里的费用、Gemini token、运行中会话、重置卡；数据核心的查询和价格变化。
import { describe, expect, it, vi } from 'vitest';
import type { DockMetrics } from '../../src/core/analytics/dock-metrics';
import type { ProviderState } from '../../src/core/providers/quota-service';
import { CoreHost, type Analytics, type HostDeps, type Pricing } from '../../src/main/core-host/host';
import { buildSnapshot } from '../../src/main/core-host/snapshot';
import { UsageStore } from '../../src/core/storage/usage-store';
import { DEFAULT_SETTINGS, type ActiveSession, type PricingState, type ProviderCard } from '../../src/shared/contracts';
import { resizeDash } from '../../src/main/geometry';
import { liveResets, sessionMeta, sessionTitle, srText } from '../../src/renderer/src/text';

const now = Date.parse('2026-11-26T01:00:00Z');
const H = 3600_000;
const ok = { ok: true } as const;
const quota = (provider: 'claude' | 'codex' | 'gemini') => ({
  provider, plan: provider === 'codex' ? 'Plus' : null, seenAt: now,
  fiveHour: { usedPercent: 20, resetsAt: now + 2 * H }, week: { usedPercent: 40, resetsAt: now + 50 * H },
});
const states: ProviderState[] = [
  { provider: 'claude', reading: quota('claude'), status: ok, lastAttemptAt: now },
  { provider: 'codex', reading: quota('codex'), status: ok, lastAttemptAt: now },
  { provider: 'gemini', reading: quota('gemini'), status: ok, lastAttemptAt: now },
  { provider: 'deepseek', reading: { provider: 'deepseek', amount: 42.5, currency: 'CNY', granted: 0, toppedUp: 42.5, seenAt: now }, status: ok, lastAttemptAt: now },
];
const metrics: DockMetrics = {
  todayTokens: 189_800_000,
  todayByTool: { claude: 41_200_000, codex: 144_500_000, antigravity: 4_100_000, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
  monthByTool: { claude: 1_370_000_000, codex: 3_080_000_000, antigravity: 96_300_000, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
  activeSessions: { total: 2, byTool: { claude: 1, codex: 1, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } },
  tokensPerSecond: 98,
  todayCost: { usd: 86.2, unpricedModels: ['codex-auto-review'], unknownTokens: 0 },
  todayCostByTool: { claude: 18.4, codex: 67.38, antigravity: 0.42, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
  monthCostByTool: { claude: 612.3, codex: 401.95, antigravity: 9.87, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
  todayUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
  monthUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
};
const session = (over: Partial<ActiveSession> = {}): ActiveSession => ({
  sessionId: 's1', title: 'TokenDock 第二期方案', startedAt: new Date(now - H).toISOString(), modelsCount: 2, primaryModel: 'claude-opus-5-5',
  subagents: 3, lastActiveAt: new Date(now - 10_000).toISOString(), isRunning: true, totalTokens: 48_200_000, contextPercent: 38, tokensPerSecond: 0, ...over,
});
const card = (snap: ReturnType<typeof buildSnapshot>, id: string) => snap.providers.find((p) => p.id === id) as ProviderCard;

describe('快照（第二期）', () => {
  it('费用、Gemini 的 token、运行中会话、重置卡都填进对应的卡（R-010、R-012、R-020、R-021）', () => {
    const snap = buildSnapshot({
      now, settings: DEFAULT_SETTINGS, states, metrics, backfillPercent: null,
      sessions: { claude: { total: 6, list: [session()] }, codex: { total: 0, list: [] } },
      resets: { codex: { provider: 'codex', count: 2, expiresAt: [now + 5 * 24 * H, now + 16 * 24 * H], seenAt: now }, claude: null, gemini: null },
      geminiIncluded: true,
    });
    expect(snap.todayCostUsd).toBe(86.2);
    expect(snap.geminiIncluded).toBe(true);
    expect(card(snap, 'claude')).toMatchObject({ today: { tokens: 41_200_000, costUsd: 18.4 }, month: { costUsd: 612.3 }, activeSessions: 6, resets: null });
    expect(card(snap, 'claude').sessions).toHaveLength(1);
    expect(card(snap, 'gemini')).toMatchObject({ today: { tokens: 4_100_000, costUsd: 0.42 }, month: { tokens: 96_300_000 }, sessions: [], resets: null });
    expect(card(snap, 'codex').resets).toEqual({ count: 2, expiresAt: [new Date(now + 5 * 24 * H).toISOString(), new Date(now + 16 * 24 * H).toISOString()], seenAt: new Date(now).toISOString() });
    expect(card(snap, 'deepseek').resets).toBeNull();
    // DSH 为多模型工具，不绑到 DeepSeek 余额卡（用量与费用计入小条总计和仪表盘按模型厂商归类）
    expect(card(snap, 'deepseek').today).toEqual({ tokens: null, costUsd: null, unpricedModels: [] });
    // 读屏说明带上费用、reset、会话
    const text = srText(card(snap, 'codex'), now, 60);
    expect(text).toContain('今日 144.5M token（约 $67.38）');
    expect(text).toContain('重置卡 2（分别于 5天0小时、16天0小时 后过期）');
  });

  it('小条「会话」悬停卡：各家会话合在一起、输出快的在前、最多 8 个；各家自己的卡只列前 5 个', () => {
    const at = (ms: number) => new Date(now - ms).toISOString();
    const claude = Array.from({ length: 7 }, (_, i) => session({ sessionId: `c${i}`, lastActiveAt: at(1_000 * (i + 1)), tokensPerSecond: i === 3 ? 40 : 0 }));
    const snap = buildSnapshot({
      now, settings: DEFAULT_SETTINGS, states, metrics: { ...metrics, activeSessions: { total: 9, byTool: { claude: 7, codex: 1, antigravity: 1, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } } },
      backfillPercent: null, geminiIncluded: true, geminiSessionsIncluded: true,
      sessions: {
        claude: { total: 7, list: claude },
        codex: { total: 1, list: [session({ sessionId: 'x', lastActiveAt: at(500), tokensPerSecond: 12 })] },
        antigravity: { total: 1, list: [session({ sessionId: 'g', lastActiveAt: at(100), tokensPerSecond: 0 })] },
      },
    });
    expect(snap.running?.total).toBe(9);
    expect(snap.running?.list.map((s) => `${s.provider}:${s.sessionId}`)).toEqual([
      'claude:c3', 'codex:x', 'gemini:g', 'claude:c0', 'claude:c1', 'claude:c2', 'claude:c4', 'claude:c5',
    ]);
    expect(card(snap, 'claude').sessions.map((s) => s.sessionId)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
    expect(card(snap, 'claude').activeSessions).toBe(7);
    expect(buildSnapshot({ now, settings: DEFAULT_SETTINGS, states, metrics: null, backfillPercent: null }).running).toBeNull();
  });

  it('Gemini 退路（Q-001）：Gemini 卡不显示 token，小条标明没算 Gemini', () => {
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states, metrics, backfillPercent: null, geminiIncluded: false });
    expect(snap.geminiIncluded).toBe(false);
    expect(card(snap, 'gemini').today).toEqual({ tokens: null, costUsd: null, unpricedModels: [] });
  });

  it('会话标题和第二行：没有标题写开始时间；子代理在前、模型名在后', () => {
    const untitled = session({ title: null, startedAt: new Date(2026, 10, 25, 19, 42).toISOString(), subagents: 0, modelsCount: 1, primaryModel: 'gpt-6.2-sol' });
    expect(sessionTitle(untitled)).toBe('未命名会话（19:42 开始）');
    expect(sessionMeta(session(), now)).toBe('刚刚 · 3 子代理 · claude-opus-5-5 +1 模型');
    expect(sessionMeta(untitled, now)).toBe('刚刚 · gpt-6.2-sol');
    // 第 06 轮：还没回复的 Gemini 对话；时间转不成时不写 NaN（审查第 2 轮第 2 条）
    expect(sessionMeta(session({ modelsCount: 0, primaryModel: 'unknown', subagents: 0 }), now)).toBe('刚刚 · 等待首条回复');
    const broken = session({ title: null, startedAt: 'not a date', lastActiveAt: 'not a date', subagents: 0, modelsCount: 1, primaryModel: 'gemini-4-neon' });
    expect(sessionTitle(broken)).toBe('未命名会话');
    expect(sessionMeta(broken, now)).toBe('时间未知 · gemini-4-neon');
  });
});

describe('重置卡张数、没单价的费用、仪表盘拖边（审查第 1 轮第 6、12、13 条）', () => {
  it('读数之后过期的卡从张数里减掉；没有过期时间的卡照算', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const r = { count: 2, expiresAt: [iso(now - 1000), iso(now + 5 * 24 * H)], seenAt: iso(now - 10 * 24 * H) };
    expect(liveResets(r, now)).toEqual({ count: 1, left: [5 * 24 * H] });
    expect(liveResets({ ...r, expiresAt: [iso(now - 2000), iso(now - 1000)] }, now)).toEqual({ count: 0, left: [] });
    expect(liveResets({ ...r, count: 3, expiresAt: [iso(now - 1000)] }, now)).toEqual({ count: 2, left: [] });
    // 读屏说明和悬停卡用同一个数
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states, metrics, backfillPercent: null,
      resets: { codex: { provider: 'codex', count: 2, expiresAt: [now - 1000, now - 500], seenAt: now - 24 * H } } });
    expect(srText(card(snap, 'codex'), now, 60)).toContain('重置卡 0；');
  });

  it('有用量但模型全没单价：读屏说明写明，不是空着', () => {
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states, backfillPercent: null,
      metrics: { ...metrics, todayCostByTool: { ...metrics.todayCostByTool, codex: null }, monthCostByTool: { ...metrics.monthCostByTool, codex: null } } as DockMetrics });
    expect(srText(card(snap, 'codex'), now, 60)).toContain('今日 144.5M token（当前模型缺少单价）');
  });

  it('只有一部分模型有单价：快照带上没单价的模型名单，读屏说明写明不含哪些（审查第 2 轮第 5 条）', () => {
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states, backfillPercent: null,
      metrics: { ...metrics, todayUnpricedByTool: { ...metrics.todayUnpricedByTool, codex: ['codex-auto-review'] } } });
    expect(snap.todayUnpricedModels).toEqual(['codex-auto-review']);
    expect(card(snap, 'codex').today.unpricedModels).toEqual(['codex-auto-review']);
    expect(card(snap, 'claude').today.unpricedModels).toEqual([]);
    expect(srText(card(snap, 'codex'), now, 60)).toContain('今日 144.5M token（约 $67.38，未计入 1 个无单价模型（codex-auto-review））');
  });

  it('拖边只动拖着的边：拖到工作区边上对边不动；在副屏上按副屏的工作区算；不小于 920×620', () => {
    const min = { width: 920, height: 620 };
    const primary = { x: 0, y: 0, width: 1560, height: 860 };
    const start = { x: 240, y: 136, width: 1080, height: 720 };
    expect(resizeDash(start, 'se', 3000, 3000, primary, min)).toEqual({ x: 240, y: 136, width: 1320, height: 724 });
    expect(resizeDash(start, 'se', -600, -600, primary, min)).toEqual({ x: 240, y: 136, width: 920, height: 620 });
    expect(resizeDash(start, 'nw', -3000, -3000, primary, min)).toEqual({ x: 0, y: 0, width: 1320, height: 856 });
    expect(resizeDash(start, 'w', 600, 0, primary, min)).toEqual({ x: 400, y: 136, width: 920, height: 720 });
    const second = { x: 1920, y: 0, width: 1920, height: 1040 };
    expect(resizeDash({ x: 2500, y: 100, width: 1000, height: 700 }, 'e', 100, 0, second, min)).toEqual({ x: 2500, y: 100, width: 1100, height: 700 });
  });
});

describe('数据核心的查询和价格（第二期）', () => {
  function makeHost(over: Partial<HostDeps> = {}) {
    const quotaSvc = { refresh: vi.fn(async () => {}), states: vi.fn(() => states) };
    const ingest = { runFastPass: vi.fn(async () => ({})), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => ({})) };
    const store = {
      sumByTool: vi.fn(() => ({ claude: { total: 0, output: 0 }, codex: { total: 0, output: 0 }, antigravity: { total: 0, output: 0 } })),
      sessionsActiveSince: vi.fn(() => []), outputBetween: vi.fn(() => 0),
    };
    const state: PricingState = { source: 'litellm', lastSyncedAt: null, lastError: null, syncing: false, catalogSize: 7179, rows: [] };
    const pricing = {
      load: vi.fn(async () => {}), syncIfDue: vi.fn(async () => ({ changed: false })), setOverride: vi.fn(), clearPriceChanges: vi.fn(), state: vi.fn(() => state),
      resolve: () => null, periods: () => [{ until: null, threshold: null, offPeak: false }], cost: () => null, contextLimit: () => null,
    } satisfies Pricing;
    const analytics = {
      overview: vi.fn(() => ({ totalTokens: 1 }) as never), trends: vi.fn(() => ({ granularity: 'day' }) as never),
      share: vi.fn((range) => ({ range, totalTokens: 2 }) as never),
      usedModels: vi.fn(() => [{ tool: 'codex' as const, model: 'codex-auto-review', tokens: 5 }]),
      sessions: vi.fn(() => ({ total: 0, list: [] })),
    } satisfies Analytics;
    const pricingChanged = vi.fn();
    const host = new CoreHost({
      store: store as never, ingest, quota: quotaSvc as never, emit: () => {}, log: () => {}, now: () => now,
      pricing, analytics, pricingChanged, ...over,
    }, DEFAULT_SETTINGS);
    return { host, pricing, analytics, pricingChanged };
  }

  it('启动时先读价格表缓存，再在后台按时间下载', async () => {
    const { host, pricing } = makeHost();
    await host.start();
    host.stop();
    expect(pricing.load).toHaveBeenCalledOnce();
    expect(pricing.syncIfDue).toHaveBeenCalledWith(false);
  });

  it('仪表盘查询转给统计；价格页带上用过的模型', async () => {
    const { host, analytics, pricing } = makeHost();
    await host.query({ kind: 'overview' });
    await host.query({ kind: 'trends', query: { groupBy: 'tool', chart: 'bars', range: '30d' } });
    await expect(host.query({ kind: 'share', range: '1d' })).resolves.toEqual({ range: '1d', totalTokens: 2 });
    await host.query({ kind: 'pricing' });
    expect(analytics.overview).toHaveBeenCalledOnce();
    expect(analytics.trends).toHaveBeenCalledWith({ groupBy: 'tool', chart: 'bars', range: '30d' });
    expect(pricing.state).toHaveBeenCalledWith([{ tool: 'codex', model: 'codex-auto-review', tokens: 5 }]);
  });

  it('手填单价：每百万 token 换成每 token 存，通知仪表盘和设置重查；删掉传 null', async () => {
    const { host, pricing, pricingChanged } = makeHost();
    await host.query({ kind: 'setOverride', model: 'codex-auto-review', per1M: { input: 2, output: 10, cacheRead: null, cacheWrite: 2.5, cacheWrite1h: null } });
    expect(pricing.setOverride).toHaveBeenCalledWith('codex-auto-review', { input: 2e-6, output: 1e-5, cacheRead: null, cacheWrite: 2.5e-6, cacheWrite1h: null });
    expect(pricingChanged).toHaveBeenCalledOnce();
    await host.query({ kind: 'setOverride', model: 'codex-auto-review', per1M: null });
    expect(pricing.setOverride).toHaveBeenLastCalledWith('codex-auto-review', null);
  });

  it('立即更新价格表：换了新表才通知；下载失败不报错', async () => {
    const { host, pricing, pricingChanged } = makeHost();
    pricing.syncIfDue.mockResolvedValueOnce({ changed: true });
    await host.query({ kind: 'syncPricing' });
    expect(pricing.syncIfDue).toHaveBeenCalledWith(true);
    expect(pricingChanged).toHaveBeenCalledOnce();
    pricing.syncIfDue.mockRejectedValueOnce(new Error('断网'));
    await expect(host.query({ kind: 'syncPricing' })).resolves.toBeTruthy();
  });

  it('真的算出费用：启动后小条的今日费用按价格算；改了单价马上重算出新数（审查第 1 轮第 15 条）', async () => {
    const store = UsageStore.open(':memory:');
    store.upsertEvents([{ tool: 'claude', key: 'claude:m1:r1', sessionId: 's1', ts: now - 60_000, model: 'claude-x',
      uncachedInput: 1000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0 }]);
    let rate = 1e-6;
    const pricing = {
      load: vi.fn(async () => {}), syncIfDue: vi.fn(async () => ({ changed: false })),
      clearPriceChanges: vi.fn(),
      setOverride: vi.fn((_model: string, r: { input: number } | null) => { if (r) rate = r.input; }),
      state: vi.fn((): PricingState => ({ source: 'litellm', lastSyncedAt: null, lastError: null, syncing: false, catalogSize: 0, rows: [] })),
      resolve: () => null, periods: () => [{ until: null, threshold: null, offPeak: false }], contextLimit: () => null,
      cost: (_model: string, c: { uncachedInput: number }) => c.uncachedInput * rate,
    } satisfies Pricing;
    const analytics = { overview: vi.fn(), trends: vi.fn(), share: vi.fn(), usedModels: vi.fn(() => []), sessions: vi.fn(() => ({ total: 0, list: [] })) } as unknown as Analytics;
    const emitted: ReturnType<typeof buildSnapshot>[] = [];
    const logs: string[] = [];
    const host = new CoreHost({
      store, ingest: { runFastPass: async () => ({}), runBackfill: async () => ({}), pollActive: async () => ({}) },
      quota: { refresh: async () => {}, states: () => states } as never, emit: (s) => emitted.push(s), log: (l) => logs.push(l), now: () => now,
      pricing, analytics,
    }, DEFAULT_SETTINGS);
    await host.start();
    host.stop();
    expect(logs.filter((l) => l.includes('出错'))).toEqual([]);
    expect(emitted.at(-1)?.todayTokens).toBe(1000);
    expect(emitted.at(-1)?.todayCostUsd).toBeCloseTo(0.001, 9);
    await host.query({ kind: 'setOverride', model: 'claude-x', per1M: { input: 3, output: 15, cacheRead: null, cacheWrite: null, cacheWrite1h: null } });
    expect(emitted.at(-1)?.todayCostUsd).toBeCloseTo(0.003, 9);
    expect(card(emitted.at(-1)!, 'claude').today.costUsd).toBeCloseTo(0.003, 9);
  });

  it('没有统计服务时查询报错（主进程显示「暂时读不到统计数据」）', async () => {
    const { host } = makeHost({ analytics: undefined });
    await expect(host.query({ kind: 'overview' })).rejects.toThrow();
  });
});
