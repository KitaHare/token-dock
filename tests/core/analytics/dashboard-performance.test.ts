import { expect, it } from 'vitest';
import { getOverview, getShare, getTrends, type DashboardDeps } from '../../../src/core/analytics/dashboard';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { Tool } from '../../../src/core/types';
import { billableTokens, event, fakePricing, withThreshold } from './fixtures';

// GitHub 的公用机器慢（实测概览 357 毫秒），那里只拦数量级的变慢；本机照旧 300 毫秒
const LIMIT_MS = process.env['GITHUB_ACTIONS'] === 'true' ? 1_000 : 300;

it('30 万条用量的概览、全部柱状、30 天折线、全部和 1 天百分比各在限时内', () => {
  const store = UsageStore.open(':memory:');
  try {
    const from = +new Date(2025, 10, 26);
    const now = +new Date(2026, 10, 25, 23, 59, 59);
    const tools: Tool[] = ['claude', 'codex', 'antigravity'];
    const count = 300_000;
    const batchSize = 10_000;
    store.transaction(() => {
      for (let start = 0; start < count; start += batchSize) {
        store.upsertEvents(Array.from({ length: batchSize }, (_, offset) => {
          const index = start + offset;
          const model = (index * 7) % 11;
          const ts = from + Math.floor((now - from) * index / count);
          const key = ((index * 971_923) % 300_017).toString(16);
          return event(key, ts, `model-${model}`, index % 1009, {
            tool: tools[model % tools.length]!, sessionId: `root-${index % 503}`,
            cacheWrite5m: 1, cacheWrite1h: 3, cacheRead: 5, output: 10, reasoning: 4,
          });
        }));
      }
    });
    const options: DashboardDeps = {
      store, now: () => now, gemini: { included: true, reason: null },
      pricing: fakePricing({
        periods: (model) => withThreshold(model === 'model-1' ? 900 : null),
        cost: (_model, counts, tier) => billableTokens(counts) * (tier.longContext ? 0.000004 : 0.000002),
      }),
    };

    // 每项跑 3 次取最快的一次：整套测试并行跑时机器忙，单次计时会偶尔超出几毫秒（门槛不放宽）
    const best = <T>(run: () => T): [T, number] => {
      let result!: T;
      let ms = Infinity;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        result = run();
        ms = Math.min(ms, performance.now() - start);
      }
      return [result, ms];
    };
    const [overview, overviewMs] = best(() => getOverview(options));
    const [trends, barsMs] = best(() => getTrends(options, { chart: 'bars', groupBy: 'model', range: 'all' }));
    const [recent, lineMs] = best(() => getTrends(options, { chart: 'line', groupBy: 'tool', range: '30d' }));
    const [all, allMs] = best(() => getShare(options, 'all'));
    const [today, todayMs] = best(() => getShare(options, '1d'));

    console.info(`30 万条用量：概览 ${overviewMs.toFixed(1)} ms，全部柱状 ${barsMs.toFixed(1)} ms，30 天折线 ${lineMs.toFixed(1)} ms`);
    console.info(`百分比：全部 ${allMs.toFixed(1)} ms，1 天 ${todayMs.toFixed(1)} ms`);
    expect(overview.messages).toBe(count);
    expect(overview.activeDays).toBe(365);
    expect(overview.byModel).toHaveLength(11);
    expect(trends.bars.reduce((total, bar) => total + bar.totalTokens, 0)).toBe(overview.totalTokens);
    expect(recent.granularity).toBe('day');
    expect(recent.bars).toHaveLength(30);
    expect(all.totalTokens).toBe(overview.totalTokens);
    expect(today.totalTokens).toBe(recent.bars.at(-1)!.totalTokens);
    expect(overviewMs).toBeLessThan(LIMIT_MS);
    expect(barsMs).toBeLessThan(LIMIT_MS);
    expect(lineMs).toBeLessThan(LIMIT_MS);
    expect(allMs).toBeLessThan(LIMIT_MS);
    expect(todayMs).toBeLessThan(LIMIT_MS);
  } finally {
    store.close();
  }
}, 40_000);
