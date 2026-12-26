// 按模型的配色（R-042）：每家一个色系，按级别由深到浅；三个页签同一模型同一颜色。
// 取值见 DESIGN.md 第 1 节「仪表盘图表配色」，算法照设计定稿 design/21-dashboard-share/draft-2/palette.js。
import { tierOf } from './grouping';
import type { HarnessId, TrendGroupBy, UsageToolId } from '@shared/contracts';

export const TOOL_NAMES: Record<UsageToolId, string> = { claude: 'Claude', codex: 'GPT', gemini: 'Gemini', deepseek: 'DeepSeek', other: '其他' };
export const TOOL_COLORS: Record<UsageToolId, string> = { claude: '#d97757', codex: '#10a37f', gemini: '#9b72f2', deepseek: '#4d6bfe', other: '#8a8f98' };

export const HARNESS_NAMES: Record<HarnessId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DSH',
  zed: 'Zed',
};
export const HARNESS_COLORS: Record<HarnessId, string> = {
  claude: '#d97757',
  codex: '#10a37f',
  antigravity: '#9b72f2',
  dsh: '#4d6bfe',
  zed: '#38bdf8',
};

// 日志里没写通道的用量。Claude Code、Codex 可能接了别家的 API（如 CC Switch），日志看不出来，所以写「默认」，不写「官方」
const DIRECT_CHANNEL_NAMES: Record<string, string> = {
  'direct:claude': 'Claude Code 默认',
  'direct:codex': 'Codex 默认',
  'direct:antigravity': 'Antigravity 默认',
  'direct:dsh': 'DSH 默认',
  'direct:zed': 'Zed 默认',
  'zed.dev': 'Zed 托管',
};

const DIRECT_CHANNEL_COLORS: Record<string, string> = {
  'direct:claude': '#d97757',
  'direct:codex': '#10a37f',
  'direct:antigravity': '#9b72f2',
  'direct:dsh': '#4d6bfe',
  'direct:zed': '#38bdf8',
  'zed.dev': '#38bdf8',
};

const EXTERNAL_CHANNEL_PALETTE = ['#f59e0b', '#ec4899', '#14b8a6', '#a78bfa', '#f97316', '#06b6d4'];

export function channelLabel(id: string): string {
  return Object.hasOwn(DIRECT_CHANNEL_NAMES, id) ? DIRECT_CHANNEL_NAMES[id]! : id;
}

export function channelColor(id: string): string {
  if (Object.hasOwn(DIRECT_CHANNEL_COLORS, id)) return DIRECT_CHANNEL_COLORS[id]!;
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  return EXTERNAL_CHANNEL_PALETTE[Math.abs(hash) % EXTERNAL_CHANNEL_PALETTE.length]!;
}

/** 各家品牌色的 OKLCH（明度、彩度、色相），由 TOOL_COLORS 换算。 */
const OKLCH: Record<UsageToolId, readonly [number, number, number]> = {
  claude: [0.672, 0.131, 38.8],
  codex: [0.637, 0.124, 169.5],
  gemini: [0.651, 0.185, 295.6],
  deepseek: [0.592, 0.22, 269.6],
  other: [0.649, 0.015, 262.4],
};
/** 越浅色相越往旁边偏：Claude 橙 → 琥珀，GPT 绿 → 黄绿，Gemini 紫 → 兰紫，DeepSeek 蓝 → 天蓝。 */
const HUE_DRIFT: Record<UsageToolId, number> = { claude: 28, codex: -30, gemini: 16, deepseek: -32, other: 0 };

/** 上色要用的级别信息（后端 ModelTier 的一部分）。 */
export interface TierColorInfo {
  tool: UsageToolId;
  /** 0–1，0 最深。 */
  pos: number;
  /** 本家总步数；0 表示本家只有 1 个模型。 */
  steps: number;
  priced: boolean;
}

/**
 * 色阶上一个位置的颜色：明度跨度 min(0.38, 0.085 × 总步数)，最深 max(0.52, 品牌明度 − 0.3 × 跨度)、最浅不超过 0.93；
 * 彩度越浅越淡（最浅 55%），没单价的再乘 0.45（偏灰）；只有 1 个模型的家用品牌色。
 */
export function ladderColor(tool: UsageToolId, pos: number, steps: number, priced = true): string {
  if (steps <= 0) return TOOL_COLORS[tool];
  const [L, C, h] = OKLCH[tool];
  const t = Math.min(1, Math.max(0, pos));
  const span = Math.min(0.38, 0.085 * steps);
  const top = Math.max(0.52, L - span * 0.3);
  const bottom = Math.min(0.93, top + span);
  const l = top + (bottom - top) * t;
  const c = C * (1 - 0.45 * t) * (priced ? 1 : 0.45);
  const hue = h + HUE_DRIFT[tool] * t;
  return `oklch(${l.toFixed(3)} ${c.toFixed(3)} ${hue.toFixed(1)})`;
}

/**
 * 某个模型的颜色。不在级别表里的新模型（概览还没刷新到）先用本家最浅那档；
 * 本家在级别表里一个都没有时用品牌色。
 */
export function modelColor(id: string, fallbackTool: UsageToolId, tiers: Readonly<Record<string, TierColorInfo>>): string {
  const t = tierOf(tiers, id);
  if (t) return ladderColor(t.tool, t.pos, t.steps, t.priced);
  let steps = 0;
  for (const x of Object.values(tiers)) if (x.tool === fallbackTool) { steps = Math.max(steps, x.steps); }
  return steps > 0 ? ladderColor(fallbackTool, 1, steps) : TOOL_COLORS[fallbackTool];
}

/** 一项（按厂商时 id = 厂商，按客户端时 id = 客户端，按模型时 id = 模型名）的颜色。 */
export function itemColor(item: { id: string; tool: UsageToolId }, groupBy: TrendGroupBy, tiers: Readonly<Record<string, TierColorInfo>>): string {
  if (groupBy === 'tool') return TOOL_COLORS[item.tool];
  if (groupBy === 'harness') return Object.hasOwn(HARNESS_COLORS, item.id) ? HARNESS_COLORS[item.id as HarnessId] : TOOL_COLORS[item.tool];
  return modelColor(item.id, item.tool, tiers);
}
