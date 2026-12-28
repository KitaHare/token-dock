// 数据核心、界面进程意外退出后隔多久再拉起来：先快后慢，一直不放弃；稳定跑过一阵就从头算。
export const RESTART_SLOW_MS = 5 * 60_000;
export const RESTART_STABLE_MS = 10 * 60_000;

export class RestartBackoff {
  private failures = 0;
  private startedAt: number;

  /** quickMs：连续退出时前几次各等多久，用完以后每次等 RESTART_SLOW_MS。 */
  constructor(private readonly quickMs: readonly number[], private readonly now: () => number = Date.now) {
    this.startedAt = now();
  }

  /** 每次拉起来时调用。 */
  started(): void {
    this.startedAt = this.now();
  }

  /** 退出时调用，返回隔多久再拉。 */
  nextDelay(): number {
    if (this.now() - this.startedAt >= RESTART_STABLE_MS) this.failures = 0;
    return this.quickMs[this.failures++] ?? RESTART_SLOW_MS;
  }
}
