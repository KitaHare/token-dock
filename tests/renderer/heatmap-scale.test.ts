import { describe, expect, it } from 'vitest';
import { heatmapScale } from '../../src/renderer/src/dashboard/shared';

describe('heatmapScale', () => {
  it('空列表或全 0 时全部返回 0', () => {
    expect(heatmapScale([])(100)).toBe(0);
    const scale = heatmapScale([0, 0, -5, Number.NaN]);
    expect(scale(0)).toBe(0);
    expect(scale(50)).toBe(0);
  });

  it('按 Tukey 去极值上限等分 4 档，单个极端离群天不会把其余天数全压成最暗', () => {
    const scale = heatmapScale([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 1000]);
    // Q25=30, Q75=80, IQR=50, fence=155 => cap=100, cuts=[25, 50, 75]
    expect(scale(0)).toBe(0);
    expect(scale(10)).toBe(1);
    expect(scale(25)).toBe(1);
    expect(scale(30)).toBe(2);
    expect(scale(50)).toBe(2);
    expect(scale(60)).toBe(3);
    expect(scale(75)).toBe(3);
    expect(scale(80)).toBe(4);
    expect(scale(100)).toBe(4);
    expect(scale(1000)).toBe(4);
  });

  it('在大量轻度日夹杂重度日的右偏分布下，能区分中高用量与峰值日', () => {
    // 模拟 60% 轻度日 (10–80) + 30% 中度日 (150–250) + 10% 峰值日 (400–550)
    const vals = [
      ...Array.from({ length: 12 }, (_, i) => 10 + i * 6),
      150, 180, 200, 220, 240, 250,
      400, 500,
    ];
    const scale = heatmapScale(vals);
    expect(scale(20)).toBe(1);
    expect(scale(200)).toBe(2);
    expect(scale(500)).toBe(4);
    expect(scale(200)).toBeLessThan(scale(500));
  });

  it('活跃天不足 4 天或四分位距为 0 时退回最大值做上限', () => {
    const one = heatmapScale([100]);
    expect(one(0)).toBe(0);
    expect(one(100)).toBe(4);

    const few = heatmapScale([10, 40]);
    expect(few(10)).toBe(1);
    expect(few(20)).toBe(2);
    expect(few(30)).toBe(3);
    expect(few(40)).toBe(4);

    // 多数天都是 10（IQR = 0），不能把 10 顶成满档
    const flatWithSpike = heatmapScale([10, 10, 10, 10, 10, 100]);
    expect(flatWithSpike(10)).toBe(1);
    expect(flatWithSpike(100)).toBe(4);
  });
});
