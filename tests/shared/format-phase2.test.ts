import { describe, expect, it } from 'vitest';
import { formatRemaining, formatUsd, formatUsdShort } from '../../src/shared/format';
import { sanitizeSettings } from '../../src/shared/settings';

describe('第二期的写法', () => {
  it('美元：两位小数千分位、不到 1 美分、没有单价（R-010）', () => {
    expect(formatUsd(86.2)).toBe('$86.20');
    expect(formatUsd(1234.567)).toBe('$1,234.57');
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatUsd(null)).toBe('—');
    expect(formatUsdShort(7254.4)).toBe('$7,254');
    expect(formatUsdShort(384.15)).toBe('$384.15');
  });

  it('重置卡还剩多久（R-021）', () => {
    const h = 3_600_000;
    expect(formatRemaining(5 * 24 * h + 18 * h + 59 * 60_000)).toBe('5天18小时');
    expect(formatRemaining(18 * h)).toBe('18小时');
    expect(formatRemaining(40 * 60_000)).toBe('40分钟');
    expect(formatRemaining(20_000)).toBe('不到1分钟');
    expect(formatRemaining(-1)).toBe('已过期');
  });

  it('仪表盘位置：合法才记，小于最小尺寸 920×620 的不认', () => {
    expect(sanitizeSettings({ dashboardBounds: { x: 10, y: 20, width: 1080, height: 720 } }).dashboardBounds).toEqual({ x: 10, y: 20, width: 1080, height: 720 });
    expect(sanitizeSettings({ dashboardBounds: { x: 10, y: 20, width: 900, height: 720 } }).dashboardBounds).toBeNull();
    expect(sanitizeSettings({ dashboardBounds: { x: 'a', y: 20, width: 1080, height: 720 } }).dashboardBounds).toBeNull();
    expect(sanitizeSettings({}).dashboardBounds).toBeNull();
  });
});
