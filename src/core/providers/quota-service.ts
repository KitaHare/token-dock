import type { ProviderId } from '../../shared/contracts';
import type { BalanceReading, QuotaReading, QuotaStore, QuotaWindowReading, SourceStatus } from '../types';
import { readGeminiQuota, type GeminiDeps } from './antigravity';
import { readClaudePlan, readClaudeQuota } from './claude-quota';
import { readCodexQuota } from './codex-quota';
import { readDeepSeekBalance, type DeepSeekDeps } from './deepseek';
import { failed, type SourceResult } from './source-result';

export interface QuotaServiceDeps {
  store: QuotaStore;
  claudeDir: string;
  /** `~/.claude.json`：只从里面取套餐（R-017、C-008）；不给就不显示 Claude 套餐。 */
  claudeConfigFile?: string;
  codexRoots: string[];
  gemini: GeminiDeps;
  deepseek: DeepSeekDeps;
  now?: () => number;
  isEnabled?: (p: ProviderId) => boolean;
}

export interface ProviderState {
  provider: ProviderId;
  reading: QuotaReading | BalanceReading | null;
  status: SourceStatus;
  lastAttemptAt: number | null;
}

const PROVIDERS: readonly ProviderId[] = ['claude', 'codex', 'gemini', 'deepseek'];
type WindowKey = 'fiveHour' | 'week';
/** 套餐很少变：每小时读一次；读不到时沿用上次的，5 分钟后再试（第 03 轮 PLAN.md 2.2）。 */
export const PLAN_EVERY_MS = 60 * 60_000;
export const PLAN_RETRY_MS = 5 * 60_000;
const WINDOW_KEYS: readonly WindowKey[] = ['fiveHour', 'week'];

export class QuotaService {
  private readonly attempts = new Map<ProviderId, Omit<ProviderState, 'provider'>>();
  /** 每家各自的在途查询：同一家正在查时不重复发请求，不同家互不等待（审查第 2 轮第 5 条）。 */
  private readonly inFlight = new Map<ProviderId, Promise<void>>();
  /** Claude、Gemini 的套餐：上次读到的和下次该读的时间。 */
  private readonly plans = new Map<'claude' | 'gemini', { plan: string | null; dueAt: number }>();
  /** 同一组家正在查时返回同一个 Promise（派活单 02 的约定）。 */
  private readonly inFlightSets = new Map<string, Promise<void>>();

  constructor(private readonly deps: QuotaServiceDeps) {}

  refresh(providers?: ProviderId[]): Promise<void> {
    const selected = new Set(providers ?? PROVIDERS);
    const ids = PROVIDERS.filter((provider) => selected.has(provider));
    const key = ids.join(',');
    const pending = this.inFlightSets.get(key);
    if (pending) return pending;
    const run = Promise.all(ids.map((provider) => this.refreshOne(provider)))
      .then(() => undefined)
      .finally(() => { this.inFlightSets.delete(key); });
    this.inFlightSets.set(key, run);
    return run;
  }

  private refreshOne(provider: ProviderId): Promise<void> {
    const pending = this.inFlight.get(provider);
    if (pending) return pending;
    const run = Promise.resolve()
      .then(() => this.update(provider, this.deps.now?.() ?? Date.now()))
      .finally(() => { this.inFlight.delete(provider); });
    this.inFlight.set(provider, run);
    return run;
  }

  states(): ProviderState[] {
    return PROVIDERS.map((provider) => {
      const attempt = this.attempts.get(provider);
      const status: SourceStatus = this.isEnabled(provider)
        ? attempt?.status ?? { ok: false, code: 'no-data' }
        : { ok: false, code: 'disabled' };
      return {
        provider,
        reading: attempt?.reading ?? this.latest(provider),
        status,
        lastAttemptAt: attempt?.lastAttemptAt ?? null,
      };
    });
  }

  private isEnabled(provider: ProviderId): boolean {
    try {
      return this.deps.isEnabled?.(provider) ?? true;
    } catch {
      return false;
    }
  }

  private latest(provider: ProviderId): QuotaReading | BalanceReading | null {
    try {
      return provider === 'deepseek' ? this.deps.store.latestBalance() : this.deps.store.latestQuota(provider);
    } catch {
      return null;
    }
  }

  private async update(provider: ProviderId, now: number): Promise<void> {
    if (!this.isEnabled(provider)) return;

    let result: SourceResult<QuotaReading | BalanceReading>;
    try {
      const planProvider = provider === 'claude' || provider === 'gemini' ? provider : null;
      const planState = planProvider ? this.plans.get(planProvider) : undefined;
      const wantPlan = planProvider !== null && now >= (planState?.dueAt ?? 0);
      result = await this.read(provider, now, wantPlan);
      const read = result.reading;
      if (planProvider && read && read.provider !== 'deepseek') {
        const fresh = wantPlan ? (planProvider === 'claude' ? await this.readClaudePlan() : read.plan) : null;
        const previous = planState?.plan ?? (this.latest(provider) as QuotaReading | null)?.plan ?? null;
        if (wantPlan) this.plans.set(planProvider, fresh ? { plan: fresh, dueAt: now + PLAN_EVERY_MS } : { plan: previous, dueAt: now + PLAN_RETRY_MS });
        read.plan = fresh ?? previous;
      }
      // 最新的日志一时读不到、只读到更旧的时，不能让界面倒退到旧数字（审查第 1 轮第 5 条）
      const stored = read ? this.latest(provider) : null;
      if (read?.provider === 'deepseek') {
        if (stored && stored.seenAt > read.seenAt) result = { reading: stored, status: result.status };
        else this.deps.store.saveBalance(read);
      } else if (read) {
        // 额度：5 小时和一周逐个窗口和库里的比新旧，哪个新用哪个（库里存了每个窗口的读数时间，重启后也不倒退）
        const merged = mergeNewestWindows(read, stored?.provider === 'deepseek' ? null : stored);
        result = { reading: merged, status: result.status };
        this.deps.store.saveQuota(merged);
      }
    } catch {
      result = failed('bad-format');
    }

    this.attempts.set(provider, { ...result, lastAttemptAt: now });
  }

  private readClaudePlan(): Promise<string | null> {
    return this.deps.claudeConfigFile ? readClaudePlan(this.deps.claudeConfigFile) : Promise.resolve(null);
  }

  private read(provider: ProviderId, now: number, withPlan = false): Promise<SourceResult<QuotaReading | BalanceReading>> {
    switch (provider) {
      case 'claude': return readClaudeQuota(this.deps.claudeDir);
      case 'codex': return readCodexQuota(this.deps.codexRoots, now);
      case 'gemini': return readGeminiQuota(this.deps.gemini, now, withPlan);
      case 'deepseek': return readDeepSeekBalance(this.deps.deepseek, now);
    }
  }
}

function windowSeenAt(w: QuotaWindowReading, reading: QuotaReading): number {
  return w.seenAt ?? reading.seenAt;
}

/** 逐个窗口取更新的那份；整条的 seenAt 是两个窗口里最新的。 */
export function mergeNewestWindows(read: QuotaReading, stored: QuotaReading | null): QuotaReading {
  if (!stored) return read;
  const out: QuotaReading = { ...read, plan: read.plan ?? stored.plan };
  for (const key of WINDOW_KEYS) {
    const next = read[key];
    const prev = stored[key];
    const nextAt = next ? windowSeenAt(next, read) : -Infinity;
    const prevAt = prev ? windowSeenAt(prev, stored) : -Infinity;
    const pick = nextAt >= prevAt ? (next ? { ...next, seenAt: nextAt } : null) : (prev ? { ...prev, seenAt: prevAt } : null);
    out[key] = pick;
  }
  const times = WINDOW_KEYS.flatMap((k) => (out[k] ? [out[k].seenAt ?? read.seenAt] : []));
  out.seenAt = times.length > 0 ? Math.max(...times) : Math.max(read.seenAt, stored.seenAt);
  return out;
}
