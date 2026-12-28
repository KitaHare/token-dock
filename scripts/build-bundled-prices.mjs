// 生成程序自带的两份价格表。先把原始数据放到 .cache/：
//   litellm-raw.json    ← https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json
//   models-dev-raw.json ← https://models.dev/api.json
import { readFile, writeFile } from 'node:fs/promises';
import { makePriceFile, validateDownload } from '../src/core/pricing/catalog.ts';
import { findVendor, VENDORS } from '../src/shared/vendors.ts';

const readRaw = async (name) => JSON.parse(await readFile(new URL(`../.cache/${name}`, import.meta.url), 'utf8'));
const write = (name, data) => writeFile(new URL(`../src/core/pricing/${name}`, import.meta.url), JSON.stringify(data, null, 2) + '\n', 'utf8');

const prices = validateDownload(await readRaw('litellm-raw.json'));
if (prices === null) throw new Error('价格表格式不对');

const bundledPrefix = /^(?:claude-|gpt-|o[134]|codex|gemini-|deepseek-|vertex_ai\/)/;
const officialPrefixes = VENDORS.map(({ pricePrefix }) => pricePrefix);
const bundled = makePriceFile(prices.filter(([model]) =>
  bundledPrefix.test(model) || officialPrefixes.some((prefix) => model.startsWith(prefix))), null);
await write('bundled-prices.json', bundled);
console.log(`已生成内置价格表，共 ${Object.keys(bundled.models).length} 条`);

// LiteLLM 没有官方价的，从 models.dev 补。只取厂商自己的平台：别家转卖的价不是官方价。
const OFFICIAL_SOURCES = {
  glm: 'zai', kimi: 'moonshotai', qwen: 'alibaba', minimax: 'minimax', hunyuan: 'tencent-tokenhub',
  doubao: 'volcengine', mimo: 'xiaomi', grok: 'xai', meta: 'meta', mistral: 'mistral',
};
const known = new Set(prices.map(([model]) => model.toLowerCase()));
const perToken = (perMillion) => (typeof perMillion === 'number' ? Number((perMillion / 1e6).toPrecision(12)) : null);
const rates = (cost) => ({
  input: perToken(cost.input), output: perToken(cost.output), cacheRead: perToken(cost.cache_read), cacheWrite: perToken(cost.cache_write), cacheWrite1h: null,
});
const modelsDev = await readRaw('models-dev-raw.json');
const extra = [];
for (const { id: vendor, pricePrefix } of VENDORS) {
  const source = OFFICIAL_SOURCES[vendor];
  if (!source) continue;
  if (!modelsDev[source]) throw new Error(`models.dev 里没有 ${source}`);
  for (const [model, { cost, limit }] of Object.entries(modelsDev[source].models)) {
    if (model.includes('/') || findVendor(model)?.id !== vendor || !(cost?.input > 0) || !(cost.output > 0)) continue;
    if (known.has(model.toLowerCase()) || known.has((pricePrefix + model).toLowerCase())) continue;
    const tier = cost.tiers?.filter((t) => t.tier?.type === 'context').sort((a, b) => a.tier.size - b.tier.size)[0];
    extra.push([pricePrefix + model, {
      ...rates(cost),
      maxInputTokens: limit?.input ?? limit?.context ?? null,
      longContext: tier ? { threshold: tier.tier.size, ...rates(tier) } : null,
    }]);
  }
}
extra.sort(([a], [b]) => (a < b ? -1 : 1));
await write('extra-prices.json', makePriceFile(extra, null));
console.log(`已生成补充价格表，共 ${extra.length} 条`);
