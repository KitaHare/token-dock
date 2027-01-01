import { describe, expect, it } from 'vitest';
import { DEFAULT_DASHBOARD_PREFS, DEFAULT_SETTINGS } from '../../src/shared/contracts';
import { clampRangeToToday, countRangeDays, formatLocalDate, isValidDateString, presetCustomRange, sanitizeCustomRange } from '../../src/shared/date-range';
import { shiftDateString } from '../../src/renderer/src/dashboard/shared';
import { formatPercent } from '../../src/shared/format';
import { clampTransparency, tintFor } from '../../src/shared/glass';
import { applySettingsPatch, sanitizeSettings } from '../../src/shared/settings';
import { agoText, resetText, updatedText } from '../../src/shared/time-text';

describe('玻璃透明度换算（R-013）', () => {
  it('磨砂：叠色 = (100 − 透明度) ÷ 100', () => {
    expect(tintFor(80, false)).toBe(0.2);
    expect(tintFor(40, false)).toBe(0.6);
    expect(tintFor(100, false)).toBe(0);
  });
  it('退路：映射到 0.92–0.65，每档都比磨砂深', () => {
    expect(tintFor(40, true)).toBe(0.92);
    expect(tintFor(80, true)).toBe(0.74);
    expect(tintFor(100, true)).toBe(0.65);
    for (let t = 40; t <= 100; t += 5) expect(tintFor(t, true)).toBeGreaterThan(tintFor(t, false));
  });
  it('夹到 40–100、取整到 5；坏值用默认 80', () => {
    expect(clampTransparency(12)).toBe(40);
    expect(clampTransparency(140)).toBe(100);
    expect(clampTransparency(83)).toBe(85);
    expect(clampTransparency(82)).toBe(80);
    expect(clampTransparency(Number.NaN)).toBe(80);
    expect(clampTransparency('90')).toBe(80);
  });
});

describe('百分号（R-014）', () => {
  it('四舍五入成整数加 %，空值给 —', () => {
    expect(formatPercent(61.4)).toBe('61%');
    expect(formatPercent(99.5)).toBe('100%');
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(null)).toBe('—');
    expect(formatPercent(undefined)).toBe('—');
    expect(formatPercent(Number.NaN)).toBe('—');
  });
});

describe('时间说法', () => {
  // 2026-11-25 是周三；本机时区
  const now = new Date(2026, 10, 25, 10, 0).getTime();
  it('多久以前', () => {
    expect(agoText(now - 20_000, now)).toBe('刚刚');
    expect(updatedText(now - 5 * 60_000, now)).toBe('5 分钟前更新');
    expect(agoText(now - 3 * 3600_000, now)).toBe('3 小时前');
    expect(agoText(now - 9 * 86400_000, now)).toBe('9 天前');
    // 第 06 轮审查第 2 轮第 2 条：时间转不成数时
    expect(agoText(Number.NaN, now)).toBe('时间未知');
    expect(agoText(Date.parse('not a date'), now)).toBe('时间未知');
    expect(updatedText(Number.NaN, now)).toBe('更新时间未知');
  });
  it('24 小时内说还有多久', () => {
    expect(resetText(now + (2 * 60 + 14) * 60_000, now)).toBe('2 小时 14 分钟后重置');
    expect(resetText(now + 38 * 60_000, now)).toBe('38 分钟后重置');
    expect(resetText(now + 3 * 3600_000, now)).toBe('3 小时后重置');
    expect(resetText(now + 30_000, now)).toBe('不到 1 分钟后重置');
    expect(resetText(now - 1, now)).toBe('已过重置时间');
  });
  it('更远的说星期几、下周几', () => {
    expect(resetText(new Date(2026, 10, 28, 1, 0).getTime(), now)).toBe('周六 01:00 重置');
    expect(resetText(new Date(2026, 10, 30, 5, 12).getTime(), now)).toBe('下周一 05:12 重置');
    expect(resetText(new Date(2026, 11, 12, 5, 12).getTime(), now)).toBe('12月12日 05:12 重置');
  });
});

describe('设置校验', () => {
  it('旧设置及非法值默认自动检查并提醒，跳过只接受三段版本号', () => {
    const defaults = { autoCheckUpdates: true, notifyOnUpdate: true, skippedUpdateVersion: null };
    expect(sanitizeSettings({ orientation: 'top' })).toMatchObject(defaults);
    for (const skippedUpdateVersion of [false, ['1.2.3'], '1.0', '01.2.3', '1.2.3-beta', '1.2.3+dev']) {
      expect(sanitizeSettings({ autoCheckUpdates: 0, notifyOnUpdate: 'false', skippedUpdateVersion })).toMatchObject(defaults);
    }
    expect(sanitizeSettings({ autoCheckUpdates: false, notifyOnUpdate: false, skippedUpdateVersion: 'v1.2.3' }))
      .toMatchObject({ autoCheckUpdates: false, notifyOnUpdate: false, skippedUpdateVersion: '1.2.3' });
  });

  it('坏文件、空文件用默认设置', () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings('x')).toEqual(DEFAULT_SETTINGS);
  });
  it('旧设置沿用原朝向，显式停靠边和自由悬浮状态保留', () => {
    expect(sanitizeSettings(null)).toStrictEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({ orientation: 'top' }).dockEdge).toBe('top');
    expect(sanitizeSettings({ orientation: 'right', dockEdge: 'invalid' }).dockEdge).toBe('right');
    expect(sanitizeSettings({ orientation: 'invalid', dockEdge: false }).dockEdge).toBe(DEFAULT_SETTINGS.dockEdge);
    for (const edge of ['left', 'right', 'top', 'bottom', null]) {
      expect(sanitizeSettings({ orientation: 'top', dockEdge: edge }).dockEdge).toBe(edge);
    }
  });
  it('只保留范围内的整数坐标，同时支持负坐标', () => {
    const dockPosition = { x: -99_999, y: 99_999 };
    expect(sanitizeSettings({ dockPosition }).dockPosition).toEqual(dockPosition);
    expect(applySettingsPatch(DEFAULT_SETTINGS, { dockEdge: null, dockPosition })).toMatchObject({ dockEdge: null, dockPosition });
    for (const value of [
      undefined, null, '0,0', [0, 0], { x: 0 },
      { x: 100_000, y: 0 }, { x: 0, y: -100_000 },
      { x: '0', y: 0 }, { x: 0, y: 0.5 }, { x: Number.NaN, y: 0 }, { x: 0, y: Infinity },
    ]) {
      expect(sanitizeSettings({ dockPosition: value }).dockPosition).toBeNull();
    }
    // -1 是 Electron 的无效显示器；其他负数、0 可能是虚拟显示器，照认
    for (const id of [3964666242, 0, -2]) expect(sanitizeSettings({ dockDisplayId: id }).dockDisplayId).toBe(id);
    for (const value of [undefined, null, '102', 1.5, Number.NaN, Infinity, -1]) {
      expect(sanitizeSettings({ dockDisplayId: value }).dockDisplayId).toBeNull();
    }
  });
  it('缺 glassTransparency 用 80；越界夹到 40–100；应急项只认 fallback', () => {
    const s = sanitizeSettings({ orientation: 'top', layer: 'appbar', glassTransparency: 7, glassMode: 'weird' });
    expect(s.orientation).toBe('top');
    expect(s.layer).toBe('appbar');
    expect(s.glassTransparency).toBe(40);
    expect(s.glassMode).toBe('auto');
    expect(sanitizeSettings({}).glassTransparency).toBe(80);
    expect(sanitizeSettings({ glassMode: 'fallback' }).glassMode).toBe('fallback');
  });
  it('顺序去重、补齐；至少显示一家；DeepSeek 频率只认列表里的', () => {
    const s = sanitizeSettings({
      order: ['gemini', 'gemini', 'nope', 'claude'],
      shown: { claude: false, codex: false, gemini: false, deepseek: false, grok: false },
      deepseekIntervalMinutes: 7,
    });
    expect(s.order).toEqual(['gemini', 'claude', 'codex', 'deepseek', 'grok']);
    expect(Object.values(s.shown).filter(Boolean)).toHaveLength(1);
    expect(s.shown.gemini).toBe(true);
    expect(s.deepseekIntervalMinutes).toBe(60);
  });
  it('合并改动时只改给的字段', () => {
    const s = applySettingsPatch(DEFAULT_SETTINGS, { shown: { ...DEFAULT_SETTINGS.shown, deepseek: false }, glassTransparency: 55 });
    expect(s.shown).toEqual({ claude: true, codex: true, gemini: true, deepseek: false, grok: false });
    expect(s.glassTransparency).toBe(55);
    expect(s.layer).toBe(DEFAULT_SETTINGS.layer);
  });
  it('仪表盘偏好校验：保留合法选项、非法自定义区间回退到 30d', () => {
    expect(sanitizeSettings({}).dashboardPrefs).toEqual(DEFAULT_DASHBOARD_PREFS);
    const valid = sanitizeSettings({
      dashboardPrefs: {
        tab: 'trends',
        overviewHeat: 'cost',
        overviewGroupBy: 'channel',
        trends: { groupBy: 'model', chart: 'line', range: 'custom', from: '2026-11-20', to: '2026-11-22' },
        share: { groupBy: 'model', metric: 'cost', range: '7d' },
      },
    }).dashboardPrefs;
    expect(valid).toEqual({
      tab: 'trends',
      overviewHeat: 'cost',
      overviewGroupBy: 'channel',
      trends: { groupBy: 'model', chart: 'line', range: 'custom', from: '2026-11-20', to: '2026-11-22' },
      share: { groupBy: 'model', metric: 'cost', range: '7d' },
    });
    const badCustom = sanitizeSettings({
      dashboardPrefs: {
        tab: 'bogus',
        overviewGroupBy: 'model',
        trends: { groupBy: 'tool', chart: 'bars', range: 'custom', from: '2026-11-25', to: '2026-11-20' },
        share: { groupBy: 'tool', metric: 'tokens', range: 'custom', from: '2026-02-30', to: '2026-03-01' },
      },
    }).dashboardPrefs;
    expect(badCustom.tab).toBe('overview');
    expect(badCustom.overviewGroupBy).toBe('tool');
    expect(badCustom.trends.range).toBe('30d');
    expect(badCustom.share.range).toBe('30d');
  });
  it('仪表盘偏好恢复时，自定义区间的结束日期不晚于本机今天', () => {
    const today = formatLocalDate(new Date());
    const tomorrow = shiftDateString(today, 1);
    const prefs = sanitizeSettings({
      dashboardPrefs: {
        trends: { groupBy: 'tool', chart: 'bars', range: 'custom', from: shiftDateString(today, -2), to: tomorrow },
        share: { groupBy: 'tool', metric: 'tokens', range: 'custom', from: tomorrow, to: tomorrow },
      },
    }).dashboardPrefs;
    expect(prefs.trends).toMatchObject({ range: 'custom', from: shiftDateString(today, -2), to: today });
    expect(prefs.share).toMatchObject({ range: 'custom', from: today, to: today });
  });
});

describe('自定义日期区间校验与快捷预设', () => {
  it('校验合法日期、闰年与起止顺序', () => {
    expect(isValidDateString('2024-02-29')).toBe(true);
    expect(isValidDateString('2026-02-29')).toBe(false);
    expect(isValidDateString('2026-02-30')).toBe(false);
    expect(sanitizeCustomRange('2026-11-20', '2026-11-22')).toEqual({ from: '2026-11-20', to: '2026-11-22' });
    expect(sanitizeCustomRange('2026-11-22', '2026-11-20')).toBeNull();
    expect(sanitizeCustomRange('2010-01-01', '2026-01-01')).toBeNull();
    expect(countRangeDays('2026-11-20', '2026-11-22')).toBe(3);
    expect(countRangeDays('2026-11-22', '2026-11-22')).toBe(1);
  });
  it('日期加减与按今天收紧区间', () => {
    expect(shiftDateString('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftDateString('2024-03-01', -1)).toBe('2024-02-29');
    // 最长 3660 天：日期栏用它算输入框上下限
    expect(countRangeDays(shiftDateString('2026-12-19', -3659), '2026-12-19')).toBe(3660);
    expect(clampRangeToToday({ from: '2026-12-18', to: '2026-12-20' }, '2026-12-19')).toEqual({ from: '2026-12-18', to: '2026-12-19' });
    expect(clampRangeToToday({ from: '2026-12-20', to: '2026-12-20' }, '2026-12-19')).toEqual({ from: '2026-12-19', to: '2026-12-19' });
    expect(clampRangeToToday({ from: '2026-12-01', to: '2026-12-10' }, '2026-12-19')).toEqual({ from: '2026-12-01', to: '2026-12-10' });
  });
  it('快捷预设按本地日历计算（周一为本周起点）', () => {
    // 2026-11-25 是周三
    const wed = new Date(2026, 10, 25, 14, 30).getTime();
    expect(presetCustomRange('3d', wed)).toEqual({ from: '2026-11-23', to: '2026-11-25' });
    expect(presetCustomRange('yesterday', wed)).toEqual({ from: '2026-11-24', to: '2026-11-24' });
    expect(presetCustomRange('thisWeek', wed)).toEqual({ from: '2026-11-23', to: '2026-11-25' });
    expect(presetCustomRange('thisMonth', wed)).toEqual({ from: '2026-11-01', to: '2026-11-25' });
    // 周日归入同一自然周（周一至周日）
    const sun = new Date(2026, 10, 29, 9, 0).getTime();
    expect(presetCustomRange('thisWeek', sun)).toEqual({ from: '2026-11-23', to: '2026-11-29' });
  });
});
