// 窗口摆放的几何计算（逻辑像素）。纯函数，单元测试覆盖；主进程拿结果去摆窗口。
import type { AnchorRect, DockEdge, DockOrientation, ResizeEdge } from '../shared/contracts';
import { CARD_WIDTH, DOCK_HEIGHT, DOCK_WIDTH, EDGE_LINE_LENGTH, EDGE_LINE_THICKNESS, GAP, SNAP_THRESHOLD } from '../shared/layout';

export interface Rect { x: number; y: number; width: number; height: number }
export interface Point { x: number; y: number }
export interface SystemChromeVisibility {
  dockVisible: boolean;
  menuBarVisible: boolean;
  safeAreaTop?: number;
}

const SYSTEM_INSET_THRESHOLD = 12;

/** 判断指定贴边上 workArea 相对物理屏 bounds 是否存在系统栏（如 macOS 程序坞或菜单栏）留空。 */
export function edgeHasSystemInset(bounds: Rect, workArea: Rect, edge: DockEdge | null): boolean {
  if (edge === null) return false;
  switch (edge) {
    case 'left': return workArea.x - bounds.x > SYSTEM_INSET_THRESHOLD;
    case 'right': return (bounds.x + bounds.width) - (workArea.x + workArea.width) > SYSTEM_INSET_THRESHOLD;
    case 'top': return workArea.y - bounds.y > SYSTEM_INSET_THRESHOLD;
    case 'bottom': return (bounds.y + bounds.height) - (workArea.y + workArea.height) > SYSTEM_INSET_THRESHOLD;
  }
}

/**
 * macOS 全屏空间里系统程序坞与菜单栏会收起，但 display.workArea 仍保留桌面时的留空。
 * 未显示时把对应边扩回物理屏边界（顶部避开刘海 safeAreaTop），呼出后自动让回 workArea。
 */
export function effectiveDockWorkArea(bounds: Rect, workArea: Rect, chrome: SystemChromeVisibility): Rect {
  const safeTop = Math.max(0, chrome.safeAreaTop ?? 0);
  const left = chrome.dockVisible ? workArea.x : bounds.x;
  const top = chrome.menuBarVisible ? workArea.y : Math.min(workArea.y, bounds.y + safeTop);
  const right = chrome.dockVisible ? workArea.x + workArea.width : bounds.x + bounds.width;
  const bottom = chrome.dockVisible ? workArea.y + workArea.height : bounds.y + bounds.height;
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** 含左上、不含右下：相邻两块屏共用的那条边只算右（下）边那块屏的。 */
export const inside = (p: Point, r: Rect) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
const isVerticalEdge = (edge: DockEdge) => edge === 'left' || edge === 'right';

type Size = Pick<Rect, 'width' | 'height'>;

/** along 是平行于贴边方向的起点，gap 是垂直于边的距离。 */
function placeAtEdge(edge: DockEdge, area: Rect, { width, height }: Size, along: number, gap = 0): Rect {
  switch (edge) {
    case 'left': return { x: area.x + gap, y: along, width, height };
    case 'right': return { x: area.x + area.width - gap - width, y: along, width, height };
    case 'top': return { x: along, y: area.y + gap, width, height };
    case 'bottom': return { x: along, y: area.y + area.height - gap - height, width, height };
  }
}

/** 轴向位置的有效区间，空间不足时仍让小条留在工作区内。 */
function dockAxisRange(start: number, span: number, length: number, gap = 0): { min: number; max: number } {
  const end = start + span;
  const min = Math.min(start + gap, end - Math.min(length, span));
  return { min, max: Math.max(min, end - gap - length) };
}

/** 工作区比小条还小时，将超出的那一维缩到工作区大小。 */
export function clampDockRect(rect: Rect, workArea: Rect): Rect {
  const width = Math.min(rect.width, workArea.width);
  const height = Math.min(rect.height, workArea.height);
  const x = dockAxisRange(workArea.x, workArea.width, width);
  const y = dockAxisRange(workArea.y, workArea.height, height);
  return { x: clamp(rect.x, x.min, x.max), y: clamp(rect.y, y.min, y.max), width, height };
}

type DockSnap = Point & { dockPosition: Point } & (
  | { edge: DockEdge; orientation: DockOrientation }
  | { edge: null; orientation?: undefined }
);

/** 在边界朝区间外取整，重放时会再次夹到同一边界。 */
function roundDockPosition(dock: Rect, workArea: Rect, edge: DockEdge | null): Point {
  const xGap = edge === 'top' || edge === 'bottom' ? GAP : 0;
  const yGap = edge === 'left' || edge === 'right' ? GAP : 0;
  const x = dockAxisRange(workArea.x, workArea.width, dock.width, xGap);
  const y = dockAxisRange(workArea.y, workArea.height, dock.height, yGap);
  const roundAxis = (value: number, { min, max }: { min: number; max: number }) => {
    if (value === min) return Math.floor(value);
    if (value === max) return Math.ceil(value);
    return Math.round(value);
  };
  return { x: roundAxis(dock.x, x), y: roundAxis(dock.y, y) };
}

/**
 * 先用拖动中的矩形测距，换向后的尺寸由调用方传回 floatingDockRect。
 * x、y 保留布局精度，写入设置时使用整数 dockPosition。
 */
export function snapDockToEdge(
  rect: Rect,
  workArea: Rect,
  threshold = SNAP_THRESHOLD,
  currentOrientation?: DockOrientation,
): DockSnap {
  // 距离相同时按左、右、上、下的顺序选边；同在吸附阈值内时优先保留当前朝向，
  // 避免在矮屏上拖向左右边时底边先被工作区夹住而意外翻成横条。
  const distances: [DockEdge, number][] = [
    ['left', Math.abs(rect.x - workArea.x)],
    ['right', Math.abs(workArea.x + workArea.width - rect.x - rect.width)],
    ['top', Math.abs(rect.y - workArea.y)],
    ['bottom', Math.abs(workArea.y + workArea.height - rect.y - rect.height)],
  ];
  const pickNearest = (candidates: [DockEdge, number][]): DockEdge | null => {
    let best: DockEdge | null = null;
    let bestDist = Infinity;
    for (const [edge, dist] of candidates) {
      if (dist <= threshold && dist < bestDist) {
        best = edge;
        bestDist = dist;
      }
    }
    return best;
  };
  const sameAxis = currentOrientation
    ? distances.filter(([edge]) => (currentOrientation === 'right') === isVerticalEdge(edge))
    : [];
  const nearest = pickNearest(sameAxis) ?? pickNearest(distances);
  if (nearest === null) {
    const dock = clampDockRect(rect, workArea);
    return { edge: null, x: dock.x, y: dock.y, dockPosition: roundDockPosition(dock, workArea, null) };
  }
  const orientation = isVerticalEdge(nearest) ? 'right' : 'top';
  const dock = floatingDockRect(orientation, workArea, rect, nearest, rect);
  return { edge: nearest, orientation, x: dock.x, y: dock.y, dockPosition: roundDockPosition(dock, workArea, nearest) };
}

export interface SnapPreview {
  edge: DockEdge;
  orientation: DockOrientation;
  rect: Rect;
}

/**
 * 拖动过程中（鼠标未松）计算目标边缘的半透明预览框：
 * 未进入吸附阈值时返回 null；始终按目标边方向输出横/竖预览尺寸（绝不因旧状态在顶/底边画出竖向预览）。
 */
export function snapPreviewRect(
  moving: Rect,
  currentOrientation: DockOrientation,
  workArea: Rect,
  knownSizes?: Partial<Record<DockOrientation, Size>>,
  threshold = SNAP_THRESHOLD,
): SnapPreview | null {
  const snap = snapDockToEdge(moving, workArea, threshold, currentOrientation);
  if (snap.edge === null) return null;
  const targetOrient = snap.orientation;
  const movingOrient: DockOrientation = moving.height > moving.width ? 'right' : 'top';
  const maxW = Math.max(DOCK_WIDTH, workArea.width - GAP * 2);
  const maxH = Math.max(DOCK_HEIGHT, workArea.height - GAP * 2);
  const cached = knownSizes?.[targetOrient];
  const validCached = cached && (targetOrient === 'right' ? cached.height > cached.width : cached.width > cached.height)
    ? cached
    : null;

  let size: Size;
  if (targetOrient === movingOrient) {
    size = { width: moving.width, height: moving.height };
  } else if (validCached) {
    size = validCached;
  } else if (targetOrient === 'right') {
    size = { width: DOCK_WIDTH, height: clamp(Math.round(moving.width * 0.85), 240, maxH) };
  } else {
    size = { width: clamp(Math.round(moving.height * 1.15), 320, maxW), height: DOCK_HEIGHT };
  }

  // 异向预览时以当前小条中心为锚点，让横/竖预览框自然对齐在指针附近
  const anchor: Point = targetOrient === movingOrient
    ? { x: moving.x, y: moving.y }
    : {
      x: Math.round(moving.x + (moving.width - size.width) / 2),
      y: Math.round(moving.y + (moving.height - size.height) / 2),
    };
  const rect = floatingDockRect(targetOrient, workArea, size, snap.edge, anchor);
  return { edge: snap.edge, orientation: targetOrient, rect };
}

/** 自由悬浮时使用保存的坐标，贴边时只沿该边使用保存的坐标。 */
export function floatingDockRect(o: DockOrientation, workArea: Rect, size: Size, edge?: DockEdge | null, pos?: Point | null): Rect {
  if (edge === null && pos) {
    return clampDockRect({ x: pos.x, y: pos.y, width: size.width, height: size.height }, workArea);
  }
  const side = edge ?? o;
  const vertical = isVerticalEdge(side);
  const start = vertical ? workArea.y : workArea.x;
  const span = vertical ? workArea.height : workArea.width;
  const length = vertical ? size.height : size.width;
  const range = dockAxisRange(start, span, length, GAP);
  const along = pos
    ? clamp(vertical ? pos.y : pos.x, range.min, range.max)
    : start + Math.round((span - length) / 2);
  const dock = placeAtEdge(side, workArea, size, along, GAP);
  return edge === undefined && !pos ? dock : clampDockRect(dock, workArea);
}

/** 悬停卡放不下时最矮也留这么高（工作区再矮就不管了）。 */
const CARD_MIN_HEIGHT = 120;

/** 返回小条靠近的一边。两侧空间相等时沿用默认的展开方向。 */
function freeDockSide(o: DockOrientation, dock: Rect, area: Rect): DockEdge {
  if (o === 'right') {
    const left = dock.x - area.x;
    const right = area.x + area.width - dock.x - dock.width;
    return right > left ? 'left' : 'right';
  }
  const above = dock.y - area.y;
  const below = area.y + area.height - dock.y - dock.height;
  return above > below ? 'bottom' : 'top';
}

/** 悬停卡朝工作区内侧展开，沿小条对齐触发悬停的按钮。 */
export function cardRect(o: DockOrientation, dock: Rect, anchor: AnchorRect, size: Size, workArea: Rect, edge?: DockEdge | null): Rect {
  const side = edge === null ? freeDockSide(o, dock, workArea) : edge ?? o;
  const vertical = isVerticalEdge(side);
  const minX = workArea.x + GAP;
  const maxX = workArea.x + workArea.width - GAP;
  const minY = workArea.y + GAP;
  const maxY = workArea.y + workArea.height - GAP;
  const left = side === 'left' ? Math.max(minX, dock.x + dock.width + GAP) : minX;
  const right = side === 'right' ? Math.min(maxX, dock.x - GAP) : maxX;
  const top = side === 'top' ? Math.max(minY, dock.y + dock.height + GAP) : minY;
  const bottom = side === 'bottom' ? Math.min(maxY, dock.y - GAP) : maxY;
  // 旧调用保留固定卡宽和最小卡高，显式指定停靠状态时将卡限制在展开侧的可用空间内。
  const width = edge === undefined ? size.width : Math.min(size.width, Math.max(0, right - left));
  const height = Math.min(size.height, Math.max(edge === undefined ? CARD_MIN_HEIGHT : 0, bottom - top));
  const anchorX = dock.x + anchor.x + anchor.width / 2;
  const anchorY = dock.y + anchor.y + anchor.height / 2;
  const x = clamp(vertical ? (side === 'left' ? left : right - width) : anchorX - width / 2, minX, maxX - width);
  const y = clamp(vertical ? anchorY - height / 2 : (side === 'top' ? top : bottom - height), minY, maxY - height);
  if (edge === undefined) return { x: Math.round(x), y: Math.round(y), width, height };
  return { x, y, width, height };
}

/** 提醒卡对齐齿轮一端。edge 为 undefined 表示系统停靠栏，null 表示自由悬浮。 */
export function notifyCardRect(
  o: DockOrientation, dock: Rect, gear: AnchorRect | null, height: number, area: Rect, edge?: DockEdge | null,
): Rect {
  const side = edge === null ? freeDockSide(o, dock, area) : edge ?? o;
  const vertical = isVerticalEdge(side);
  const right = area.x + area.width - GAP;
  const bottom = area.y + area.height - GAP;
  const width = CARD_WIDTH;
  height = Math.min(height, Math.max(0, area.height - 2 * GAP));
  const gearEnd = gear ? gear.x + gear.width + 12 : dock.width;
  const x = vertical
    ? (side === 'left' ? dock.x + dock.width + GAP : dock.x - GAP - width)
    : dock.x + gearEnd - width;
  const y = vertical
    ? (edge === undefined ? bottom : dock.y + dock.height) - height
    : (side === 'top' ? dock.y + dock.height + GAP : dock.y - GAP - height);
  return {
    x: clamp(x, area.x + GAP, right - width),
    y: clamp(y, area.y + GAP, bottom - height),
    width, height,
  };
}

/** 细线贴住屏幕物理边，沿边对齐小条中心或工作区中心。自由悬浮时细线为空。 */
export function edgeLineRect(o: DockOrientation, bounds: Rect, workArea: Rect, edge?: DockEdge | null, dockRect?: Rect | null): Rect {
  if (edge === null) return { x: workArea.x, y: workArea.y, width: 0, height: 0 };
  const side = edge ?? o;
  const vertical = isVerticalEdge(side);
  const start = vertical ? workArea.y : workArea.x;
  const span = vertical ? workArea.height : workArea.width;
  const length = edge === undefined && !dockRect ? EDGE_LINE_LENGTH : Math.min(EDGE_LINE_LENGTH, span);
  const centered = start + Math.round((span - length) / 2);
  const dockCenter = dockRect && (vertical ? dockRect.y + dockRect.height / 2 : dockRect.x + dockRect.width / 2);
  const along = dockCenter === null || dockCenter === undefined
    ? centered
    : clamp(Math.round(dockCenter - length / 2), start, start + span - length);
  const size = vertical
    ? { width: EDGE_LINE_THICKNESS, height: length }
    : { width: length, height: EDGE_LINE_THICKNESS };
  return placeAtEdge(side, bounds, size, along);
}

/**
 * 细线所在的窗口：Windows 不让这种窗口窄于 30、矮于 36（逻辑像素），所以窗口比线宽，
 * 线只画在贴屏幕边的那 6 像素（renderer/src/main.tsx 的 .edge-line），其余透明、鼠标穿透。
 */
export const EDGE_WINDOW_MIN = { width: 30, height: 36 };
export function edgeWindowRect(o: DockOrientation, bounds: Rect, workArea: Rect, edge?: DockEdge | null, dockRect?: Rect | null): Rect {
  const line = edgeLineRect(o, bounds, workArea, edge, dockRect);
  if (edge === null) return line;
  const side = edge ?? o;
  const size = {
    width: Math.max(line.width, EDGE_WINDOW_MIN.width),
    height: Math.max(line.height, EDGE_WINDOW_MIN.height),
  };
  return placeAtEdge(side, bounds, size, isVerticalEdge(side) ? line.y : line.x);
}

/** 只有鼠标在细线那一段上才算碰到（屏幕四角和标题栏不误触；设计稿 draft-5、Gemini 审稿第 2 条）。 */
export function inHotZone(o: DockOrientation, p: Point, bounds: Rect, workArea: Rect, edge?: DockEdge | null, dockRect?: Rect | null): boolean {
  return edge !== null && inside(p, edgeLineRect(o, bounds, workArea, edge, dockRect));
}

function dockToEdge(dock: Rect, bounds: Rect, edge: DockEdge): Rect {
  switch (edge) {
    case 'left': return { ...dock, x: bounds.x, width: dock.x + dock.width - bounds.x };
    case 'right': return { ...dock, width: bounds.x + bounds.width - dock.x };
    case 'top': return { ...dock, y: bounds.y, height: dock.y + dock.height - bounds.y };
    case 'bottom': return { ...dock, height: bounds.y + bounds.height - dock.y };
  }
}

/**
 * 展开后的安全区包含小条、悬停卡、两者之间的通道，以及贴边时通向屏幕边的空隙。
 */
export function inSafeZone(o: DockOrientation, p: Point, dock: Rect, bounds: Rect, card: Rect | null, edge?: DockEdge | null): boolean {
  const side = edge === undefined ? o : edge;
  if (inside(p, side === null ? dock : dockToEdge(dock, bounds, side))) return true;
  if (!card) return false;
  if (inside(p, card)) return true;

  const vertical = isVerticalEdge(side ?? o);
  const dockFirst = side === null
    ? (vertical ? dock.x <= card.x : dock.y <= card.y)
    : side === 'left' || side === 'top';
  const [first, second] = dockFirst ? [dock, card] : [card, dock];
  // 通道只覆盖小条与卡片在平行轴上的交集。
  const x = vertical ? first.x + first.width : Math.max(dock.x, card.x);
  const y = vertical ? Math.max(dock.y, card.y) : first.y + first.height;
  const right = vertical ? second.x : Math.min(dock.x + dock.width, card.x + card.width);
  const bottom = vertical ? Math.min(dock.y + dock.height, card.y + card.height) : second.y;
  return inside(p, { x, y, width: right - x, height: bottom - y });
}

/**
 * 逻辑像素 → 实际像素。窗口必须正好包住内容（留一点透明边就会被系统糊成一块），所以宽高往上取整。
 */
export function toPx(r: Rect, scale: number): Rect {
  const x = Math.round(r.x * scale);
  const y = Math.round(r.y * scale);
  return { x, y, width: Math.ceil(r.width * scale - 0.01), height: Math.ceil(r.height * scale - 0.01) };
}

/**
 * 多屏异 DPI 下按目标显示器的物理原点换算逻辑矩形到实际像素。
 * 主屏（bounds 原点为 0,0 且 monitorPxOrigin 为 0,0）时与 toPx 结果完全一致。
 */
export function toPxAtOrigin(r: Rect, displayBounds: Point, monitorPxOrigin: Point, scale: number): Rect {
  return {
    x: monitorPxOrigin.x + Math.round((r.x - displayBounds.x) * scale),
    y: monitorPxOrigin.y + Math.round((r.y - displayBounds.y) * scale),
    width: Math.ceil(r.width * scale - 0.01),
    height: Math.ceil(r.height * scale - 0.01),
  };
}

export function toDip(r: Rect, scale: number): Rect {
  return { x: r.x / scale, y: r.y / scale, width: r.width / scale, height: r.height / scale };
}

/**
 * 拖边改仪表盘大小：只动拖着的那条（或两条）边，对边不动；拖着的边不出工作区，窗口不小于最小尺寸
 * （审查第 1 轮第 12 条：以前整个窗口一起夹，拖到工作区边上时对边也会跟着挪）。
 */
export function resizeDash(start: Rect, edge: ResizeEdge, dx: number, dy: number, area: Rect, min: { width: number; height: number }): Rect {
  let left = start.x, top = start.y, right = start.x + start.width, bottom = start.y + start.height;
  if (edge.includes('e')) right = Math.max(left + min.width, Math.min(right + dx, area.x + area.width));
  if (edge.includes('w')) left = Math.min(right - min.width, Math.max(left + dx, area.x));
  if (edge.includes('s')) bottom = Math.max(top + min.height, Math.min(bottom + dy, area.y + area.height));
  if (edge.includes('n')) top = Math.min(bottom - min.height, Math.max(top + dy, area.y));
  return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
}
