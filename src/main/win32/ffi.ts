// 所有 Windows 接口都从这里声明（koffi）。只在 Windows 上加载；声明一次、到处复用。
// 第 02 轮 PLAN.md 2.2：调 Windows 接口的代码都放在 src/main/win32/，好审查、好换。
// koffi 只在 Windows 上首次调用原生接口时加载，不在文件顶上 import：
// 这样 win32/* 被别的文件 import 也不会碰 koffi，macOS 包里可以不带它这个原生模块（#5 第 3 项）。
import { createRequire } from 'node:module';

// koffi 声明出来的函数参数类型由声明字符串决定，这里统一按宽松的函数类型用
type Fn = (...args: unknown[]) => unknown;

let cache: ReturnType<typeof declare> | null = null;

function optional(bind: () => Fn): Fn | null {
  try {
    return bind();
  } catch {
    return null;
  }
}

function loadKoffi() {
  return createRequire(import.meta.url)('koffi') as typeof import('koffi');
}

function declare() {
  const koffi = loadKoffi();
  const user32 = koffi.load('user32.dll');
  const shell32 = koffi.load('shell32.dll');
  const dwmapi = koffi.load('dwmapi.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const advapi32 = koffi.load('advapi32.dll');
  const ntdll = koffi.load('ntdll.dll');
  const iphlpapi = koffi.load('iphlpapi.dll');

  const RECT = koffi.struct('TD_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
  const APPBARDATA = koffi.struct('TD_APPBARDATA', {
    cbSize: 'uint32', hWnd: 'intptr_t', uCallbackMessage: 'uint32', uEdge: 'uint32', rc: RECT, lParam: 'intptr_t',
  });
  const ACCENT_POLICY = koffi.struct('TD_ACCENT_POLICY', { AccentState: 'int', AccentFlags: 'int', GradientColor: 'uint32', AnimationId: 'int' });
  const WCADATA = koffi.struct('TD_WCADATA', { Attrib: 'int', pvData: 'void *', cbData: 'size_t' });
  const PROCESSENTRY32W = koffi.struct('TD_PROCESSENTRY32W', {
    dwSize: 'uint32', cntUsage: 'uint32', th32ProcessID: 'uint32', th32DefaultHeapID: 'uintptr_t', th32ModuleID: 'uint32',
    cntThreads: 'uint32', th32ParentProcessID: 'uint32', pcPriClassBase: 'int32', dwFlags: 'uint32', szExeFile: koffi.array('char16_t', 260),
  });
  const SYSTEM_POWER_STATUS = koffi.struct('TD_SYSTEM_POWER_STATUS', {
    ACLineStatus: 'uint8', BatteryFlag: 'uint8', BatteryLifePercent: 'uint8', SystemStatusFlag: 'uint8',
    BatteryLifeTime: 'uint32', BatteryFullLifeTime: 'uint32',
  });

  return {
    RECT, APPBARDATA, ACCENT_POLICY, WCADATA, PROCESSENTRY32W, SYSTEM_POWER_STATUS,
    // 这两个是可选的：没公开的磨砂接口哪天被 Windows 更新拿掉、或者老系统没有圆角接口时，只影响它自己（走退路 / 直角），
    // 窗口定位和停靠栏照常能用（审查第 1 轮第 8 条）
    SetWindowCompositionAttribute: optional(() => user32.func('bool __stdcall SetWindowCompositionAttribute(intptr_t hwnd, TD_WCADATA *data)') as Fn),
    DwmSetWindowAttribute: optional(() => dwmapi.func('int32_t __stdcall DwmSetWindowAttribute(intptr_t hwnd, uint32_t attr, _In_ int32_t *value, uint32_t size)') as Fn),
    SetWindowPos: user32.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)') as Fn,
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr_t hWnd, _Out_ TD_RECT *rc)') as Fn,
    SHAppBarMessage: shell32.func('uintptr_t __stdcall SHAppBarMessage(uint32_t dwMessage, _Inout_ TD_APPBARDATA *pData)') as Fn,
    CreateToolhelp32Snapshot: kernel32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)') as Fn,
    Process32FirstW: kernel32.func('bool __stdcall Process32FirstW(intptr_t snap, _Inout_ TD_PROCESSENTRY32W *entry)') as Fn,
    Process32NextW: kernel32.func('bool __stdcall Process32NextW(intptr_t snap, _Inout_ TD_PROCESSENTRY32W *entry)') as Fn,
    OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)') as Fn,
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t h)') as Fn,
    GetSystemPowerStatus: kernel32.func('bool __stdcall GetSystemPowerStatus(_Out_ TD_SYSTEM_POWER_STATUS *status)') as Fn,
    NtQueryInformationProcess: ntdll.func('int32_t __stdcall NtQueryInformationProcess(intptr_t h, int cls, void *buf, uint32_t len, _Out_ uint32_t *retLen)') as Fn,
    GetExtendedTcpTable: iphlpapi.func('uint32_t __stdcall GetExtendedTcpTable(void *table, _Inout_ uint32_t *size, bool sort, uint32_t af, int cls, uint32_t reserved)') as Fn,
    RegGetValueW: advapi32.func('int32_t __stdcall RegGetValueW(intptr_t hkey, str16 subKey, str16 value, uint32_t flags, _Out_ uint32_t *type, void *data, _Inout_ uint32_t *cb)') as Fn,
    sizeof: (t: unknown) => koffi.sizeof(t as Parameters<typeof koffi.sizeof>[0]),
    alloc: (t: unknown, n: number) => koffi.alloc(t as Parameters<typeof koffi.alloc>[0], n),
    encode: (p: unknown, t: unknown, v: unknown) => koffi.encode(p as never, t as never, v as never),
  };
}

export function win32() {
  if (process.platform !== 'win32') throw new Error('只支持 Windows');
  cache ??= declare();
  return cache;
}

const WTS_CURRENT_SESSION = 0xffffffff;
const WTSSessionInfoEx = 25;
// WTSINFOEXW 的 Data 按 8 字节对齐，Level 1 的 SessionFlags 在 Data 内偏移 8 字节。
const SESSION_FLAGS_OFFSET = 8 + 8;

// 单独绑定，WTS 不可用时不影响其他窗口接口。只缓存函数，每次都重新查询。
function declareSessionQuery() {
  const koffi = loadKoffi();
  const wts = koffi.load('wtsapi32.dll');
  const query = wts.func('int32_t __stdcall WTSQuerySessionInformationW(void *server, uint32_t session, int infoClass, _Out_ void **buffer, _Out_ uint32_t *bytes)');
  const free = wts.func('void __stdcall WTSFreeMemory(void *buffer)');
  return (): boolean | null => {
    const buffer: [bigint | null] = [null];
    const bytes: [number] = [0];
    try {
      if (!query(null, WTS_CURRENT_SESSION, WTSSessionInfoEx, buffer, bytes) || !buffer[0]) return null;
      if (bytes[0] < SESSION_FLAGS_OFFSET + 4 || koffi.decode(buffer[0], 0, 'uint32_t') !== 1) return null;
      const flags = koffi.decode(buffer[0], SESSION_FLAGS_OFFSET, 'int32_t');
      return flags === 0 ? true : flags === 1 ? false : null;
    } finally {
      if (buffer[0]) free(buffer[0]);
    }
  };
}

let querySession: ReturnType<typeof declareSessionQuery> | null = null;

/** 当前会话是否锁定，无法确认时返回 null。 */
export function isSessionLocked(): boolean | null {
  if (process.platform !== 'win32') return null;
  try {
    querySession ??= declareSessionQuery();
    return querySession();
  } catch {
    return null;
  }
}

/** Electron 窗口的 HWND（数字）。 */
export function hwndOf(win: { getNativeWindowHandle(): Buffer }): number {
  return Number(win.getNativeWindowHandle().readBigUInt64LE(0));
}
