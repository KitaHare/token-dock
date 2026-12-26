import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import type { ModelPriceRow, PricingState, UsageToolId } from '../../shared/contracts';
import { LITELLM_URL, NetError, type GuardedHttp } from '../net/guarded-fetch';
import type { UsageStore } from '../storage/usage-store';
import type { PriceRates, PricingLookup, ResolvedPrice, TokenCounts, Tool } from '../types';
import bundledPrices from './bundled-prices.json';
import { usageToolId } from '../analytics/vendor';
import { makeCatalog, makePriceFile, readCachedCatalog, validateDownload } from './catalog';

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
const BUNDLED_CATALOG = makeCatalog(Object.entries(bundledPrices.models), null);
// 原名查不到时按模型厂商补前缀，Claude Code 和 Zed 的模型也用同一规则。
const PREFIXES: Record<UsageToolId, string> = {
  claude: 'anthropic/', codex: 'openai/', gemini: 'gemini/', deepseek: 'deepseek/', other: '',
};
const SUFFIXES = [
  /-tiered-(?:low|medium|high)$/,
  /-(?:n|low|medium|high|minimal|thinking|preview|latest)$/,
  /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/,
];
// 仅在价格表无直接条目时兜底查价，保留原模型名统计，若上游后续收录或用户手填覆盖仍优先：
// - gpt-reserve：Codex 的 Luna Reserve 兜底通道（GPT-5.6 Reserve），底层为 GPT-5.6 Luna
// - deepseek-v4.1-flash：与 DeepSeek V4 Flash 同档公开定价（LiteLLM 尚未收录 deepseek/deepseek-v4.1-flash）
const PRICE_ALIASES: Readonly<Record<string, string>> = {
  'gpt-reserve': 'gpt-5.6-luna',
  'deepseek/deepseek-v4.1-flash': 'deepseek/deepseek-v4-flash',
  'deepseek-v4.1-flash': 'deepseek/deepseek-v4-flash',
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

export class PricingService implements PricingLookup {
  private catalog = BUNDLED_CATALOG;
  private overrides = new Map<string, PriceRates>();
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
      catalog = readCachedCatalog(JSON.parse(contents)) ?? BUNDLED_CATALOG;
    } catch {
      // 缓存缺失或损坏时使用内置价格表。
    }
    if (this.catalog === previousCatalog) this.catalog = catalog;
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

      const catalogPrice = this.resolveCatalog(tool, model);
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
        per1M: base ? {
          input: base.input * 1_000_000,
          output: base.output * 1_000_000,
          cacheRead: perMillion(base.cacheRead),
          cacheWrite: perMillion(base.cacheWrite),
          cacheWrite1h: perMillion(base.cacheWrite1h),
        } : null,
        longContext: tier ? {
          threshold: tier.threshold,
          per1M: {
            input: tier.rates.input * 1_000_000,
            output: tier.rates.output * 1_000_000,
            cacheRead: perMillion(tier.rates.cacheRead),
          },
        } : null,
        hasCatalogPrice: resolved?.source === 'override' && catalogPrice !== null,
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
      catalogSize: models.size,
      rows,
    };
  }

  resolve(tool: Tool, model: string): ResolvedPrice | null {
    return this.applyOverride(model, this.resolveCatalog(tool, model));
  }

  threshold(tool: Tool, model: string): number | null {
    return this.resolve(tool, model)?.price.longContext?.threshold ?? null;
  }

  contextLimit(tool: Tool, model: string): number | null {
    return this.resolve(tool, model)?.price.maxInputTokens ?? null;
  }

  cost(tool: Tool, model: string, counts: TokenCounts, longContext: boolean): number | null {
    const price = this.resolve(tool, model)?.price;
    if (!price) return null;
    const rates = longContext && price.longContext ? price.longContext.rates : price.base;
    const cacheWrite = rates.cacheWrite ?? rates.input;
    return counts.uncachedInput * rates.input
      + counts.cacheWrite5m * cacheWrite
      + counts.cacheWrite1h * (rates.cacheWrite1h ?? cacheWrite)
      + counts.cacheRead * (rates.cacheRead ?? rates.input)
      + counts.output * rates.output;
  }

  private get catalogSource(): PricingState['source'] {
    return this.catalog.fetchedAt === null ? 'bundled' : 'litellm';
  }

  private resolveCatalog(tool: Tool, model: string): ResolvedPrice | null {
    const models = this.catalog.models;
    const prefix = PREFIXES[usageToolId(tool, model)];
    const match = (name: string): ResolvedPrice | null => {
      const matchedKey = !prefix || models.has(name) ? name : prefix + name;
      const price = models.get(matchedKey);
      return price ? { price, source: this.catalogSource, matchedKey } : null;
    };

    const lookup = (initial: string): ResolvedPrice | null => {
      let name = initial;
      let resolved = match(name);
      for (const suffix of SUFFIXES) {
        if (resolved) break;
        const shortened = name.replace(suffix, '');
        if (shortened === name) continue;
        name = shortened;
        resolved = match(name);
      }
      return resolved;
    };

    const resolved = lookup(model);
    if (resolved) return resolved;
    const fallback = Object.hasOwn(PRICE_ALIASES, model) ? PRICE_ALIASES[model] : undefined;
    return fallback ? lookup(fallback) : null;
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
    this.catalog = makeCatalog(entries, fetchedAt);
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
