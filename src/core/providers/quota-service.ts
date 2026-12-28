import { PROVIDER_IDS, type ProviderId } from '../../shared/contracts';
import type { BalanceReading, QuotaProvider, QuotaReading, QuotaStore, QuotaWindowReading, SourceStatus } from '../types';
import { readGeminiPlan, readGeminiQuota, type GeminiDeps } from './antigravity';
import { readClaudePlan, readClaudeQuota } from './claude-quota';
import { readCodexQuota, type KnownRollout } from './codex-quota';
import { readDeepSeekBalance, type DeepSeekDeps } from './deepseek';
import { failed, type SourceResult } from './source-result';

export interface QuotaServiceDeps {
  store: QuotaStore;
  claudeDir: string;
  /** `~/.claude.json`：只从里面取套餐（R-017、C-008）；不给就不显示 Claude 套餐。 */
  claudeConfigFile?: string;
  codexRoots: string[];
  /** 导入器已经列好的 Codex 会话日志，省得读额度时再列一遍；返回 null 时自己列。 */
  codexRollouts?: () => KnownRollout[] | null;
  gemini: GeminiDeps;
  deepseek: DeepSeekDeps;
  /** 各厂商自家客户端的订阅额度；没给的那家算还没有数据。 */
  harnessQuota?: Partial<Record<Exclude<QuotaProvider, 'claude' | 'codex' | 'gemini'>, () => Promise<SourceResult<QuotaReading>>>>;
  now?: () => number;
  isEnabled?: (p: ProviderId) => boolean;
}

export interface ProviderState {
  provider: ProviderId;
  reading: QuotaReading | BalanceReading | null;
  status: SourceStatus;
  lastAttemptAt: number | null;
  /** Claude、Gemini 的套餐（第 03 轮）：和额度分开读，额度读不到时也能显示。其他家就是读数里的 plan。 */
  plan?: string | null;
}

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
  private readonly planInFlight = new Map<'claude' | 'gemini', Promise<void>>();
  /** 同一组家正在查时返回同一个 Promise（派活单 02 的约定）。 */
  private readonly inFlightSets = new Map<string, Promise<void>>();

  constructor(private readonly deps: QuotaServiceDeps) {}

  refresh(providers?: ProviderId[]): Promise<void> {
    const selected = new Set(providers ?? PROVIDER_IDS);
    const ids = PROVIDER_IDS.filter((provider) => selected.has(provider));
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
    return PROVIDER_IDS.map((provider) => {
      const attempt = this.attempts.get(provider);
      const status: SourceStatus = this.isEnabled(provider)
        ? attempt?.status ?? { ok: false, code: 'no-data' }
        : { ok: false, code: 'disabled' };
      const reading = attempt?.reading ?? this.latest(provider);
      const readingPlan = reading && reading.provider !== 'deepseek' ? reading.plan : null;
      const plan = provider === 'claude' || provider === 'gemini' ? this.plans.get(provider)?.plan ?? readingPlan : readingPlan;
      return {
        provider,
        reading,
        status,
        lastAttemptAt: attempt?.lastAttemptAt ?? null,
        plan,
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
      result = await this.read(provider, now);
      const read = result.reading;
      // Claude、Gemini 的读数带上已知的套餐（套餐由 refreshPlan 单独读，这里不读、不等）
      if ((provider === 'claude' || provider === 'gemini') && read && read.provider !== 'deepseek') {
        read.plan = this.plans.get(provider)?.plan ?? (this.latest(provider) as QuotaReading | null)?.plan ?? null;
      }
      // 最新的日志一时读不到、只读到更旧的时，不能让界面倒退到旧数字（审查第 1 轮第 5 条）
      const stored = read ? this.latest(provider) : null;
      if (read?.provider === 'deepseek') {
        if (stored && stored.seenAt > read.seenAt) result = { reading: stored, status: result.status };
        else this.deps.store.saveBalance(read);
      } else if (read) {
        // Codex 比整条读数的时间，Claude、Gemini 分窗口比，重启后也不倒退。
        const merged = mergeNewestWindows(read, stored?.provider === 'deepseek' ? null : stored);
        result = { reading: merged, status: result.status };
        this.deps.store.saveQuota(merged);
      }
    } catch {
      result = failed('bad-format');
    }

    this.attempts.set(provider, { ...result, lastAttemptAt: now });
  }

  /**
   * 读 Claude、Gemini 的套餐（第 03 轮）：和额度各读各的，互不拖累（审查第 1 轮第 2 条）。
   * 到点才读（每小时一次）；读不到沿用上次的、5 分钟后再试；同一家正在读时不重复读。
   */
  refreshPlan(provider: ProviderId): Promise<void> {
    if ((provider !== 'claude' && provider !== 'gemini') || !this.isEnabled(provider)) return Promise.resolve();
    const now = this.deps.now?.() ?? Date.now();
    const state = this.plans.get(provider);
    if (state && now < state.dueAt) return Promise.resolve();
    const pending = this.planInFlight.get(provider);
    if (pending) return pending;
    const run = (async () => {
      let fresh: string | null = null;
      try {
        fresh = provider === 'claude'
          ? (this.deps.claudeConfigFile ? await readClaudePlan(this.deps.claudeConfigFile) : null)
          : await readGeminiPlan(this.deps.gemini);
      } catch {
        fresh = null;
      }
      if (typeof fresh !== 'string') fresh = null;
      const previous = this.plans.get(provider)?.plan ?? (this.latest(provider) as QuotaReading | null)?.plan ?? null;
      this.plans.set(provider, fresh ? { plan: fresh, dueAt: now + PLAN_EVERY_MS } : { plan: previous, dueAt: now + PLAN_RETRY_MS });
      // 读到新套餐、手上又有额度读数时，顺手存进库（Antigravity 关了以后还能显示上次的）
      const attempt = this.attempts.get(provider);
      const reading = attempt?.reading ?? this.latest(provider);
      if (fresh && reading && reading.provider !== 'deepseek' && reading.plan !== fresh) {
        const updated = { ...reading, plan: fresh };
        this.deps.store.saveQuota(updated);
        if (attempt) this.attempts.set(provider, { ...attempt, reading: updated });
      }
    })().finally(() => { this.planInFlight.delete(provider); });
    this.planInFlight.set(provider, run);
    return run;
  }

  private async read(provider: ProviderId, now: number): Promise<SourceResult<QuotaReading | BalanceReading>> {
    switch (provider) {
      case 'claude': return readClaudeQuota(this.deps.claudeDir);
      case 'codex': return readCodexQuota(this.deps.codexRoots, now, this.deps.codexRollouts?.());
      case 'gemini': return readGeminiQuota(this.deps.gemini, now);
      case 'deepseek': return readDeepSeekBalance(this.deps.deepseek, now);
      default: return await this.deps.harnessQuota?.[provider]?.() ?? failed('no-data');
    }
  }
}

function windowSeenAt(w: QuotaWindowReading, reading: QuotaReading): number {
  return w.seenAt ?? reading.seenAt;
}

/**
 * Claude、Gemini 逐个窗口取更新的那份，整条的 seenAt 是两个窗口里最新的。
 * Codex 每行日志是服务端一次给齐的完整快照，套餐没有 5 小时限制时不能拼上旧的 5 小时。
 */
export function mergeNewestWindows(read: QuotaReading, stored: QuotaReading | null): QuotaReading {
  if (read.provider === 'codex') {
    const latest = !stored || read.seenAt >= stored.seenAt ? read : stored;
    const out = { ...latest, plan: latest.plan ?? stored?.plan ?? null };
    for (const key of WINDOW_KEYS) {
      const w = latest[key];
      if (w) out[key] = { ...w, seenAt: windowSeenAt(w, latest) };
    }
    return out;
  }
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
