// 重置卡（R-021，第 05 轮 plan/05-reset-count/PLAN.md 2.2）。
// 每一家一个「读重置卡」的来源；这次只有 codex 接了（本机 Codex 的 app-server），claude、gemini 先留入口（null = 没有来源、不查）。
// 以后接 Claude 或 Gemini，只要在 sources 里给那一家一个函数，存储、快照、界面都不用改。
import type { QuotaProvider, ResetCreditsReading } from '../types';
import type { UsageStore } from '../storage/usage-store';

/** 一次读到的重置卡：可用的张数、可用卡的过期时间（UTC 毫秒，早的在前）。读不到返回 null。 */
export type ResetSource = () => Promise<{ count: number; expiresAt: number[] } | null>;

export const RESET_FIRST_DELAY_MS = 30_000;
export const RESET_EVERY_MS = 3_600_000;
export const RESET_MANUAL_MIN_GAP_MS = 300_000;

/** 过期时间比现在晚这么多的当成「不知道」：离谱的大数入库后转时间会出错（审查第 1 轮第 2 条）。 */
const MAX_AHEAD_MS = 10 * 365 * 24 * 3_600_000;

/**
 * 解析 Codex app-server `account/rateLimits/read` 的返回（evidence/round-05/spike-reset-credits.md）。
 * 只看 rateLimitResetCredits.availableCount 和 credits[] 里 status = available 的 expiresAt（秒）；其余字段（含账号 id）一概不碰。
 * - 张数以 availableCount 为准。明细里的可用卡和它对得上时，才用明细：去掉已经过期的，显示其余的过期时间。
 * - 明细缺了、是空的或对不上（审查第 1 轮第 2 条：`availableCount: 2, credits: []` 不能当成 0 张）：只报张数，不显示过期时间。
 * - 没有 availableCount 时只看明细；两样都没有算格式不认识，返回 null（调用方保留上次的读数）。
 * - 没写或写得离谱的过期时间：卡照样算，只是不显示时间。
 */
export function parseCodexResetCredits(result: unknown, now: number): { count: number; expiresAt: number[] } | null {
  if (!result || typeof result !== 'object') return null;
  const rc = (result as Record<string, unknown>).rateLimitResetCredits;
  if (!rc || typeof rc !== 'object') return null;
  const { availableCount, credits } = rc as Record<string, unknown>;
  const maxCount = 1000;
  const declared = typeof availableCount === 'number' && Number.isSafeInteger(availableCount)
    && availableCount >= 0 && availableCount <= maxCount ? availableCount : null;

  let listed: { entries: number; live: number[] } | null = null;
  if (Array.isArray(credits)) {
    listed = { entries: 0, live: [] };
    for (const c of credits) {
      if (!c || typeof c !== 'object') continue;
      const { status, expiresAt: e } = c as Record<string, unknown>;
      if (status !== 'available') continue;
      listed.entries++;
      if (listed.entries > maxCount) return null;
      const ms = typeof e === 'number' && Number.isFinite(e) ? e * 1000 : null;
      if (ms !== null && ms <= now) continue; // 已经过期
      listed.live.push(ms !== null && ms - now <= MAX_AHEAD_MS ? ms : Number.POSITIVE_INFINITY);
    }
    listed.live.sort((a, b) => a - b);
  }

  const fromList = (l: { live: number[] }) => ({ count: l.live.length, expiresAt: l.live.filter(Number.isFinite) });
  if (declared === null) return listed === null ? null : fromList(listed);
  if (listed !== null && listed.entries === declared) return fromList(listed);
  return { count: declared, expiresAt: [] };
}

export interface ResetCreditServiceDeps {
  store: Pick<UsageStore, 'saveResetCredits' | 'latestResetCredits'>;
  sources: Partial<Record<QuotaProvider, ResetSource | null>>;
  now: () => number;
  log?: (line: string) => void;
}

/** 按时间去各家读重置卡：启动 30 秒后第一次，之后每小时一次；手动刷新时 5 分钟内最多一次。读不到保留上次的。 */
export class ResetCreditService {
  private readonly startedAt: number;
  private lastTry = new Map<QuotaProvider, number>();
  private inFlight = new Map<QuotaProvider, Promise<boolean>>();

  constructor(private readonly deps: ResetCreditServiceDeps) {
    this.startedAt = deps.now();
  }

  /** 到时间的各家各读一次；返回有没有哪一家的数变了。主进程的定时器每次轮询都可以调，没到时间什么也不做。 */
  async tick(manual = false): Promise<boolean> {
    const now = this.deps.now();
    const due = (Object.keys(this.deps.sources) as QuotaProvider[]).filter((p) => {
      if (!this.deps.sources[p]) return false;
      const last = this.lastTry.get(p);
      if (manual) return last === undefined ? now - this.startedAt >= 0 : now - last >= RESET_MANUAL_MIN_GAP_MS;
      return last === undefined ? now - this.startedAt >= RESET_FIRST_DELAY_MS : now - last >= RESET_EVERY_MS;
    });
    const results = await Promise.all(due.map((p) => this.read(p)));
    return results.some(Boolean);
  }

  latest(provider: QuotaProvider): ResetCreditsReading | null {
    if (!this.deps.sources[provider]) return null;
    return this.deps.store.latestResetCredits(provider);
  }

  private read(provider: QuotaProvider): Promise<boolean> {
    const running = this.inFlight.get(provider);
    if (running) return running;
    const source = this.deps.sources[provider];
    if (!source) return Promise.resolve(false);
    this.lastTry.set(provider, this.deps.now());
    const job = (async () => {
      try {
        const r = await source();
        if (!r) {
          this.deps.log?.(`没读到 ${provider} 的重置卡（保留上次的）`);
          return false;
        }
        const before = this.deps.store.latestResetCredits(provider);
        this.deps.store.saveResetCredits({ provider, count: r.count, expiresAt: r.expiresAt, seenAt: this.deps.now() });
        return !before || before.count !== r.count || JSON.stringify(before.expiresAt) !== JSON.stringify(r.expiresAt);
      } catch {
        this.deps.log?.(`读 ${provider} 的重置卡出错（保留上次的）`);
        return false;
      } finally {
        this.inFlight.delete(provider);
      }
    })();
    this.inFlight.set(provider, job);
    return job;
  }
}
