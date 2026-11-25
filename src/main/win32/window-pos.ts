// 窗口定位：一律用实际像素调 SetWindowPos（Electron 的 setBounds 会把停靠栏窗口拉回工作区，见技术验证 appbar-move.json）。
import { win32 } from './ffi';

export interface PxRect { x: number; y: number; width: number; height: number }

const SWP_NOZORDER = 0x4;
const SWP_NOACTIVATE = 0x10;
const SWP_NOOWNERZORDER = 0x200;

export function setWindowRectPx(hwnd: number, r: PxRect): boolean {
  try {
    return Boolean(win32().SetWindowPos(hwnd, 0, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height), SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER));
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
