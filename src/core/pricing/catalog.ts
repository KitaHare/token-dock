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
  const tiers = new Map<number, Record<string, number>>();
  let threshold = Infinity;
  for (const [field, rate] of Object.entries(price)) {
    if (typeof rate !== 'number') continue;
    const match = /^(input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)_above_(\d+)(k?)_tokens$/.exec(field);
    if (!match) continue;
    const name = match[1]!;
    const limit = Number(match[2]) * (match[3] ? 1000 : 1);
    if (!Number.isSafeInteger(limit)) continue;

    // flattenTiers 把第二段写成原数。同一门槛逐项优先用原数报价，千倍写法补缺。
    const rates = tiers.get(limit) ?? {};
    if (rates[name] === undefined || field === `${name}_above_${limit}_tokens`) rates[name] = rate;
    tiers.set(limit, rates);
    if (name === 'input_cost_per_token') threshold = Math.min(threshold, limit);
  }

  const rates = tiers.get(threshold);
  if (rates?.input_cost_per_token === undefined || rates.output_cost_per_token === undefined) return null;

  return {
    threshold, input: rates.input_cost_per_token, output: rates.output_cost_per_token,
    cacheRead: rates.cache_read_input_token_cost ?? null,
    cacheWrite: rates.cache_creation_input_token_cost ?? null,
    cacheWrite1h: null,
  };
}

/**
 * 没有普通输入价时才用 tiered_pricing 第一段做基础价。两种写法并存时，第二段仍参与长上下文报价合并。
 * 我们只支持一个门槛，分三段以上的，更长的部分也按第二段算（会算少）。
 */
function flattenTiers(price: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(price.tiered_pricing)) return price;
  const [first, second] = price.tiered_pricing as unknown[];
  if (!isRecord(first) || !Array.isArray(first.range) || first.range[0] !== 0) return price;
  const flat = typeof price.input_cost_per_token === 'number' ? { ...price } : { ...price, ...first };
  const threshold: unknown = first.range[1];
  if (!isRecord(second) || typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold <= 0) return flat;
  const suffix = `_above_${threshold}_tokens`;
  for (const [field, rate] of Object.entries(second)) {
    if (typeof rate === 'number') flat[field + suffix] = rate;
  }
  return flat;
}

const MAX_ALIAS_DEPTH = 8;

function hasDirectRates(entry: unknown): boolean {
  return isRecord(entry) && typeof entry.input_cost_per_token === 'number' && typeof entry.output_cost_per_token === 'number';
}

/** 解析 LiteLLM 的 alias_of 别名链（如 gemini/gemini-4-helium -> gemini/gemini-helium），防止循环与超深引用。 */
function resolveRawEntry(raw: Record<string, unknown>, model: string): Record<string, unknown> | null {
  const seen = new Set<string>();
  const chain: Record<string, unknown>[] = [];
  let current = model;
  while (chain.length < MAX_ALIAS_DEPTH) {
    if (current === 'sample_spec' || seen.has(current) || !Object.hasOwn(raw, current)) return null;
    const entry = raw[current];
    if (!isRecord(entry)) return null;
    const target = entry.alias_of;
    // 自带普通单价就到此为止，连缓存价和长上下文门槛也不从目标继承。
    if (hasDirectRates(entry) || typeof target !== 'string' || target.length === 0) {
      if (chain.length === 0) return entry;
      const merged = { ...entry };
      for (let i = chain.length - 1; i >= 0; i--) Object.assign(merged, chain[i]);
      return merged;
    }
    seen.add(current);
    chain.push(entry);
    current = target;
  }
  return null;
}

function trimPrices(raw: Record<string, unknown>): PriceEntries {
  const entries: PriceEntries = [];
  for (const model of Object.keys(raw)) {
    const entry = resolveRawEntry(raw, model);
    if (entry === null) continue;
    const price = flattenTiers(entry);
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
  if (!isRecord(raw)) return null;
  const entries = trimPrices(raw);
  if (entries.length < 1000) return null;

  const valid: PriceEntries = [];
  let directCount = 0;
  let referenceCount = 0;
  for (const entry of entries) {
    const [model, price] = entry;
    const reference = REFERENCE_MODELS.has(model);
    if (!hasValidRates(price) || (price.longContext !== null && !hasValidRates(price.longContext))) {
      if (reference) return null;
      continue;
    }

    valid.push(entry);
    // 别名照常用于查价，完整性门槛只算原表中自带有效输入、输出单价的条目。
    if (hasDirectRates(raw[model])) {
      directCount++;
      if (reference) referenceCount++;
    }
  }
  return referenceCount >= 9 && directCount >= 1000 ? valid : null;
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

/** 补充表里的条目名前加上它，和 LiteLLM 的区分开。 */
export const EXTRA_KEY_PREFIX = 'models.dev/';

/** 用补充表补上价格表里没有的模型；同名的以价格表为准。 */
export function withExtraPrices(catalog: PriceCatalog, extra: PriceEntries): PriceCatalog {
  const models = new Map(catalog.models);
  const names = new Map(catalog.names);
  for (const [name, price] of makeCatalog(extra, null).models) {
    if (names.has(name.toLowerCase())) continue;
    const key = EXTRA_KEY_PREFIX + name;
    models.set(key, price);
    names.set(name.toLowerCase(), key);
  }
  return { ...catalog, models, names };
}

export function makePriceFile(entries: PriceEntries, fetchedAt: number | null) {
  return { schemaVersion: SCHEMA_VERSION, fetchedAt, models: Object.fromEntries(entries) };
}
