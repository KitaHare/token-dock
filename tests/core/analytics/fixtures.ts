import type { PricingLookup, TokenCounts, UsageEvent } from '../../../src/core/types';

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

export function fakePricing(overrides: Partial<PricingLookup> = {}): PricingLookup {
  return {
    resolve: () => null,
    threshold: () => null,
    cost: (_tool, _model, counts) => billableTokens(counts),
    contextLimit: () => null,
    ...overrides,
  };
}
