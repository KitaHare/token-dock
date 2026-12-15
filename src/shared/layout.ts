// 窗口尺寸常量：主进程（摆窗口、停靠栏厚度）和界面（CSS 变量）共用同一份，改一处两边一起变。
// 取值见 DESIGN.md；竖条 88 宽是第 02 轮设计稿 4 实测定的（放得下「100%/100%」+ 角标）。

/** 竖条宽度（逻辑像素）。 */
export const DOCK_WIDTH = 88;
/** 横条高度。 */
export const DOCK_HEIGHT = 56;
/** 悬停卡宽度。 */
export const CARD_WIDTH = 288;
/** 浮空时离屏幕边、悬停卡离小条都是 8。 */
export const GAP = 8;
/** 小条拖动到离工作区边缘 24 个逻辑像素内时吸附。 */
export const SNAP_THRESHOLD = 24;
/** 自动隐藏收起时贴屏幕边的细线尺寸。 */
export const EDGE_LINE_LENGTH = 120;
export const EDGE_LINE_THICKNESS = 6;
/** 设置窗口宽度。 */
export const SETTINGS_WIDTH = 440;

/**
 * 小条内容尺寸属于哪种摆法：浮空（一直在最上面、自动隐藏）按内容定尺寸，停靠栏由系统定尺寸。
 * 界面报告尺寸时带上它，主进程只用和当前摆法对得上的报告（切换摆法时不会拿旧尺寸摆一帧）。
 */
export function dockLayoutKey(orientation: string, layer: string): string {
  return `${orientation}/${layer === 'appbar' ? 'appbar' : 'float'}`;
}

/** 自动隐藏：鼠标在细线上停多久才出现、离开多久才收起（毫秒）。 */
export const AUTOHIDE_SHOW_DELAY = 120;
export const AUTOHIDE_HIDE_DELAY = 350;
/** 鼠标离开小条上某一家多久后收起悬停卡。 */
export const HOVER_HIDE_DELAY = 200;
