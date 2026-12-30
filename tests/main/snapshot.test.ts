import { describe, expect, it, vi } from 'vitest';
import type { DockMetrics } from '../../src/core/analytics/dock-metrics';
import type { ProviderState } from '../../src/core/providers/quota-service';
import { CoreHost, type HostDeps } from '../../src/main/core-host/host';
import { UsageStore } from '../../src/core/storage/usage-store';
import { buildSnapshot, quotaWindow, STALE_MS } from '../../src/main/core-host/snapshot';
import { DEFAULT_SETTINGS, type ActiveSession, type ProviderCard } from '../../src/shared/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Logo } from '../../src/renderer/src/components';
import { sanitizeSettings } from '../../src/shared/settings';
import { deepseekDockLabel, resetLine, srText } from '../../src/renderer/src/text';

const now = Date.parse('2026-11-25T10:00:00Z');
const H = 3600_000;
const metrics: DockMetrics = {
  todayTokens: 185_700_000,
  todayByTool: { claude: 41_200_000, codex: 144_500_000, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
  monthByTool: { claude: 1_370_000_000, codex: 3_080_000_000, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
  activeSessions: { total: 3, byTool: { claude: 1, codex: 2, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } },
  tokensPerSecond: 98,
  todayCost: { usd: null, unpricedModels: [], unknownTokens: 0 },
  todayCostByTool: { claude: null, codex: null, antigravity: null, zed: null, dsh: null, grok: null, kimi: null, glm: null, minimax: null },
  monthCostByTool: { claude: null, codex: null, antigravity: null, zed: null, dsh: null, grok: null, kimi: null, glm: null, minimax: null },
  todayUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
  monthUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
};
const quota = (provider: 'claude' | 'codex' | 'gemini', seenAt: number, five = 12, week = 39) => ({
  provider, plan: provider === 'codex' ? 'Plus' : null, seenAt,
  fiveHour: { usedPercent: five, resetsAt: now + 2 * H },
  week: { usedPercent: week, resetsAt: now + 50 * H },
});
const ok = { ok: true } as const;
function states(over: Partial<Record<ProviderState['provider'], Partial<ProviderState>>> = {}): ProviderState[] {
  const base: ProviderState[] = [
    { provider: 'claude', reading: quota('claude', now - 60_000), status: ok, lastAttemptAt: now },
    { provider: 'codex', reading: quota('codex', now - 60_000), status: ok, lastAttemptAt: now },
    { provider: 'gemini', reading: quota('gemini', now), status: ok, lastAttemptAt: now },
    { provider: 'deepseek', reading: { provider: 'deepseek', amount: 42.5, currency: 'CNY', granted: 0, toppedUp: 42.5, seenAt: now }, status: ok, lastAttemptAt: now },
  ];
  return base.map((s) => ({ ...s, ...over[s.provider] }));
}
const card = (snap: ReturnType<typeof buildSnapshot>, id: string) => snap.providers.find((p) => p.id === id) as ProviderCard;

describe('小条数据拼装', () => {
  it('正常：剩余 = 100 − 已用；今日、本月 token 按家分；只含显示的家、按设置的顺序', () => {
    const settings = { order: DEFAULT_SETTINGS.order, shown: { ...DEFAULT_SETTINGS.shown, gemini: false } };
    const snap = buildSnapshot({ now, settings, states: states(), metrics, backfillPercent: null });
    expect(snap.providers.map((p) => p.id)).toEqual(['claude', 'codex', 'deepseek']);
    const claude = card(snap, 'claude');
    expect(claude.status).toBe('live');
    expect(claude.fiveHour?.remainingPercent).toBe(88);
    expect(claude.week?.remainingPercent).toBe(61);
    expect(claude.today.tokens).toBe(41_200_000);
    expect(card(snap, 'codex')).toMatchObject({
      plan: 'Plus', fiveHour: { remainingPercent: 88 }, week: { remainingPercent: 61 },
    });
    expect(card(snap, 'deepseek').balance).toEqual({ amount: 42.5, currency: 'CNY', isLow: false, granted: 0, toppedUp: 42.5 });
    expect(snap.todayTokens).toBe(185_700_000);
    expect(snap.runningSessions).toBe(3);
  });

  it('Codex 只有一周时卡片不带 fiveHour 字段，周额度照常显示', () => {
    const reading = { ...quota('codex', now), plan: 'Pro Lite', fiveHour: null, week: { usedPercent: 14, resetsAt: now + H } };
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ codex: { reading } }), metrics, backfillPercent: null });
    const c = card(snap, 'codex');
    expect('fiveHour' in c).toBe(false);
    expect(c).toMatchObject({ status: 'live', plan: 'Pro Lite', week: { remainingPercent: 86, isReset: false } });
  });

  describe('Grok', () => {
    const reading = { provider: 'grok' as const, plan: 'Premium', seenAt: now - 60_000, fiveHour: null, week: { usedPercent: 1.4, resetsAt: now + 40 * H } };
    const settings = { ...DEFAULT_SETTINGS, shown: { ...DEFAULT_SETTINGS.shown, grok: true } };
    const grok = (state: Partial<ProviderState>) => card(buildSnapshot({
      now, settings, metrics: { ...metrics, todayByTool: { ...metrics.todayByTool, grok: 500 } }, backfillPercent: null,
      states: [...states(), { provider: 'grok', reading: null, status: ok, lastAttemptAt: now, ...state }],
    }), 'grok');

    it('默认不显示；打开后只有一周的额度，今日用量取 Grok Build 的', () => {
      expect(buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states(), metrics, backfillPercent: null }).providers.map(({ id }) => id)).not.toContain('grok');
      const c = grok({ reading });
      expect(c).toMatchObject({ status: 'live', plan: 'Premium', week: { remainingPercent: 98.6 }, today: { tokens: 500 }, notice: null });
      expect('fiveHour' in c).toBe(false);
    });

    it('偶尔查询失败时，30 分钟内的数照常显示，更旧的才提示', () => {
      const status = { ok: false, code: 'network' } as const;
      expect(grok({ reading, status }).status).toBe('live');
      expect(grok({ reading: { ...reading, seenAt: now - STALE_MS - 1 }, status })).toMatchObject({ status: 'error', issue: 'network' });
    });

    it('从没读到时说清楚要装命令行版还是要登录', () => {
      expect(grok({ status: { ok: false, code: 'no-data' } }).notice?.title).toBe('未找到 Grok Build 命令行版');
      expect(grok({ status: { ok: false, code: 'network' } }).notice?.text).toContain('登录');
    });
  });

  it.each([['kimi', 'Kimi'], ['glm', 'GLM'], ['minimax', 'MiniMax']] as const)('%s 是预留的：设置里选不到，接口给了数据就能出卡片', (id, name) => {
    const saved = sanitizeSettings({ ...DEFAULT_SETTINGS, order: [id, ...DEFAULT_SETTINGS.order], shown: { ...DEFAULT_SETTINGS.shown, [id]: true } });
    expect(saved.order).not.toContain(id);
    expect(saved.shown[id]).toBeUndefined();

    const reading = { provider: id, plan: 'Pro', seenAt: now, fiveHour: { usedPercent: 20, resetsAt: now + H }, week: { usedPercent: 40, resetsAt: now + 9 * H } };
    const snap = buildSnapshot({
      now, settings: { order: [id], shown: { [id]: true } }, backfillPercent: null,
      metrics: { ...metrics, todayByTool: { ...metrics.todayByTool, [id]: 700 } },
      states: [{ provider: id, reading, status: ok, lastAttemptAt: now }],
    });
    expect(card(snap, id)).toMatchObject({ displayName: name, status: 'live', plan: 'Pro', fiveHour: { remainingPercent: 80 }, week: { remainingPercent: 60 }, today: { tokens: 700 } });
    expect(renderToStaticMarkup(createElement(Logo, { id }))).toContain('<svg');
  });

  it('Claude 只读到一周时照旧带 fiveHour（没读到，不算没有 5 小时限制）', () => {
    const reading = { ...quota('claude', now), fiveHour: null, week: { usedPercent: 14, resetsAt: now + H } };
    const c = card(buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ claude: { reading } }), metrics, backfillPercent: null }), 'claude');
    expect(c.fiveHour).toMatchObject({ remainingPercent: null });
  });

  it('会话悬停卡按速率和最后活动保留前 8 条，并保留运行总数', () => {
    function session(sessionId: string, tokensPerSecond: number, secondsAgo: number): ActiveSession {
      return {
        sessionId, title: null, startedAt: new Date(now - 60_000).toISOString(), modelsCount: 1,
        primaryModel: 'synthetic-model', subagents: 0, lastActiveAt: new Date(now - secondsAgo * 1_000).toISOString(),
        isRunning: true, totalTokens: 2_000, contextPercent: null, tokensPerSecond,
      };
    }

    const sessions = {
      claude: { total: 6, list: [
        session('claude-1', 0, 1), session('claude-2', 20, 4), session('claude-3', 10, 5),
        session('claude-4', 5, 6), session('claude-5', 5, 20), session('claude-6', 15, 30),
      ] },
      codex: { total: 3, list: [session('codex-1', 25, 2), session('codex-2', 5, 7), session('codex-3', 0, 21)] },
      antigravity: { total: 3, list: [session('gemini-1', 30, 3), session('gemini-2', 10, 8), session('gemini-3', 5, 10)] },
    };
    const snap = buildSnapshot({
      now, settings: DEFAULT_SETTINGS, states: states(), backfillPercent: null, geminiSessionsIncluded: true, sessions,
      metrics: {
        ...metrics,
        activeSessions: { total: 12, byTool: { claude: 6, codex: 3, antigravity: 3, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } },
      },
    });

    expect(card(snap, 'claude').sessions).toEqual(sessions.claude.list.slice(0, 5));
    expect(card(snap, 'codex').sessions).toEqual(sessions.codex.list);
    expect(card(snap, 'gemini').sessions).toEqual(sessions.antigravity.list);
    expect(snap.running?.total).toBe(12);
    expect(snap.running?.list.map(({ sessionId }) => sessionId)).toEqual([
      'gemini-1', 'codex-1', 'claude-2', 'claude-6', 'claude-3', 'gemini-2', 'claude-4', 'codex-2',
    ]);
  });

  it('DSH 活跃会话进入「活跃会话」总览（harness=dsh, provider=null），不混入 DeepSeek 官方余额卡片', () => {
    const dshSession: ActiveSession = {
      sessionId: 'dsh-1', title: 'DSH 调 Kimi', startedAt: new Date(now - 60_000).toISOString(),
      modelsCount: 1, primaryModel: 'moonshot/kimi-k2', subagents: 0,
      lastActiveAt: new Date(now - 5_000).toISOString(), isRunning: true,
      totalTokens: 50_000, contextPercent: null, tokensPerSecond: 42,
    };
    const snap = buildSnapshot({
      now, settings: DEFAULT_SETTINGS, states: states(), backfillPercent: null, geminiSessionsIncluded: true,
      sessions: { dsh: { total: 1, list: [dshSession] } },
      metrics: { ...metrics, activeSessions: { total: 1, byTool: { claude: 0, codex: 0, antigravity: 0, zed: 0, dsh: 1, grok: 0, kimi: 0, glm: 0, minimax: 0 } } },
    });
    expect(snap.running?.total).toBe(1);
    expect(snap.running?.list).toEqual([{ ...dshSession, harness: 'dsh', provider: null }]);
    expect(card(snap, 'deepseek').activeSessions).toBe(0);
    expect(card(snap, 'deepseek').sessions).toEqual([]);
    expect(card(snap, 'deepseek').today.tokens).toBeNull();
  });

  it('E-1 正好 8 个会话全列出；9 个只列前 8 个、总数 9', () => {
    function running(count: number) {
      const list = Array.from({ length: count }, (_, i): ActiveSession => ({
        sessionId: `s${i}`, title: null, startedAt: new Date(now - 60_000).toISOString(), modelsCount: 1,
        primaryModel: 'synthetic-model', subagents: 0, lastActiveAt: new Date(now - (i + 1) * 1_000).toISOString(),
        isRunning: true, totalTokens: 1, contextPercent: null, tokensPerSecond: 0,
      }));
      return buildSnapshot({
        now, settings: DEFAULT_SETTINGS, states: states(), backfillPercent: null, geminiSessionsIncluded: true,
        sessions: { claude: { total: count, list } },
        metrics: { ...metrics, activeSessions: { total: count, byTool: { claude: count, codex: 0, antigravity: 0, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } } },
      }).running;
    }
    expect(running(8)).toMatchObject({ total: 8 });
    expect(running(8)?.list.map(({ sessionId }) => sessionId)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7']);
    expect(running(9)).toMatchObject({ total: 9 });
    expect(running(9)?.list.map(({ sessionId }) => sessionId)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7']);
  });

  it('刚启动：没读过、也没存过的是 loading；近两天日志没读完时今日为 null', () => {
    const snap = buildSnapshot({
      now, settings: DEFAULT_SETTINGS,
      states: states({ claude: { reading: null, lastAttemptAt: null, status: { ok: false, code: 'no-data' } } }),
      metrics: null, backfillPercent: null,
    });
    expect(card(snap, 'claude').status).toBe('loading');
    expect(snap.todayTokens).toBeNull();
    expect(snap.tokensPerSecond).toBeNull();
  });

  it('超过 30 分钟没更新：旧数据 + 提示；超过一天写「已闲置 N 天」', () => {
    let snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ codex: { reading: quota('codex', now - STALE_MS - 1) } }), metrics, backfillPercent: null });
    expect(card(snap, 'codex')).toMatchObject({ status: 'stale', issue: 'idle', notice: { title: 'Codex 近期未使用', badge: '近期未更新，悬停查看详情' } });
    snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ claude: { reading: quota('claude', now - 9 * 24 * H) } }), metrics, backfillPercent: null });
    expect(card(snap, 'claude').notice?.title).toBe('Claude Code 已闲置 9 天');
  });

  it('过了重置时间按 100% 并标已重置；两项都过了时提示说全', () => {
    const old = { provider: 'claude' as const, plan: null, seenAt: now - 9 * 24 * H, fiveHour: { usedPercent: 94, resetsAt: now - 1 }, week: { usedPercent: 59, resetsAt: now - 1 } };
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ claude: { reading: old } }), metrics, backfillPercent: null });
    const c = card(snap, 'claude');
    expect(c.fiveHour).toMatchObject({ remainingPercent: 100, isReset: true, isLow: false });
    expect(c.notice?.text).toBe('5 小时与一周额度均已过重置时间，按满额显示，下次使用 Claude Code 时自动更新。');
    expect(resetLine(c, 'fiveHour', now)).toBe('已过重置时间');
  });

  describe('Codex 最近没在用时只判断存在的窗口', () => {
    const reset = { usedPercent: 14, resetsAt: now };
    const pending = { usedPercent: 14, resetsAt: now + H };
    const lastRead = '当前显示上次记录，下次使用 Codex 时自动更新。';
    it.each([
      { name: '只有一周，已重置', fiveHour: null, week: reset, text: '一周额度已过重置时间，按满额显示，下次使用 Codex 时自动更新。' },
      { name: '只有一周，未重置', fiveHour: null, week: pending, text: lastRead },
      { name: '两个窗口都已重置', fiveHour: reset, week: reset, text: '5 小时与一周额度均已过重置时间，按满额显示，下次使用 Codex 时自动更新。' },
      { name: '仅 5 小时已重置', fiveHour: reset, week: pending, text: lastRead },
      { name: '仅一周已重置', fiveHour: pending, week: reset, text: lastRead },
      { name: '两个窗口都未重置', fiveHour: pending, week: pending, text: lastRead },
      { name: '一周重置时间未知', fiveHour: reset, week: { usedPercent: 14, resetsAt: null }, text: lastRead },
      { name: '没有窗口', fiveHour: null, week: null, text: lastRead },
    ])('$name', ({ fiveHour, week, text }) => {
      const reading = { ...quota('codex', now - H), fiveHour, week };
      const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ codex: { reading } }), metrics, backfillPercent: null });
      expect(card(snap, 'codex')).toMatchObject({ status: 'stale', issue: 'idle', notice: { text } });
    });
  });

  it('剩余低于 10% 标红（按四舍五入后的数）', () => {
    expect(quotaWindow({ usedPercent: 91, resetsAt: now + H }, now, now).isLow).toBe(true);
    expect(quotaWindow({ usedPercent: 90.4, resetsAt: now + H }, now, now).isLow).toBe(false);
  });

  it('Antigravity 未运行：有旧数据时显示旧数据 + 提示；从没读到过时提示打开', () => {
    let snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ gemini: { reading: quota('gemini', now - 2 * H), status: { ok: false, code: 'not-running' } } }), metrics, backfillPercent: null });
    expect(card(snap, 'gemini')).toMatchObject({ status: 'stale', issue: 'not-running', notice: { title: 'Antigravity 未运行' } });
    snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ gemini: { reading: null, status: { ok: false, code: 'not-running' } } }), metrics, backfillPercent: null });
    expect(card(snap, 'gemini')).toMatchObject({ status: 'never', notice: { title: '暂未获取 Gemini 额度', text: '打开 Antigravity 后自动读取。' } });
    // 第二期起 Gemini 的 token 从 Antigravity 本机库来（R-020），和额度读不读得到无关
    expect(card(snap, 'gemini').today.tokens).toBe(0);
  });

  it('DeepSeek：未配置 Key、获取失败、余额低', () => {
    let snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ deepseek: { reading: null, status: { ok: false, code: 'no-key' } } }), metrics, backfillPercent: null });
    const noKey = card(snap, 'deepseek');
    expect(noKey).toMatchObject({ status: 'never', issue: 'no-key', notice: { title: '未配置 DeepSeek API Key', badge: '未配置 API Key，悬停查看详情' } });
    expect(deepseekDockLabel(noKey)).toBe('未配置 Key');
    const low = { provider: 'deepseek' as const, amount: 3.2, currency: 'CNY', granted: 0, toppedUp: 3.2, seenAt: now - H };
    snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ deepseek: { reading: low, status: { ok: false, code: 'network' } } }), metrics, backfillPercent: null });
    const failed = card(snap, 'deepseek');
    expect(failed).toMatchObject({ status: 'error', issue: 'network', balance: { isLow: true }, notice: { title: 'DeepSeek 余额获取失败' } });
    expect(failed.notice?.text).toContain('当前显示上次查询的余额');
    expect(deepseekDockLabel(failed)).toBe('¥3.20');
  });

  it('读屏说明带上全部内容，百分比带 %、token 和金额不带', () => {
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states(), metrics, backfillPercent: null });
    const text = srText(card(snap, 'codex'), now, 60);
    expect(text).toContain('Plus 套餐');
    expect(text).toContain('5 小时剩 88%');
    expect(text).toContain('一周剩 61%');
    // 这份数据里费用都是 null（模型全没单价），读屏要说明白，不是空着（第二期，审查第 1 轮第 13 条）
    expect(text).toContain('今日 144.5M token（当前模型缺少单价），本月 3.1B token（当前模型缺少单价）');
    expect(srText(card(snap, 'deepseek'), now, 60)).toContain('余额 ¥42.50；赠送 ¥0.00，充值 ¥42.50；每 1 小时刷新一次');
    expect(srText(card(snap, 'deepseek'), now, 60)).not.toContain('%');
  });

  it('补历史的进度取整到 0–100', () => {
    expect(buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states(), metrics, backfillPercent: 33.6 }).backfill).toEqual({ percent: 34 });
  });
});

describe('数据核心调度', () => {
  function makeHost(overrides: Partial<HostDeps> = {}) {
    const st = states();
    const quotaSvc = { refresh: vi.fn(async () => {}), states: vi.fn(() => st) };
    const ingest = { runFastPass: vi.fn(async () => ({})), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => ({})) };
    const store = { sumByTool: vi.fn(() => ({ claude: { total: 1 }, codex: { total: 2 }, antigravity: { total: 0 } })), sessionsActiveSince: vi.fn(() => []), outputBetween: vi.fn(() => 0) };
    const emitted: unknown[] = [];
    const host = new CoreHost({ store: store as never, ingest, quota: quotaSvc as never, emit: (s) => emitted.push(s), log: () => {}, now: () => now, ...overrides }, DEFAULT_SETTINGS);
    return { host, quotaSvc, ingest, emitted, st };
  }

  it('启动时读额度和近两天日志，然后补历史；同样的数据不重复发', async () => {
    const { host, quotaSvc, ingest, emitted } = makeHost();
    await host.start();
    host.stop();
    expect(ingest.runFastPass).toHaveBeenCalledOnce();
    // 每家各自查（审查第 2 轮第 5 条）
    for (const id of ['claude', 'codex', 'gemini', 'deepseek']) expect(quotaSvc.refresh).toHaveBeenCalledWith([id]);
    await vi.waitFor(() => expect(ingest.runBackfill).toHaveBeenCalledOnce());
    const keys = new Set(emitted.map((s) => JSON.stringify({ ...(s as object), generatedAt: '' })));
    expect(keys.size).toBe(emitted.length);
  });

  it('锁屏、睡眠时停掉定时器；恢复后马上刷新一次再接着按节拍走；启动没完成时锁屏，完成后也不开定时器', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { host, ingest, quotaSvc } = makeHost();
      await host.start();
      expect(vi.getTimerCount()).toBe(1);
      host.setActive(false);
      expect(vi.getTimerCount()).toBe(0);
      host.setActive(false);
      const polls = ingest.pollActive.mock.calls.length;
      const refreshes = quotaSvc.refresh.mock.calls.length;
      host.setActive(true);
      expect(vi.getTimerCount()).toBe(1);
      await vi.waitFor(() => expect(ingest.pollActive.mock.calls.length).toBe(polls + 1));
      expect(quotaSvc.refresh.mock.calls.length).toBeGreaterThan(refreshes);
      host.setActive(true);
      expect(vi.getTimerCount()).toBe(1);
      host.stop();

      const early = makeHost();
      early.host.setActive(false);
      await early.host.start();
      expect(vi.getTimerCount()).toBe(0);
      early.host.setActive(true);
      expect(vi.getTimerCount()).toBe(1);
      early.host.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('立即刷新：显示的家有一家没读到就返回 false；不显示的家不算', async () => {
    const { host, st } = makeHost();
    await host.start();
    host.stop();
    expect(await host.refreshNow()).toEqual({ ok: true, pending: false });
    st[2] = { ...st[2]!, status: { ok: false, code: 'not-running' } };
    expect(await host.refreshNow()).toEqual({ ok: false, pending: false });
    host.updateSettings({ ...DEFAULT_SETTINGS, shown: { ...DEFAULT_SETTINGS.shown, gemini: false } });
    expect(await host.refreshNow()).toEqual({ ok: true, pending: false });
  });
});

describe('审查第 1 轮跟进', () => {
  it('美元余额不按人民币门槛标红（第 15 条）', () => {
    const usd = { provider: 'deepseek' as const, amount: 4.9, currency: 'USD', granted: null, toppedUp: null, seenAt: now };
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: states({ deepseek: { reading: usd } }), metrics, backfillPercent: null });
    const d = card(snap, 'deepseek');
    expect(d.balance?.isLow).toBe(false);
    expect(srText(d, now, 60)).not.toContain('低于');
  });

  it('额度每 15–30 秒重读一次（需求第 8 节，第 14 条）；要连到厂商那边查的隔久一点', async () => {
    const { HARNESS_QUOTA_EVERY_MS, QUOTA_EVERY_MS } = await import('../../src/main/core-host/host');
    for (const ms of Object.values(QUOTA_EVERY_MS)) expect(ms).toBeLessThanOrEqual(30_000);
    expect(HARNESS_QUOTA_EVERY_MS).toBeLessThan(STALE_MS);
  });

  it('某一家额度查得慢时，今日用量照样先出、补历史照样开始（第 11 条）', async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    const quotaSvc = { refresh: vi.fn(() => slow), states: vi.fn(() => states()) };
    const ingest = { runFastPass: vi.fn(async () => ({})), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => ({})) };
    // 第二期的小条指标要用用量库的统计查询，这里用真的内存库放一条今天的记录（7 token）
    const store = UsageStore.open(':memory:');
    store.upsertEvents([{ tool: 'claude', key: 'k1', sessionId: 's1', ts: now - 1000, model: 'claude-fake', uncachedInput: 7, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0 }]);
    const emitted: Array<{ todayTokens: number | null }> = [];
    const host = new CoreHost({ store: store as never, ingest, quota: quotaSvc as never, emit: (s) => emitted.push(s), log: () => {}, now: () => now }, DEFAULT_SETTINGS);
    const started = host.start();
    await vi.waitFor(() => expect(ingest.runBackfill).toHaveBeenCalledOnce());
    expect(emitted.some((s) => s.todayTokens === 7)).toBe(true);
    release();
    await started;
    host.stop();
  });

  it('Grok 的额度 15 分钟查一次、手动刷新不等它；一家客户端的用量读不了不影响别家', async () => {
    let clock = now;
    const quotaSvc = {
      refresh: vi.fn((ids: string[]) => (ids[0] === 'grok' ? new Promise<void>(() => {}) : Promise.resolve())),
      states: vi.fn(() => [...states(), { provider: 'grok' as const, reading: null, status: { ok: false, code: 'network' } as const, lastAttemptAt: clock }]),
    };
    const ingest = { runFastPass: vi.fn(async () => ({})), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => ({})) };
    const store = UsageStore.open(':memory:');
    const kimi = vi.fn(async () => {
      store.upsertEvents([{ tool: 'kimi', key: 'k1', sessionId: 's1', ts: now - 1000, model: 'kimi-k2', uncachedInput: 9, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0 }]);
      return { activityChanged: true };
    });
    const log = vi.fn();
    const emitted: Array<{ todayTokens: number | null }> = [];
    const host = new CoreHost({
      store: store as never, ingest, quota: quotaSvc as never, emit: (s) => emitted.push(s), log, now: () => clock,
      harnesses: { grok: { poll: async () => { throw new Error('读不了'); } }, kimi: { poll: kimi } },
    }, { ...DEFAULT_SETTINGS, shown: { ...DEFAULT_SETTINGS.shown, grok: true } });
    void host.start();
    await vi.waitFor(() => expect(emitted.at(-1)?.todayTokens).toBe(9));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('读 grok 用量出错'));
    host.stop();

    const asked = () => quotaSvc.refresh.mock.calls.filter(([ids]) => ids.includes('grok')).length;
    const before = asked();
    await expect(host.refreshNow()).resolves.toEqual({ ok: true, pending: true });
    expect(asked()).toBe(before + 1);
    clock += 10 * 60_000;
    await host.tick();
    expect(asked()).toBe(before + 1);
    clock += 6 * 60_000;
    await host.tick();
    expect(asked()).toBe(before + 2);
  });
});

describe('只显示 Grok 时的立即刷新', () => {
  const only = (id: string) => ({ ...DEFAULT_SETTINGS, shown: Object.fromEntries(Object.keys(DEFAULT_SETTINGS.shown).map((key) => [key, key === id])) as typeof DEFAULT_SETTINGS.shown });
  it.each([
    ['还在查：不算成功也不算失败', () => new Promise<void>(() => {}), false, { ok: true, pending: true }],
    ['没装或没查到：马上有结果', () => Promise.resolve(), false, { ok: false, pending: false }],
    ['查到了', () => Promise.resolve(), true, { ok: true, pending: false }],
  ])('%s', async (_name, refresh, ok, expected) => {
    const quota = {
      refresh,
      states: () => [{ provider: 'grok' as const, reading: null, status: ok ? { ok } : { ok, code: 'no-data' as const }, lastAttemptAt: now }],
    };
    // 真实的轮询要读磁盘，不会比「没装 grok」更早回来
    const ingest = { runFastPass: async () => ({}), runBackfill: async () => ({}), pollActive: () => new Promise((resolve) => setImmediate(resolve, {})) };
    const store = UsageStore.open(':memory:');
    const host = new CoreHost({ store: store as never, ingest, quota: quota as never, emit: () => {}, log: () => {}, now: () => now }, only('grok'));
    void host.start();
    await host.backfillDone;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await host.refreshNow()).toEqual(expected);
    host.stop();
    store.close();
  });
});

describe('审查第 2 轮跟进', () => {
  it('Gemini 一直卡着时，Claude 照样查完出数，下一轮也照样查（第 5 条）', async () => {
    let clock = now;
    const st = states();
    const pendingGemini = new Promise<void>(() => {});
    const quotaSvc = {
      refresh: vi.fn((ids: string[]) => {
        if (ids[0] === 'gemini') return pendingGemini;
        const i = st.findIndex((x) => x.provider === ids[0]);
        st[i] = { ...st[i]!, lastAttemptAt: clock };
        return Promise.resolve();
      }),
      states: vi.fn(() => st),
    };
    const ingest = { runFastPass: vi.fn(async () => ({})), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => ({})) };
    const store = { sumByTool: vi.fn(() => ({ claude: { total: 1 }, codex: { total: 0 }, antigravity: { total: 0 } })), sessionsActiveSince: vi.fn(() => []), outputBetween: vi.fn(() => 0) };
    const emitted: Array<{ generatedAt: string }> = [];
    const host = new CoreHost({ store: store as never, ingest, quota: quotaSvc as never, emit: (s) => emitted.push(s), log: () => {}, now: () => clock }, DEFAULT_SETTINGS);
    void host.start();
    await vi.waitFor(() => expect(ingest.runBackfill).toHaveBeenCalled());
    host.stop();
    const claudeCalls = () => quotaSvc.refresh.mock.calls.filter(([ids]) => ids[0] === 'claude').length;
    expect(claudeCalls()).toBe(1);

    clock += 16_000;
    await host.tick();
    expect(claudeCalls()).toBe(2);
    expect(st[0]?.lastAttemptAt).toBe(clock);
  });
});

describe('修 bug 分支审查第 1 轮跟进', () => {
  it('小条统计：读到新内容马上重算；没有时 30 秒一次；每秒 token 数还不是 0 时每个节拍都算；跨天立刻算', async () => {
    let clock = now;
    let read = { filesRead: 0, eventsInserted: 0 };
    const ingest = { runFastPass: vi.fn(async () => ({})), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => read) };
    const store = UsageStore.open(':memory:');
    const sumByTool = vi.spyOn(store, 'sumByTool');
    const quotaSvc = { refresh: vi.fn(async () => {}), states: vi.fn(() => states()) };
    const host = new CoreHost({ store: store as never, ingest, quota: quotaSvc as never, emit: () => {}, log: () => {}, now: () => clock }, DEFAULT_SETTINGS);
    await host.start();
    host.stop();
    const computes = async (at: number) => {
      clock = at;
      const before = sumByTool.mock.calls.length;
      await host.tick();
      return sumByTool.mock.calls.length - before;
    };

    // 每次重算调几次 sumByTool：先拿 30 秒到点的那次量出来
    expect(await computes(now + 3_000)).toBe(0);
    const once = await computes(now + 30_000);
    expect(once).toBeGreaterThan(0);
    expect(await computes(now + 33_000)).toBe(0);

    // 读到新内容：这个节拍重算一次（不重复算）
    read = { filesRead: 1, eventsInserted: 1 };
    expect(await computes(now + 48_000)).toBe(once);
    read = { filesRead: 0, eventsInserted: 0 };

    // 最近 60 秒有输出：每个节拍都算，直到降回 0（这笔用量读进来的那个节拍算过一次）
    store.upsertEvents([{ tool: 'claude', key: 'live', sessionId: 'root', ts: now + 50_000, model: 'm', uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 600, reasoning: 0 }]);
    read = { filesRead: 1, eventsInserted: 1 };
    expect(await computes(now + 63_000)).toBe(once);
    read = { filesRead: 0, eventsInserted: 0 };
    expect(await computes(now + 66_000)).toBe(once);
    expect(await computes(now + 110_000)).toBe(once);
    // 60 秒窗口含起点：110 秒时还算得到这笔，113 秒那次重算后降到 0，之后不再每拍都算
    expect(await computes(now + 113_000)).toBe(once);
    expect(await computes(now + 116_000)).toBe(0);

    // 跨天：不等 30 秒
    const midnight = new Date(now + 116_000);
    midnight.setHours(24, 0, 0, 0);
    expect(await computes(+midnight - 1_000)).toBe(once);
    expect(await computes(+midnight + 1_000)).toBe(once);
    store.close();
  });

  it('冷文件检查到期就轮询：手动刷新刚把常规轮询推后，也不会拖过 60 秒（第 4 条）', async () => {
    let clock = now;
    const COLD = 45_000;
    let coldDue = now + COLD;
    const polls: number[] = [];
    const ingest = {
      runFastPass: vi.fn(async () => ({})),
      runBackfill: vi.fn(async () => ({})),
      pollActive: vi.fn(async () => {
        polls.push(clock);
        if (clock >= coldDue) coldDue = clock + COLD;
        return {};
      }),
      nextColdCheckAt: () => coldDue,
    };
    const quotaSvc = { refresh: vi.fn(async () => {}), states: vi.fn(() => states()) };
    const store = { sumByTool: vi.fn(() => ({ claude: { total: 0 }, codex: { total: 0 }, antigravity: { total: 0 } })), sessionsActiveSince: vi.fn(() => []), outputBetween: vi.fn(() => 0) };
    const host = new CoreHost({ store: store as never, ingest, quota: quotaSvc as never, emit: () => {}, log: () => {}, now: () => clock }, DEFAULT_SETTINGS);
    await host.start();
    host.stop();
    // 冷检查快到期时手动刷新（这次轮询还不到冷检查），常规轮询被推到 15 秒后
    clock = now + COLD - 300;
    await host.refreshNow();
    // 3 秒节拍到了：冷检查已到期，应该马上轮询，不等常规轮询
    clock = now + COLD + 2_700;
    await host.tick();
    expect(polls.at(-1)).toBe(clock);
    expect(clock - now).toBeLessThan(60_000);
  });

  it('Gemini 卡着时，Claude 查完马上发出带新数字的快照，不用等下一轮（第 9 条）', async () => {
    let clock = now;
    const st = states();
    const quotaSvc = {
      refresh: vi.fn((ids: string[]) => {
        if (ids[0] === 'gemini') return new Promise<void>(() => {});
        if (ids[0] === 'claude') st[0] = { ...st[0]!, reading: quota('claude', clock, 50, 39), lastAttemptAt: clock };
        return Promise.resolve();
      }),
      states: vi.fn(() => st),
    };
    const ingest = { runFastPass: () => new Promise<void>(() => {}), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => ({})) };
    const store = { sumByTool: vi.fn(() => ({ claude: { total: 0 }, codex: { total: 0 }, antigravity: { total: 0 } })), sessionsActiveSince: vi.fn(() => []), outputBetween: vi.fn(() => 0) };
    const emitted: Array<{ providers: ProviderCard[] }> = [];
    const host = new CoreHost({ store: store as never, ingest: ingest as never, quota: quotaSvc as never, emit: (s) => emitted.push(s), log: () => {}, now: () => clock }, DEFAULT_SETTINGS);
    void host.start(); // 近两天日志一直没读完、Gemini 一直卡着
    await vi.waitFor(() => expect(emitted.some((s) => s.providers.find((p) => p.id === 'claude')?.fiveHour?.remainingPercent === 50)).toBe(true));
    host.stop();
  });
});

describe('第 03 轮：套餐', () => {
  it('套餐单独读，读完就发出带套餐名的快照；Claude 额度读不到时卡片也带套餐', async () => {
    const st = states({ claude: { reading: null, status: { ok: false, code: 'no-data' } } });
    const quotaSvc = {
      refresh: vi.fn(async () => {}),
      states: vi.fn(() => st),
      refreshPlan: vi.fn(async (id: string) => {
        const i = st.findIndex((x) => x.provider === id);
        st[i] = { ...st[i]!, plan: id === 'claude' ? 'Pro' : 'Google AI Pro' };
      }),
    };
    const ingest = { runFastPass: vi.fn(async () => ({})), runBackfill: vi.fn(async () => ({})), pollActive: vi.fn(async () => ({})) };
    const store = { sumByTool: vi.fn(() => ({ claude: { total: 0 }, codex: { total: 0 }, antigravity: { total: 0 } })), sessionsActiveSince: vi.fn(() => []), outputBetween: vi.fn(() => 0) };
    const emitted: Array<{ providers: ProviderCard[] }> = [];
    const host = new CoreHost({ store: store as never, ingest, quota: quotaSvc as never, emit: (s) => emitted.push(s), log: () => {}, now: () => now }, DEFAULT_SETTINGS);
    await host.start();
    host.stop();
    expect(quotaSvc.refreshPlan).toHaveBeenCalledWith('claude');
    expect(quotaSvc.refreshPlan).toHaveBeenCalledWith('gemini');
    expect(quotaSvc.refreshPlan).not.toHaveBeenCalledWith('codex');
    const last = emitted.at(-1)!;
    expect(last.providers.find((p) => p.id === 'claude')?.plan).toBe('Pro');
    expect(last.providers.find((p) => p.id === 'gemini')?.plan).toBe('Google AI Pro');
  });
});
