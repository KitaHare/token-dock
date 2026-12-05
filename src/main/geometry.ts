// 窗口摆放的几何计算（逻辑像素）。纯函数，单元测试覆盖；主进程拿结果去摆窗口。
import type { AnchorRect, DockOrientation, ResizeEdge } from '../shared/contracts';
import { EDGE_LINE_LENGTH, EDGE_LINE_THICKNESS, GAP } from '../shared/layout';

export interface Rect { x: number; y: number; width: number; height: number }
export interface Point { x: number; y: number }

const inside = (p: Point, r: Rect) => p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/** 「一直在最上面」和自动隐藏展开时：竖条离右边 8、垂直居中；横条离顶边 8、水平居中。 */
export function floatingDockRect(o: DockOrientation, workArea: Rect, size: { width: number; height: number }): Rect {
  const { width, height } = size;
  if (o === 'right') {
    return { x: workArea.x + workArea.width - GAP - width, y: workArea.y + Math.round((workArea.height - height) / 2), width, height };
  }
  return { x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + GAP, width, height };
}

/** 悬停卡放不下时最矮也留这么高（工作区再矮就不管了）。 */
const CARD_MIN_HEIGHT = 120;

/**
 * 悬停卡：竖条时放在小条左边、对着那一家垂直居中；横条时放在小条下面、水平居中。都不出工作区。
 * 内容比能用的高度还高（屏幕矮、会话多）时，卡片只给能用的高度，卡片里面滚动；横条时不压住小条。
 */
export function cardRect(o: DockOrientation, dock: Rect, anchor: AnchorRect, size: { width: number; height: number }, workArea: Rect): Rect {
  const { width } = size;
  // 先定卡片顶边最高能放在哪（横条：小条下面，工作区上沿更低时从上沿算，比如同一边还有别的停靠栏），再算能用多高
  const top = o === 'right' ? workArea.y + GAP : Math.max(dock.y + dock.height + GAP, workArea.y + GAP);
  const room = workArea.y + workArea.height - GAP - top;
  const height = Math.min(size.height, Math.max(room, CARD_MIN_HEIGHT));
  let x: number;
  let y: number;
  if (o === 'right') {
    x = dock.x - GAP - width;
    y = dock.y + anchor.y + anchor.height / 2 - height / 2;
  } else {
    x = dock.x + anchor.x + anchor.width / 2 - width / 2;
    y = dock.y + dock.height + GAP;
  }
  x = Math.max(workArea.x + GAP, Math.min(x, workArea.x + workArea.width - GAP - width));
  y = Math.max(workArea.y + GAP, Math.min(y, workArea.y + workArea.height - GAP - height));
  return { x: Math.round(x), y: Math.round(y), width, height };
}

/** 自动隐藏收起时的细线：贴屏幕物理边、在工作区里居中（顶部统一贴 bounds.y，避免全屏悬空与甩顶难触发）。 */
export function edgeLineRect(o: DockOrientation, bounds: Rect, workArea: Rect): Rect {
  if (o === 'right') {
    return { x: bounds.x + bounds.width - EDGE_LINE_THICKNESS, y: workArea.y + Math.round((workArea.height - EDGE_LINE_LENGTH) / 2), width: EDGE_LINE_THICKNESS, height: EDGE_LINE_LENGTH };
  }
  return { x: workArea.x + Math.round((workArea.width - EDGE_LINE_LENGTH) / 2), y: bounds.y, width: EDGE_LINE_LENGTH, height: EDGE_LINE_THICKNESS };
}

/**
 * 细线所在的窗口：Windows 不让这种窗口窄于 30、矮于 36（逻辑像素），所以窗口比线宽，
 * 线只画在贴屏幕边的那 6 像素（styles.css .edge-line），其余透明、鼠标穿透。
 */
export const EDGE_WINDOW_MIN = { width: 30, height: 36 };
export function edgeWindowRect(o: DockOrientation, bounds: Rect, workArea: Rect): Rect {
  const line = edgeLineRect(o, bounds, workArea);
  if (o === 'right') return { ...line, x: line.x + line.width - EDGE_WINDOW_MIN.width, width: EDGE_WINDOW_MIN.width };
  return { ...line, height: EDGE_WINDOW_MIN.height };
}

/** 只有鼠标在细线那一段上才算碰到（屏幕四角和标题栏不误触；设计稿 draft-5、Gemini 审稿第 2 条）。 */
export function inHotZone(o: DockOrientation, p: Point, bounds: Rect, workArea: Rect): boolean {
  return inside(p, edgeLineRect(o, bounds, workArea));
}

/**
 * 展开后的「安全区」：小条 + 它和屏幕边之间那 8px 空隙 + 悬停卡（含卡和小条之间的空隙）。鼠标在里面就不收起。
 */
export function inSafeZone(o: DockOrientation, p: Point, dock: Rect, bounds: Rect, card: Rect | null): boolean {
  const toEdge: Rect = o === 'right'
    ? { x: dock.x, y: dock.y, width: bounds.x + bounds.width - dock.x, height: dock.height }
    : { x: dock.x, y: bounds.y, width: dock.width, height: dock.y + dock.height - bounds.y };
  if (inside(p, toEdge)) return true;
  if (!card) return false;
  if (inside(p, card)) return true;
  // 卡和小条之间的空隙
  const gap: Rect = o === 'right'
    ? { x: card.x + card.width, y: Math.max(card.y, dock.y), width: dock.x - (card.x + card.width), height: Math.min(card.y + card.height, dock.y + dock.height) - Math.max(card.y, dock.y) }
    : { x: Math.max(card.x, dock.x), y: dock.y + dock.height, width: Math.min(card.x + card.width, dock.x + dock.width) - Math.max(card.x, dock.x), height: card.y - (dock.y + dock.height) };
  return gap.width >= 0 && gap.height >= 0 && inside(p, gap);
}

/**
 * 逻辑像素 → 实际像素。窗口必须正好包住内容（留一点透明边就会被系统糊成一块），所以宽高往上取整。
 */
export function toPx(r: Rect, scale: number): Rect {
  const x = Math.round(r.x * scale);
  const y = Math.round(r.y * scale);
  return { x, y, width: Math.ceil(r.width * scale - 0.01), height: Math.ceil(r.height * scale - 0.01) };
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
