import { mkdir, mkdtempDisposable, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getOverview, usedModels } from '../../../src/core/analytics/dashboard';
import { getDockMetrics } from '../../../src/core/analytics/dock-metrics';
import { NetError, type GuardedHttp } from '../../../src/core/net/guarded-fetch';
import { LITELLM_URL, PricingService, type PricingServiceDeps } from '../../../src/core/pricing';
import * as catalog from '../../../src/core/pricing/catalog';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { PriceOverride, PriceRates, PriceTier, TokenCounts, Tool } from '../../../src/core/types';
import { event } from '../analytics/fixtures';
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

const BASE: PriceTier = { longContext: false, offPeak: false };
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
    },
  };
  return { deps, request, log, service: new PricingService(deps), advance: (ms: number) => { now += ms; } };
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

  it.each([
    ['vertex_ai/gemini-3-pro-preview', 'vertex_ai/gemini-3-pro-preview', 2e-6, 12e-6],
    ['vertex_ai/gemini-3-pro-preview-high', 'vertex_ai/gemini-3-pro-preview', 2e-6, 12e-6],
    ['vertex_ai/claude-3-5-sonnet', 'vertex_ai/claude-3-5-sonnet', 3e-6, 15e-6],
    ['vertex_ai/claude-3-5-sonnet-20241022', 'vertex_ai/claude-3-5-sonnet', 3e-6, 15e-6],
    ['vertex_ai/meta/llama-3.1-405b-instruct-maas', 'vertex_ai/meta/llama-3.1-405b-instruct-maas', 5e-6, 16e-6],
    ['vertex_ai/deepseek-ai/deepseek-v4.1-flash-maas', 'vertex_ai/deepseek-ai/deepseek-v4.1-flash-maas', 3e-7, 1.2e-6],
    ['nano-banana-pro-preview', 'gemini/nano-banana-pro-preview', 2e-6, 12e-6],
    ['genie-4', 'gemini/genie-4', 1.5e-6, 9e-6],
    ['openrouter/anthropic/claude-fable-5.2', 'claude-fable-5-2', 8e-6, 40e-6],
    ['gemini/gemini-exp-1206', 'gemini/gemini-exp-1206', 0, 0],
    ['gemini-exp-1206', 'gemini-exp-1206', 3e-7, 2.5e-6],
    ['codestral-latest', 'mistral/codestral-latest', 3e-7, 9e-7],
  ] as const)('内置表按模型名 %s 配到 %s 的单价', async (model, matchedKey, input, output) => {
    await service.load();
    expect(service.resolve(model)).toMatchObject({ matchedKey, source: 'bundled', price: { base: { input, output } } });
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
      'dashscope/qwen-32k': { tiered_pricing: [part(0, 32_768, 1e-6), part(32_768, 131_072, 2e-6)] },
      'dashscope/qwen-one-part': { tiered_pricing: [part(0, 32_000, 1e-6)] },
      'dashscope/qwen-odd-parts': { tiered_pricing: [part(1_000, 32_000, 1e-6)] },
      'dashscope/qwen-both': { ...bareRates, tiered_pricing: [part(0, 32_000, 9e-6)] },
    }));
    await service.syncIfDue();
    expect(service.resolve('qwen-parts')?.price).toEqual({
      base: { input: 1e-6, output: 4e-6, cacheRead: 1e-7, cacheWrite: null, cacheWrite1h: null }, maxInputTokens: 256_000,
      longContext: { threshold: 32_000, rates: { input: 2e-6, output: 8e-6, cacheRead: 2e-7, cacheWrite: null, cacheWrite1h: null } },
    });
    expect(service.split('qwen-32k').threshold).toBe(32_768);
    expect(service.cost('qwen-32k', counts, LONG)).toBeCloseTo(0.052, 12);
    expect(service.resolve('qwen-one-part')?.price).toMatchObject({ base: { input: 1e-6 }, longContext: null });
    expect(service.resolve('qwen-odd-parts')).toBeNull();
    expect(service.resolve('qwen-both')?.price.base.input).toBe(bareRates.input_cost_per_token);
  });

  it('同一门槛逐项合并原数和千倍写法，分段表第二段的单价优先', async () => {
    const explicit = {
      input_cost_per_token_above_32k_tokens: 7e-6,
      output_cost_per_token_above_32000_tokens: 8e-6,
      cache_read_input_token_cost_above_32k_tokens: 1e-7,
      cache_creation_input_token_cost_above_32000_tokens: 4e-6,
    };
    harness.request.mockResolvedValue(ok({
      ...fullTable(),
      'qwen-explicit': { ...bareRates, ...explicit },
      'qwen-mixed': {
        ...explicit,
        input_cost_per_token_above_32000_tokens: 9e-6,
        tiered_pricing: [
          { ...bareRates, range: [0, 32_000] },
          { range: [32_000, 128_000], input_cost_per_token: 3e-6, output_cost_per_token: null, cache_read_input_token_cost: 0 },
        ],
      },
    }));
    await service.syncIfDue();
    expect(service.resolve('qwen-explicit')?.price.longContext).toEqual({
      threshold: 32_000, rates: { input: 7e-6, output: 8e-6, cacheRead: 1e-7, cacheWrite: 4e-6, cacheWrite1h: null },
    });
    expect(service.resolve('qwen-mixed')?.price.longContext).toEqual({
      threshold: 32_000, rates: { input: 3e-6, output: 8e-6, cacheRead: 0, cacheWrite: 4e-6, cacheWrite1h: null },
    });
  });

  it('普通价保留为基础价，只有合法分段才增加长上下文档', async () => {
    const first = { range: [0, 272_000], input_cost_per_token: 5e-6, output_cost_per_token: 30e-6, cache_read_input_token_cost: 0 };
    const second = { range: [272_000, 1_050_000], input_cost_per_token: 1e-5, output_cost_per_token: 45e-6 };
    const mixed = (range: number[]) => ({ ...bareRates, tiered_pricing: [{ ...first, range }, second] });
    harness.request.mockResolvedValue(ok({
      ...fullTable(),
      'opencode/gpt-5.5': { input_cost_per_token: 5e-6, output_cost_per_token: 30e-6, tiered_pricing: [first, second] },
      'qwen-direct': mixed(first.range),
      'qwen-offset': mixed([1, 272_000]),
      'qwen-fraction': mixed([0, 1.5]),
      'qwen-incomplete': { ...bareRates, tiered_pricing: [first, { input_cost_per_token: 1e-5 }] },
    }));
    await service.syncIfDue();
    const longContext = { threshold: 272_000, rates: { input: 1e-5, output: 45e-6 } };
    expect(service.resolve('opencode/gpt-5.5')?.price).toMatchObject({ base: { input: 5e-6 }, longContext });
    const base = { input: 1e-6, output: 2e-6, cacheRead: null };
    expect(service.resolve('qwen-direct')?.price).toMatchObject({ base, longContext });
    for (const name of ['qwen-offset', 'qwen-fraction', 'qwen-incomplete']) {
      expect(service.resolve(name)?.price).toMatchObject({ base, longContext: null });
    }
  });

  it('补充表：Kimi 的 1 小时缓存写单独计价，models.dev 删掉的旧模型仍有单价', () => {
    expect(service.resolve('kimi-k3.2-flash')?.price.base).toMatchObject({ cacheWrite: 3e-7, cacheWrite1h: 6e-7 });
    expect(service.resolve('kimi-k2.7-code-highspeed')?.price.base).toMatchObject({ input: 19e-7, output: 8e-6 });
  });

  it('LiteLLM 没有的官方价用补充表，收录以后改用 LiteLLM 单价', async () => {
    const extra = { matchedKey: 'models.dev/minimax/MiniMax-M4', source: 'bundled', price: { base: { input: 8e-7, output: 3.1e-6 } } };
    await service.load();
    expect(service.resolve('minimax/minimax-m4')).toMatchObject(extra);

    harness.request.mockResolvedValue(ok(fullTable()));
    await service.syncIfDue();
    expect(service.resolve('minimax/minimax-m4')).toMatchObject(extra);
    const restarted = new PricingService(harness.deps);
    await restarted.load();
    expect(restarted.resolve('minimax/minimax-m4')).toMatchObject(extra);

    harness.request.mockResolvedValue(ok({ ...fullTable(), 'minimax/MiniMax-M4': bareRates }));
    await service.syncIfDue(true);
    expect(service.resolve('minimax/minimax-m4')).toMatchObject({
      matchedKey: 'minimax/MiniMax-M4', source: 'litellm', price: { base: { input: 1e-6, output: 2e-6 } },
    });
  });

  it('带后缀的补充价只让位给 LiteLLM 中未去后缀的同名裸名', async () => {
    const price = { ...minimalPrice, input: 5e-6, maxInputTokens: null, longContext: null };
    const addExtra = catalog.withExtraPrices;
    const spy = vi.spyOn(catalog, 'withExtraPrices').mockImplementationOnce((table) => addExtra(table, [
      ['dashscope/qwen3-max-thinking', price],
      ['anthropic/claude-test-5.2-preview', price],
    ]));
    onTestFinished(() => spy.mockRestore());
    harness.request.mockResolvedValue(ok({
      ...fullTable(), 'dashscope/qwen3-max': bareRates, 'claude-test-5.2': bareRates, 'claude-test-5-2-preview': bareRates,
    }));
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });
    for (const model of ['dashscope/qwen3-max-thinking', 'qwen3-max-thinking', 'openrouter/qwen/qwen3-max-thinking']) {
      expect(service.resolve(model)).toMatchObject({
        matchedKey: 'models.dev/dashscope/qwen3-max-thinking', source: 'bundled', price: { base: { input: 5e-6 } },
      });
    }
    expect(service.resolve('anthropic/claude-test-5.2-preview')?.matchedKey).toBe('claude-test-5-2-preview');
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

  it('自带输入输出单价的条目不继承目标的阶梯、缓存价和上限，目标悬空时也保留', async () => {
    harness.request.mockResolvedValue(ok({
      ...fullTable(),
      'gpt-reserve': { ...bareRates, alias_of: 'gpt-6.2-sol' },
      'alias-reserve': { alias_of: 'gpt-reserve' },
      'direct-orphan': { ...bareRates, alias_of: 'absent' },
    }));
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });
    for (const model of ['gpt-reserve', 'alias-reserve', 'direct-orphan']) {
      expect(service.resolve(model)).toMatchObject({
        matchedKey: model,
        price: { base: { input: 1e-6, output: 2e-6, cacheRead: null, cacheWrite: null }, longContext: null, maxInputTokens: null },
      });
    }
  });

  const failures: [string, () => ReturnType<typeof ok> | Error, string][] = [
    ['网络错误', () => new NetError('network', '不应记录的错误细节'), '网络不通'],
    ['传输层报告 HTTP 错误', () => new NetError('http-error', '不应记录的 HTTP 细节'), 'GitHub 返回了错误'],
    ['非 2xx 响应', () => ({ status: 503, text: '不应记录的响应内容' }), 'GitHub 返回了错误'],
    ['不是合法 JSON', () => ({ status: 200, text: '{' }), '价格表格式不对'],
    ['顶层不是对象', () => ok([]), '价格表格式不对'],
    ['条目少于 1000', () => ok(sample), '价格表格式不对'],
    ['用别名凑够 1000 条', () => {
      const raw = fullTable();
      for (let i = 0; i < 100; i++) raw[`test-model-${i}`] = { alias_of: 'gpt-6.2-sol' };
      return ok(raw);
    }, '价格表格式不对'],
    ['用别名凑够第 9 个锚点', () => {
      const raw = fullTable();
      delete raw['claude-fable-5-2'];
      delete raw['gpt-5.6-sol'];
      raw['gpt-6.1-sol'] = { alias_of: 'gpt-6.2-sol' };
      return ok(raw);
    }, '价格表格式不对'],
    ['有悬空别名的锚点自身报价不合法', () => ok({
      ...fullTable(), 'gpt-6.2-sol': { ...bareRates, input_cost_per_token: 2, alias_of: 'absent' },
    }), '价格表格式不对'],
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
      'gemini/genie-4': bareRates,
      'openai/gpt-lookup-20261125-low': bareRates,
      'zai/glm-5.4': bareRates,
      'minimax/MiniMax-M3': bareRates,
      'moonshot/kimi-k3': bareRates,
      'reseller/kimi-k9': bareRates,
      'reseller/kimi-k3': bareRates,
      'reseller/gpt-reserve': bareRates,
      'reseller/claude-test-5.2-preview': bareRates,
      'anthropic/claude-test-5-2': bareRates,
      'claude-other-5.2': bareRates,
      'claude-other-5-2': bareRates,
      'gpt-test-5-2': bareRates,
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
    ['zed', 'openai/google/genie-4', 'gemini/genie-4'],
    ['zed', 'deepseek/google/genie-4', 'gemini/genie-4'],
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
    ['zed', 'RESELLER/Kimi-K9', 'reseller/kimi-k9'],
    ['zed', 'reseller/kimi-k8', null],
    ['zed', 'reseller/kimi-k3', 'moonshot/kimi-k3'],
    ['zed', 'reseller/gpt-reserve', 'gpt-5.6-luna'],
    ['zed', 'reseller/gpt-reserve-high', 'gpt-5.6-luna'],
    ['zed', 'reseller/claude-test-5.2-preview', 'anthropic/claude-test-5-2'],
    ['zed', 'reseller/claude-other-5.2-preview', 'claude-other-5.2'],
    ['zed', 'gpt-test-5.2', null],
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
    expect(service.resolve('gpt-reserve-high')?.matchedKey).toBe('gpt-reserve');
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
    expect(service.split('gpt-6.2-sol')).toEqual({ threshold: 272_000, offPeak: false });
    expect(service.cost('gpt-6.2-sol', longCounts, BASE)).toBeCloseTo(0.5325, 12);
    expect(service.cost('gpt-6.2-sol', longCounts, LONG)).toBeCloseTo(1.055, 12);
    expect(service.cost('codex-tier-without-cache-rates', longCounts, LONG)).toBeCloseTo(1.242, 12);
    expect(service.cost('test-model-0', counts, BASE)).toBeCloseTo(0.067, 12);
    expect(service.split('codex-auto-review')).toEqual({ threshold: null, offPeak: false });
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
    expect(service.split('gpt-6.2-sol')).toEqual({ threshold: null, offPeak: false });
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
  it('配到 deepseek/ 官方条目时，原名和别名都享受低谷半价', async () => {
    harness.request.mockResolvedValue(ok({
      ...fullTable(), 'deepseek/deepseek-v4-flash': bareRates,
    }));
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });
    for (const model of ['deepseek-v4-flash', 'deepseek/deepseek-v4.1-flash', 'openrouter/deepseek/deepseek-v4.1-flash-1214']) {
      expect(service.split(model)).toEqual({ threshold: null, offPeak: true });
      const peak = service.cost(model, counts, BASE)!;
      expect(peak).toBeGreaterThan(0);
      expect(service.cost(model, counts, { ...BASE, offPeak: true })).toBeCloseTo(peak / 2, 12);
    }
    expect(service.state([{ tool: 'dsh', model: 'deepseek/deepseek-v4.1-flash', tokens: 1 }]).rows[0]).toMatchObject({ offPeak: true });
  });

  it.each([
    'dashscope/deepseek-v4.1-flash', 'tencent/deepseek-v4.1-flash-1017',
    'dashscope/deepseek-v4.1-flash-high', 'dashscope/deepseek-v4.1-flash-thinking',
    'tencent/deepseek-v4.1-flash-1017-high', 'deepseek-v4.1-flash-high',
  ])(
    '内置表中 %s 优先按别名配到官方 Flash，低谷减半', (model) => {
      expect(service.state([{ tool: 'dsh', model, tokens: 1 }]).rows[0]).toMatchObject({
        matchedKey: 'deepseek-v4-flash', per1M: { input: 0.3, output: 1.2 }, offPeak: true,
      });
      expect(service.split(model).offPeak).toBe(true);
      const peak = service.cost(model, counts, BASE)!;
      expect(peak).toBeGreaterThan(0);
      expect(service.cost(model, counts, { ...BASE, offPeak: true })).toBeCloseTo(peak / 2, 12);
    },
  );

  it('只有第三方托管价时使用完整条目，高峰和低谷费用相同', () => {
    const model = 'tencent/deepseek-v4-pro-202606';
    expect(service.state([{ tool: 'dsh', model, tokens: 1 }]).rows[0]).toMatchObject({
      matchedKey: model, per1M: { input: 1.32, output: expect.closeTo(3.96, 12) }, offPeak: false,
    });
    expect(service.split(model).offPeak).toBe(false);
    const peak = service.cost(model, counts, BASE)!;
    expect(peak).toBeGreaterThan(0);
    expect(service.cost(model, counts, { ...BASE, offPeak: true })).toBe(peak);
  });

  it.each([
    ['deepseek-proxy/deepseek-v4-pro-202606', false],
    ['deepseek/deepseek-prover-v2', false],
    ['deepseek-flashlight', false],
    ['deepseek-flash', true],
    ['deepseek/deepseek-flash-latest', true],
    ['deepseek-pro.1', true],
    ['deepseek-v4-pro', true],
    ['DeepSeek/DeepSeek-V4-Flash', true],
    ['DeepSeek-Pro', true],
  ] as const)('%s 的低谷半价标记为 %s', async (model, offPeak) => {
    harness.request.mockResolvedValue(ok({ ...fullTable(), [model]: { ...bareRates, input_cost_per_token: 1.32e-6 } }));
    await expect(service.syncIfDue()).resolves.toEqual({ changed: true });
    expect(service.resolve(model)?.matchedKey).toBe(model);
    expect(service.split(model).offPeak).toBe(offPeak);
    const input = { uncachedInput: 1_000_000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };
    expect(service.cost(model, input, BASE)).toBeCloseTo(1.32, 12);
    expect(service.cost(model, input, { ...BASE, offPeak: true })).toBeCloseTo(offPeak ? 0.66 : 1.32, 12);
  });

  it('旧模型、其他厂商和手填的单价不分时段', () => {
    for (const model of ['deepseek-r1', 'gpt-6.2-sol', 'no-price']) {
      expect(service.split(model).offPeak).toBe(false);
    }
    service.setOverride('deepseek-v4-flash', minimalPrice);
    expect(service.split('deepseek-v4-flash')).toEqual({ threshold: null, offPeak: false });
    expect(service.cost('deepseek-v4-flash', counts, { ...BASE, offPeak: true })).toBe(service.cost('deepseek-v4-flash', counts, BASE));
  });
});

describe('历史用量按现价重算', () => {
  const model = counted.model;
  const dbFile = () => join(dirname(cacheFile), 'usage.db');

  async function withStore(run: (store: UsageStore, pricing: PricingService) => void | Promise<void>) {
    const store = UsageStore.open(dbFile());
    try {
      const pricing = new PricingService({ ...harness.deps, store });
      await pricing.load();
      await run(store, pricing);
    } finally {
      store.close();
    }
  }

  it('DSH 没写模型名的用量归入未知模型，不列入价格页，也不按旧手填单价收费', async () => {
    await withStore(async (store, pricing) => {
      store.upsertEvents([event('dsh', START - DAY, 'dsh-unknown', 70, { tool: 'dsh' })]);
      pricing.setOverride('dsh-unknown', minimalPrice);
      const overview = getOverview({ store, pricing, now: harness.deps.now, gemini: { included: true, reason: null } });
      expect(overview.totalTokens).toBe(70);
      expect(overview.totalCost).toEqual({ usd: null, unpricedModels: [], unknownTokens: 70 });
      expect(overview.byModel).toMatchObject([{ id: 'unknown', tokens: 70, costUsd: null }]);
      expect(pricing.state(usedModels(store)).rows).toEqual([]);
    });
  });

  it('32k 输入价与第二段门槛相同，32,001 个输入 token 整次按第二段收费', async () => {
    await withStore(async (store, pricing) => {
      harness.request.mockResolvedValue(ok({
        ...fullTable(),
        'qwen-parts': {
          input_cost_per_token_above_32k_tokens: 3e-6,
          tiered_pricing: [
            { ...bareRates, range: [0, 32_000] },
            { range: [32_000, 128_000], input_cost_per_token: 3e-6, output_cost_per_token: 6e-6 },
          ],
        },
      }));
      await pricing.syncIfDue();
      store.upsertEvents([event('long', START - DAY, 'qwen-parts', 32_001)]);
      const overview = getOverview({ store, pricing, now: harness.deps.now, gemini: { included: true, reason: null } });
      expect(overview.totalCost.usd).toBeCloseTo(0.096003, 12);
    });
  });

  it('普通价和三种阶梯并存，32,001 个输入 token 按第二段收费', async () => {
    await withStore(async (store, pricing) => {
      harness.request.mockResolvedValue(ok({
        ...fullTable(),
        'qwen-direct': {
          ...bareRates,
          input_cost_per_token_above_32k_tokens: 3e-6,
          output_cost_per_token_above_32k_tokens: 6e-6,
          input_cost_per_token_above_32000_tokens: 7e-6,
          tiered_pricing: [
            { range: [0, 32_000], input_cost_per_token: 9e-6, output_cost_per_token: 18e-6 },
            { range: [32_000, 128_000], input_cost_per_token: 3e-6, output_cost_per_token: 6e-6 },
          ],
        },
      }));
      await pricing.syncIfDue();
      expect(pricing.resolve('qwen-direct')?.price.base).toMatchObject({ input: 1e-6, output: 2e-6 });
      store.upsertEvents([event('direct-long', START - DAY, 'qwen-direct', 32_001)]);
      const overview = getOverview({ store, pricing, now: harness.deps.now, gemini: { included: true, reason: null } });
      expect(overview.totalCost.usd).toBeCloseTo(0.096003, 12);
    });
  });

  it('下载新表后，仪表盘和小条本月合计都按最新单价、门槛重算，重启后费用相同', async () => {
    const todayStart = new Date(START).setHours(0, 0, 0, 0);
    const time = { now: START, todayStart, monthStart: new Date(todayStart).setDate(1) };
    const checkCost = (store: UsageStore, pricing: PricingService, usd: number) => {
      const overview = getOverview({ store, pricing, now: harness.deps.now, gemini: { included: true, reason: null } });
      expect(overview.totalTokens).toBe(60_000);
      expect(overview.totalCost.usd).toBeCloseTo(usd, 12);
      expect(getDockMetrics(store, time, { pricing, geminiIncluded: true }).monthCostByTool.codex).toBeCloseTo(usd, 12);
    };

    await withStore(async (store, pricing) => {
      store.upsertEvents([
        event('short', START - 3 * DAY, model, 20_000, { tool: 'codex' }),
        event('long', START - 2 * DAY, model, 40_000, { tool: 'codex' }),
      ]);
      const sync = async (input: number, long: number, thresholdK: number) => {
        harness.request.mockResolvedValueOnce(ok({
          ...fullTable(),
          [model]: {
            ...bareRates, input_cost_per_token: input,
            [`input_cost_per_token_above_${thresholdK}k_tokens`]: long,
            [`output_cost_per_token_above_${thresholdK}k_tokens`]: 5e-6,
          },
        }));
        await expect(pricing.syncIfDue(true)).resolves.toEqual({ changed: true });
      };
      await sync(1e-6, 2e-6, 32);
      checkCost(store, pricing, 0.10);
      await sync(3e-6, 4e-6, 32);
      checkCost(store, pricing, 0.22);
      await sync(3e-6, 4e-6, 64);
      checkCost(store, pricing, 0.18);
    });
    await withStore((store, pricing) => checkCost(store, pricing, 0.18));
    expect(harness.request).toHaveBeenCalledTimes(3);
  });

  it('LiteLLM 只收录裸名后，带官方前缀的历史用量改用新价，重启后仍生效', async () => {
    const name = 'minimax/MiniMax-M4';
    const cost = (store: UsageStore, pricing: PricingService) =>
      getOverview({ store, pricing, now: harness.deps.now, gemini: { included: true, reason: null } }).totalCost.usd;
    await withStore(async (store, pricing) => {
      store.upsertEvents([event('minimax', START - DAY, name, 100_000)]);
      expect(cost(store, pricing)).toBeCloseTo(0.08, 12);
      harness.request.mockResolvedValueOnce(ok({ ...fullTable(), 'MiniMax-M4': { ...bareRates, input_cost_per_token: 2e-6 } }));
      await expect(pricing.syncIfDue()).resolves.toEqual({ changed: true });
      expect(pricing.resolve(name)).toMatchObject({ matchedKey: 'MiniMax-M4', source: 'litellm' });
      expect(cost(store, pricing)).toBeCloseTo(0.20, 12);
    });
    await withStore((store, pricing) => {
      expect(cost(store, pricing)).toBeCloseTo(0.20, 12);
    });
  });

  it('已有旧价记录的库能照常打开，按当前价格缓存计费，原表和记录保持不变', async () => {
    await withStore((store) => {
      store.upsertEvents([event('before', START - DAY, model, 1_000_000, { tool: 'codex' })]);
    });
    const db = new DatabaseSync(dbFile());
    try {
      db.exec(`CREATE TABLE price_changes (
        model TEXT NOT NULL, until INTEGER NOT NULL, price TEXT NOT NULL, PRIMARY KEY (model, until)
      ) STRICT, WITHOUT ROWID`);
      const price = JSON.stringify({ base: { ...minimalPrice, input: 1e-6 }, longContext: null, maxInputTokens: null });
      db.prepare('INSERT INTO price_changes (model, until, price) VALUES (?, ?, ?)').run(model, START, price);
      await writeFile(cacheFile, JSON.stringify(originalCache));
      await withStore((store, pricing) => {
        const overview = getOverview({ store, pricing, now: harness.deps.now, gemini: { included: true, reason: null } });
        expect(overview.totalTokens).toBe(1_000_000);
        expect(overview.totalCost.usd).toBeCloseTo(3, 12);
      });
      expect(db.prepare('SELECT model, until, price FROM price_changes').all()).toEqual([{ model, until: START, price }]);
    } finally {
      db.close();
    }
  });
});
