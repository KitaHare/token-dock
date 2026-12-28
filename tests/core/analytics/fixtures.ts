import type { PricePeriod, PricingLookup, TokenCounts, UsageEvent } from '../../../src/core/types';

export function event(key: string, ts: number, model: string, input: number, rest: Partial<UsageEvent> = {}): UsageEvent {
  return {
    tool: 'claude', key, sessionId: 'root', ts, model, uncachedInput: input,
    cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0,
    ...rest,
  };
}

export function billableTokens(counts: TokenCounts): number {
  return counts.uncachedInput + counts.cacheWrite5m + counts.cacheWrite1h + counts.cacheRead + counts.output;
}

/** 只有长上下文阶梯的模型。 */
export function withThreshold(threshold: number | null): PricePeriod[] {
  return [{ until: null, threshold, offPeak: false }];
}

export function fakePricing(overrides: Partial<PricingLookup> = {}): PricingLookup {
  return {
    resolve: () => null,
    periods: () => [{ until: null, threshold: null, offPeak: false }],
    cost: (_model, counts) => billableTokens(counts),
    contextLimit: () => null,
    ...overrides,
  };
}
