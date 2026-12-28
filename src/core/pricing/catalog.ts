import type { ModelPrice, PriceRates } from '../types';

type StoredPrice = PriceRates & {
  maxInputTokens: number | null;
  longContext: (PriceRates & { threshold: number }) | null;
};
type PriceEntries = [string, StoredPrice][];

export interface PriceCatalog {
  fetchedAt: number | null;
  models: ReadonlyMap<string, ModelPrice>;
  /** 小写的条目名 → 原来的条目名：日志里的 minimax-m3 能配上 minimax/MiniMax-M3。 */
  names: ReadonlyMap<string, string>;
}

const SCHEMA_VERSION = 1;
const REFERENCE_MODELS = new Set([
  'claude-opus-5-5', 'claude-fable-5-2', 'gpt-6.1-sol', 'gpt-6.2-sol',
  'gpt-6-astra', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra',
  'gpt-5.6-sol', 'gemini-3.8-flash', 'gemini/gemini-4-neon',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function trimLongContext(price: Record<string, unknown>): StoredPrice['longContext'] {
  let smallest: { threshold: number; tier: string; input: number } | null = null;
  for (const [field, input] of Object.entries(price)) {
    const tier = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(field)?.[1];
    if (tier === undefined || typeof input !== 'number') continue;

    const threshold = Number(tier) * 1000;
    if (Number.isSafeInteger(threshold) && (smallest === null || threshold < smallest.threshold)) {
      smallest = { threshold, tier, input };
    }
  }

  if (smallest === null) return null;
  const { threshold, tier, input } = smallest;
  const suffix = `_above_${tier}k_tokens`;
  const output = numberOrNull(price[`output_cost_per_token${suffix}`]);
  if (output === null) return null;

  return {
    threshold, input, output,
    cacheRead: numberOrNull(price[`cache_read_input_token_cost${suffix}`]),
    cacheWrite: numberOrNull(price[`cache_creation_input_token_cost${suffix}`]),
    cacheWrite1h: null,
  };
}

const MAX_ALIAS_DEPTH = 8;

/** 解析 LiteLLM 的 alias_of 别名链（如 gemini/gemini-4-helium -> gemini/gemini-helium），防止循环与超深引用。 */
function resolveRawEntry(raw: Record<string, unknown>, model: string): Record<string, unknown> | null {
  const seen = new Set<string>();
  const chain: Record<string, unknown>[] = [];
  let current = model;
  while (chain.length < MAX_ALIAS_DEPTH) {
    if (current === 'sample_spec' || seen.has(current) || !Object.hasOwn(raw, current)) return null;
    const entry = raw[current];
    if (!isRecord(entry)) return null;
    seen.add(current);
    chain.push(entry);
    const target = entry.alias_of;
    if (typeof target !== 'string' || target.length === 0) break;
    current = target;
  }
  const last = chain[chain.length - 1];
  if (!last || (typeof last.alias_of === 'string' && last.alias_of.length > 0)) return null;
  if (chain.length === 1) return last;
  const merged: Record<string, unknown> = {};
  for (let i = chain.length - 1; i >= 0; i--) Object.assign(merged, chain[i]);
  return merged;
}

function trimPrices(raw: unknown): PriceEntries {
  if (!isRecord(raw)) return [];
  const entries: PriceEntries = [];
  for (const model of Object.keys(raw)) {
    const price = resolveRawEntry(raw, model);
    if (price === null) continue;
    const input = numberOrNull(price.input_cost_per_token);
    const output = numberOrNull(price.output_cost_per_token);
    if (input === null || output === null) continue;

    const maxInputTokens = numberOrNull(price.max_input_tokens);
    entries.push([model, {
      input, output,
      cacheRead: numberOrNull(price.cache_read_input_token_cost),
      cacheWrite: numberOrNull(price.cache_creation_input_token_cost),
      cacheWrite1h: numberOrNull(price.cache_creation_input_token_cost_above_1hr),
      maxInputTokens: Number.isFinite(maxInputTokens) ? maxInputTokens : null,
      longContext: trimLongContext(price),
    }]);
  }
  return entries;
}

function isRate(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value < 1;
}

function isOptionalRate(value: unknown): boolean {
  return value === null || isRate(value);
}

function hasValidRates(price: unknown): boolean {
  return isRecord(price) && isRate(price.input) && isRate(price.output)
    && isOptionalRate(price.cacheRead) && isOptionalRate(price.cacheWrite) && isOptionalRate(price.cacheWrite1h);
}

export function validateDownload(raw: unknown): PriceEntries | null {
  const entries = trimPrices(raw);
  if (entries.length < 1000) return null;

  const valid: PriceEntries = [];
  let referenceCount = 0;
  for (const entry of entries) {
    const [model, price] = entry;
    const reference = REFERENCE_MODELS.has(model);
    if (!hasValidRates(price) || (price.longContext !== null && !hasValidRates(price.longContext))) {
      if (reference) return null;
      continue;
    }

    valid.push(entry);
    if (reference) referenceCount++;
  }
  // 去掉单价不合法的条目后还要够 1000 条（审查第 1 轮第 9 条：只数原始条目时，大半坏掉的表也能把好表换掉）
  return referenceCount >= 9 && valid.length >= 1000 ? valid : null;
}

function isStoredPrice(price: unknown): price is StoredPrice {
  if (!isRecord(price) || !hasValidRates(price)) return false;
  const { maxInputTokens, longContext } = price;
  if (maxInputTokens !== null && !Number.isFinite(maxInputTokens)) return false;
  return longContext === null || (isRecord(longContext) && typeof longContext.threshold === 'number'
    && longContext.threshold >= 0 && Number.isSafeInteger(longContext.threshold) && hasValidRates(longContext));
}

export function makeCatalog(entries: PriceEntries, fetchedAt: number | null): PriceCatalog {
  const models = new Map<string, ModelPrice>();
  for (const [model, { maxInputTokens, longContext, ...base }] of entries) {
    if (longContext === null) {
      models.set(model, { base, maxInputTokens, longContext: null });
    } else {
      const { threshold, ...rates } = longContext;
      models.set(model, { base, maxInputTokens, longContext: { threshold, rates } });
    }
  }
  const names = new Map<string, string>();
  for (const model of models.keys()) {
    const name = model.toLowerCase();
    if (!names.has(name)) names.set(name, model);
  }
  return { fetchedAt, models, names };
}

export function readCachedCatalog(raw: unknown): PriceCatalog | null {
  if (!isRecord(raw) || raw.schemaVersion !== SCHEMA_VERSION || !isRecord(raw.models)
      || typeof raw.fetchedAt !== 'number' || !Number.isFinite(new Date(raw.fetchedAt).getTime())) return null;

  const entries: PriceEntries = [];
  for (const [model, price] of Object.entries(raw.models)) {
    if (!isStoredPrice(price)) return null;
    entries.push([model, price]);
  }
  return entries.length === 0 ? null : makeCatalog(entries, raw.fetchedAt);
}

export function makePriceFile(entries: PriceEntries, fetchedAt: number | null) {
  return { schemaVersion: SCHEMA_VERSION, fetchedAt, models: Object.fromEntries(entries) };
}
