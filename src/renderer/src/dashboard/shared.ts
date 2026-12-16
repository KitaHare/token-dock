// 仪表盘共用的小东西：颜色、日期、悬停气泡的数据结构（设计稿 design/draft-8/dashboard.js）。
import type { BreakdownItem, UsageToolId } from '@shared/contracts';
import { formatTokens } from '@shared/format';
import { isUnknownModel } from '@shared/models';

export const TOOL_NAMES: Record<UsageToolId, string> = { claude: 'Claude', codex: 'GPT', gemini: 'Gemini', deepseek: 'DeepSeek', other: '其他' };
export const TOOL_COLORS: Record<UsageToolId, string> = { claude: '#d97757', codex: '#10a37f', gemini: '#9b72f2', deepseek: '#4d6bfe', other: '#8a8f98' };

/**
 * 同一家的几个模型用这家颜色和白色混合，按模型数在 100%–55% 之间均匀取深浅（DESIGN.md 第 1 节「仪表盘图表配色」）。
 * items 按 token 从多到少，用得最多的颜色最深。
 */
export function modelColors(items: BreakdownItem[]): Record<string, string> {
  const byTool: Record<string, BreakdownItem[]> = {};
  for (const it of items) (byTool[it.tool] ??= []).push(it);
  const out: Record<string, string> = {};
  for (const [tool, list] of Object.entries(byTool)) {
    const step = list.length > 1 ? 45 / (list.length - 1) : 0;
    list.forEach((it, k) => {
      out[it.id] = `color-mix(in srgb, ${TOOL_COLORS[tool as UsageToolId]} ${Math.round(100 - k * step)}%, #fff)`;
    });
  }
  return out;
}

export function seriesLabel(item: BreakdownItem, groupBy: 'tool' | 'model'): string {
  return groupBy === 'tool' ? TOOL_NAMES[item.tool] : modelLabel(item.id);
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

/** 悬停气泡：第一行日期，第二行合计和金额，下面每项一行（有颜色的前面带色块），数字右对齐（DESIGN.md 第 2 节 2026-11-25 21:43）。 */
export interface Tip {
  x: number;
  y: number;
  title: string;
  sub: string;
  rows: Array<{ label: string; value: string; color?: string }>;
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
