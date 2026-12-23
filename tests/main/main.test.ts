import { mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cardRect, clampDockRect, edgeHasSystemInset, edgeLineRect, edgeWindowRect, effectiveDockWorkArea, floatingDockRect, inHotZone, inSafeZone, snapDockToEdge, snapPreviewRect, toPx, toPxAtOrigin } from '../../src/main/geometry';
import { afterApply, decideGlass, windowsBuildOf, type GlassEnv } from '../../src/main/glass-policy';
import { SettingsStore, WRITE_DEBOUNCE_MS } from '../../src/main/settings-store';
import { sanitizeSettings } from '../../src/shared/settings';

describe('磨砂判断（第 02 轮 PLAN.md 2.2）', () => {
  const ok: GlassEnv = { forced: false, windowsBuild: 26200, highContrast: false, transparencyEnabled: true, energySaver: false };
  it('条件都满足时用磨砂', () => {
    expect(decideGlass(ok)).toEqual({ mode: 'frosted' });
  });
  it('每种原因各走退路，应急项优先', () => {
    expect(decideGlass({ ...ok, forced: true, highContrast: true })).toEqual({ mode: 'fallback', reason: 'forced' });
    expect(decideGlass({ ...ok, windowsBuild: 15063 })).toEqual({ mode: 'fallback', reason: 'unsupported' });
    expect(decideGlass({ ...ok, highContrast: true })).toEqual({ mode: 'fallback', reason: 'high-contrast' });
    expect(decideGlass({ ...ok, transparencyEnabled: false })).toEqual({ mode: 'fallback', reason: 'transparency-off' });
    expect(decideGlass({ ...ok, energySaver: true })).toEqual({ mode: 'fallback', reason: 'transparency-off' });
  });
  it('接口返回失败就走退路', () => {
    expect(afterApply({ mode: 'frosted' }, false)).toEqual({ mode: 'fallback', reason: 'api-failed' });
    expect(afterApply({ mode: 'frosted' }, true)).toEqual({ mode: 'frosted' });
    expect(afterApply({ mode: 'fallback', reason: 'forced' }, true)).toEqual({ mode: 'fallback', reason: 'forced' });
  });
  it('从系统版本号取 build', () => {
    expect(windowsBuildOf('10.0.26200')).toBe(26200);
    expect(windowsBuildOf('garbage')).toBe(0);
  });
});

describe('窗口几何', () => {
  const bounds = { x: 0, y: 0, width: 1560, height: 1040 };
  const wa = { x: 0, y: 0, width: 1560, height: 992 };
  it('浮空：竖条离右边 8、垂直居中；横条离顶 8、水平居中', () => {
    expect(floatingDockRect('right', wa, { width: 88, height: 500 })).toEqual({ x: 1464, y: 246, width: 88, height: 500 });
    expect(floatingDockRect('top', wa, { width: 800, height: 56 })).toEqual({ x: 380, y: 8, width: 800, height: 56 });
  });
  it('悬停卡在小条左边、对着那一家居中，不出工作区', () => {
    const dock = { x: 1464, y: 246, width: 88, height: 500 };
    expect(cardRect('right', dock, { x: 4, y: 100, width: 80, height: 70 }, { width: 288, height: 200 }, wa)).toEqual({ x: 1168, y: 281, width: 288, height: 200 });
    // 太靠上时贴着工作区上沿 8
    expect(cardRect('right', dock, { x: 4, y: -240, width: 80, height: 10 }, { width: 288, height: 200 }, wa).y).toBe(8);
    // 横条：放在下面 8
    const top = { x: 380, y: 8, width: 800, height: 56 };
    expect(cardRect('top', top, { x: 100, y: 4, width: 120, height: 48 }, { width: 288, height: 200 }, wa)).toEqual({ x: 396, y: 72, width: 288, height: 200 });
  });
  it('屏幕矮、卡片放不下时只给能用的高度（卡片里面滚动）：不出工作区，横条时不压住小条', () => {
    // 1080p 开 200% 缩放一类的矮屏：工作区 960 × 492
    const short = { x: 0, y: 0, width: 960, height: 492 };
    const tall = { width: 288, height: 458 };
    const topDock = { x: 80, y: 8, width: 800, height: 56 };
    const t = cardRect('top', topDock, { x: 600, y: 4, width: 120, height: 48 }, tall, short);
    expect(t).toEqual({ x: 596, y: 72, width: 288, height: 412 });
    expect(t.y).toBeGreaterThanOrEqual(topDock.y + topDock.height);
    expect(t.y + t.height).toBeLessThanOrEqual(short.y + short.height - 8);
    // 竖条：更矮的工作区 410，卡片 394 高、贴上沿 8
    const shorter = { x: 0, y: 0, width: 768, height: 410 };
    const r = cardRect('right', { x: 672, y: 5, width: 88, height: 400 }, { x: 4, y: 300, width: 80, height: 70 }, tall, shorter);
    expect(r).toEqual({ x: 376, y: 8, width: 288, height: 394 });
    // 同一边还有别的停靠栏、工作区上沿低于小条底边：从工作区上沿算能用多高
    const below = { x: 0, y: 96, width: 960, height: 444 };
    const b = cardRect('top', { x: 80, y: 0, width: 800, height: 56 }, { x: 600, y: 4, width: 120, height: 48 }, tall, below);
    expect(b).toEqual({ x: 596, y: 104, width: 288, height: 428 });
    expect(b.y + b.height).toBeLessThanOrEqual(below.y + below.height - 8);
    // 放得下时不动
    expect(cardRect('top', topDock, { x: 600, y: 4, width: 120, height: 48 }, { width: 288, height: 412 }, short).height).toBe(412);
  });
  it('细线窗口至少 30 × 36（Windows 限制），线贴屏幕边', () => {
    expect(edgeWindowRect('right', bounds, wa)).toEqual({ x: 1530, y: 436, width: 30, height: 120 });
    expect(edgeWindowRect('top', bounds, wa)).toEqual({ x: 720, y: 0, width: 120, height: 36 });
  });
  it('只有细线那一段是热区，屏幕角不触发', () => {
    expect(inHotZone('right', { x: 1559, y: 496 }, bounds, wa)).toBe(true);
    expect(inHotZone('right', { x: 1559, y: 5 }, bounds, wa)).toBe(false);
    expect(inHotZone('right', { x: 1540, y: 496 }, bounds, wa)).toBe(false);
    expect(inHotZone('top', { x: 780, y: 0 }, bounds, wa)).toBe(true);
    expect(inHotZone('top', { x: 5, y: 0 }, bounds, wa)).toBe(false);
  });
  it('相邻两块屏共用的边只算右（下）边那块屏：鼠标刚进主屏不唤醒左侧、上方副屏的细线', () => {
    const left = { x: -1920, y: 0, width: 1920, height: 1080 };
    expect(inHotZone('right', { x: -1, y: 540 }, left, left, 'right')).toBe(true);
    expect(inHotZone('right', { x: 0, y: 540 }, left, left, 'right')).toBe(false);
    const above = { x: 0, y: -1080, width: 1920, height: 1080 };
    expect(inHotZone('top', { x: 960, y: -1 }, above, above, 'bottom')).toBe(true);
    expect(inHotZone('top', { x: 960, y: 0 }, above, above, 'bottom')).toBe(false);
  });
  it('安全区：小条到屏幕边的空隙、悬停卡、卡和小条之间的空隙', () => {
    const dock = { x: 1464, y: 246, width: 88, height: 500 };
    const card = { x: 1168, y: 281, width: 288, height: 200 };
    expect(inSafeZone('right', { x: 1556, y: 300 }, dock, bounds, null)).toBe(true); // 8px 空隙
    expect(inSafeZone('right', { x: 1460, y: 300 }, dock, bounds, card)).toBe(true); // 卡和小条之间
    expect(inSafeZone('right', { x: 1200, y: 300 }, dock, bounds, card)).toBe(true); // 卡上
    expect(inSafeZone('right', { x: 1200, y: 300 }, dock, bounds, null)).toBe(false);
    expect(inSafeZone('right', { x: 1500, y: 100 }, dock, bounds, card)).toBe(false);
  });
  it('macOS 系统栏留空检测与全屏工作区扩展：未显示时贴物理边并避开刘海，呼出后退回 workArea', () => {
    const macBounds = { x: 0, y: 0, width: 1408, height: 881 };
    const macWorkArea = { x: 0, y: 30, width: 1408, height: 762 }; // 顶 30px 菜单栏 + 底 89px 程序坞
    expect(edgeHasSystemInset(macBounds, macWorkArea, 'bottom')).toBe(true);
    expect(edgeHasSystemInset(macBounds, macWorkArea, 'top')).toBe(true);
    expect(edgeHasSystemInset(macBounds, macWorkArea, 'left')).toBe(false);
    expect(edgeHasSystemInset(macBounds, macWorkArea, 'right')).toBe(false);
    expect(edgeHasSystemInset(macBounds, macWorkArea, null)).toBe(false);

    // 桌面态：保持 workArea
    expect(effectiveDockWorkArea(macBounds, macWorkArea, { dockVisible: true, menuBarVisible: true }))
      .toEqual(macWorkArea);
    // 全屏程序坞和菜单栏都隐藏：扩回物理屏边界
    expect(effectiveDockWorkArea(macBounds, macWorkArea, { dockVisible: false, menuBarVisible: false, safeAreaTop: 0 }))
      .toEqual(macBounds);
    // 全屏只呼出程序坞：底边让回 workArea，顶边仍贴屏顶
    expect(effectiveDockWorkArea(macBounds, macWorkArea, { dockVisible: true, menuBarVisible: false, safeAreaTop: 0 }))
      .toEqual({ x: 0, y: 0, width: 1408, height: 792 });
    // 刘海屏全屏隐藏菜单栏：顶部仍避开 safeAreaTop（不超过 workArea.y）
    const notchWa = { x: 0, y: 38, width: 1512, height: 860 };
    const notchBounds = { x: 0, y: 0, width: 1512, height: 982 };
    expect(effectiveDockWorkArea(notchBounds, notchWa, { dockVisible: false, menuBarVisible: false, safeAreaTop: 32 }))
      .toEqual({ x: 0, y: 32, width: 1512, height: 950 });
  });

  it('换成实际像素时宽高往上取整，窗口不会比内容小', () => {
    expect(toPx({ x: 1464, y: 246, width: 88, height: 588.25 }, 2)).toEqual({ x: 2928, y: 492, width: 176, height: 1177 });
    expect(toPx({ x: 10, y: 10, width: 100, height: 100 }, 1.5)).toEqual({ x: 15, y: 15, width: 150, height: 150 });
  });
});

describe('小条四边吸附与自由定位', () => {
  const bounds = { x: -800, y: 20, width: 1040, height: 880 };
  const wa = { x: -780, y: 50, width: 1000, height: 800 };
  const vertical = { width: 40, height: 180 };
  const horizontal = { width: 180, height: 40 };

  it.each([
    { edge: 'left', orientation: 'right', drag: { x: -756, y: 300, ...horizontal }, x: -772, y: 300 },
    { edge: 'right', orientation: 'right', drag: { x: 16, y: 300, ...horizontal }, x: 32, y: 300 },
    { edge: 'top', orientation: 'top', drag: { x: -500, y: 74, ...vertical }, x: -500, y: 58 },
    { edge: 'bottom', orientation: 'top', drag: { x: -500, y: 646, ...vertical }, x: -500, y: 662 },
  ])('离 $edge 恰好 24 像素时吸附并返回相应方向', ({ edge, orientation, drag, x, y }) => {
    expect(snapDockToEdge(drag, wa)).toMatchObject({ edge, orientation, x, y });
    expect(snapDockToEdge(drag, wa, 23)).toMatchObject({ edge: null, x: drag.x, y: drag.y });
  });

  it('选最近的边并保留沿边坐标，重测尺寸后贴住原边', () => {
    const drag = { x: 37, y: 60, ...horizontal };
    const snap = snapDockToEdge(drag, wa);
    expect(snap).toMatchObject({ edge: 'right', orientation: 'right', x: 32, y: 60 });
    expect(floatingDockRect('right', wa, vertical, snap.edge, snap)).toEqual({ x: 172, y: 60, ...vertical });
    expect(snapDockToEdge({ x: -780, y: 53, ...vertical }, wa)).toMatchObject({
      edge: 'left', orientation: 'right', x: -772, y: 58,
    });
  });

  it('同在吸附阈值内时优先保留当前朝向，避免矮屏拖向左右边时被底边夹住翻成横条', () => {
    const compact = { x: 0, y: 30, width: 1408, height: 762 };
    // 竖条距左边 5px、底边贴到工作区下沿（距底 0px）：传入当前竖向朝向时优先吸附左边
    const tallVertical = { x: 5, y: 158, width: 88, height: 634 };
    expect(snapDockToEdge(tallVertical, compact, 24, 'right')).toMatchObject({ edge: 'left', orientation: 'right' });
    // 横条距顶边 5px、右边贴到工作区右沿（距右 0px）：传入当前横向朝向时优先吸附顶边
    const wideHorizontal = { x: 490, y: 35, width: 918, height: 56 };
    expect(snapDockToEdge(wideHorizontal, compact, 24, 'top')).toMatchObject({ edge: 'top', orientation: 'top' });
    // 仅垂直向边缘在阈值内时仍正常换向吸附
    const bottomOnly = { x: 500, y: 158, width: 88, height: 634 };
    expect(snapDockToEdge(bottomOnly, compact, 24, 'right')).toMatchObject({ edge: 'bottom', orientation: 'top' });
  });

  it.each([
    {
      name: '右边吸附',
      drag: { x: 702, y: 340, width: 288.25, height: 56 },
      edge: 'right',
      layout: { x: 703.75, y: 340 },
    },
    {
      name: '吸附后沿边方向夹紧',
      drag: { x: 711.75, y: 737, width: 288.25, height: 56.75 },
      edge: 'right',
      layout: { x: 703.75, y: 735.25 },
    },
    {
      name: '右边吸附且拖动坐标恰好是小数上界',
      drag: { x: 711.75, y: 735.25, width: 288.25, height: 56.75 },
      edge: 'right',
      layout: { x: 703.75, y: 735.25 },
    },
    {
      name: '自由悬浮越过工作区右沿',
      drag: { x: 1200, y: 340, width: 288.75, height: 56 },
      edge: null,
      layout: { x: 711.25, y: 340 },
    },
  ])('$name 时小数尺寸仍能保存并复现位置', ({ drag, edge, layout }) => {
    const area = { x: 0, y: 0, width: 1000, height: 800 };
    const snap = snapDockToEdge(drag, area);
    expect(snap).toMatchObject({ edge, ...layout });
    const serialized = JSON.stringify({ dockEdge: snap.edge, dockPosition: snap.dockPosition });
    const saved = sanitizeSettings(JSON.parse(serialized));
    expect(saved.dockPosition).toEqual(snap.dockPosition);
    expect(floatingDockRect('right', area, drag, saved.dockEdge, saved.dockPosition)).toEqual({
      ...drag,
      ...layout,
    });
  });

  it('自由悬浮保留坐标，越界时贴到工作区内沿', () => {
    const drag = { x: -755, y: 280, ...vertical };
    expect(snapDockToEdge(drag, wa)).toMatchObject({ edge: null, x: -755, y: 280 });
    expect(floatingDockRect('right', wa, vertical, null, drag)).toEqual(drag);
    const outside = { x: -900, y: 890, ...vertical };
    expect(clampDockRect(outside, wa)).toEqual({ x: -780, y: 670, ...vertical });
    expect(snapDockToEdge(outside, wa)).toMatchObject({ edge: null, x: -780, y: 670 });
    expect(floatingDockRect('right', wa, vertical, null, outside)).toEqual({ x: -780, y: 670, ...vertical });
    expect(clampDockRect({ ...outside, width: 1200 }, wa)).toEqual({ x: -780, y: 670, width: 1000, height: 180 });
  });

  it('沿边坐标到工作区端点时保留间距，缺少坐标时居中', () => {
    expect(floatingDockRect('right', wa, vertical, 'left', { x: 200, y: 1000 })).toEqual({ x: -772, y: 662, ...vertical });
    expect(floatingDockRect('top', wa, horizontal, 'bottom', { x: -1000, y: 300 })).toEqual({ x: -772, y: 802, ...horizontal });
    expect(floatingDockRect('top', wa, horizontal, 'bottom')).toEqual({ x: -370, y: 802, ...horizontal });
  });

  const edges = [
    {
      edge: 'left', orientation: 'right', dock: { x: -772, y: 300, ...vertical },
      card: { x: -724, y: 340 }, line: { x: -800, y: 330, width: 6, height: 120 },
      window: { x: -800, y: 330, width: 30, height: 120 },
      hot: { x: -798, y: 390 }, cold: { x: -785, y: 390 },
      edgeGap: { x: -780, y: 390 }, cardGap: { x: -728, y: 390 }, outsideGap: { x: -728, y: 320 },
    },
    {
      edge: 'right', orientation: 'right', dock: { x: 172, y: 300, ...vertical },
      card: { x: 4, y: 340 }, line: { x: 234, y: 330, width: 6, height: 120 },
      window: { x: 210, y: 330, width: 30, height: 120 },
      hot: { x: 238, y: 390 }, cold: { x: 220, y: 390 },
      edgeGap: { x: 227, y: 390 }, cardGap: { x: 168, y: 390 }, outsideGap: { x: 168, y: 320 },
    },
    {
      edge: 'top', orientation: 'top', dock: { x: -500, y: 58, ...horizontal },
      card: { x: -490, y: 106 }, line: { x: -470, y: 20, width: 120, height: 6 },
      window: { x: -470, y: 20, width: 120, height: 36 },
      hot: { x: -410, y: 22 }, cold: { x: -410, y: 40 },
      edgeGap: { x: -410, y: 40 }, cardGap: { x: -410, y: 102 }, outsideGap: { x: -495, y: 102 },
    },
    {
      edge: 'bottom', orientation: 'top', dock: { x: -500, y: 802, ...horizontal },
      card: { x: -490, y: 694 }, line: { x: -470, y: 894, width: 120, height: 6 },
      window: { x: -470, y: 864, width: 120, height: 36 },
      hot: { x: -410, y: 898 }, cold: { x: -410, y: 880 },
      edgeGap: { x: -410, y: 860 }, cardGap: { x: -410, y: 798 }, outsideGap: { x: -495, y: 798 },
    },
  ] as const;

  it.each(edges)('$edge 侧的卡片向内展开，自由悬浮时选空间更大的一侧', ({ edge, orientation, dock, card }) => {
    const anchor = orientation === 'right'
      ? { x: 0, y: 70, width: 40, height: 40 }
      : { x: 70, y: 0, width: 40, height: 40 };
    const size = { width: 160, height: 100 };
    expect(cardRect(orientation, dock, anchor, size, wa, edge)).toEqual({ ...card, ...size });
    expect(cardRect(orientation, dock, anchor, size, wa, null)).toEqual({ ...card, ...size });
  });

  it.each([
    { edge: 'left', orientation: 'right', dock: { x: 8, y: 300, width: 56.25, height: 180 } },
    { edge: 'top', orientation: 'top', dock: { x: 300, y: 8, width: 180, height: 56.25 } },
  ] as const)('$edge 侧的小条尺寸含小数时保留展开间距', ({ edge, orientation, dock }) => {
    const area = { x: 0, y: 0, width: 1000, height: 800 };
    const anchor = { x: 0, y: 0, width: 40, height: 40 };
    const size = { width: 160, height: 100 };
    for (const state of [edge, null]) {
      const card = cardRect(orientation, dock, anchor, size, area, state);
      const gap = edge === 'left' ? card.x - (dock.x + dock.width) : card.y - (dock.y + dock.height);
      expect(gap).toBe(8);
    }
  });

  it('底边展开时高度不足则缩短卡片，保留与小条的间隔', () => {
    const dock = { x: -500, y: 142, ...horizontal };
    const anchor = { x: 70, y: 0, width: 40, height: 40 };
    expect(cardRect('top', dock, anchor, { width: 160, height: 200 }, wa, 'bottom')).toEqual({
      x: -490, y: 58, width: 160, height: 76,
    });
  });

  it.each(edges)('$edge 侧的细线和热区沿小条中心摆放', ({ edge, orientation, dock, line, window, hot, cold }) => {
    expect(edgeLineRect(orientation, bounds, wa, edge, dock)).toEqual(line);
    expect(edgeWindowRect(orientation, bounds, wa, edge, dock)).toEqual(window);
    expect(inHotZone(orientation, hot, bounds, wa, edge, dock)).toBe(true);
    expect(inHotZone(orientation, cold, bounds, wa, edge, dock)).toBe(false);
    expect(inHotZone(orientation, hot, bounds, wa, null, dock)).toBe(false);
  });

  it('细线沿边夹紧在工作区内，缺少小条位置时居中', () => {
    expect(edgeLineRect('right', bounds, wa, 'left', { x: -772, y: 812, width: 40, height: 20 })).toEqual({
      x: -800, y: 730, width: 6, height: 120,
    });
    expect(edgeLineRect('top', bounds, wa, 'bottom', { x: -772, y: 802, width: 20, height: 40 })).toEqual({
      x: -780, y: 894, width: 120, height: 6,
    });
    expect(edgeLineRect('right', bounds, wa, 'left')).toEqual({ x: -800, y: 390, width: 6, height: 120 });
    expect(edgeWindowRect('right', bounds, wa, null)).toEqual({ x: -780, y: 50, width: 0, height: 0 });
  });

  it.each(edges)('$edge 侧的安全区包含有效间隙', ({ edge, orientation, dock, card, edgeGap, cardGap, outsideGap }) => {
    const cardBounds = { ...card, width: 160, height: 100 };
    expect(inSafeZone(orientation, edgeGap, dock, bounds, null, edge)).toBe(true);
    expect(inSafeZone(orientation, cardGap, dock, bounds, cardBounds, edge)).toBe(true);
    expect(inSafeZone(orientation, outsideGap, dock, bounds, cardBounds, edge)).toBe(false);
    expect(inSafeZone(orientation, edgeGap, dock, bounds, cardBounds, null)).toBe(false);
    expect(inSafeZone(orientation, cardGap, dock, bounds, cardBounds, null)).toBe(true);
    expect(inSafeZone(orientation, cardGap, dock, bounds, null, null)).toBe(false);
  });

  it('snapPreviewRect 在未进入吸附区返回 null，异向拖边按已知或估算尺寸返回目标边缘预览框且拒绝脏尺寸', () => {
    expect(snapPreviewRect({ x: -300, y: 300, width: 88, height: 400 }, 'right', wa)).toBeNull();
    // 竖条拖到顶边：以小条水平中心对齐横向预览框（-500 + (88 - 460)/2 = -686）
    expect(snapPreviewRect({ x: -500, y: 55, width: 88, height: 400 }, 'right', wa)).toEqual({
      edge: 'top', orientation: 'top', rect: { x: -686, y: 58, width: 460, height: 56 },
    });
    expect(snapPreviewRect({ x: -500, y: 55, width: 88, height: 400 }, 'right', wa, { top: { width: 520, height: 56 } })).toEqual({
      edge: 'top', orientation: 'top', rect: { x: -716, y: 58, width: 520, height: 56 },
    });
    // 即使 currentOrientation 已变或缓存里混入竖向脏尺寸，顶边预览仍强制输出横向尺寸
    expect(snapPreviewRect({ x: -500, y: 55, width: 88, height: 400 }, 'top', wa, { top: { width: 88, height: 400 } })).toEqual({
      edge: 'top', orientation: 'top', rect: { x: -686, y: 58, width: 460, height: 56 },
    });
    // 横条拖到左边：以小条垂直中心对齐纵向预览框（260 + (56 - 420)/2 = 78）
    expect(snapPreviewRect({ x: -775, y: 260, width: 500, height: 56 }, 'top', wa, { right: { width: 88, height: 420 } })).toEqual({
      edge: 'left', orientation: 'right', rect: { x: -772, y: 78, width: 88, height: 420 },
    });
  });

  it('toPxAtOrigin 在主屏与 toPx 一致，在多屏异 DPI 副屏按物理原点精确换算', () => {
    const r = { x: 100, y: 120, width: 88, height: 500 };
    expect(toPxAtOrigin(r, { x: 0, y: 0 }, { x: 0, y: 0 }, 1.25)).toEqual(toPx(r, 1.25));
    // 主屏 125%（0..2048）右侧接竖屏 150%（DIP 原点 2048,-428，物理原点 2560,-641）
    expect(toPxAtOrigin(
      { x: 3020, y: -328, width: 88, height: 500 },
      { x: 2048, y: -428 },
      { x: 2560, y: -641 },
      1.5,
    )).toEqual({ x: 4018, y: -491, width: 132, height: 750 });
  });
});

describe('设置读写', () => {
  afterEach(() => vi.useRealTimers());

  it('改动立即生效，写盘防抖，flush 强制写；写的是整理过的值', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-settings-'));
    const file = join(dir.path, 'settings.json');
    vi.useFakeTimers();
    const store = new SettingsStore(file);
    expect(store.get().glassTransparency).toBe(80);
    store.update({ glassTransparency: 63 });
    expect(store.get().glassTransparency).toBe(65);
    await expect(readFile(file, 'utf8')).rejects.toThrow();
    vi.advanceTimersByTime(WRITE_DEBOUNCE_MS + 1);
    expect(JSON.parse(await readFile(file, 'utf8')).glassTransparency).toBe(65);
    store.update({ layer: 'autohide' });
    store.flush();
    expect(JSON.parse(await readFile(file, 'utf8')).layer).toBe('autohide');
    // 写临时文件再改名，不留临时文件
    expect(await readdir(dir.path)).toEqual(['settings.json']);
  });

  it('读到坏文件时用默认设置并报告', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-settings-'));
    const file = join(dir.path, 'settings.json');
    await writeFile(file, '{oops');
    const errors: string[] = [];
    const store = new SettingsStore(file, (e) => errors.push(e));
    expect(store.get().layer).toBe('topmost');
    expect(errors).toHaveLength(1);
  });
});
