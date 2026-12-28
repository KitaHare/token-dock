import { readFile, writeFile } from 'node:fs/promises';
import { makePriceFile, validateDownload } from '../src/core/pricing/catalog.ts';
import { VENDORS } from '../src/shared/vendors.ts';

const rawPath = new URL('../.cache/litellm-raw.json', import.meta.url);
const bundledPath = new URL('../src/core/pricing/bundled-prices.json', import.meta.url);
const prices = validateDownload(JSON.parse(await readFile(rawPath, 'utf8')));
if (prices === null) throw new Error('价格表格式不对');

const bundledPrefix = /^(?:claude-|gpt-|o[134]|codex|gemini-|deepseek-|vertex_ai\/)/;
const officialPrefixes = VENDORS.map(({ pricePrefix }) => pricePrefix);
const bundled = makePriceFile(prices.filter(([model]) =>
  bundledPrefix.test(model) || officialPrefixes.some((prefix) => model.startsWith(prefix))), null);
await writeFile(bundledPath, JSON.stringify(bundled, null, 2) + '\n', 'utf8');
console.log(`已生成内置价格表，共 ${Object.keys(bundled.models).length} 条`);
