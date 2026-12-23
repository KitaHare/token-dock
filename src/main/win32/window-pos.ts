// 窗口定位：一律用实际像素调 SetWindowPos（Electron 的 setBounds 会把停靠栏窗口拉回工作区，见技术验证 appbar-move.json）。
import { win32 } from './ffi';

export interface PxRect { x: number; y: number; width: number; height: number }

const SWP_NOZORDER = 0x4;
const SWP_NOACTIVATE = 0x10;
const SWP_NOOWNERZORDER = 0x200;

export function setWindowRectPx(hwnd: number, r: PxRect): boolean {
  try {
    const x = Math.round(r.x);
    const y = Math.round(r.y);
    const width = Math.round(r.width);
    const height = Math.round(r.height);
    const flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
    const ok = Boolean(win32().SetWindowPos(hwnd, 0, x, y, width, height, flags));
    if (!ok) return false;
    // 跨不同 DPI 屏幕移动时，SetWindowPos 内同步触发 WM_DPICHANGED，Chromium 会按新旧缩放比二次缩放宽高；
    // 立即核对并补调一次 SetWindowPos 可在首帧前恢复精确像素尺寸。
    const actual = getWindowRectPx(hwnd);
    if (actual && (actual.x !== x || actual.y !== y || actual.width !== width || actual.height !== height)) {
      return Boolean(win32().SetWindowPos(hwnd, 0, x, y, width, height, flags));
    }
    return true;
  } catch {
    return false;
  }
}

export function getWindowRectPx(hwnd: number): PxRect | null {
  try {
    const rc: Record<string, number> = {};
    if (!win32().GetWindowRect(hwnd, rc)) return null;
    const left = rc.left ?? 0;
    const top = rc.top ?? 0;
    return { x: left, y: top, width: (rc.right ?? left) - left, height: (rc.bottom ?? top) - top };
  } catch {
    return null;
  }
}
