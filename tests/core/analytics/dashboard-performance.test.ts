import { expect, it } from 'vitest';
import { getOverview, getTrends, type DashboardDeps } from '../../../src/core/analytics/dashboard';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { Tool } from '../../../src/core/types';
import { billableTokens, event, fakePricing } from './fixtures';

it('30 万条用量的概览、全部柱状和 30 天 K 线各在 300 毫秒内', () => {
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
        threshold: (_tool, model) => model === 'model-1' ? 900 : null,
        cost: (_tool, _model, counts, long) => billableTokens(counts) * (long ? 0.000004 : 0.000002),
      }),
    };

    let start = performance.now();
    const overview = getOverview(options);
    const overviewMs = performance.now() - start;
    start = performance.now();
    const trends = getTrends(options, { chart: 'bars', groupBy: 'model', range: 'all', include: null });
    const barsMs = performance.now() - start;
    start = performance.now();
    const recent = getTrends(options, { chart: 'kline', groupBy: 'tool', range: '30d', include: null });
    const klineMs = performance.now() - start;

    console.info(`30 万条用量：概览 ${overviewMs.toFixed(1)} ms，全部柱状 ${barsMs.toFixed(1)} ms，30 天 K 线 ${klineMs.toFixed(1)} ms`);
    expect(overview.messages).toBe(count);
    expect(overview.activeDays).toBe(365);
    expect(overview.byModel).toHaveLength(11);
    expect(trends.bars?.reduce((total, bar) => total + bar.totalTokens, 0)).toBe(overview.totalTokens);
    expect(recent.kline).toHaveLength(30);
    expect(overviewMs).toBeLessThan(300);
    expect(barsMs).toBeLessThan(300);
    expect(klineMs).toBeLessThan(300);
  } finally {
    store.close();
  }
}, 20_000);
