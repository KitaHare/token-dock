import type { ProviderId } from '../../shared/contracts';
import type { BalanceReading, QuotaReading, QuotaStore, QuotaWindowReading, SourceStatus } from '../types';
import { readGeminiQuota, type GeminiDeps } from './antigravity';
import { readClaudeQuota } from './claude-quota';
import { readCodexQuota } from './codex-quota';
import { readDeepSeekBalance, type DeepSeekDeps } from './deepseek';
import { failed, type SourceResult } from './source-result';

export interface QuotaServiceDeps {
  store: QuotaStore;
  claudeDir: string;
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
const WINDOW_KEYS: readonly WindowKey[] = ['fiveHour', 'week'];

export class QuotaService {
  private readonly attempts = new Map<ProviderId, Omit<ProviderState, 'provider'>>();
  /** 每家各自的在途查询：同一家正在查时不重复发请求，不同家互不等待（审查第 2 轮第 5 条）。 */
  private readonly inFlight = new Map<ProviderId, Promise<void>>();
  /** 本次运行里每家每个窗口最新的读数和读数时间（不倒退用，审查第 2 轮第 3 条）。 */
  private readonly newestWindows = new Map<ProviderId, Partial<Record<WindowKey, { reading: QuotaWindowReading; seenAt: number }>>>();

  constructor(private readonly deps: QuotaServiceDeps) {}

  refresh(providers?: ProviderId[]): Promise<void> {
    const selected = new Set(providers ?? PROVIDERS);
    return Promise.all(PROVIDERS.filter((provider) => selected.has(provider)).map((provider) => this.refreshOne(provider))).then(() => undefined);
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
      result = await this.read(provider, now);
      const read = result.reading;
      // 最新的日志一时读不到、只读到更旧的时，不能让界面倒退到旧数字（审查第 1 轮第 5 条）：以库里最新的为准
      const stored = read ? this.latest(provider) : null;
      if (read && stored && stored.seenAt > read.seenAt) {
        result = { reading: stored, status: result.status };
      } else if (read?.provider === 'deepseek') {
        this.deps.store.saveBalance(read);
      } else if (read) {
        // 两个窗口分开比：某个窗口这次只读到更旧的，沿用本次运行里见过的更新的那份（审查第 2 轮第 3 条）
        const merged = this.keepNewestWindows(read);
        result = { reading: merged, status: result.status };
        this.deps.store.saveQuota(merged);
      }
    } catch {
      result = failed('bad-format');
    }

    this.attempts.set(provider, { ...result, lastAttemptAt: now });
  }

  private keepNewestWindows(reading: QuotaReading): QuotaReading {
    const known = this.newestWindows.get(reading.provider) ?? {};
    const out: QuotaReading = { ...reading };
    for (const key of WINDOW_KEYS) {
      const next = reading[key];
      const seen = known[key];
      const nextSeenAt = next?.seenAt ?? reading.seenAt;
      if (next && (!seen || nextSeenAt >= seen.seenAt)) known[key] = { reading: next, seenAt: nextSeenAt };
      else if (seen) out[key] = seen.reading;
    }
    this.newestWindows.set(reading.provider, known);
    return out;
  }

  private read(provider: ProviderId, now: number): Promise<SourceResult<QuotaReading | BalanceReading>> {
    switch (provider) {
      case 'claude': return readClaudeQuota(this.deps.claudeDir);
      case 'codex': return readCodexQuota(this.deps.codexRoots, now);
      case 'gemini': return readGeminiQuota(this.deps.gemini, now);
      case 'deepseek': return readDeepSeekBalance(this.deps.deepseek, now);
    }
  }
}
