// 设置「模型价格」页：来源文字、编辑框里有哪些格子和预填的数。
import { expect, it, vi } from 'vitest';
import type { ModelPriceRow } from '../../src/shared/contracts';

vi.stubGlobal('window', { tokendock: new Proxy({}, { get: () => () => () => undefined }) });
const { draftText, fieldsOf, invalidText, sourceText, thresholdText } = await import('../../src/renderer/src/PricingPage');

const row = (over: Partial<ModelPriceRow>): ModelPriceRow => ({
  tool: 'qwen', model: 'qwen4-35b-a3b', tokens: 1, source: 'bundled', matchedKey: null, longContext: null, hasCatalogPrice: false, offPeak: false,
  per1M: { input: 1, output: 2, cacheRead: null, cacheWrite: null, cacheWrite1h: null }, ...over,
});

it('来源不露出补充表的内部前缀 models.dev/，去掉以后和模型同名就不再写「匹配」', () => {
  expect(sourceText(row({ matchedKey: 'models.dev/dashscope/qwen4-35b-a3b' }))).toBe('内置价格表（匹配 dashscope/qwen4-35b-a3b）');
  expect(sourceText(row({ model: 'zai/glm-4.6v', matchedKey: 'models.dev/zai/glm-4.6v' }))).toBe('内置价格表');
  expect(sourceText(row({ source: 'litellm', matchedKey: 'gemini/gemini-4-neon' }))).toBe('LiteLLM（匹配 gemini/gemini-4-neon）');
});

it('编辑框预填的单价没有浮点误差，空的单价预填成空', () => {
  expect(1e-7 * 1_000_000).not.toBe(0.1);
  expect(draftText(1e-7 * 1_000_000)).toBe('0.1');
  expect(draftText(0)).toBe('0');
  expect(draftText(12.345)).toBe('12.345');
  expect(draftText(9999.9999999999)).toBe('9999.9999999999');
  expect(draftText(9999.999999999998)).toBe('9999.999999999998');
  expect(draftText(null)).toBe('');
});

it('长上下文门槛不是整千的写原数', () => {
  expect([200_000, 272_000, 128_000, 32_768].map(thresholdText)).toEqual(['20 万', '27.2 万', '12.8 万', '32,768']);
});

it('每一格填错都有对应的提示，1 小时缓存写也有', () => {
  const texts = fieldsOf(row({ tool: 'claude' })).map((f) => invalidText(f.key));
  expect(texts).toHaveLength(5);
  expect(texts[4]).toBe('请输入 0 以上、小于 10000 的有效1 小时缓存写单价');
});

it('Claude 的模型、或价格表带了 1 小时缓存写价的模型，编辑框里有这一格', () => {
  const keys = (r: ModelPriceRow) => fieldsOf(r).map((f) => f.key);
  expect(keys(row({}))).not.toContain('cacheWrite1h');
  // 自定义时留空过，也还能再填回来
  expect(keys(row({ tool: 'claude', source: 'override' }))).toContain('cacheWrite1h');
  expect(keys(row({ per1M: { input: 1, output: 2, cacheRead: null, cacheWrite: null, cacheWrite1h: 3 } }))).toContain('cacheWrite1h');
});
