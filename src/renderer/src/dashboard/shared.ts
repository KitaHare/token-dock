// 仪表盘共用的小东西：颜色、日期、悬停气泡的数据结构（设计稿 design/draft-8/dashboard.js）。
import type { BreakdownItem, HarnessId, TrendGroupBy } from '@shared/contracts';
import { countRangeDays, formatLocalDate, parseLocalDate } from '@shared/date-range';
import { formatTokens } from '@shared/format';
import { isUnknownModel } from '@shared/models';

// 各家名字和品牌色放在 palette.ts（按模型的配色也在那里，R-042）
export { HARNESS_COLORS, HARNESS_NAMES, TOOL_COLORS, TOOL_NAMES, channelColor, channelLabel } from './palette';
import { HARNESS_NAMES, TOOL_NAMES } from './palette';

export function seriesLabel(item: BreakdownItem, groupBy: TrendGroupBy): string {
  if (groupBy === 'tool') return TOOL_NAMES[item.tool];
  if (groupBy === 'harness') return Object.hasOwn(HARNESS_NAMES, item.id) ? HARNESS_NAMES[item.id as HarnessId] : item.id;
  return modelLabel(item.id);
}

/** 模型名；日志里没写模型名的占位名（unknown、gemini-model-0）合成一行，写「未知模型」。 */
export function modelLabel(model: string): string {
  return isUnknownModel(model) ? '未知模型' : model;
}

/** 金额那一格的提示：没算进去的部分写明原因。 */
export function costTitle(usd: number | null, unpriced: number, unknownTokens: number): string | undefined {
  const parts = [
    unpriced ? `${unpriced} 个模型缺少单价` : '',
    unknownTokens ? `${formatTokens(unknownTokens)} token 缺少模型名称` : '',
  ].filter(Boolean);
  if (!parts.length) return undefined;
  return usd === null ? `${parts.join('，')}，无法估算费用` : `未计入：${parts.join('，')}`;
}

/** 「2026-11-25」→ 本地日期。 */
export function localDay(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y!, (m ?? 1) - 1, d ?? 1);
}
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
export const md = (s: string) => { const d = localDay(s); return `${d.getMonth() + 1}月${d.getDate()}日`; };
export const mdShort = (s: string) => { const d = localDay(s); return `${d.getMonth() + 1}/${d.getDate()}`; };
export const weekday = (s: string) => WEEK[localDay(s).getDay()]!;

/** 日期字符串加减天数（本机时区），日期栏算输入框上下限用。 */
export function shiftDateString(value: string, offsetDays: number): string {
  const d = parseLocalDate(value);
  d.setDate(d.getDate() + offsetDays);
  return formatLocalDate(d);
}

export function formatCustomRangeLabel(from: string, to: string, nowYear = new Date().getFullYear()): string {
  const f = localDay(from);
  const t = localDay(to);
  const days = countRangeDays(from, to);
  const fy = f.getFullYear() !== nowYear ? `${f.getFullYear()}年` : '';
  const ty = t.getFullYear() !== f.getFullYear() || (t.getFullYear() !== nowYear && from === to) ? `${t.getFullYear()}年` : '';
  if (from === to) return `${fy}${md(from)}（1 天）`;
  return `${fy}${md(from)}–${ty}${md(to)}（${days} 天）`;
}

/** 悬停气泡：第一行日期，第二行合计和金额，下面每项一行（有颜色的前面带色块），数字右对齐（DESIGN.md 第 2 节 2026-11-25 21:43）。 */
export interface Tip {
  x: number;
  y: number;
  title: string;
  sub: string;
  rows: Array<{ label: string; value: string; color?: string }>;
  /** 放在锚点的哪一侧（±1）；不给时放右下、放不下再翻（百分比页让提示条朝圆环外侧，不挡圆心和列表）。 */
  out?: { x: 1 | -1; y: 1 | -1 };
  /** 不许压住的圆（圆环内孔，圆心 + 内半径）；压住了就挪到圆环外圈 outer 以外的上方或下方。坐标同 x、y */
  avoid?: { x: number; y: number; r: number; outer: number };
}
export type ShowTip = (tip: Omit<Tip, 'x' | 'y'> | null, e?: { clientX: number; clientY: number }) => void;

/**
 * 热力图分档（0–4）：GitHub 风格——先按 Tukey 规则（Q3 + 1.5 × IQR）去掉极端离群天，
 * 再用剩余天数的最大值做上限，把 (0, 上限] 等分成 4 档（0 是无用量，超过上限的离群天归入 4）。
 * 活跃天不足 4 天或四分位距为 0（超过 75% 活跃天数值相同）时直接用最大值做上限，避免把普通天顶成满档。
 */
export function heatmapScale(values: readonly number[]): (v: number) => 0 | 1 | 2 | 3 | 4 {
  const vals = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (vals.length === 0) return () => 0;

  const max = vals[vals.length - 1]!;
  let cap = max;
  if (vals.length >= 4) {
    const q25 = vals[Math.floor((vals.length - 1) * 0.25)]!;
    const q75 = vals[Math.floor((vals.length - 1) * 0.75)]!;
    const iqr = q75 - q25;
    if (iqr > 0) {
      const fence = q75 + 1.5 * iqr;
      for (let i = vals.length - 1; i >= 0; i--) {
        if (vals[i]! <= fence) {
          cap = vals[i]!;
          break;
        }
      }
    }
  }

  const c1 = cap * 0.25;
  const c2 = cap * 0.5;
  const c3 = cap * 0.75;
  return (v: number) => (!Number.isFinite(v) || v <= 0 ? 0 : v <= c1 ? 1 : v <= c2 ? 2 : v <= c3 ? 3 : 4);
}
