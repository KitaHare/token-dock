import type { CheckRecord } from './check-record';
import type { UpdateService } from './service';

const HOUR = 3_600_000;
const DEFAULT_TIMING = {
  startup: 30_000, cooldown: 6 * HOUR, period: 24 * HOUR, retry: 300_000, resume: 30_000,
};
type Timing = typeof DEFAULT_TIMING;

/** 测试包的五个时长用秒表示，整组合法才生效。调用方同时检查编译开关和本机地址。 */
export function parseTestSchedule(text: string | undefined): Timing | undefined {
  if (!text) return;
  const timing = { ...DEFAULT_TIMING };
  const missing = new Set(Object.keys(timing));
  for (const pair of text.split(',')) {
    const match = /^([a-z]+)=([1-9]\d*)$/.exec(pair);
    if (!match || !missing.delete(match[1]!)) return;
    const key = match[1] as keyof Timing;
    const ms = Number(match[2]) * 1000;
    if (ms > DEFAULT_TIMING[key]) return;
    timing[key] = ms;
  }
  return missing.size === 0 ? timing : undefined;
}

interface SchedulerDeps {
  service: Pick<UpdateService, 'checkSilently' | 'setAutoCheckUpdates' | 'restoreKnownVersion'>;
  now(): number;
  /** 返回取消该计时器的函数。 */
  setTimer(callback: () => void, ms: number): () => void;
  log(line: string): void;
  timing?: Timing;
}

interface Startup {
  record: CheckRecord;
  enabled: boolean;
  packaged: boolean;
  loopback: boolean;
  verifying: boolean;
  openedForFailure: boolean;
}

/** 只在支持一键更新的平台启动。电源状态由主进程合并睡眠与锁屏事件后传入。 */
export class UpdateScheduler {
  private readonly timing: Timing;
  private allowed = false;
  private enabled = false;
  private active = true;
  private manual = false;
  private retrying = false;
  private lastCheckedAt: number | null = null;
  private rateLimitedUntil: number | null = null;
  private dueAt: number | null = null;
  private cancelTimer: (() => void) | null = null;
  private generation = 0;

  constructor(private readonly deps: SchedulerDeps) {
    this.timing = deps.timing ?? DEFAULT_TIMING;
  }

  start(options: Startup): void {
    const { record, enabled, packaged, loopback, verifying, openedForFailure } = options;
    this.allowed = packaged || loopback;
    this.enabled = enabled;
    this.lastCheckedAt = record.lastCheckedAt;
    this.deps.service.setAutoCheckUpdates(enabled);
    this.deps.service.restoreKnownVersion(record.latestVersion);
    this.planStartup(verifying || openedForFailure);
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.generation++;
    this.deps.service.setAutoCheckUpdates(enabled);
    this.planStartup(false);
  }

  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    const now = this.deps.now();
    if (active && this.dueAt !== null && this.dueAt <= now) this.dueAt = now + this.timing.resume;
    this.arm();
  }

  /** 手动检查取得明确结果时，从查到版本的时刻重新算周期，即使后来下载失败或取消。 */
  onManualUpdate(running: boolean, checkedAt?: number): void {
    this.manual = running;
    this.generation++;
    if (!running) {
      if (checkedAt !== undefined) {
        this.lastCheckedAt = checkedAt;
        this.retrying = false;
        this.dueAt = checkedAt + this.timing.period;
      } else if (this.dueAt === null || this.dueAt <= this.deps.now()) {
        this.dueAt = this.deps.now() + this.timing.startup;
      }
    }
    this.arm();
  }

  dispose(): void {
    this.allowed = false;
    this.generation++;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private planStartup(skipStartup: boolean): void {
    const now = this.deps.now();
    if (this.lastCheckedAt !== null && now < this.lastCheckedAt) this.lastCheckedAt = null;
    const last = this.lastCheckedAt;
    this.retrying = false;
    if (last !== null && now - last < this.timing.cooldown) this.dueAt = last + this.timing.period;
    else if (skipStartup) this.dueAt = this.nextPeriod(now);
    else this.dueAt = now + this.timing.startup;
    if (this.rateLimitedUntil !== null) this.dueAt = Math.max(this.dueAt, this.rateLimitedUntil);
    this.arm();
  }

  private nextPeriod(now: number): number {
    const next = (this.lastCheckedAt ?? now) + this.timing.period;
    return next > now ? next : now + this.timing.period;
  }

  private arm(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (!this.allowed || !this.enabled || !this.active || this.manual || this.dueAt === null) return;
    const now = this.deps.now();
    if (this.lastCheckedAt !== null && now < this.lastCheckedAt) {
      this.planStartup(false);
      return;
    }
    // 系统睡眠时计时器可能停走。每段结束都与墙上时间比，不累加已等待的毫秒数。
    const delay = Math.min(HOUR, Math.max(0, this.dueAt - now));
    this.cancelTimer = this.deps.setTimer(() => {
      this.cancelTimer = null;
      if (this.dueAt !== null && this.deps.now() >= this.dueAt) void this.check();
      else this.arm();
    }, delay);
  }

  private async check(): Promise<void> {
    this.dueAt = null;
    const generation = this.generation;
    const result = await this.deps.service.checkSilently();
    // 关开关、切到手动检查或退出后，旧请求的完成回调不能覆盖新安排。
    if (generation !== this.generation) return;
    const now = this.deps.now();
    const reset = result.kind === 'failure' ? result.resetAt : null;
    const afterReset = reset != null && reset >= now && reset - now <= 2 * HOUR
      ? reset + 60_000 : null;
    this.rateLimitedUntil = afterReset;
    if (result.kind === 'success') {
      this.lastCheckedAt = result.checkedAt;
      this.dueAt = result.checkedAt + this.timing.period;
      this.retrying = false;
    } else if ((result.kind === 'failure' || result.kind === 'incomplete') && !this.retrying) {
      this.retrying = true;
      this.dueAt = afterReset ?? now + this.timing.retry;
      this.deps.log('检查更新 schedule retry');
    } else {
      this.retrying = false;
      const next = this.nextPeriod(now);
      this.dueAt = afterReset === null ? next : Math.max(next, afterReset);
    }
    this.arm();
  }
}
