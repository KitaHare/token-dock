// 第 21 轮：按模型配色、按家成块、圆环几何（R-039、R-041、R-042）。
import { describe, expect, it } from 'vitest';
import { ladderColor, modelColor, itemColor, TOOL_COLORS } from '../../src/renderer/src/dashboard/palette';
import { groupByFamily, familyCost, rangeCostOf, topByTokens, tierOf } from '../../src/renderer/src/dashboard/grouping';
import { donutAngles, arcPath, arcOutside, pctText } from '../../src/renderer/src/dashboard/donut';

const lightness = (c: string) => Number(/oklch\(([\d.]+)/.exec(c)![1]);
const chroma = (c: string) => Number(/oklch\([\d.]+ ([\d.]+)/.exec(c)![1]);

describe('按模型配色', () => {
  it('本家只有 1 个模型时用品牌色', () => {
    expect(ladderColor('claude', 0, 0)).toBe(TOOL_COLORS.claude);
  });

  it('级别越低（pos 越大）越浅，Fable > Opus > Sonnet > Haiku', () => {
    const ls = [0, 1 / 3, 2 / 3, 1].map((p) => lightness(ladderColor('claude', p, 3)));
    for (let i = 1; i < ls.length; i++) expect(ls[i]!).toBeGreaterThan(ls[i - 1]!);
    expect(ls[0]).toBeGreaterThanOrEqual(0.52);
    expect(ls[3]).toBeLessThanOrEqual(0.93);
  });

  it('品牌色很深的通义千问从自己的颜色起步，不会抬亮到和 DeepSeek 混在一起', () => {
    const qwen = lightness(ladderColor('qwen', 0, 3));
    expect(qwen).toBeCloseTo(0.461, 3);
    expect(lightness(ladderColor('deepseek', 0, 3)) - qwen).toBeGreaterThan(0.05);
  });

  it('没单价的同位置彩度更低（偏灰）', () => {
    expect(chroma(ladderColor('gemini', 1, 2, false))).toBeLessThan(chroma(ladderColor('gemini', 1, 2, true)));
  });

  it('同一个模型的颜色只看级别表，和传入顺序、时间范围无关', () => {
    const tiers = { a: { tool: 'codex' as const, pos: 0.5, steps: 2, priced: true } };
    expect(modelColor('a', 'codex', tiers)).toBe(modelColor('a', 'other', tiers));
  });

  it('不在级别表里的新模型用本家最浅那档；本家一个都没有用品牌色', () => {
    const tiers = { a: { tool: 'codex' as const, pos: 0, steps: 2, priced: true } };
    expect(modelColor('new', 'codex', tiers)).toBe(ladderColor('codex', 1, 2));
    expect(modelColor('new', 'deepseek', tiers)).toBe(TOOL_COLORS.deepseek);
  });

  it('按工具时用各家品牌色', () => {
    expect(itemColor({ id: 'gemini', tool: 'gemini' }, 'tool', {})).toBe(TOOL_COLORS.gemini);
  });
});

describe('按家成块', () => {
  const tiers = {
    'opus': { tool: 'claude' as const, rank: 1 },
    'fable': { tool: 'claude' as const, rank: 0 },
    'g-hi': { tool: 'codex' as const, rank: 0 },
    'g-lo': { tool: 'codex' as const, rank: 1 },
  };
  const items = [
    { id: 'g-lo', tool: 'codex' as const, tokens: 500 },
    { id: 'opus', tool: 'claude' as const, tokens: 300 },
    { id: 'g-hi', tool: 'codex' as const, tokens: 10 },
    { id: 'fable', tool: 'claude' as const, tokens: 100 },
  ];

  it('家按合计从多到少，家里按级别（不按用量）', () => {
    const groups = groupByFamily(items, 'model', tiers, (x) => x.tokens);
    expect(groups.map((g) => g.tool)).toEqual(['codex', 'claude']);
    expect(groups.flatMap((g) => g.items.map((x) => x.id))).toEqual(['g-hi', 'g-lo', 'fable', 'opus']);
  });

  it('换成费用口径时家的先后跟着变', () => {
    const cost: Record<string, number> = { 'g-lo': 1, 'opus': 50, 'g-hi': 2, 'fable': 60 };
    expect(groupByFamily(items, 'model', tiers, (x) => cost[x.id]!).map((g) => g.tool)).toEqual(['claude', 'codex']);
  });

  it('合计相同按 Claude、GPT、Gemini、DeepSeek、其他', () => {
    const same = [{ id: 'other', tool: 'other' as const, tokens: 5 }, { id: 'gemini', tool: 'gemini' as const, tokens: 5 }];
    expect(groupByFamily(same, 'tool', {}, (x) => x.tokens).map((g) => g.tool)).toEqual(['gemini', 'other']);
  });

  it('归家用级别表里的厂商，不在表里的排在本家最后', () => {
    const groups = groupByFamily([...items, { id: 'new', tool: 'claude' as const, tokens: 9999 }], 'model', tiers, (x) => x.tokens);
    const claude = groups.find((g) => g.tool === 'claude')!;
    expect(claude.items.map((x) => x.id)).toEqual(['fable', 'opus', 'new']);
  });

  it('一家的费用只加有单价的，全都没单价才是 null', () => {
    expect(familyCost([{ costUsd: 2 }, { costUsd: null }])).toBe(2);
    expect(familyCost([{ costUsd: null }])).toBeNull();
  });

  it('折线默认按用量取前 n 个', () => {
    expect([...topByTokens(items, 2)].sort()).toEqual(['g-lo', 'opus']);
  });
});

describe('圆环几何', () => {
  it('从 12 点顺时针、首尾相接、合计一整圈', () => {
    const arcs = donutAngles([3, 1]);
    expect(arcs[0]!.a0).toBe(0);
    expect(arcs[0]!.a1).toBeCloseTo(Math.PI * 1.5);
    expect(arcs[1]!.a1).toBeCloseTo(Math.PI * 2);
  });

  it('极小段抬到最小角度，从大段按比例让出', () => {
    const arcs = donutAngles([10000, 1], 2.5);
    expect(arcs[1]!.a1 - arcs[1]!.a0).toBeCloseTo((2.5 / 360) * Math.PI * 2);
    expect(arcs[1]!.a1).toBeCloseTo(Math.PI * 2);
  });

  it('没有用量时没有段', () => {
    expect(donutAngles([])).toEqual([]);
    expect(donutAngles([0, 0])).toEqual([]);
  });

  it('只有 1 项时画整圈（两段圆弧 + 挖空）', () => {
    const d = arcPath(136, 136, 128, 96, { a0: 0, a1: Math.PI * 2 }, 1.5, true);
    expect(d.match(/A/g)).toHaveLength(4);
  });

  it('提示条朝外：右上的段朝右上', () => {
    const o = arcOutside({ a0: 0, a1: Math.PI / 2 }, 100, 100, 50);
    expect([o.dirX, o.dirY]).toEqual([1, -1]);
  });

  it('不到 0.05% 写 <0.1%', () => {
    expect(pctText(0.01)).toBe('<0.1%');
    expect(pctText(0)).toBe('0.0%');
    expect(pctText(12.345)).toBe('12.3%');
  });
});

// 审查第 1 轮第 2、4、6、11 条：让测试真能守住圆环面积、分级配色和归家
const DEG = Math.PI / 180;
const spansOf = (values: number[]) => donutAngles(values).map((a) => a.a1 - a.a0);
/** 路径里的点（M、A 终点、L） */
function points(d: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of d.matchAll(/([MLA])([^MLAZ]*)/g)) {
    const n = m[2]!.trim().split(/[ ,]+/).map(Number);
    out.push([n[n.length - 2]!, n[n.length - 1]!]);
  }
  return out;
}
const dist = (p: [number, number], c = 136) => Math.hypot(p[0] - c, p[1] - c);

describe('圆环几何（加严）', () => {
  it('[99304, 695, 1]：中间段不会被压到比最小角还窄，原来大的仍然大', () => {
    const [a, b, c] = spansOf([99304, 695, 1]);
    expect(c!).toBeCloseTo(2.5 * DEG);
    expect(b!).toBeGreaterThanOrEqual(2.5 * DEG - 1e-12);
    expect(a!).toBeGreaterThan(b!);
  });

  it.each([3, 21, 144])('%i 段（最后一段极小）：每段都有面积、不低于保底角，合计一整圈', (n) => {
    const values = [...Array.from({ length: n - 1 }, () => 100), 1];
    const spans = spansOf(values);
    const floor = Math.min(2.5 * DEG, (Math.PI * 2) / n / 2);
    for (const s of spans) expect(s).toBeGreaterThanOrEqual(floor - 1e-9);
    expect(spans.reduce((x, y) => x + y, 0)).toBeCloseTo(Math.PI * 2);
    // 144 段时最小的一段扣掉 1.5px 缝后内外圈都还有长度
    const arcs = donutAngles(values);
    const last = arcs[arcs.length - 1]!;
    const [o0, o1, i1, i0] = points(arcPath(136, 136, 128, 96, last, 1.5));
    expect(Math.hypot(o1![0] - o0![0], o1![1] - o0![1])).toBeGreaterThan(0.1);
    expect(Math.hypot(i1![0] - i0![0], i1![1] - i0![1])).toBeGreaterThan(0.1);
  });

  it('多段的路径：外圈两点在 R、内圈两点在 r，按顺时针从起角走到止角', () => {
    const arcs = donutAngles([3, 1]);
    for (const arc of arcs) {
      const [o0, o1, i1, i0] = points(arcPath(136, 136, 128, 96, arc, 1.5));
      expect(dist(o0!)).toBeCloseTo(128, 1);
      expect(dist(o1!)).toBeCloseTo(128, 1);
      expect(dist(i1!)).toBeCloseTo(96, 1);
      expect(dist(i0!)).toBeCloseTo(96, 1);
    }
    // 第 1 段（3/4 圈）从 12 点右侧出发、终点在 9 点附近：大弧标记为 1
    expect(arcPath(136, 136, 128, 96, arcs[0]!, 1.5)).toMatch(/A128 128 0 1 1/);
    const [s0] = points(arcPath(136, 136, 128, 96, arcs[0]!, 1.5));
    expect(s0![0]).toBeGreaterThan(136);
    expect(s0![1]).toBeLessThan(136 - 127);
  });

  it('只有 1 项：外圈半径 R、内圈半径 r，两圈都是整圆', () => {
    const pts = points(arcPath(136, 136, 128, 96, { a0: 0, a1: Math.PI * 2 }, 1.5, true));
    expect(pts.slice(0, 3).map((p) => Math.round(dist(p)))).toEqual([128, 128, 128]);
    expect(pts.slice(3).map((p) => Math.round(dist(p)))).toEqual([96, 96, 96]);
    // 每圈的两段弧是对径的：起点和半圈点相距一条直径（四段零长度弧挤在同一点时过不了；第 4 次判卷）
    const span = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    expect(span(pts[0]!, pts[1]!)).toBeCloseTo(256, 0);
    expect(span(pts[3]!, pts[4]!)).toBeCloseTo(192, 0);
    // 每圈两段弧同一个转向，接成整圆；第二段反过来就是沿原路折返的零面积（审查第 2 轮第 8 条）
    const sweeps = [...arcPath(136, 136, 128, 96, { a0: 0, a1: Math.PI * 2 }, 1.5, true).matchAll(/A(\d+) \d+ 0 1 ([01])/g)].map((m) => `${m[1]}:${m[2]}`);
    expect(sweeps).toEqual(['128:1', '128:1', '96:0', '96:0']);
  });

  it('269 段（1 段大、268 段各 1 token）：每段扣掉缝后内外圈都还有长度（审查第 2 轮第 6 条）', () => {
    const arcs = donutAngles([1_000_000, ...Array.from({ length: 268 }, () => 1)]);
    for (const arc of arcs) {
      const [o0, o1, i1, i0] = points(arcPath(136, 136, 128, 96, arc, 1.5));
      expect(Math.hypot(o1![0] - o0![0], o1![1] - o0![1])).toBeGreaterThan(0.05);
      expect(Math.hypot(i1![0] - i0![0], i1![1] - i0![1])).toBeGreaterThan(0.05);
    }
    expect(arcs[0]!.a1 - arcs[0]!.a0).toBeLessThan(Math.PI * 1.1);
  });
});

describe('分级配色和归家（加严）', () => {
  const tiers = {
    fable: { tool: 'claude' as const, rank: 0, count: 3, priced: true, pos: 0, steps: 2 },
    sonnet: { tool: 'claude' as const, rank: 1, count: 3, priced: true, pos: 0.5, steps: 2 },
    haiku: { tool: 'claude' as const, rank: 2, count: 3, priced: false, pos: 1, steps: 2 },
  };

  it('itemColor 按级别表算：级别越低越浅，和品牌色不同；没单价的偏灰', () => {
    const c = (id: string) => itemColor({ id, tool: 'claude' }, 'model', tiers);
    expect(lightness(c('fable'))).toBeLessThan(lightness(c('sonnet')));
    expect(lightness(c('sonnet'))).toBeLessThan(lightness(c('haiku')));
    expect(c('fable')).not.toBe(TOOL_COLORS.claude);
    expect(chroma(c('haiku'))).toBeLessThan(chroma(c('sonnet')) * 0.6);
  });

  it('归家以级别表的厂商为准，即使这一项自己写的是别家', () => {
    const groups = groupByFamily([{ id: 'sonnet', tool: 'other' as const, tokens: 5 }, { id: 'x', tool: 'other' as const, tokens: 1 }], 'model', tiers, (x) => x.tokens);
    expect(groups.find((g) => g.tool === 'claude')!.items.map((x) => x.id)).toEqual(['sonnet']);
    expect(groups.find((g) => g.tool === 'other')!.items.map((x) => x.id)).toEqual(['x']);
  });

  it('模型名叫 constructor、toString 时不取到原型上的东西（经过序列化的级别表）', () => {
    const t = structuredClone(tiers) as Record<string, (typeof tiers)['fable']>;
    expect(tierOf(t, 'constructor')).toBeUndefined();
    expect(tierOf(t, 'toString')).toBeUndefined();
    expect(() => itemColor({ id: 'constructor', tool: 'codex' }, 'model', t)).not.toThrow();
    expect(() => groupByFamily([{ id: 'constructor', tool: 'codex' as const, tokens: 1 }], 'model', t, (x) => x.tokens)).not.toThrow();
  });

  it('家小计不算 0 用量的项：同家只有没单价的有用量时仍是「没单价」', () => {
    expect(familyCost([{ costUsd: null, tokens: 42 }, { costUsd: 0, tokens: 0 }])).toBeNull();
  });

  it('整家只有 0 用量的项：家小计和按工具一样是 $0（审查第 2 轮第 4 条）', () => {
    expect(familyCost([{ costUsd: 0, tokens: 0 }])).toBe(0);
    expect(familyCost([{ costUsd: 0, tokens: 0 }, { costUsd: null, tokens: 0 }])).toBe(0);
    expect(familyCost([{ costUsd: null, tokens: 0 }])).toBeNull();
  });
});


describe('区间合计费用（趋势页合计行）', () => {
  it('只去掉浮点噪声：按工具、按模型加出来的结果相同，不把真实的半分以下进位', () => {
    // 审查第 2 轮第 2 条：两种分组加出 0.0149995 和 0.014999499999999999，原先收到 1e-6 后进位成 $0.02
    const byTool = rangeCostOf([{ costUsd: 0.0149995, tokens: 1 }]);
    const byModel = rangeCostOf([{ costUsd: 0.014999499999999999, tokens: 1 }]);
    expect(byTool).toBe(byModel);
    expect(byTool).toBe(0.0149995);
    expect(rangeCostOf([{ costUsd: 0.01499975, tokens: 1 }])).toBe(0.01499975);
    // 第 1 轮第 4 条的样例：0.13499999999999998 和 0.135 收成同一个数
    expect(rangeCostOf([{ costUsd: 0.13499999999999998, tokens: 1 }])).toBe(rangeCostOf([{ costUsd: 0.135, tokens: 1 }]));
    expect(rangeCostOf([{ costUsd: 0.1, tokens: 1 }, { costUsd: 0.2, tokens: 1 }])).toBe(0.3);
    expect(rangeCostOf([{ costUsd: null, tokens: 5 }])).toBeNull();
  });
});
