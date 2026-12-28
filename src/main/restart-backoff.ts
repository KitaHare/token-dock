// 数据核心、界面进程意外退出后隔多久再拉起来：先快后慢，一直不放弃；稳定跑过一阵就从头算。
export const RESTART_SLOW_MS = 5 * 60_000;
export const RESTART_STABLE_MS = 10 * 60_000;

export class RestartBackoff {
  private failures = 0;
  private startedAt: number;
  private lastQueryWakeAt: number | null = null;

  /** quickMs：连续退出时前几次各等多久，用完以后每次等 RESTART_SLOW_MS。 */
  constructor(private readonly quickMs: readonly number[], private readonly now: () => number = Date.now) {
    this.startedAt = now();
  }

  /** 每次拉起来时调用。 */
  started(): void {
    this.startedAt = this.now();
  }

  /** 读查询也会定时发来，等待重启时每 5 分钟只允许它们提前唤醒一次。 */
  allowQueryWake(): boolean {
    const now = this.now();
    if (this.lastQueryWakeAt !== null && now - this.lastQueryWakeAt < RESTART_SLOW_MS) return false;
    this.lastQueryWakeAt = now;
    return true;
  }

  /** 退出时调用，返回隔多久再拉。 */
  nextDelay(): number {
    if (this.now() - this.startedAt >= RESTART_STABLE_MS) {
      this.failures = 0;
      this.lastQueryWakeAt = null;
    }
    return this.quickMs[this.failures++] ?? RESTART_SLOW_MS;
  }
}
