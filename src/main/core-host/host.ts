// 数据核心进程里的调度：先导近两天的日志和读额度（小条马上出数），再在后台补历史；之后定时轮询。
// 第二期：价格表（启动读缓存、到点下载）、Antigravity 导入（5 秒）、Codex 标题（30 秒）、重置卡（每小时）、仪表盘和价格页的查询。
// 不 import electron，依赖全部注入，方便测试。
import { getDockMetrics, type DockMetrics } from '../../core/analytics/dock-metrics';
import type { QuotaService } from '../../core/providers/quota-service';
import type { ResetCreditService } from '../../core/providers/reset-credits';
import type { UsageStore } from '../../core/storage/usage-store';
import type { PriceRates, PricingLookup, QuotaProvider, ResetCreditsReading, Tool } from '../../core/types';
import type { ActiveSession, CustomDateRange, DockSnapshot, ModelPriceRow, OverviewData, PricingState, ProviderId, RefreshResult, Settings, ShareData, ShareRange, TrendsData, TrendsQuery } from '../../shared/contracts';
import type { CoreQuery, CoreQueryResult } from './protocol';
import { buildSnapshot, STALE_MS } from './snapshot';

export interface Ingest {
  runFastPass(): Promise<unknown>;
  runBackfill(onProgress?: (p: { done: number; total: number }) => void): Promise<unknown>;
  pollActive(): Promise<unknown>;
  /** 下一次冷文件检查到期的时间；到点就轮询（修 bug 分支审查第 1 轮第 4 条）。 */
  nextColdCheckAt?(): number;
}

/** 第二期的价格服务（派活单 04 的 PricingService）。 */
export interface Pricing extends PricingLookup {
  load(): Promise<void>;
  syncIfDue(force?: boolean): Promise<{ changed: boolean }>;
  setOverride(model: string, rates: PriceRates | null): void;
  state(used: { tool: Tool; model: string; tokens: number; channels?: string[] }[]): PricingState;
}

/** 第二期的统计（派活单 06），已经绑好用量库和价格。 */
export interface Analytics {
  overview(): OverviewData;
  trends(query: TrendsQuery): TrendsData;
  share(range: ShareRange, custom?: CustomDateRange): ShareData;
  usedModels(): { tool: Tool; model: string; tokens: number; channels?: string[] }[];
  sessions(tool: Tool, now: number): { total: number; list: ActiveSession[] };
}

export interface HostDeps {
  store: Pick<UsageStore, 'sumByTool' | 'sessionsActiveSince' | 'outputBetween'> & Partial<Pick<UsageStore, 'shrinkMemory'>>;
  ingest: Ingest;
  quota: Pick<QuotaService, 'refresh' | 'states'> & Partial<Pick<QuotaService, 'refreshPlan'>>;
  emit: (s: DockSnapshot) => void;
  log: (line: string) => void;
  now?: () => number;
  // ---- 第二期，都可以不给（一期的测试照旧） ----
  pricing?: Pricing;
  analytics?: Analytics;
  antigravity?: { poll(options?: { force?: boolean }): Promise<unknown>; recentOutput?(now: number): number };
  antigravitySummaries?: { sync(): Promise<unknown> };
  codexTitles?: { sync(): Promise<number> };
  /** Zed 自带 Agent 的对话库（threads.db）。 */
  zed?: { poll(): Promise<{ activityChanged: boolean }> };
  /** DeepSeek Harness（DSH）的会话日志（~/.dsh/sessions）。 */
  dsh?: { poll(): Promise<{ activityChanged: boolean }> };
  /** 其他厂商自家客户端的用量，每家一个导入器。 */
  harnesses?: Partial<Record<Tool, { poll(): Promise<{ activityChanged: boolean }> }>>;
  resets?: Pick<ResetCreditService, 'tick' | 'latest'>;
  /** 价格表或手填单价变了（主进程转告仪表盘、设置重查）。 */
  pricingChanged?: () => void;
  /** Q-001 退路的开关；实测 A 通过，默认计入。 */
  geminiIncluded?: boolean;
  geminiSessions?: boolean;
}

export const ANTIGRAVITY_EVERY_MS = 5_000;
export const CODEX_TITLES_EVERY_MS = 30_000;
export const ZED_EVERY_MS = 15_000;
export const DSH_EVERY_MS = 5_000;
export const HARNESS_EVERY_MS = 5_000;
const PLAN_CHECK_EVERY_MS = 60_000;
const SLOW_CHECK_EVERY_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Claude 或 Codex 有运行中的会话时每 3 秒读一次新日志，空闲时每 15 秒一次。 */
export const POLL_BUSY_MS = 3 * SECOND;
export const POLL_IDLE_MS = 15 * SECOND;
/** 额度多久查一次：本地文件便宜，15 秒；DeepSeek 按设置。 */
// 需求第 8 节：额度每 15–30 秒自动重读（审查第 1 轮第 14 条：Gemini 原来是 60 秒）
export const QUOTA_EVERY_MS: Partial<Record<ProviderId, number>> = { claude: 15 * SECOND, codex: 15 * SECOND, gemini: 20 * SECOND };
/** 上面没列的（Grok 等）要连到厂商那边查，隔久一点：Grok 每次还要启动它的命令行、等 10–20 秒。 */
export const HARNESS_QUOTA_EVERY_MS = 15 * MINUTE;
export const TICK_MS = 3 * SECOND;
/**
 * 没有新数据时多久重算一次小条统计：会话从运行中变空闲这类随时间变的数靠它更新。
 * 每秒 token 数按最近 60 秒算，还不是 0 时每个节拍都重算；跨天立刻重算。
 */
export const METRICS_IDLE_EVERY_MS = 30 * SECOND;

/** 导入器这次有没有读到新内容；不认识的结果按读到了算。 */
function readSomething(stats: unknown): boolean {
  if (typeof stats !== 'object' || stats === null) return true;
  const { filesRead, eventsInserted } = stats as { filesRead?: unknown; eventsInserted?: unknown };
  if (typeof filesRead !== 'number' || typeof eventsInserted !== 'number') return true;
  return filesRead > 0 || eventsInserted > 0;
}

function dayStart(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function monthStart(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

export class CoreHost {
  private metrics: DockMetrics | null = null;
  private backfillPercent: number | null = null;
  private fastDone = false;
  private nextPoll = 0;
  private polling: Promise<void> | null = null;
  private loadingPrices: Promise<void> | null = null;
  private readonly lastQuota = new Map<ProviderId, number>();
  private lastEmitted = '';
  private lastProgressEmit = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastAntigravity = 0;
  private lastCodexTitles = 0;
  private lastZed = 0;
  private lastDsh = 0;
  private lastHarnesses = 0;
  private lastPlanCheck = -Infinity;
  private lastSlowCheck = -Infinity;
  private nextSnapshotTransitionAt = Infinity;
  private antigravityReading: Promise<void> | null = null;
  private codexTitlesReading: Promise<void> | null = null;
  private zedReading: Promise<void> | null = null;
  private dshReading: Promise<void> | null = null;
  private harnessesReading: Promise<void> | null = null;
  private sessions: Partial<Record<Tool, { total: number; list: ActiveSession[] }>> = {};
  private lastMetricsAt = -Infinity;
  private paused = false;

  constructor(private readonly deps: HostDeps, private settings: Settings) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * 开始：读额度和近两天日志并行，各自读完各自出数；近两天读完就开始补历史。
   * 某一家额度查得慢（比如 DeepSeek 等超时）不拖累今日用量和补历史（审查第 1 轮第 11 条）。
   */
  async start(): Promise<void> {
    const { pricing } = this.deps;
    if (pricing) this.loadingPrices = this.loadPrices(pricing);
    this.emit();
    // 价格表先读缓存（或内置兜底），小条一出数就带费用；下载在后台，到点才下
    if (this.loadingPrices) {
      await this.loadingPrices;
      this.loadingPrices = null;
      void this.syncPricing(false);
    }
    const t0 = this.now();
    const quota = this.refreshQuota(this.shownProviders()).then(() => this.emit());
    this.lastPlanCheck = t0;
    void this.refreshPlans();
    const fast = this.deps.ingest.runFastPass().then(
      (stats) => {
        this.deps.log(`近两天日志导入完成，用时 ${this.now() - t0}ms ${JSON.stringify(stats)}`);
      },
      (err: unknown) => {
        this.deps.log(`近两天日志导入出错：${errorName(err)}`);
      },
    ).then(() => {
      this.fastDone = true;
      this.computeMetrics();
      this.emit();
      void this.readAntigravity();
      void this.readCodexTitles();
      void this.readZed();
      void this.readDsh();
      void this.readHarnesses();
      if (!this.paused) this.timer ??= setInterval(() => void this.tick(), TICK_MS);
      this.backfillDone = this.backfill();
    });
    await Promise.all([quota, fast]);
  }

  /** 补历史跑完（测试用）。 */
  backfillDone: Promise<void> = Promise.resolve();

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 锁屏、睡眠时停掉定时器（这时没人看小条，日志也不会变）；解锁、唤醒后马上刷新一次，再接着按节拍走。
   * 启动时的导入、补历史不停。
   */
  setActive(active: boolean): void {
    if (!active) {
      this.paused = true;
      this.stop();
      return;
    }
    if (!this.paused) return;
    this.paused = false;
    if (!this.fastDone) return;
    this.timer ??= setInterval(() => void this.tick(), TICK_MS);
    void this.refreshNow();
  }

  private async backfill(): Promise<void> {
    const t0 = this.now();
    this.backfillPercent = 0;
    try {
      const stats = await this.deps.ingest.runBackfill(({ done, total }) => {
        this.backfillPercent = total > 0 ? (done / total) * 100 : 100;
        const now = this.now();
        if (now - this.lastProgressEmit >= SECOND) {
          this.lastProgressEmit = now;
          this.emit();
        }
      });
      this.deps.log(`历史日志补完，用时 ${this.now() - t0}ms ${JSON.stringify(stats)}`);
    } catch (err) {
      this.deps.log(`补历史日志出错：${errorName(err)}`);
    }
    this.backfillPercent = null;
    this.deps.store.shrinkMemory?.();
    this.computeMetrics();
    this.emit();
  }

  updateSettings(settings: Settings): void {
    const before = this.settings;
    this.settings = settings;
    const newlyShown = this.shownProviders().filter((id) => !before.shown[id]);
    if (newlyShown.length > 0) {
      void this.refreshQuota(newlyShown).then(() => this.emit());
      if (newlyShown.some((id) => id === 'claude' || id === 'gemini')) void this.refreshPlans();
    }
    this.emit();
  }

  /** 立即刷新：读新日志 + 查所有显示的家（含 DeepSeek）。Grok 的额度慢，查完自己出数，这里不等。 */
  async refreshNow(): Promise<RefreshResult> {
    const shownNow = this.shownProviders();
    // 没装 grok 时马上就有结果，读完日志前就会变成 false
    let pending = shownNow.includes('grok');
    if (pending) void this.refreshQuota(['grok']).then(() => { pending = false; });
    await Promise.all([
      this.poll(), this.refreshQuota(shownNow.filter((id) => id !== 'grok')), this.readAntigravity(true), this.readCodexTitles(), this.readZed(), this.readDsh(), this.readHarnesses(), this.deps.resets?.tick(true),
    ]);
    this.computeMetrics();
    this.emit();
    const shown = new Set(this.shownProviders());
    const ok = this.deps.quota.states().filter((s) => shown.has(s.provider) && !(pending && s.provider === 'grok')).every((s) => s.status.ok);
    return { ok, pending: pending && shown.has('grok') };
  }

  /** 定时：到点的才做。 */
  async tick(): Promise<void> {
    const now = this.now();
    const computedBefore = this.lastMetricsAt;
    const due = this.shownProviders().filter((id) => now - (this.lastQuota.get(id) ?? 0) >= this.intervalOf(id));
    // 额度各自查完各自出数，这里不等它们
    if (due.length > 0) void this.refreshQuota(due);
    if (now - this.lastPlanCheck >= PLAN_CHECK_EVERY_MS) {
      this.lastPlanCheck = now;
      void this.refreshPlans();
    }
    const coldDue = this.deps.ingest.nextColdCheckAt?.() ?? Infinity;
    if (now - this.lastAntigravity >= ANTIGRAVITY_EVERY_MS) void this.readAntigravity();
    if (now - this.lastCodexTitles >= CODEX_TITLES_EVERY_MS) void this.readCodexTitles();
    if (now - this.lastZed >= ZED_EVERY_MS) void this.readZed();
    if (now - this.lastDsh >= DSH_EVERY_MS) void this.readDsh();
    if (now - this.lastHarnesses >= HARNESS_EVERY_MS) void this.readHarnesses();
    if (now - this.lastSlowCheck >= SLOW_CHECK_EVERY_MS) {
      this.lastSlowCheck = now;
      void this.syncPricing(false);
      if (this.deps.resets) void this.deps.resets.tick().then((changed) => { if (changed) this.emit(); });
    }
    if (now >= this.nextPoll || now >= coldDue) await this.poll();
    // 这个节拍里读到新数据已经重算过的就不再算
    if (this.lastMetricsAt === computedBefore && this.metricsDue(now)) this.computeMetrics();
    if (this.lastMetricsAt !== computedBefore || now >= this.nextSnapshotTransitionAt) this.emit();
  }

  private metricsDue(now: number): boolean {
    return (this.metrics?.tokensPerSecond ?? 0) > 0
      || now - this.lastMetricsAt >= METRICS_IDLE_EVERY_MS
      || dayStart(now) !== dayStart(this.lastMetricsAt);
  }

  /** 先归并摘要库的上级和标题，再导入活动及用量；定时和手动刷新共用一次读取。 */
  private readAntigravity(force = false): Promise<void> {
    const { antigravity } = this.deps;
    const summaries = this.deps.geminiSessions === true ? this.deps.antigravitySummaries : undefined;
    if (!this.fastDone || (!antigravity && !summaries)) return Promise.resolve();
    if (this.antigravityReading) return this.antigravityReading;
    this.lastAntigravity = this.now();
    this.antigravityReading = (async () => {
      const synced = await summaries?.sync().catch((err: unknown) => this.deps.log(`读 Antigravity 标题出错：${errorName(err)}`));
      const summariesOpened = typeof synced === 'object' && synced !== null && 'opened' in synced && synced.opened === true;
      const pollCall = force || summariesOpened ? antigravity?.poll({ force: true }) : antigravity?.poll();
      const polled = await pollCall?.catch((err: unknown) => this.deps.log(`读 Antigravity 用量出错：${errorName(err)}`));
      const updated = typeof synced === 'object' && synced !== null && 'updated' in synced ? synced.updated : 0;
      const activityChanged = typeof polled === 'object' && polled !== null && 'activityChanged' in polled && polled.activityChanged === true;
      if (activityChanged || (typeof updated === 'number' && updated > 0)) {
        this.computeMetrics();
        this.emit();
      }
    })().finally(() => { this.antigravityReading = null; });
    return this.antigravityReading;
  }

  private readCodexTitles(): Promise<void> {
    const { codexTitles } = this.deps;
    if (!this.fastDone || !codexTitles) return Promise.resolve();
    if (this.codexTitlesReading) return this.codexTitlesReading;
    this.lastCodexTitles = this.now();
    this.codexTitlesReading = codexTitles.sync().then((updated) => {
      if (updated > 0) {
        this.computeMetrics();
        this.emit();
      }
    }, (err: unknown) => this.deps.log(`读 Codex 标题出错：${errorName(err)}`))
      .finally(() => { this.codexTitlesReading = null; });
    return this.codexTitlesReading;
  }

  private readZed(): Promise<void> {
    const { zed } = this.deps;
    if (!this.fastDone || !zed) return Promise.resolve();
    if (this.zedReading) return this.zedReading;
    this.lastZed = this.now();
    this.zedReading = zed.poll().then(({ activityChanged }) => {
      if (activityChanged) {
        this.computeMetrics();
        this.emit();
      }
    }, (err: unknown) => this.deps.log(`读 Zed 对话出错：${errorName(err)}`))
      .finally(() => { this.zedReading = null; });
    return this.zedReading;
  }

  private readDsh(): Promise<void> {
    const { dsh } = this.deps;
    if (!this.fastDone || !dsh) return Promise.resolve();
    if (this.dshReading) return this.dshReading;
    this.lastDsh = this.now();
    this.dshReading = dsh.poll().then(({ activityChanged }) => {
      if (activityChanged) {
        this.computeMetrics();
        this.emit();
      }
    }, (err: unknown) => this.deps.log(`读 DSH 会话出错：${errorName(err)}`))
      .finally(() => { this.dshReading = null; });
    return this.dshReading;
  }

  private readHarnesses(): Promise<void> {
    if (!this.fastDone) return Promise.resolve();
    if (this.harnessesReading) return this.harnessesReading;
    this.lastHarnesses = this.now();
    // 各读各的，一家出错不影响别家
    const reads = Object.entries(this.deps.harnesses ?? {}).map(async ([tool, harness]) => {
      try {
        return (await harness.poll()).activityChanged;
      } catch (err) {
        this.deps.log(`读 ${tool} 用量出错：${errorName(err)}`);
        return false;
      }
    });
    this.harnessesReading = Promise.all(reads).then((changed) => {
      if (!changed.includes(true)) return;
      this.computeMetrics();
      this.emit();
    }).finally(() => { this.harnessesReading = null; });
    return this.harnessesReading;
  }

  private async loadPrices(pricing: Pricing): Promise<void> {
    try {
      await pricing.load();
    } catch (err) {
      this.deps.log(`读价格表出错：${errorName(err)}`);
    }
  }

  /** 价格表到点就下载（R-011）；换了新表：重算费用、出数、通知仪表盘和设置。 */
  private async syncPricing(force: boolean): Promise<void> {
    const pricing = this.deps.pricing;
    if (!pricing) return;
    try {
      const { changed } = await pricing.syncIfDue(force);
      if (changed) {
        this.deps.log('价格表已更新');
        this.computeMetrics();
        this.emit();
        this.deps.pricingChanged?.();
      }
    } catch (err) {
      this.deps.log(`更新价格表出错：${errorName(err)}`);
    }
  }

  /** 仪表盘、价格页的查询（第二期）。没有对应的服务就报错，主进程那边会显示「暂时读不到统计数据」。 */
  async query(q: CoreQuery): Promise<CoreQueryResult> {
    const { analytics, pricing } = this.deps;
    if (!analytics || !pricing) throw new Error('统计服务没准备好');
    if (this.loadingPrices) await this.loadingPrices;
    switch (q.kind) {
      case 'overview':
        return analytics.overview();
      case 'trends':
        return analytics.trends(q.query);
      case 'share':
        return analytics.share(q.range, q.custom);
      case 'pricing':
        return pricing.state(analytics.usedModels());
      case 'syncPricing':
        await this.syncPricing(true);
        return pricing.state(analytics.usedModels());
      case 'setOverride': {
        pricing.setOverride(q.model, perToken(q.per1M));
        this.computeMetrics();
        this.emit();
        this.deps.pricingChanged?.();
        return pricing.state(analytics.usedModels());
      }
    }
  }

  private intervalOf(id: ProviderId): number {
    return id === 'deepseek' ? this.settings.deepseekIntervalMinutes * MINUTE : QUOTA_EVERY_MS[id] ?? HARNESS_QUOTA_EVERY_MS;
  }

  private shownProviders(): ProviderId[] {
    return this.settings.order.filter((id) => this.settings.shown[id]);
  }

  private poll(): Promise<void> {
    if (!this.fastDone) return Promise.resolve();
    let changed = true;
    this.polling ??= this.deps.ingest.pollActive().then(
      (stats) => { changed = readSomething(stats); },
      (err: unknown) => this.deps.log(`读新日志出错：${errorName(err)}`),
    ).finally(() => {
      this.polling = null;
      // 没读到新内容就不重算（每次 15 毫秒左右），随时间变的数交给 tick 里的 metricsDue
      if (changed) this.computeMetrics();
      const byTool = this.metrics?.activeSessions.byTool;
      const busy = (byTool?.claude ?? 0) + (byTool?.codex ?? 0) > 0;
      this.nextPoll = this.now() + (busy ? POLL_BUSY_MS : POLL_IDLE_MS);
    });
    return this.polling;
  }

  /** 排队执行：QuotaService 正在查时再调用会直接拿到上一次的结果，所以串起来。 */
  /**
   * Claude、Gemini 的套餐和额度各读各的（第 03 轮审查第 1 轮第 2 条）：每个节拍都问一下，到点（每小时）才真读，
   * 读完就出数；查套餐慢不推迟额度，额度读不到也不妨碍读套餐。
   */
  private refreshPlans(): Promise<void> {
    const refreshPlan = this.deps.quota.refreshPlan?.bind(this.deps.quota);
    if (!refreshPlan) return Promise.resolve();
    const ids = this.shownProviders().filter((id) => id === 'claude' || id === 'gemini');
    return Promise.all(ids.map((id) => refreshPlan(id).then(
      () => this.emit(),
      (err: unknown) => this.deps.log(`读套餐出错：${errorName(err)}`),
    ))).then(() => undefined);
  }

  /**
   * 每家各自查、各自查完就出数：Gemini 逐个端口等超时，也不拖累 Claude 的下一轮和显示（审查第 2 轮第 5 条）。
   * 同一家正在查时 QuotaService 不会重复发请求。
   */
  private refreshQuota(ids: ProviderId[]): Promise<void> {
    const now = this.now();
    for (const id of ids) this.lastQuota.set(id, now);
    return Promise.all(ids.map((id) => this.deps.quota.refresh([id]).then(
      () => this.emit(),
      (err: unknown) => this.deps.log(`查额度出错：${errorName(err)}`),
    ))).then(() => undefined);
  }

  private computeMetrics(): void {
    if (!this.fastDone) return;
    const now = this.now();
    this.lastMetricsAt = now;
    const geminiIncluded = this.deps.geminiIncluded !== false;
    const geminiSessions = this.deps.geminiSessions === true;
    try {
      this.metrics = getDockMetrics(this.deps.store as UsageStore, { now, todayStart: dayStart(now), monthStart: monthStart(now) }, {
        pricing: this.deps.pricing ?? null,
        geminiIncluded,
        geminiSessions,
        geminiRecentOutput: this.deps.antigravity?.recentOutput?.(now),
      });
      const { analytics } = this.deps;
      if (analytics) this.sessions = {
        claude: analytics.sessions('claude', now),
        codex: analytics.sessions('codex', now),
        antigravity: geminiSessions && geminiIncluded ? analytics.sessions('antigravity', now) : undefined,
        dsh: analytics.sessions('dsh', now),
        ...Object.fromEntries(Object.keys(this.deps.harnesses ?? {}).map((tool) => [tool, analytics.sessions(tool as Tool, now)])),
      };
    } catch (err) {
      this.deps.log(`统计出错：${errorName(err)}`);
    }
  }

  snapshot(): DockSnapshot {
    return buildSnapshot({
      now: this.now(),
      settings: this.settings,
      states: this.deps.quota.states(),
      metrics: this.metrics,
      backfillPercent: this.backfillPercent,
      sessions: this.sessions,
      resets: this.resetReadings(),
      geminiIncluded: this.deps.geminiIncluded !== false,
      geminiSessionsIncluded: this.deps.geminiSessions === true,
    });
  }

  private resetReadings(): Partial<Record<QuotaProvider, ResetCreditsReading | null>> {
    const r = this.deps.resets;
    if (!r) return {};
    return { claude: r.latest('claude'), codex: r.latest('codex'), gemini: r.latest('gemini') };
  }

  private emit(): void {
    const now = this.now();
    const states = this.deps.quota.states();
    this.nextSnapshotTransitionAt = nextTransitionAt(states, now);
    const s = buildSnapshot({
      now,
      settings: this.settings,
      states,
      metrics: this.metrics,
      backfillPercent: this.backfillPercent,
      sessions: this.sessions,
      resets: this.resetReadings(),
      geminiIncluded: this.deps.geminiIncluded !== false,
      geminiSessionsIncluded: this.deps.geminiSessions === true,
    });
    const key = JSON.stringify({ ...s, generatedAt: '' });
    if (key === this.lastEmitted) return;
    this.lastEmitted = key;
    this.deps.emit(s);
  }
}

/** 仅靠时间推移（无新数据）会让快照内容发生变化的最近时刻：窗口重置点、超过 30 分钟变旧、跨天变「N 天没用了」。 */
function nextTransitionAt(states: ReturnType<QuotaService['states']>, now: number): number {
  let next = Infinity;
  const consider = (ts: number | null | undefined) => {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > now && ts < next) next = ts;
  };
  for (const state of states) {
    const reading = state.reading;
    if (!reading || reading.provider === 'deepseek') continue;
    consider(reading.fiveHour?.resetsAt);
    consider(reading.week?.resetsAt);
    const age = now - reading.seenAt;
    if (age <= STALE_MS) consider(reading.seenAt + STALE_MS + 1);
    else consider(reading.seenAt + (Math.floor(age / DAY_MS) + 1) * DAY_MS);
  }
  return next;
}

/** 界面上的单价是「美元 / 百万 token」，库里存「美元 / token」。 */
function perToken(per1M: ModelPriceRow['per1M']): PriceRates | null {
  if (!per1M) return null;
  const t = (v: number | null) => (v === null ? null : v / 1_000_000);
  return { input: per1M.input / 1_000_000, output: per1M.output / 1_000_000, cacheRead: t(per1M.cacheRead), cacheWrite: t(per1M.cacheWrite), cacheWrite1h: t(per1M.cacheWrite1h) };
}

/** 日志里只记错误的类型，不记内容（内容可能带路径、令牌）。 */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
