// 仪表盘共用的小东西：颜色、日期、悬停气泡的数据结构（设计稿 design/draft-8/dashboard.js）。
import type { BreakdownItem, UsageToolId } from '@shared/contracts';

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
  return groupBy === 'tool' ? TOOL_NAMES[item.tool] : item.id;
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
