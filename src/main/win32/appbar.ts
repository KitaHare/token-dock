// 「占一条屏幕边」：注册成 Windows 的停靠栏（AppBar），其他窗口最大化时会让开。
// 所有退出路径都要注销，否则屏幕边会留一条空白（第 01 轮 PLAN.md 2.7）。
import { win32 } from './ffi';
import type { PxRect } from './window-pos';

const ABM_NEW = 0x0;
const ABM_REMOVE = 0x1;
const ABM_QUERYPOS = 0x2;
const ABM_SETPOS = 0x3;
export const ABE_TOP = 1;
export const ABE_RIGHT = 2;
export const APPBAR_CALLBACK = 0x8000 + 100; // WM_APP + 100
export const ABN_POSCHANGED = 1;
export const ABN_FULLSCREENAPP = 2;

type Rc = { left: number; top: number; right: number; bottom: number };

export class AppBar {
  private data: { cbSize: number; hWnd: number; uCallbackMessage: number; uEdge: number; rc: Rc; lParam: number } | null = null;

  constructor(private readonly hwnd: number) {}

  get registered(): boolean {
    return this.data !== null;
  }

  register(): boolean {
    if (this.data) return true;
    const w = win32();
    const data = { cbSize: w.sizeof(w.APPBARDATA), hWnd: this.hwnd, uCallbackMessage: APPBAR_CALLBACK, uEdge: ABE_RIGHT, rc: { left: 0, top: 0, right: 0, bottom: 0 }, lParam: 0 };
    try {
      if (!w.SHAppBarMessage(ABM_NEW, data)) return false;
    } catch {
      return false;
    }
    this.data = data;
    return true;
  }

  /**
   * 向系统要一条边：monitor 是整块屏幕（实际像素），thickness 是小条的厚度（实际像素）。
   * 返回系统最终给的矩形（会避开任务栏、别的停靠栏）。
   */
  place(edge: typeof ABE_TOP | typeof ABE_RIGHT, monitor: PxRect, thickness: number): PxRect | null {
    if (!this.data) return null;
    const w = win32();
    const rc: Rc = { left: monitor.x, top: monitor.y, right: monitor.x + monitor.width, bottom: monitor.y + monitor.height };
    if (edge === ABE_RIGHT) rc.left = rc.right - thickness;
    else rc.bottom = rc.top + thickness;
    this.data.uEdge = edge;
    this.data.rc = rc;
    w.SHAppBarMessage(ABM_QUERYPOS, this.data);
    // QUERYPOS 只会挪开被占的部分，厚度按自己的重新定
    const q = { ...this.data.rc };
    if (edge === ABE_RIGHT) q.left = q.right - thickness;
    else q.bottom = q.top + thickness;
    this.data.rc = q;
    w.SHAppBarMessage(ABM_SETPOS, this.data);
    const s = this.data.rc;
    return { x: s.left, y: s.top, width: s.right - s.left, height: s.bottom - s.top };
  }

  remove(): void {
    if (!this.data) return;
    try {
      win32().SHAppBarMessage(ABM_REMOVE, this.data);
    } catch {
      // 进程要退出了，尽力而为
    }
    this.data = null;
  }
}
