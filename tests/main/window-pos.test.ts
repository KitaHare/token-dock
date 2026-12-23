import { beforeEach, describe, expect, it, vi } from 'vitest';

const SetWindowPos = vi.fn();
const GetWindowRect = vi.fn();

vi.mock('../../src/main/win32/ffi', () => ({
  win32: () => ({ SetWindowPos, GetWindowRect }),
}));

describe('win32 setWindowRectPx 跨 DPI 补正', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('同 DPI 屏幕下位置与尺寸一致时只调一次 SetWindowPos', async () => {
    const { setWindowRectPx } = await import('../../src/main/win32/window-pos');
    SetWindowPos.mockReturnValue(true);
    GetWindowRect.mockImplementation((_hwnd: number, rc: Record<string, number>) => {
      rc.left = 125;
      rc.top = 125;
      rc.right = 235;
      rc.bottom = 750;
      return true;
    });
    expect(setWindowRectPx(42, { x: 125, y: 125, width: 110, height: 625 })).toBe(true);
    expect(SetWindowPos).toHaveBeenCalledTimes(1);
  });

  it('跨 DPI 触发 WM_DPICHANGED 二次缩放时立即补调一次 SetWindowPos 恢复精确像素尺寸', async () => {
    const { setWindowRectPx } = await import('../../src/main/win32/window-pos');
    SetWindowPos.mockReturnValue(true);
    // 模拟 125% → 150% 首次调用后被系统放大成 158×900
    GetWindowRect.mockImplementation((_hwnd: number, rc: Record<string, number>) => {
      rc.left = 4018;
      rc.top = -491;
      rc.right = 4018 + 158;
      rc.bottom = -491 + 900;
      return true;
    });
    expect(setWindowRectPx(42, { x: 4018, y: -491, width: 132, height: 750 })).toBe(true);
    expect(SetWindowPos).toHaveBeenCalledTimes(2);
    expect(SetWindowPos).toHaveBeenNthCalledWith(2, 42, 0, 4018, -491, 132, 750, 0x214);
  });

  it('补调的 SetWindowPos 失败时返回 false', async () => {
    const { setWindowRectPx } = await import('../../src/main/win32/window-pos');
    SetWindowPos.mockReturnValueOnce(true).mockReturnValueOnce(false);
    GetWindowRect.mockImplementation((_hwnd: number, rc: Record<string, number>) => {
      Object.assign(rc, { left: 0, top: 0, right: 158, bottom: 900 });
      return true;
    });
    expect(setWindowRectPx(42, { x: 0, y: 0, width: 132, height: 750 })).toBe(false);
    expect(SetWindowPos).toHaveBeenCalledTimes(2);
  });

  it('首次 SetWindowPos 失败时直接返回 false 不补调', async () => {
    const { setWindowRectPx } = await import('../../src/main/win32/window-pos');
    SetWindowPos.mockReturnValue(false);
    expect(setWindowRectPx(42, { x: 0, y: 0, width: 100, height: 100 })).toBe(false);
    expect(SetWindowPos).toHaveBeenCalledTimes(1);
    expect(GetWindowRect).not.toHaveBeenCalled();
  });
});
