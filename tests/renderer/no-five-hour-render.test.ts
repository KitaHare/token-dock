// 第 17 轮 17-fix-codex-pro：渲染真实的小条和悬停卡，守住 B-1 至 B-3 的可见结果（审查第 1 轮第 3 条）。
// 用 Plus（两个窗口都有）作对照。组件导入时会读 window.tokendock，这里放一个什么都不做的假的。
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderState } from '../../src/core/providers/quota-service';
import { buildSnapshot } from '../../src/main/core-host/snapshot';
import { DEFAULT_SETTINGS } from '../../src/shared/contracts';
import { srText } from '../../src/renderer/src/text';

vi.stubGlobal('window', { tokendock: new Proxy({}, { get: () => () => () => undefined }) });
const { Dock } = await import('../../src/renderer/src/Dock');
const { Card } = await import('../../src/renderer/src/Card');

const now = Date.now();
const H = 3600_000;
const ok = { ok: true } as const;

function snapshot(codex: 'prolite' | 'plus') {
  const reading = codex === 'prolite'
    ? { provider: 'codex' as const, plan: 'Pro Lite', seenAt: now - 60_000, fiveHour: null, week: { usedPercent: 14, resetsAt: now + 50 * H } }
    : { provider: 'codex' as const, plan: 'Plus', seenAt: now - 60_000, fiveHour: { usedPercent: 73, resetsAt: now + 2 * H }, week: { usedPercent: 14, resetsAt: now + 50 * H } };
  const states: ProviderState[] = [{ provider: 'codex', reading, status: ok, lastAttemptAt: now }];
  const settings = { order: DEFAULT_SETTINGS.order, shown: { claude: false, codex: true, gemini: false, deepseek: false, grok: false } };
  return buildSnapshot({
    now, settings, states, metrics: null, backfillPercent: null,
    resets: { codex: { provider: 'codex', count: 1, expiresAt: [now + 24 * H], seenAt: now } },
  });
}

function dockButton(kind: 'prolite' | 'plus'): string {
  const html = renderToStaticMarkup(createElement(Dock, { snapshot: snapshot(kind), settings: DEFAULT_SETTINGS, hoverId: null, updateAvailable: null }));
  const start = html.indexOf('data-p="codex"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</button>', start));
}

function hoverCard(kind: 'prolite' | 'plus'): string {
  return renderToStaticMarkup(createElement(Card, { snapshot: snapshot(kind), settings: DEFAULT_SETTINGS, hover: { id: 'codex', pinned: false } }));
}

const circles = (html: string) => html.match(/<circle /g)?.length ?? 0;
/** 小条按钮下面那行看得见的文字（去掉标签），不含读屏说明（审查第 2 轮第 4 条）。 */
const visibleVals = (html: string) => (html.match(/<span class="vals[^"]*">(.*?)<\/span><\/span>/)?.[1] ?? '').replace(/<[^>]+>/g, '');
/** 某个半径上那段彩色弧的长度（stroke-dasharray）；没有就是 null。 */
const arc = (html: string, r: number) => html.match(new RegExp(`<circle[^>]*r="${r}"[^>]*stroke-dasharray="([^"]+)"`))?.[1] ?? null;

describe('小条：Codex 没有 5 小时限制', () => {
  it('Pro Lite 只画外圈（轨道 + 弧各一个圆），下面只写周额度', () => {
    const html = dockButton('prolite');
    expect(circles(html)).toBe(2);
    expect(visibleVals(html)).toBe('86%');
    expect(html).not.toContain('r="15"');
    // 单圈画在外圈半径上，弧长和同样周额度的 Plus 外圈一样
    expect(arc(html, 21)).not.toBeNull();
    expect(arc(html, 21)).toBe(arc(dockButton('plus'), 21));
  });

  it('Plus 对照：两圈（4 个圆），写「27%/86%」', () => {
    const html = dockButton('plus');
    expect(circles(html)).toBe(4);
    expect(visibleVals(html)).toBe('27%/86%');
  });
});

describe('悬停卡：Codex 没有 5 小时限制', () => {
  it('Pro Lite 没有 5 小时那块，周标题写「一周」，有灰字说明，重置卡只说一周', () => {
    const html = hoverCard('prolite');
    expect(html).toContain('Pro Lite');
    expect(html).not.toContain('5 小时（内圈）');
    expect(html).toContain('>一周</span>');
    expect(html).toContain('<div class="note">这个套餐没有 5 小时限制</div>');
    expect(html).toContain('使用后可重置一周额度；');
  });

  it('Plus 对照：两块都在、标题带内外圈、没有灰字说明', () => {
    const html = hoverCard('plus');
    expect(html).toContain('5 小时（内圈）');
    expect(html).toContain('一周（外圈）');
    expect(html).not.toContain('这个套餐没有 5 小时限制');
    expect(html).toContain('使用后可重置 5 小时与一周额度；');
  });
});

describe('Claude 只读到一个窗口、好久没用且已过重置时间（审查第 2 轮第 5 条）', () => {
  const reset = { usedPercent: 40, resetsAt: now - 60_000 };
  it.each([
    { name: '只有一周', fiveHour: null, week: reset },
    { name: '只有 5 小时', fiveHour: reset, week: null },
  ])('$name：悬停卡和读屏里「按满额显示」各只出现一次', ({ fiveHour, week }) => {
    const reading = { provider: 'claude' as const, plan: 'Pro', seenAt: now - 2 * H, fiveHour, week };
    const settings = { order: DEFAULT_SETTINGS.order, shown: { claude: true, codex: false, gemini: false, deepseek: false, grok: false } };
    const snap = buildSnapshot({ now, settings, states: [{ provider: 'claude', reading, status: ok, lastAttemptAt: now }], metrics: null, backfillPercent: null });
    const claude = snap.providers[0]!;
    expect(claude.notice?.text).toContain('按满额显示');
    const html = renderToStaticMarkup(createElement(Card, { snapshot: snap, settings: DEFAULT_SETTINGS, hover: { id: 'claude', pinned: false } }));
    const count = (text: string) => text.split('按满额显示').length - 1;
    expect(count(html)).toBe(1);
    expect(count(srText(claude, now, 60))).toBe(1);
  });
});
