import { mkdir, mkdtempDisposable, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { NetError, type GuardedHttp } from '../../../src/core/net/guarded-fetch';
import { LITELLM_URL, PricingService, type PricingServiceDeps } from '../../../src/core/pricing';
import type { PriceChange, PriceOverride, PriceRates, PriceTier, TokenCounts, Tool } from '../../../src/core/types';
import sample from '../../fixtures/litellm-sample.json';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.parse('2026-11-26T06:00:00.000Z');
const bareRates = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
const padding = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`test-model-${i}`, bareRates]));
const minimalPrice: PriceRates = { input: 3e-6, output: 4e-6, cacheRead: null, cacheWrite: 0, cacheWrite1h: null };
const originalCache = {
  schemaVersion: 1,
  fetchedAt: START - DAY,
  models: { 'gpt-6.2-sol': { ...minimalPrice, maxInputTokens: 900_000, longContext: null } },
};
const counted = { tool: 'codex', model: 'gpt-6.2-sol', tokens: 100 } as const;
const counts: TokenCounts = {
  uncachedInput: 10_000, cacheWrite5m: 1_000, cacheWrite1h: 2_000, cacheRead: 50_000, output: 2_000,
};

const BASE: PriceTier = { period: 0, longContext: false, offPeak: false };
const LONG: PriceTier = { ...BASE, longContext: true };

function fullTable(): Record<string, unknown> {
  return { ...padding, ...sample };
}

function ok(body: unknown) {
  return { status: 200, text: JSON.stringify(body) };
}

function setup(cacheFile: string) {
  let now = START;
  const overrides = new Map<string, PriceOverride>();
  const used: string[] = [];
  const changes: PriceChange[] = [];
  const request = vi.fn<GuardedHttp['request']>();
  const log = vi.fn<(line: string) => void>();
  const deps: PricingServiceDeps = {
    http: { request },
    cacheFile,
    now: () => now,
    log,
    store: {
      listPriceOverrides: () => [...overrides.values()],
      setPriceOverride(model, rates, updatedAt) {
        if (rates === null) overrides.delete(model);
        else overrides.set(model, { model, rates: { ...rates }, updatedAt });
      },
      usedModelNames: () => used,
      listPriceChanges: () => [...changes],
      addPriceChange: (change) => { changes.push(change); },
      clearPriceChanges: (model) => { changes.splice(0, Infinity, ...changes.filter((change) => change.model !== model)); },
    },
  };
  return { deps, request, log, used, changes, service: new PricingService(deps), advance: (ms: number) => { now += ms; } };
}

let cacheFile: string;
let harness: ReturnType<typeof setup>;
let service: PricingService;

beforeEach(async () => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-pricing-'));
  onTestFinished(() => dir.remove());
  cacheFile = join(dir.path, 'pricing-cache.json');
  harness = setup(cacheFile);
  service = harness.service;
});

describe('启动加载', () => {
  it('没有缓存时使用内置价格表，本机的有价模型均能匹配', async () => {
    await service.load();
    const used: { tool: Tool; model: string }[] = [
      { tool: 'claude', model: 'claude-opus-5-5' },
      { tool: 'claude', model: 'claude-fable-5-2' },
      { tool: 'codex', model: 'gpt-6.1-sol' },
      { tool: 'codex', model: 'gpt-6.2-sol' },
      { tool: 'codex', model: 'gpt-6-astra' },
      { tool: 'codex', model: 'gpt-6-luna' },
      { tool: 'codex', model: 'gpt-6.1-terra' },
      { tool: 'codex', model: 'gpt-6.2-astra' },
      { tool: 'codex', model: 'gpt-5.6-sol' },
      { tool: 'antigravity', model: 'gemini-3.8-flash-n' },
      { tool: 'antigravity', model: 'gemini-4-neon' },
    ];
    const state = service.state(used.map((model) => ({ ...model, tokens: 1 })));
    expect(state).toMatchObject({ source: 'bundled', lastSyncedAt: null, lastError: null, syncing: false });
    expect(state.rows.map((row) => row.source)).toEqual(used.map(() => 'bundled'));
    expect(harness.request).not.toHaveBeenCalled();
  });

  it('加载合法缓存并使用其中的价格和时间', async () => {
    await writeFile(cacheFile, JSON.stringify(originalCache));
    await service.load();

    expect(service.state([counted])).toMatchObject({
      source: 'litellm',
      lastSyncedAt: new Date(originalCache.fetchedAt).toISOString(),
      catalogSize: 1,
      rows: [{ source: 'litellm', per1M: { input: 3, output: 4, cacheWrite: 0 } }],
    });
    expect(service.contextLimit(counted.model)).toBe(900_000);
    expect(harness.request).not.toHaveBeenCalled();
  });

  it.each([
    ['JSON 损坏', '{'],
    ['版本不符', JSON.stringify({ ...originalCache, schemaVersion: 2 })],
    ['时间损坏', JSON.stringify({ ...originalCache, fetchedAt: 1e20 })],
    ['单价损坏', JSON.stringify({ ...originalCache, models: { model: { input: -1 } } })],
  ])('%s时使用内置价格表', async (_reason, content) => {
    await writeFile(cacheFile, content);
    await service.load();

    expect(service.state([counted])).toMatchObject({
      source: 'bundled', lastSyncedAt: null, rows: [{ source: 'bundled' }],
    });
    expect(harness.request).not.toHaveBeenCalled();
  });
});

describe('价格表更新', () => {
  it('同时调用返回同一 Promise，成功后切换价格并替换缓存文件', async () => {
    await writeFile(cacheFile, JSON.stringify(originalCache));
    await service.load();
    harness.request.mockResolvedValue(ok(fullTable()));

    const update = service.syncIfDue();
    expect(service.syncIfDue(true)).toBe(update);
    expect(service.state([counted])).toMatchObject({
      syncing: true, rows: [{ per1M: { input: 3 } }],
    });
    await expect(update).resolves.toEqual({ changed: true });
    expect(harness.request).toHaveBeenCalledExactlyOnceWith({
      method: 'GET',
      url: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
      headers: {},
      timeoutMs: 20_000,
      maxBytes: 20 * 1024 * 1024,
    }, 'raw.githubusercontent.com');
    expect(LITELLM_URL).toBe(harness.request.mock.calls[0]?.[0].url);

    const cache = JSON.parse(await readFile(cacheFile, 'utf8'));
    expect(cache).toMatchObject({ schemaVersion: 1, fetchedAt: START });
    expect(cache.models['gpt-6.2-sol']).toEqual({
      input: 2e-6, output: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6, cacheWrite1h: null,
      maxInputTokens: 922_000,
      longContext: { threshold: 272_000, input: 4e-6, output: 1.5e-5, cacheRead: 2e-7, cacheWrite: 5e-6, cacheWrite1h: null },
    });
    expect(await readdir(dirname(cacheFile))).toEqual(['pricing-cache.json']);
    expect(service.state([counted])).toMatchObject({
      source: 'litellm', syncing: false, lastError: null, lastSyncedAt: new Date(START).toISOString(),
      rows: [{ source: 'litellm', per1M: { input: 2 } }],
    });
    const restarted = new PricingService(harness.deps);
    await restarted.load();
    expect(restarted.state([counted])).toEqual(service.state([counted]));
  });

  it('首次更新立即可用，成功后满 24 小时重试，强制更新跳过间隔', async () => {
    await service.load();
    harness.request.mockResolvedValue(ok(fullTable()));

    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });
    harness.advance(DAY - 1);
    await expect(service.syncIfDue()).resolves.toEqual({ changed: false });
    expect(harness.request).toHaveBeenCalledTimes(1);
    harness.advance(1);
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });
    await expect(service.syncIfDue(true)).resolves.toEqual({ changed: true });
    expect(harness.request).toHaveBeenCalledTimes(3);
  });

  it('失败后满 1 小时重试，强制更新跳过退避并在成功后清空错误', async () => {
    await service.load();
    harness.request.mockRejectedValue(new NetError('network', '调用异常'));

    await expect(service.syncIfDue()).resolves.toEqual({ changed: false });
    expect(service.state([counted])).toMatchObject({
      syncing: false, lastError: '网络不通', source: 'bundled', rows: [{ source: 'bundled' }],
    });
    harness.advance(HOUR - 1);
    await expect(service.syncIfDue()).resolves.toEqual({ changed: false });
    expect(harness.request).toHaveBeenCalledTimes(1);
    harness.advance(1);
    await expect(service.syncIfDue()).resolves.toEqual({ changed: false });
    expect(harness.request).toHaveBeenCalledTimes(2);
    harness.request.mockResolvedValue(ok(fullTable()));
    await expect(service.syncIfDue(true)).resolves.toEqual({ changed: true });
    expect(harness.request).toHaveBeenCalledTimes(3);
    expect(service.state([]).lastError).toBeNull();
  });

  it('裁剪非计费字段，保留零价和有数字单价的非聊天模型，并选最小的有效门槛字段', async () => {
    const raw = fullTable();
    delete raw['claude-fable-5-2'];
    delete raw['gpt-5.6-sol'];
    Object.assign(raw, {
      'numeric-embedding': { mode: 'embedding', input_cost_per_token: 0, output_cost_per_token: 0 },
      'string-price': { ...bareRates, input_cost_per_token: '0.1' },
      'invalid-rate': { ...bareRates, cache_read_input_token_cost: -1 },
      'missing-tier-output': {
        ...bareRates,
        input_cost_per_token_above_100k_tokens: 3e-6,
        input_cost_per_token_above_200k_tokens: 5e-6,
        output_cost_per_token_above_200k_tokens: 8e-6,
      },
      'multiple-tiers': {
        ...bareRates,
        input_cost_per_token_above_272k_tokens: 8e-6,
        output_cost_per_token_above_272k_tokens: 9e-6,
        input_cost_per_token_above_10k_tokens_priority: 9e-6,
        input_cost_per_token_above_20k_tokens_batches: 9e-6,
        input_cost_per_token_above_30k_tokens_flex: 9e-6,
        input_cost_per_token_above_40k_tokens_ultrafast: 9e-6,
        input_cost_per_token_above_100k_tokens: 4e-6,
        output_cost_per_token_above_100k_tokens: 8e-6,
        cache_read_input_token_cost_above_100k_tokens: 0,
      },
    });
    harness.request.mockResolvedValue(ok(raw));
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });

    const { models } = JSON.parse(await readFile(cacheFile, 'utf8'));
    expect(models).not.toHaveProperty('sample_spec');
    expect(models).not.toHaveProperty('string-price');
    expect(models).not.toHaveProperty('invalid-rate');
    expect(models['numeric-embedding']).toEqual({
      input: 0, output: 0, cacheRead: null, cacheWrite: null, cacheWrite1h: null, maxInputTokens: null, longContext: null,
    });
    expect(models['missing-tier-output'].longContext).toBeNull();
    expect(models['multiple-tiers'].longContext).toEqual({
      threshold: 100_000, input: 4e-6, output: 8e-6, cacheRead: 0, cacheWrite: null, cacheWrite1h: null,
    });
  });

  it('只有分段单价的（千问、豆包）：第一段当基础价，第二段当长上下文价；第一段不是从 0 开始的不要', async () => {
    const part = (from: number, to: number, input: number) => ({
      range: [from, to], input_cost_per_token: input, output_cost_per_token: input * 4, cache_read_input_token_cost: input / 10,
    });
    harness.request.mockResolvedValue(ok({
      ...fullTable(),
      'dashscope/qwen-parts': { max_input_tokens: 256_000, tiered_pricing: [part(0, 32_000, 1e-6), part(32_000, 128_000, 2e-6), part(128_000, 256_000, 4e-6)] },
      'dashscope/qwen-one-part': { tiered_pricing: [part(0, 32_000, 1e-6)] },
      'dashscope/qwen-odd-parts': { tiered_pricing: [part(1_000, 32_000, 1e-6)] },
      'dashscope/qwen-both': { ...bareRates, tiered_pricing: [part(0, 32_000, 9e-6)] },
    }));
    await service.syncIfDue();
    expect(service.resolve('qwen-parts')?.price).toEqual({
      base: { input: 1e-6, output: 4e-6, cacheRead: 1e-7, cacheWrite: null, cacheWrite1h: null }, maxInputTokens: 256_000,
      longContext: { threshold: 32_000, rates: { input: 2e-6, output: 8e-6, cacheRead: 2e-7, cacheWrite: null, cacheWrite1h: null } },
    });
    expect(service.resolve('qwen-one-part')?.price).toMatchObject({ base: { input: 1e-6 }, longContext: null });
    expect(service.resolve('qwen-odd-parts')).toBeNull();
    expect(service.resolve('qwen-both')?.price.base.input).toBe(bareRates.input_cost_per_token);
  });

  it('LiteLLM 没有的官方价用补充表；LiteLLM 收录以后改用它的，不算调价', async () => {
    const extra = { matchedKey: 'models.dev/minimax/MiniMax-M4', source: 'bundled', price: { base: { input: 8e-7, output: 3.1e-6 } } };
    await service.load();
    expect(service.resolve('minimax/minimax-m4')).toMatchObject(extra);

    harness.used.push('minimax/minimax-m4');
    harness.request.mockResolvedValue(ok(fullTable()));
    await service.syncIfDue();
    expect(service.resolve('minimax/minimax-m4')).toMatchObject(extra);
    const restarted = new PricingService(harness.deps);
    await restarted.load();
    expect(restarted.resolve('minimax/minimax-m4')).toMatchObject(extra);

    harness.request.mockResolvedValue(ok({ ...fullTable(), 'minimax/MiniMax-M4': bareRates }));
    await service.syncIfDue(true);
    expect(service.resolve('minimax/minimax-m4')).toMatchObject({ matchedKey: 'minimax/MiniMax-M4', source: 'litellm' });
    expect(harness.changes).toEqual([]);
  });

  it('支持解析 LiteLLM 的 alias_of 别名，并安全跳过循环、悬空和超深引用', async () => {
    const raw = fullTable();
    Object.assign(raw, {
      'gemini/gemini-helium': {
        input_cost_per_token: 1.5e-6,
        output_cost_per_token: 7.5e-6,
        cache_read_input_token_cost: 7.5e-8,
        max_input_tokens: 1_048_576,
      },
      'gemini/gemini-4-helium': { alias_of: 'gemini/gemini-helium' },
      'gemini/gemini-4-helium-v2': { alias_of: 'gemini/gemini-4-helium', max_input_tokens: 524_288 },
      'gpt-sol-latest': { alias_of: 'gpt-6.2-sol' },
      'alias-self': { alias_of: 'alias-self' },
      'alias-cycle-a': { alias_of: 'alias-cycle-b' },
      'alias-cycle-b': { alias_of: 'alias-cycle-a' },
      'alias-missing': { alias_of: 'does-not-exist' },
      'alias-proto': { alias_of: 'toString' },
      'alias-sample': { alias_of: 'sample_spec' },
      'alias-invalid-target': { alias_of: 'invalid-rate-target' },
      'invalid-rate-target': { ...bareRates, input_cost_per_token: -1 },
      'deep-0': { alias_of: 'deep-1' },
      'deep-1': { alias_of: 'deep-2' },
      'deep-2': { alias_of: 'deep-3' },
      'deep-3': { alias_of: 'deep-4' },
      'deep-4': { alias_of: 'deep-5' },
      'deep-5': { alias_of: 'deep-6' },
      'deep-6': { alias_of: 'deep-7' },
      'deep-7': { alias_of: 'deep-8' },
      'deep-8': bareRates,
    });
    harness.request.mockResolvedValue(ok(raw));
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });

    const { models } = JSON.parse(await readFile(cacheFile, 'utf8'));
    expect(models['gemini/gemini-4-helium']).toEqual({
      input: 1.5e-6, output: 7.5e-6, cacheRead: 7.5e-8, cacheWrite: null, cacheWrite1h: null,
      maxInputTokens: 1_048_576, longContext: null,
    });
    expect(models['gemini/gemini-4-helium-v2']).toEqual({
      input: 1.5e-6, output: 7.5e-6, cacheRead: 7.5e-8, cacheWrite: null, cacheWrite1h: null,
      maxInputTokens: 524_288, longContext: null,
    });
    // 继承带长上下文阶梯的目标模型
    expect(models['gpt-sol-latest']).toEqual(models['gpt-6.2-sol']);
    for (const bad of ['alias-self', 'alias-cycle-a', 'alias-cycle-b', 'alias-missing', 'alias-proto', 'alias-sample', 'alias-invalid-target', 'deep-0']) {
      expect(models).not.toHaveProperty(bad);
    }
    expect(service.state([{ tool: 'antigravity', model: 'gemini-4-helium', tokens: 100 }]).rows[0]).toMatchObject({
      source: 'litellm',
      matchedKey: 'gemini/gemini-4-helium',
      per1M: { input: 1.5, output: 7.5, cacheRead: 0.075 },
    });
  });

  const failures: [string, () => ReturnType<typeof ok> | Error, string][] = [
    ['网络错误', () => new NetError('network', '不应记录的错误细节'), '网络不通'],
    ['传输层报告 HTTP 错误', () => new NetError('http-error', '不应记录的 HTTP 细节'), 'GitHub 返回了错误'],
    ['非 2xx 响应', () => ({ status: 503, text: '不应记录的响应内容' }), 'GitHub 返回了错误'],
    ['不是合法 JSON', () => ({ status: 200, text: '{' }), '价格表格式不对'],
    ['顶层不是对象', () => ok([]), '价格表格式不对'],
    ['条目少于 1000', () => ok(sample), '价格表格式不对'],
    ['锚点少于 9 个', () => {
      const raw = fullTable();
      delete raw['claude-fable-5-2'];
      delete raw['gpt-5.6-sol'];
      delete raw['gpt-6.1-sol'];
      raw['openai/gpt-6.1-sol'] = sample['gpt-6.1-sol'];
      return ok(raw);
    }, '价格表格式不对'],
    ['锚点价格单位变大', () => ok({
      ...fullTable(), 'gpt-6.2-sol': { ...sample['gpt-6.2-sol'], input_cost_per_token: 2 },
    }), '价格表格式不对'],
    ['去掉单价不合法的条目后不到 1000 条（审查第 1 轮第 9 条）', () => ok(Object.fromEntries(Object.entries(fullTable()).map(
      ([model, price]) => [model, model.startsWith('test-model-') ? { ...(price as object), input_cost_per_token: 2 } : price],
    ))), '价格表格式不对'],
    ['锚点阶梯缓存价不合法', () => ok({
      ...fullTable(), 'gpt-6.2-sol': { ...sample['gpt-6.2-sol'], cache_read_input_token_cost_above_272k_tokens: 1 },
    }), '价格表格式不对'],
  ];

  it.each(failures)('%s时保留价格表、更新时间和缓存', async (_name, makeResult, reason) => {
    const original = JSON.stringify(originalCache);
    await writeFile(cacheFile, original);
    await service.load();
    const result = makeResult();
    if (result instanceof Error) harness.request.mockRejectedValue(result);
    else harness.request.mockResolvedValue(result);

    await expect(service.syncIfDue()).resolves.toEqual({ changed: false });
    expect(service.state([counted])).toMatchObject({
      syncing: false, lastError: reason, lastSyncedAt: new Date(originalCache.fetchedAt).toISOString(),
      rows: [{ source: 'litellm', per1M: { input: 3 } }],
    });
    expect(await readFile(cacheFile, 'utf8')).toBe(original);
    expect(harness.log).toHaveBeenCalledExactlyOnceWith(reason);
  });

  it('缓存无法改名时继续用旧表并清理临时文件', async () => {
    await service.load();
    await mkdir(cacheFile);
    harness.request.mockResolvedValue(ok(fullTable()));

    await expect(service.syncIfDue()).resolves.toEqual({ changed: false });
    expect(service.state([counted])).toMatchObject({
      source: 'bundled', syncing: false, lastError: '价格表缓存写入失败',
    });
    expect(await readdir(dirname(cacheFile))).toEqual(['pricing-cache.json']);
  });
});

describe('模型匹配、费用和设置行', () => {
  beforeEach(async () => {
    await service.load();
    harness.request.mockResolvedValue(ok({
      ...fullTable(),
      'lookup-model': bareRates,
      'openai/lookup-model': bareRates,
      'openai/gpt-lookup-20261125-low': bareRates,
      'zai/glm-5.4': bareRates,
      'minimax/MiniMax-M3': bareRates,
      'moonshot/kimi-k3': bareRates,
      'reseller/kimi-k9': bareRates,
      'anthropic/lookup-model-2026-11-25': bareRates,
      'anthropic/claude-test-2026-11-25': bareRates,
      'openai/gpt-5.5': bareRates,
      'gpt-5.6-luna': { input_cost_per_token: 2e-7, output_cost_per_token: 1.2e-6, cache_read_input_token_cost: 2e-8 },
      'deepseek/deepseek-v4-flash': { input_cost_per_token: 3e-7, output_cost_per_token: 1.2e-6, cache_read_input_token_cost: 6e-9, max_input_tokens: 1_000_000 },
      'deepseek/deepseek-r1': bareRates,
      'deepseek/deepseek-chat': bareRates,
      'codex-read-only': { ...bareRates, cache_read_input_token_cost: 1e-7 },
      'codex-tier-without-cache-rates': {
        ...sample['gpt-6.2-sol'],
        cache_read_input_token_cost_above_272k_tokens: null,
        cache_creation_input_token_cost_above_272k_tokens: null,
      },
    }));
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });
  });

  it.each([
    ['antigravity', 'gemini-3.8-flash-n', 'gemini-3.8-flash'],
    ['antigravity', 'gemini-4-neon', 'gemini/gemini-4-neon'],
    ['antigravity', 'gemini-4-hydrogen-tiered-high', null],
    ['codex', 'codex-auto-review', null],
    ['codex', 'gpt-reserve', 'gpt-5.6-luna'],
    ['dsh', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4-flash'],
    ['claude', 'deepseek-v4.1-flash', 'deepseek/deepseek-v4-flash'],
    ['dsh', 'deepseek/deepseek-v4.1-flash-fast', 'deepseek/deepseek-v4-flash'],
    ['codex', 'lookup-model', 'lookup-model'],
    ['codex', 'gpt-lookup-20261125-low-tiered-high', 'openai/gpt-lookup-20261125-low'],
    ['claude', 'lookup-model-2026-11-25-preview', 'lookup-model'],
    ['claude', 'claude-test-2026-11-25-preview', 'anthropic/claude-test-2026-11-25'],
    ['claude', 'claude-opus-5-5', 'claude-opus-5-5'],
    ['claude', 'deepseek-r1', 'deepseek/deepseek-r1'],
    ['claude', 'gpt-5.5', 'openai/gpt-5.5'],
    ['claude', 'gemini-4-neon', 'gemini/gemini-4-neon'],
    ['zed', 'deepseek-r1', 'deepseek/deepseek-r1'],
    ['zed', 'deepseek-chat', 'deepseek-chat'],
    ['codex', 'gpt-5.5', 'openai/gpt-5.5'],
    ['antigravity', 'gemini-4-neon-tiered-high', 'gemini/gemini-4-neon'],
    ['codex', 'lookup-model-2026-11-25-preview-tiered-low', 'lookup-model'],
    ['codex', 'lookup-model-20261125', 'lookup-model'],
    ['claude', 'glm-5.4', 'zai/glm-5.4'],
    ['zed', 'z-ai/glm-5.4', 'zai/glm-5.4'],
    ['dsh', 'minimax/minimax-m3', 'minimax/MiniMax-M3'],
    ['zed', 'openrouter/moonshotai/Kimi-K3', 'moonshot/kimi-k3'],
    ['zed', 'reseller/kimi-k9', null],
  ] as const)('%s 的 %s 匹配到 %s', (_tool, model, matchedKey) => {
    const price = service.resolve(model);
    if (matchedKey === null) expect(price).toBeNull();
    else expect(price).toMatchObject({ matchedKey, source: 'litellm' });
  });

  it('gpt-reserve 在价格表直接收录后优先使用自身条目，手填覆盖也优先于兜底别名', async () => {
    const initial = service.state([{ tool: 'codex', model: 'gpt-reserve', tokens: 100 }]).rows[0]!;
    expect(initial).toMatchObject({ source: 'litellm', matchedKey: 'gpt-5.6-luna' });
    expect(initial.per1M?.input).toBeCloseTo(0.2);
    expect(initial.per1M?.output).toBeCloseTo(1.2);
    expect(initial.per1M?.cacheRead).toBeCloseTo(0.02);

    service.setOverride('gpt-reserve', { input: 1e-7, output: 5e-7, cacheRead: 1e-8, cacheWrite: null, cacheWrite1h: null });
    const overridden = service.state([{ tool: 'codex', model: 'gpt-reserve', tokens: 100 }]).rows[0]!;
    expect(overridden).toMatchObject({ source: 'override', hasCatalogPrice: true });
    expect(overridden.per1M?.input).toBeCloseTo(0.1);
    expect(overridden.per1M?.output).toBeCloseTo(0.5);
    expect(overridden.per1M?.cacheRead).toBeCloseTo(0.01);
    service.setOverride('gpt-reserve', null);

    harness.request.mockResolvedValue(ok({
      ...fullTable(),
      'gpt-5.6-luna': { input_cost_per_token: 2e-7, output_cost_per_token: 1.2e-6, cache_read_input_token_cost: 2e-8 },
      'gpt-reserve': { input_cost_per_token: 1e-7, output_cost_per_token: 5e-7, cache_read_input_token_cost: 1e-8 },
    }));
    await expect(service.syncIfDue(true)).resolves.toEqual({ changed: true });
    expect(service.resolve('gpt-reserve')).toMatchObject({
      matchedKey: 'gpt-reserve',
      source: 'litellm',
    });
  });

  it('计算 Claude 的两种缓存写入和 Codex 的缓存读取', () => {
    expect(service.cost('claude-opus-5-5', counts, BASE)).toBeCloseTo(0.111, 12);
    expect(service.contextLimit('claude-opus-5-5')).toBe(1_000_000);
    expect(service.cost('claude-opus-5-5', counts, LONG)).toBeCloseTo(0.111, 12);
    expect(service.cost('codex-read-only', { ...counts, cacheWrite5m: 0, cacheWrite1h: 0 }, BASE))
      .toBeCloseTo(0.019, 12);
  });

  it('全部 token 使用 GPT 长上下文单价，并在所选档内补缺价', () => {
    const longCounts = { ...counts, uncachedInput: 250_000 };
    expect(service.periods('gpt-6.2-sol')).toEqual([{ until: null, threshold: 272_000, offPeak: false }]);
    expect(service.cost('gpt-6.2-sol', longCounts, BASE)).toBeCloseTo(0.5325, 12);
    expect(service.cost('gpt-6.2-sol', longCounts, LONG)).toBeCloseTo(1.055, 12);
    expect(service.cost('codex-tier-without-cache-rates', longCounts, LONG)).toBeCloseTo(1.242, 12);
    expect(service.cost('test-model-0', counts, BASE)).toBeCloseTo(0.067, 12);
    expect(service.cost('codex-auto-review', counts, BASE)).toBeNull();
  });

  it('手填单价精确覆盖、持久化、删除后恢复价格表', async () => {
    service.setOverride('gpt-6.2-sol', minimalPrice);
    expect(harness.deps.store.listPriceOverrides()).toEqual([
      { model: 'gpt-6.2-sol', rates: minimalPrice, updatedAt: START },
    ]);
    expect(service.resolve('gpt-6.2-sol-low')).toMatchObject({ source: 'litellm' });
    expect(service.resolve('gpt-6.2-sol')).toMatchObject({ source: 'override', matchedKey: null });
    expect(service.cost('gpt-6.2-sol', counts, LONG)).toBeCloseTo(0.188, 12);
    expect(service.periods('gpt-6.2-sol')).toEqual([{ until: null, threshold: null, offPeak: false }]);
    expect(service.contextLimit('gpt-6.2-sol')).toBe(922_000);

    const restarted = new PricingService(harness.deps);
    await restarted.load();
    expect(restarted.cost('gpt-6.2-sol', counts, BASE)).toBeCloseTo(0.188, 12);
    restarted.setOverride('gpt-6.2-sol', null);
    expect(harness.deps.store.listPriceOverrides()).toEqual([]);
    expect(restarted.resolve('gpt-6.2-sol')).toMatchObject({ source: 'litellm' });
  });

  it('Claude Code 和 Zed 的同厂商同名模型合并用量，手填后仍只有一行并重新排序', () => {
    const model = 'deepseek-v4.9-unpriced';
    const used: { tool: Tool; model: string; tokens: number }[] = [
      { tool: 'claude', model, tokens: 20 },
      { tool: 'zed', model, tokens: 30 },
      { tool: 'claude', model: 'claude-opus-5-5', tokens: 100 },
    ];
    const deepseek = { tool: 'deepseek', model, tokens: 50 };
    const claude = { tool: 'claude', model: 'claude-opus-5-5', tokens: 100, source: 'litellm' };
    expect(service.state(used).rows).toMatchObject([
      { ...deepseek, source: 'missing', per1M: null },
      claude,
    ]);

    service.setOverride(model, minimalPrice);
    expect(service.state(used).rows).toMatchObject([
      claude,
      { ...deepseek, source: 'override', per1M: { input: 3, output: 4 }, hasCatalogPrice: false },
    ]);
  });

  it('同一个模型不管从哪个客户端来都合成一行、同一个单价', () => {
    const model = 'gpt-5.5';
    expect(service.state([
      { tool: 'claude', model, tokens: 10 },
      { tool: 'codex', model, tokens: 20 },
      { tool: 'antigravity', model, tokens: 5 },
    ]).rows).toMatchObject([
      { tool: 'codex', model, tokens: 35, matchedKey: 'openai/gpt-5.5' },
    ]);
  });

  it('设置行把缺价排在前面并按用量排序，显示每百万 token 的单价', () => {
    service.setOverride('gemini-4-neon', minimalPrice);
    service.setOverride('manual-only', minimalPrice);
    const state = service.state([
      counted,
      { tool: 'antigravity', model: 'gemini-4-neon', tokens: 200 },
      { tool: 'codex', model: 'codex-auto-review', tokens: 1 },
      { tool: 'claude', model: 'manual-only', tokens: 50 },
    ]);
    expect(state.rows).toMatchObject([
      { model: 'codex-auto-review', source: 'missing', matchedKey: null, per1M: null, longContext: null, hasCatalogPrice: false },
      {
        model: 'gemini-4-neon', tool: 'gemini', source: 'override', matchedKey: null, longContext: null,
        per1M: { input: 3, output: 4, cacheRead: null, cacheWrite: 0, cacheWrite1h: null }, hasCatalogPrice: true,
      },
      {
        model: 'gpt-6.2-sol', source: 'litellm', matchedKey: 'gpt-6.2-sol', hasCatalogPrice: false,
        per1M: { input: 2, output: 10, cacheRead: expect.closeTo(0.1, 12), cacheWrite: 2.5, cacheWrite1h: null },
        longContext: { threshold: 272_000, per1M: { input: 4, output: 15, cacheRead: expect.closeTo(0.2, 12) } },
      },
      { model: 'manual-only', source: 'override', hasCatalogPrice: false },
    ]);
  });
});

describe('DeepSeek 分时段计价', () => {
  beforeEach(async () => {
    harness.request.mockResolvedValue(ok({ ...fullTable(), 'deepseek/deepseek-v4-flash': bareRates, 'deepseek/deepseek-r1': bareRates }));
    await service.syncIfDue();
  });

  it('低谷减半，只看模型：官方名、别名、带提供方的写法都一样', () => {
    for (const model of ['deepseek-v4-flash', 'deepseek/deepseek-v4.1-flash', 'openrouter/deepseek/deepseek-v4.1-flash-1214']) {
      expect(service.periods(model)).toEqual([{ until: null, threshold: null, offPeak: true }]);
      const peak = service.cost(model, counts, BASE)!;
      expect(peak).toBeGreaterThan(0);
      expect(service.cost(model, counts, { ...BASE, offPeak: true })).toBeCloseTo(peak / 2, 12);
    }
    expect(service.state([{ tool: 'dsh', model: 'deepseek/deepseek-v4.1-flash', tokens: 1 }]).rows[0]).toMatchObject({ offPeak: true });
  });

  it('旧模型、其他厂商和手填的单价不分时段', () => {
    for (const model of ['deepseek-r1', 'gpt-6.2-sol', 'no-price']) {
      expect(service.periods(model)[0]!.offPeak).toBe(false);
    }
    service.setOverride('deepseek-v4-flash', minimalPrice);
    expect(service.periods('deepseek-v4-flash')).toEqual([{ until: null, threshold: null, offPeak: false }]);
    expect(service.cost('deepseek-v4-flash', counts, { ...BASE, offPeak: true })).toBe(service.cost('deepseek-v4-flash', counts, BASE));
  });
});

describe('调价以后旧用量仍按旧价', () => {
  const rates = (input: number, rest: object = {}) => ({ input_cost_per_token: input, output_cost_per_token: 2e-6, ...rest });
  const tokens: TokenCounts = { uncachedInput: 1_000_000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };
  const sync = async (models: Record<string, unknown>) => {
    harness.request.mockResolvedValue(ok({ ...fullTable(), ...models }));
    await expect(service.syncIfDue(true)).resolves.toEqual({ changed: true });
  };

  it('同步到新价时记下旧价，到当天 0 点为止；重启后还在，可以改成全部按现价', async () => {
    harness.used.push('gpt-moved', 'gpt-same');
    await sync({ 'gpt-moved': rates(1e-6), 'gpt-same': rates(1e-6), 'gpt-unused': rates(1e-6) });
    expect(harness.changes).toEqual([]); // 内置表换成在线表不算调价

    harness.advance(DAY);
    await sync({ 'gpt-moved': rates(3e-6), 'gpt-same': rates(1e-6), 'gpt-unused': rates(5e-6) });
    const until = new Date(START + DAY).setHours(0, 0, 0, 0);
    expect(harness.changes).toMatchObject([{ model: 'gpt-moved', until }]);
    expect(harness.log).toHaveBeenCalledWith(expect.stringContaining('gpt-moved'));

    const restarted = new PricingService(harness.deps);
    await restarted.load();
    for (const current of [service, restarted]) {
      expect(current.periods('gpt-moved')).toEqual([
        { until, threshold: null, offPeak: false }, { until: null, threshold: null, offPeak: false },
      ]);
      expect(current.cost('gpt-moved', tokens, BASE)).toBeCloseTo(1, 9);
      expect(current.cost('gpt-moved', tokens, { ...BASE, period: 1 })).toBeCloseTo(3, 9);
      expect(current.state([{ tool: 'codex', model: 'gpt-moved', tokens: 1 }]).rows[0]).toMatchObject({
        per1M: { input: expect.closeTo(3, 9) },
        priceChange: { until: new Date(until).toISOString(), per1M: { input: expect.closeTo(1, 9) } },
      });
    }

    // 手填的单价管全部用量
    service.setOverride('gpt-moved', minimalPrice);
    expect(service.periods('gpt-moved')).toHaveLength(1);
    expect(service.cost('gpt-moved', tokens, BASE)).toBeCloseTo(3, 9);
    expect(service.state([{ tool: 'codex', model: 'gpt-moved', tokens: 1 }]).rows[0]).toMatchObject({ priceChange: null });
    service.setOverride('gpt-moved', null);

    service.clearPriceChanges('gpt-moved');
    expect(harness.changes).toEqual([]);
    expect(service.periods('gpt-moved')).toHaveLength(1);
    expect(service.cost('gpt-moved', tokens, BASE)).toBeCloseTo(3, 9);
  });

  it('只是补全缺的单价、别名换成正式收录、下架，都不算调价', async () => {
    harness.used.push('gpt-filled', 'gpt-reserve', 'gpt-gone');
    await sync({ 'gpt-filled': rates(1e-6), 'gpt-5.6-luna': rates(1e-6), 'gpt-gone': rates(1e-6) });
    await sync({ 'gpt-filled': rates(1e-6, { cache_read_input_token_cost: 1e-7 }), 'gpt-5.6-luna': rates(1e-6), 'gpt-reserve': rates(9e-6) });
    expect(harness.changes).toEqual([]);
  });

  it('旧价存不进去时照常换新表', async () => {
    harness.used.push('gpt-moved');
    await sync({ 'gpt-moved': rates(1e-6) });
    harness.deps.store.addPriceChange = () => { throw new Error('disk'); };
    await sync({ 'gpt-moved': rates(3e-6) });
    expect(service.cost('gpt-moved', tokens, BASE)).toBeCloseTo(3, 9);
  });
});
