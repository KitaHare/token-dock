// 磨砂玻璃和窗口圆角（技术验证 evidence/spike/REPORT.md 第 5、6 节）。
// 磨砂 = 系统把背后模糊（ACCENT_ENABLE_BLURBEHIND，AccentFlags 0、底色 0，系统自己不画底色），界面再叠一层透明深色。
import { win32 } from './ffi';

const WCA_ACCENT_POLICY = 19;
const ACCENT_DISABLED = 0;
const ACCENT_ENABLE_BLURBEHIND = 3;
const DWMWA_WINDOW_CORNER_PREFERENCE = 33;
const DWMWCP_DONOTROUND = 1;
const DWMWCP_ROUND = 2;

function setAccent(hwnd: number, state: number): boolean {
  const w = win32();
  if (!w.SetWindowCompositionAttribute) return false;
  const p = w.alloc(w.ACCENT_POLICY, 1);
  w.encode(p, w.ACCENT_POLICY, { AccentState: state, AccentFlags: 0, GradientColor: 0, AnimationId: 0 });
  return Boolean(w.SetWindowCompositionAttribute(hwnd, { Attrib: WCA_ACCENT_POLICY, pvData: p, cbData: w.sizeof(w.ACCENT_POLICY) }));
}

/** 开磨砂；返回接口是否成功。 */
export function enableFrosted(hwnd: number): boolean {
  try {
    return setAccent(hwnd, ACCENT_ENABLE_BLURBEHIND);
  } catch {
    return false;
  }
}

/** 关磨砂（退路：只剩界面叠的半透明深色）。 */
export function disableFrosted(hwnd: number): void {
  try {
    setAccent(hwnd, ACCENT_DISABLED);
  } catch {
    // 关不掉也不影响使用
  }
}

/** 系统圆角：round = Windows 自带的 8 圆角，否则直角。Windows 10 上没有这个接口，返回 false。 */
export function setCorners(hwnd: number, round: boolean): boolean {
  try {
    const set = win32().DwmSetWindowAttribute;
    return set !== null && set(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, [round ? DWMWCP_ROUND : DWMWCP_DONOTROUND], 4) === 0;
  } catch {
    return false;
  }
}

/** 节能模式开着时 Windows 会关掉透明效果（SYSTEM_POWER_STATUS.SystemStatusFlag = 1）。 */
export function isEnergySaverOn(): boolean {
  try {
    const s: Record<string, number> = {};
    if (!win32().GetSystemPowerStatus(s)) return false;
    return s.SystemStatusFlag === 1;
  } catch {
    return false;
  }
}
