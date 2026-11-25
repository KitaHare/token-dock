import type { ProviderId } from '../../shared/contracts';
import type { BalanceReading, QuotaReading, QuotaStore, SourceStatus } from '../types';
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

export class QuotaService {
  private readonly attempts = new Map<ProviderId, Omit<ProviderState, 'provider'>>();
  private inFlight: Promise<void> | null = null;

  constructor(private readonly deps: QuotaServiceDeps) {}

  refresh(providers?: ProviderId[]): Promise<void> {
    if (this.inFlight) return this.inFlight;

    const selected = new Set(providers ?? PROVIDERS);
    this.inFlight = Promise.resolve().then(async () => {
      const now = this.deps.now?.() ?? Date.now();
      await Promise.all(PROVIDERS.filter((provider) => selected.has(provider)).map((provider) => this.update(provider, now)));
    }).finally(() => { this.inFlight = null; });
    return this.inFlight;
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
      const { reading } = result;
      // 最新的日志一时读不到、只读到更旧的时，不能让界面倒退到旧数字（审查第 1 轮第 5 条）：以库里最新的为准
      const stored = reading ? this.latest(provider) : null;
      if (reading && stored && stored.seenAt > reading.seenAt) {
        result = { reading: stored, status: result.status };
      } else if (reading?.provider === 'deepseek') this.deps.store.saveBalance(reading);
      else if (reading) this.deps.store.saveQuota(reading);
    } catch {
      result = failed('bad-format');
    }

    this.attempts.set(provider, { ...result, lastAttemptAt: now });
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
