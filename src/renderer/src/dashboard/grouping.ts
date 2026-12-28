// 按家成块（R-039、R-041）：柱子、图例、圆环、列表共用的显示顺序。
import type { TrendGroupBy, UsageToolId } from '@shared/contracts';
import { VENDORS } from '@shared/vendors';

/** 级别表里查一个模型：只认自有键（模型名叫 constructor、toString 时不取到原型上的东西；审查第 1 轮第 2 条）。 */
export function tierOf<T>(tiers: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.hasOwn(tiers, id) ? tiers[id] : undefined;
}

/** 家的合计相同时的先后。 */
export const FAMILY_ORDER: readonly UsageToolId[] = [...VENDORS.map(({ id }) => id), 'other'];

export interface FamilyGroup<T> {
  tool: UsageToolId;
  /** 这一家按所选口径的合计。 */
  total: number;
  items: T[];
}

/**
 * 家按 value 合计从多到少（同值按 FAMILY_ORDER）；
 * 按模型时家里按级别 rank 从小到大（不在级别表里的排在本家最后，再按 token 从多到少、名字）。
 * 按模型时归家统一用级别表里的厂商（颜色和分组同一个厂商），不在表里的用这一项自己的 tool。
 */
export function groupByFamily<T extends { id: string; tool: UsageToolId; tokens: number }>(
  items: readonly T[],
  groupBy: TrendGroupBy,
  tiers: Readonly<Record<string, { tool: UsageToolId; rank: number }>>,
  value: (item: T) => number,
): FamilyGroup<T>[] {
  if (groupBy === 'harness') {
    if (items.length === 0) return [];
    const sorted = [...items].sort((a, b) => value(b) - value(a) || b.tokens - a.tokens || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return [{ tool: sorted[0]!.tool, total: sorted.reduce((s, x) => s + value(x), 0), items: sorted }];
  }
  const fams = new Map<UsageToolId, T[]>();
  for (const it of items) {
    const f = groupBy === 'tool' ? it.tool : (tierOf(tiers, it.id)?.tool ?? it.tool);
    let list = fams.get(f);
    if (!list) fams.set(f, (list = []));
    list.push(it);
  }
  const rank = (it: T) => tierOf(tiers, it.id)?.rank ?? Number.POSITIVE_INFINITY;
  const groups = [...fams].map(([tool, list]) => ({
    tool,
    total: list.reduce((s, x) => s + value(x), 0),
    items: groupBy === 'tool' ? list : [...list].sort((a, b) => rank(a) - rank(b) || b.tokens - a.tokens || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  }));
  groups.sort((a, b) => b.total - a.total || FAMILY_ORDER.indexOf(a.tool) - FAMILY_ORDER.indexOf(b.tool));
  return groups;
}

/**
 * 一家的费用：只加有单价的；全都没单价时为 null（和按工具、总计同一个口径）。这段时间 0 用量的项不算（不让它的 $0 盖掉「没单价」；审查第 1 轮第 4 条）；
 * 整家都是 0 用量时照常加（和按工具一样是 $0.00；审查第 2 轮第 4 条）。
 */
export function familyCost(items: ReadonlyArray<{ costUsd: number | null; tokens?: number }>): number | null {
  const used = items.some((x) => x.tokens !== 0);
  let sum: number | null = null;
  for (const x of items) if (x.costUsd !== null && (!used || x.tokens !== 0)) sum = (sum ?? 0) + x.costUsd;
  return sum;
}

/** 区间合计费用：只去掉各项相加的浮点噪声（收到 1e-10 美元），不改真实精度，按工具、按模型加出来的显示一致。 */
export function rangeCostOf(items: ReadonlyArray<{ costUsd: number | null; tokens?: number }>): number | null {
  const sum = familyCost(items);
  return sum === null ? null : Math.round(sum * 1e10) / 1e10;
}

/** 折线图按模型时默认显示的：token 最多的前 n 个（显式按用量选，和显示顺序无关）。 */
export function topByTokens<T extends { id: string; tokens: number }>(items: readonly T[], n: number): Set<string> {
  return new Set([...items].sort((a, b) => b.tokens - a.tokens || (a.id < b.id ? -1 : 1)).slice(0, n).map((x) => x.id));
}
