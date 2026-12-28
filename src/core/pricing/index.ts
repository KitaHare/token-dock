import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import type { ModelPriceRow, PricingState } from '../../shared/contracts';
import { bareModelName, findVendor } from '../../shared/vendors';
import { LITELLM_URL, NetError, type GuardedHttp } from '../net/guarded-fetch';
import type { UsageStore } from '../storage/usage-store';
import type { ModelPrice, PricePeriod, PriceRates, PriceTier, PricingLookup, ResolvedPrice, TokenCounts, Tool } from '../types';
import bundledPrices from './bundled-prices.json';
import extraPrices from './extra-prices.json';
import { usageToolId } from '../analytics/vendor';
import { EXTRA_KEY_PREFIX, makeCatalog, makePriceFile, readCachedCatalog, validateDownload, withExtraPrices, type PriceCatalog } from './catalog';
import { hasOffPeakRate, OFF_PEAK_RATE } from './off-peak';

export { LITELLM_URL };

export interface PricingServiceDeps {
  http: GuardedHttp;
  cacheFile: string;
  store: Pick<UsageStore, 'listPriceOverrides' | 'setPriceOverride' | 'usedModelNames' | 'listPriceChanges' | 'addPriceChange' | 'clearPriceChanges'>;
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
// 仅在价格表无直接条目时兜底查价，保留原模型名统计，若上游后续收录或用户手填覆盖仍优先：
// - gpt-reserve：Codex 的 Luna Reserve 兜底通道（GPT-5.6 Reserve），底层为 GPT-5.6 Luna
// - deepseek-v4.1-flash（及 1017、1214 两个版本）：官方按 Flash 同一档计价，LiteLLM 尚未按这个名字收录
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

const RATE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'] as const;

function ratesChanged(before: PriceRates, after: PriceRates): boolean {
  return RATE_FIELDS.some((field) => {
    const [a, b] = [before[field], after[field]];
    return a !== null && b !== null && Math.abs(a - b) > 1e-6 * Math.max(a, b);
  });
}

/** 是不是调了价。只是补上原来缺的单价、阶梯时不算：旧用量也该用补全后的价。 */
function priceChanged(before: ModelPrice, after: ModelPrice): boolean {
  return ratesChanged(before.base, after.base)
    || (before.longContext !== null && after.longContext !== null && ratesChanged(before.longContext.rates, after.longContext.rates));
}

/** 按官方价条目找单价，只看模型名：先试名字本身，再试厂商的官方前缀，再依次去掉后缀。 */
function findPrice(catalog: PriceCatalog, model: string): { price: ModelPrice; matchedKey: string } | null {
  const lookup = (initial: string): { price: ModelPrice; matchedKey: string } | null => {
    const vendor = findVendor(initial);
    const match = (name: string) => {
      // 认不出厂商时没有官方前缀可试，用完整的名字找
      const candidates = vendor === null ? [name] : [name, vendor.pricePrefix + name];
      for (const candidate of candidates) {
        const matchedKey = catalog.names.get(candidate);
        if (matchedKey !== undefined) return { price: catalog.models.get(matchedKey)!, matchedKey };
      }
      return null;
    };
    let name = vendor === null ? initial.toLowerCase() : bareModelName(initial);
    let found = match(name);
    for (const suffix of SUFFIXES) {
      if (found) break;
      const shortened = name.replace(suffix, '');
      if (shortened === name) continue;
      name = shortened;
      found = match(name);
    }
    return found;
  };
  const found = lookup(model);
  if (found) return found;
  const name = bareModelName(model);
  return Object.hasOwn(PRICE_ALIASES, name) ? lookup(PRICE_ALIASES[name]!) : null;
}

const FLAT_PERIOD: readonly PricePeriod[] = [{ until: null, threshold: null, offPeak: false }];

interface PastPrice { until: number; price: ModelPrice }

export class PricingService implements PricingLookup {
  private catalog = BUNDLED_CATALOG;
  private overrides = new Map<string, PriceRates>();
  /** 变过价的模型以前的单价，从早到晚。 */
  private past = new Map<string, PastPrice[]>();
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
    this.loadPast();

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

  private loadPast(): void {
    this.past.clear();
    try {
      for (const { model, until, price } of this.deps.store.listPriceChanges()) {
        const list = this.past.get(model) ?? [];
        list.push({ until, price });
        this.past.set(model, list);
      }
    } catch {
      this.past.clear();
      this.log('读取以前的单价失败');
    }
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

  /** 不再保留旧价，全部用量按现价算。 */
  clearPriceChanges(model: string): void {
    this.deps.store.clearPriceChanges(model);
    this.past.delete(model);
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
      const lastPast = resolved && resolved.source !== 'override' ? this.past.get(model)?.at(-1) : undefined;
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
        priceChange: lastPast ? { until: new Date(lastPast.until).toISOString(), per1M: ratesPerMillion(lastPast.price.base) } : null,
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
    return this.applyOverride(model, this.resolveCatalog(model));
  }

  periods(model: string): readonly PricePeriod[] {
    const current = this.resolve(model);
    // 手填的单价不分阶梯和时段，也管以前的用量
    if (current === null || current.source === 'override') return FLAT_PERIOD;
    const offPeak = this.hasOffPeak(current);
    return [
      ...(this.past.get(model) ?? []).map(({ until, price }) => ({ until, threshold: price.longContext?.threshold ?? null, offPeak })),
      { until: null, threshold: current.price.longContext?.threshold ?? null, offPeak },
    ];
  }

  contextLimit(model: string): number | null {
    return this.resolve(model)?.price.maxInputTokens ?? null;
  }

  cost(model: string, counts: TokenCounts, tier: PriceTier): number | null {
    const current = this.resolve(model);
    if (current === null) return null;
    // period 是 periods() 里的第几段；排在最后的就是现价
    const past = current.source === 'override' ? undefined : this.past.get(model)?.[tier.period];
    const price = past?.price ?? current.price;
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

  /**
   * 换价格表时，用过的模型如果调了价，记下旧价：今天 0 点以前的用量仍按旧价算。
   * 内置表不知道是哪天的价，不拿它当旧价；配到的条目换了（如别名改成正式收录）是更正，也不算调价。
   */
  private recordChanges(next: PriceCatalog): void {
    if (this.catalog.fetchedAt === null) return;
    const until = new Date(this.deps.now()).setHours(0, 0, 0, 0);
    try {
      for (const model of this.deps.store.usedModelNames()) {
        const before = findPrice(this.catalog, model);
        const after = findPrice(next, model);
        if (!before || !after || before.matchedKey !== after.matchedKey || !priceChanged(before.price, after.price)) continue;
        this.deps.store.addPriceChange({ model, until, price: before.price });
        this.log(`单价有变：${model}，今天以前的用量仍按旧价算`);
      }
    } catch {
      this.log('记录旧单价失败');
    }
    this.loadPast();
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
    const next = addExtra(makeCatalog(entries, fetchedAt));
    this.recordChanges(next);
    this.useCatalog(next);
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
