// 先试带官方前缀的完整名，再试裸名、加官方前缀的名字，依次去后缀重试。Claude 还会把版本号里的点换成横线再试。
// 裸名及其去后缀的写法命中别名时，按同样顺序查别名指向的模型。最后保留原提供方再试完整名和去后缀的名字。
import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import type { ModelPriceRow, PricingState } from '../../shared/contracts';
import { isUnknownModel } from '../../shared/models';
import { bareModelName, findVendor } from '../../shared/vendors';
import { LITELLM_URL, NetError, type GuardedHttp } from '../net/guarded-fetch';
import type { UsageStore } from '../storage/usage-store';
import type { ModelPrice, PriceRates, PriceRule, PriceTier, PricingLookup, ResolvedPrice, TokenCounts, Tool } from '../types';
import bundledPrices from './bundled-prices.json';
import extraPrices from './extra-prices.json';
import { usageToolId } from '../analytics/vendor';
import { EXTRA_KEY_PREFIX, makeCatalog, makePriceFile, readCachedCatalog, validateDownload, withExtraPrices, type PriceCatalog } from './catalog';
import { hasOffPeakRate, OFF_PEAK_RATE } from './off-peak';

export { LITELLM_URL };

export interface PricingServiceDeps {
  http: GuardedHttp;
  cacheFile: string;
  store: Pick<UsageStore, 'listPriceOverrides' | 'setPriceOverride'>;
  now: () => number;
  log?: (line: string) => void;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** LiteLLM 没有的官方价，发版前从 models.dev 取好放在程序里。 */
const addExtra = (catalog: PriceCatalog) => withExtraPrices(catalog, Object.entries(extraPrices.models));
const BUNDLED_CATALOG = addExtra(makeCatalog(Object.entries(bundledPrices.models), null));
const SUFFIXES = [
  /-tiered-(?:low|medium|high)$/,
  /-(?:n|low|medium|high|minimal|thinking|preview|latest)$/,
  /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/,
];
// 别名只用于查价，统计和手填单价仍按原模型名。
// - gpt-reserve：Codex 的 Luna Reserve 兜底通道（GPT-5.6 Reserve），底层为 GPT-5.6 Luna
// - deepseek-v4.1-flash（及 1017、1214 两个版本）：官方按 Flash 同一档计价，LiteLLM 尚未收录这几个名字的官方价
// - deepseek-v4.1-flash-fast：中转通道自己的名字，官方没有这一档，按 Flash 估算
const PRICE_ALIASES: Readonly<Record<string, string>> = {
  'gpt-reserve': 'gpt-5.6-luna',
  'deepseek-v4.1-flash': 'deepseek-v4-flash',
  'deepseek-v4.1-flash-1017': 'deepseek-v4-flash',
  'deepseek-v4.1-flash-1214': 'deepseek-v4-flash',
  'deepseek-v4.1-flash-fast': 'deepseek-v4-flash',
};

async function replaceCache(cacheFile: string, contents: string): Promise<void> {
  const temporary = `${cacheFile}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx');
  try {
    try {
      await file.writeFile(contents, 'utf8');
    } finally {
      await file.close();
    }
    await rename(temporary, cacheFile);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function perMillion(rate: number | null): number | null {
  return rate === null ? null : rate * 1_000_000;
}

function ratesPerMillion(rates: PriceRates): NonNullable<ModelPriceRow['per1M']> {
  return {
    input: rates.input * 1_000_000,
    output: rates.output * 1_000_000,
    cacheRead: perMillion(rates.cacheRead),
    cacheWrite: perMillion(rates.cacheWrite),
    cacheWrite1h: perMillion(rates.cacheWrite1h),
  };
}

/** 保留每一步的名字，例如先试 preview-high，再试 preview。 */
function* nameVariants(name: string) {
  yield name;
  for (const suffix of SUFFIXES) {
    const shortened = name.replace(suffix, '');
    if (shortened === name) continue;
    name = shortened;
    yield name;
  }
}

function findPrice({ names, models }: PriceCatalog, model: string): { price: ModelPrice; matchedKey: string } | null {
  const lookup = (initial: string) => {
    const vendor = findVendor(initial);
    if (!vendor) return undefined;

    const full = initial.toLowerCase();
    const prefix = vendor.pricePrefix;
    const official = full.startsWith(prefix) ? names.get(full) : undefined;
    if (official !== undefined && !official.startsWith(EXTRA_KEY_PREFIX)) return official;

    const name = bareModelName(initial);
    const spellings = [name];
    if (vendor.id === 'claude') {
      const dashed = name.replace(/(\d)\.(?=\d)/g, '$1-');
      if (dashed !== name) spellings.push(dashed);
    }
    if (official !== undefined) {
      // 完整名命中补充表时，只让位给 LiteLLM 的同名裸名，不能去掉 thinking 等独立计价的后缀。
      for (const spelling of spellings) {
        const key = names.get(spelling);
        if (key !== undefined && !key.startsWith(EXTRA_KEY_PREFIX)) return key;
      }
      return official;
    }
    for (const spelling of spellings) {
      for (const variant of nameVariants(spelling)) {
        const key = names.get(variant) ?? names.get(prefix + variant);
        if (key !== undefined) return key;
      }
    }
    return undefined;
  };

  let matchedKey = lookup(model);
  if (matchedKey === undefined) {
    for (const name of nameVariants(bareModelName(model))) {
      if (!Object.hasOwn(PRICE_ALIASES, name)) continue;
      matchedKey = lookup(PRICE_ALIASES[name]!);
      break;
    }
  }
  if (matchedKey === undefined) {
    for (const full of nameVariants(model.toLowerCase())) {
      matchedKey = names.get(full);
      if (matchedKey !== undefined) break;
    }
  }
  return matchedKey === undefined ? null : { price: models.get(matchedKey)!, matchedKey };
}

export class PricingService implements PricingLookup {
  private catalog = BUNDLED_CATALOG;
  private overrides = new Map<string, PriceRates>();
  /** 按模型名查过的结果；换价格表时清空。 */
  private readonly found = new Map<string, ResolvedPrice | null>();
  private lastFailedAt: number | null = null;
  private lastError: string | null = null;
  private inFlight: Promise<{ changed: boolean }> | null = null;

  constructor(private readonly deps: PricingServiceDeps) {}

  async load(): Promise<void> {
    try {
      this.overrides = new Map(this.deps.store.listPriceOverrides().map(({ model, rates }) => [model, rates]));
    } catch {
      this.log('读取手填单价失败');
    }

    const previousCatalog = this.catalog;
    let catalog = BUNDLED_CATALOG;
    try {
      const contents = await readFile(this.deps.cacheFile, 'utf8');
      const cached = readCachedCatalog(JSON.parse(contents));
      if (cached) catalog = addExtra(cached);
    } catch {
      // 缓存缺失或损坏时使用内置价格表。
    }
    if (this.catalog === previousCatalog) this.useCatalog(catalog);
  }

  private useCatalog(catalog: PriceCatalog): void {
    this.catalog = catalog;
    this.found.clear();
  }

  syncIfDue(force = false): Promise<{ changed: boolean }> {
    if (this.inFlight !== null) return this.inFlight;

    if (!force) {
      const now = this.deps.now();
      const { fetchedAt } = this.catalog;
      if ((fetchedAt !== null && now - fetchedAt < DAY_MS)
          || (this.lastFailedAt !== null && now - this.lastFailedAt < HOUR_MS)) {
        return Promise.resolve({ changed: false });
      }
    }

    this.inFlight = Promise.resolve().then(() => this.download()).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  setOverride(model: string, rates: PriceRates | null): void {
    this.deps.store.setPriceOverride(model, rates, this.deps.now());
    if (rates === null) this.overrides.delete(model);
    else this.overrides.set(model, { ...rates });
  }

  state(used: { tool: Tool; model: string; tokens: number; channels?: string[] }[]): PricingState {
    const grouped = new Map<string, ModelPriceRow>();
    for (const { tool, model, tokens, channels } of used) {
      const vendor = usageToolId(tool, model);
      const key = `${vendor}:${model}`;
      const row = grouped.get(key);
      if (row) {
        row.tokens += tokens;
        if (channels && channels.length > 0) {
          const merged = new Set([...(row.channels ?? []), ...channels]);
          row.channels = [...merged].sort();
        }
        continue;
      }

      const catalogPrice = this.resolveCatalog(model);
      const resolved = this.applyOverride(model, catalogPrice);
      const base = resolved?.price.base;
      const tier = resolved?.price.longContext;
      const sortedChannels = channels && channels.length > 0 ? [...new Set(channels)].sort() : undefined;
      grouped.set(key, {
        tool: vendor,
        model,
        tokens,
        source: resolved?.source ?? 'missing',
        matchedKey: resolved?.matchedKey ?? null,
        per1M: base ? ratesPerMillion(base) : null,
        longContext: tier ? {
          threshold: tier.threshold,
          per1M: {
            input: tier.rates.input * 1_000_000,
            output: tier.rates.output * 1_000_000,
            cacheRead: perMillion(tier.rates.cacheRead),
          },
        } : null,
        hasCatalogPrice: resolved?.source === 'override' && catalogPrice !== null,
        offPeak: resolved !== null && this.hasOffPeak(resolved),
        ...(sortedChannels ? { channels: sortedChannels } : {}),
      });
    }
    const rows = [...grouped.values()];
    rows.sort((a, b) => Number(b.source === 'missing') - Number(a.source === 'missing') || b.tokens - a.tokens);

    const { fetchedAt, models } = this.catalog;
    return {
      source: this.catalogSource,
      lastSyncedAt: fetchedAt === null ? null : new Date(fetchedAt).toISOString(),
      lastError: this.lastError,
      syncing: this.inFlight !== null,
      catalogSize: [...models.keys()].filter((key) => !key.startsWith(EXTRA_KEY_PREFIX)).length,
      rows,
    };
  }

  resolve(model: string): ResolvedPrice | null {
    // 旧版可能给占位名填过单价，不能把它套到所有未注明模型的用量上。
    if (isUnknownModel(model)) return null;
    return this.applyOverride(model, this.resolveCatalog(model));
  }

  split(model: string): PriceRule {
    const current = this.resolve(model);
    if (current === null || current.source === 'override') return { threshold: null, offPeak: false };
    return { threshold: current.price.longContext?.threshold ?? null, offPeak: this.hasOffPeak(current) };
  }

  contextLimit(model: string): number | null {
    return this.resolve(model)?.price.maxInputTokens ?? null;
  }

  cost(model: string, counts: TokenCounts, tier: PriceTier): number | null {
    const current = this.resolve(model);
    if (current === null) return null;
    const { price } = current;
    const rates = tier.longContext && price.longContext ? price.longContext.rates : price.base;
    const cacheWrite = rates.cacheWrite ?? rates.input;
    const usd = counts.uncachedInput * rates.input
      + counts.cacheWrite5m * cacheWrite
      + counts.cacheWrite1h * (rates.cacheWrite1h ?? cacheWrite)
      + counts.cacheRead * (rates.cacheRead ?? rates.input)
      + counts.output * rates.output;
    return tier.offPeak && this.hasOffPeak(current) ? usd * OFF_PEAK_RATE : usd;
  }

  private hasOffPeak({ matchedKey }: ResolvedPrice): boolean {
    // 保留匹配条目的提供方前缀，第三方托管价不享受 DeepSeek 官方折扣。
    return matchedKey !== null && hasOffPeakRate(matchedKey);
  }

  private get catalogSource(): PricingState['source'] {
    return this.catalog.fetchedAt === null ? 'bundled' : 'litellm';
  }

  private resolveCatalog(model: string): ResolvedPrice | null {
    let resolved = this.found.get(model);
    if (resolved === undefined) {
      const found = findPrice(this.catalog, model);
      resolved = found && { ...found, source: found.matchedKey.startsWith(EXTRA_KEY_PREFIX) ? 'bundled' : this.catalogSource };
      this.found.set(model, resolved);
    }
    return resolved;
  }

  private applyOverride(model: string, catalogPrice: ResolvedPrice | null): ResolvedPrice | null {
    const rates = this.overrides.get(model);
    if (!rates) return catalogPrice;
    return {
      source: 'override',
      matchedKey: null,
      price: { base: rates, longContext: null, maxInputTokens: catalogPrice?.price.maxInputTokens ?? null },
    };
  }

  private async download(): Promise<{ changed: boolean }> {
    const guarded = this.deps.http;
    let response: Awaited<ReturnType<GuardedHttp['request']>>;
    try {
      response = await guarded.request(
        { method: 'GET', url: LITELLM_URL, headers: {}, timeoutMs: 20_000, maxBytes: 20 * 1024 * 1024 },
        'raw.githubusercontent.com',
      );
    } catch (error) {
      return this.fail(error instanceof NetError && error.code === 'http-error' ? 'GitHub 返回了错误' : '网络不通');
    }
    if (!(response.status >= 200 && response.status < 300)) return this.fail('GitHub 返回了错误');

    let entries = null;
    try {
      entries = validateDownload(JSON.parse(response.text));
    } catch {
      // 无法解析 JSON 同样属于格式错误。
    }
    if (entries === null) return this.fail('价格表格式不对');

    const fetchedAt = this.deps.now();
    try {
      await replaceCache(this.deps.cacheFile, JSON.stringify(makePriceFile(entries, fetchedAt)));
    } catch {
      return this.fail('价格表缓存写入失败');
    }
    this.useCatalog(addExtra(makeCatalog(entries, fetchedAt)));
    this.lastError = null;
    this.lastFailedAt = null;
    return { changed: true };
  }

  private fail(reason: string): { changed: false } {
    this.lastError = reason;
    this.lastFailedAt = this.deps.now();
    this.log(reason);
    return { changed: false };
  }

  private log(line: string): void {
    try {
      this.deps.log?.(line);
    } catch {
      // 日志不可用时仍正常返回更新结果。
    }
  }
}
