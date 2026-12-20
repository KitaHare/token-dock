// 自定义日期区间校验与快捷预设（本机时区 YYYY-MM-DD），主进程、核心统计、设置校验与前端共用。
import type { CustomDateRange } from './contracts';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
/** 自定义区间最长允许跨越 10 年（防止极端范围导致生成海量空日桶）。 */
export const MAX_CUSTOM_RANGE_DAYS = 3660;

export function formatLocalDate(day: Date): string {
  const year = String(day.getFullYear()).padStart(4, '0');
  const month = String(day.getMonth() + 1).padStart(2, '0');
  const date = String(day.getDate()).padStart(2, '0');
  return `${year}-${month}-${date}`;
}

export function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12 || date < 1 || date > 31) return false;
  const parsed = new Date(year, month - 1, date);
  return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === date;
}

export function parseLocalDate(value: string): Date {
  const [year, month, date] = value.split('-').map(Number);
  return new Date(year!, month! - 1, date!, 0, 0, 0, 0);
}

export function countRangeDays(from: string, to: string): number {
  const start = parseLocalDate(from);
  const end = parseLocalDate(to);
  // 用 UTC 日历差避免夏令时切换日出现 23 / 25 小时误差
  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const endUtc = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.round((endUtc - startUtc) / 86_400_000) + 1;
}

export function sanitizeCustomRange(from: unknown, to: unknown): CustomDateRange | null {
  if (!isValidDateString(from) || !isValidDateString(to)) return null;
  if (from > to) return null;
  const days = countRangeDays(from, to);
  if (days < 1 || days > MAX_CUSTOM_RANGE_DAYS) return null;
  return { from, to };
}

/** 结束日期不晚于 today（换时区、跨天后恢复的旧区间），开始日期随之不倒挂。 */
export function clampRangeToToday(range: CustomDateRange, today: string): CustomDateRange {
  const to = range.to > today ? today : range.to;
  return { from: range.from > to ? to : range.from, to };
}

export type CustomRangePreset = '3d' | 'yesterday' | 'thisWeek' | 'thisMonth';

function shiftedLocalDate(now: number, offsetDays: number): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
}

export function presetCustomRange(preset: CustomRangePreset, now = Date.now()): CustomDateRange {
  const today = shiftedLocalDate(now, 0);
  const todayStr = formatLocalDate(today);
  switch (preset) {
    case '3d':
      return { from: formatLocalDate(shiftedLocalDate(now, -2)), to: todayStr };
    case 'yesterday': {
      const y = formatLocalDate(shiftedLocalDate(now, -1));
      return { from: y, to: y };
    }
    case 'thisWeek': {
      const mondayOffset = -((today.getDay() + 6) % 7);
      return { from: formatLocalDate(shiftedLocalDate(now, mondayOffset)), to: todayStr };
    }
    case 'thisMonth': {
      const firstOfMonth = new Date(today.getFullYear(), today.getMonth(), 1, 0, 0, 0, 0);
      return { from: formatLocalDate(firstOfMonth), to: todayStr };
    }
  }
}

export function defaultCustomRange(now = Date.now()): CustomDateRange {
  return presetCustomRange('3d', now);
}
