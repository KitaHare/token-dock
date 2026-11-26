// 数据核心进程里的调度：先导近两天的日志和读额度（小条马上出数），再在后台补历史；之后定时轮询。
// 不 import electron，依赖全部注入，方便测试。
import { getDockMetrics, type DockMetrics } from '../../core/analytics/dock-metrics';
import type { QuotaService } from '../../core/providers/quota-service';
import type { UsageStore } from '../../core/storage/usage-store';
import type { DockSnapshot, ProviderId, Settings } from '../../shared/contracts';
import { buildSnapshot } from './snapshot';

export interface Ingest {
  runFastPass(): Promise<unknown>;
  runBackfill(onProgress?: (p: { done: number; total: number }) => void): Promise<unknown>;
  pollActive(): Promise<unknown>;
  /** 下一次冷文件检查到期的时间；到点就轮询（修 bug 分支审查第 1 轮第 4 条）。 */
  nextColdCheckAt?(): number;
}

export interface HostDeps {
  store: Pick<UsageStore, 'sumByTool' | 'sessionsActiveSince' | 'outputBetween'>;
  ingest: Ingest;
  quota: Pick<QuotaService, 'refresh' | 'states'> & Partial<Pick<QuotaService, 'refreshPlan'>>;
  emit: (s: DockSnapshot) => void;
  log: (line: string) => void;
  now?: () => number;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** 有会话在跑时每 3 秒读一次新日志（每秒 token 数要跟得上），没在跑时 15 秒一次。 */
export const POLL_BUSY_MS = 3 * SECOND;
export const POLL_IDLE_MS = 15 * SECOND;
/** 额度多久查一次：本地文件便宜，15 秒；Antigravity 本机服务 60 秒；DeepSeek 按设置。 */
// 需求第 8 节：额度每 15–30 秒自动重读（审查第 1 轮第 14 条：Gemini 原来是 60 秒）
export const QUOTA_EVERY_MS: Record<Exclude<ProviderId, 'deepseek'>, number> = { claude: 15 * SECOND, codex: 15 * SECOND, gemini: 20 * SECOND };
export const TICK_MS = 3 * SECOND;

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
  private readonly lastQuota = new Map<ProviderId, number>();
  private lastEmitted = '';
  private lastProgressEmit = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: HostDeps, private settings: Settings) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * 开始：读额度和近两天日志并行，各自读完各自出数；近两天读完就开始补历史。
   * 某一家额度查得慢（比如 DeepSeek 等超时）不拖累今日用量和补历史（审查第 1 轮第 11 条）。
   */
  async start(): Promise<void> {
    this.emit();
    const t0 = this.now();
    const quota = this.refreshQuota(this.shownProviders()).then(() => this.emit());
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
      this.timer ??= setInterval(() => void this.tick(), TICK_MS);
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
    this.computeMetrics();
    this.emit();
  }

  updateSettings(settings: Settings): void {
    const before = this.settings;
    this.settings = settings;
    const newlyShown = this.shownProviders().filter((id) => !before.shown[id]);
    if (newlyShown.length > 0) void this.refreshQuota(newlyShown).then(() => this.emit());
    this.emit();
  }

  /** 立即刷新：读新日志 + 查所有显示的家（含 DeepSeek）。ok=false 表示有的这次没读到。 */
  async refreshNow(): Promise<boolean> {
    await Promise.all([this.poll(), this.refreshQuota(this.shownProviders())]);
    this.emit();
    const shown = new Set(this.shownProviders());
    return this.deps.quota.states().filter((s) => shown.has(s.provider)).every((s) => s.status.ok);
  }

  /** 定时：到点的才做。 */
  async tick(): Promise<void> {
    const now = this.now();
    const due = this.shownProviders().filter((id) => now - (this.lastQuota.get(id) ?? 0) >= this.intervalOf(id));
    // 额度各自查完各自出数，这里不等它们
    if (due.length > 0) void this.refreshQuota(due);
    void this.refreshPlans();
    const coldDue = this.deps.ingest.nextColdCheckAt?.() ?? Infinity;
    if (now >= this.nextPoll || now >= coldDue) await this.poll();
    this.computeMetrics();
    this.emit();
  }

  private intervalOf(id: ProviderId): number {
    return id === 'deepseek' ? this.settings.deepseekIntervalMinutes * MINUTE : QUOTA_EVERY_MS[id];
  }

  private shownProviders(): ProviderId[] {
    return this.settings.order.filter((id) => this.settings.shown[id]);
  }

  private poll(): Promise<void> {
    if (!this.fastDone) return Promise.resolve();
    this.polling ??= this.deps.ingest.pollActive().then(
      () => undefined,
      (err: unknown) => this.deps.log(`读新日志出错：${errorName(err)}`),
    ).finally(() => {
      this.polling = null;
      this.computeMetrics();
      const busy = (this.metrics?.activeSessions.total ?? 0) > 0;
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
    try {
      this.metrics = getDockMetrics(this.deps.store as UsageStore, { now, todayStart: dayStart(now), monthStart: monthStart(now) });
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
    });
  }

  private emit(): void {
    const s = this.snapshot();
    const key = JSON.stringify({ ...s, generatedAt: '' });
    if (key === this.lastEmitted) return;
    this.lastEmitted = key;
    this.deps.emit(s);
  }
}

/** 日志里只记错误的类型，不记内容（内容可能带路径、令牌）。 */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
