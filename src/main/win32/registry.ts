// 读注册表（只读）：系统透明效果开关、环境变量里的 DEEPSEEK_API_KEY。
// Key 只在内存里用一下，不缓存、不写日志、不落盘（C-002）。
import { isEnvKeyInjected, pickDeepSeekKey, readDshDeepSeekKey, type RegistryRead } from '../deepseek-key';
import { win32 } from './ffi';

// HKEY 是句柄，(LONG)0x80000001 在 64 位上符号扩展成负数
const HKEY_CURRENT_USER = -2147483647;
const HKEY_LOCAL_MACHINE = -2147483646;
const RRF_RT_REG_SZ = 0x2;
const RRF_RT_REG_DWORD = 0x10;
const ERROR_SUCCESS = 0;

function readString(hkey: number, subKey: string, name: string): string | null {
  const w = win32();
  const type = [0];
  const size = [0];
  // REG_EXPAND_SZ 会被自动展开成 REG_SZ
  if (w.RegGetValueW(hkey, subKey, name, RRF_RT_REG_SZ, type, null, size) !== ERROR_SUCCESS) return null;
  const n = size[0] ?? 0;
  if (n <= 2 || n > 64 * 1024) return null;
  const buf = Buffer.alloc(n);
  try {
    if (w.RegGetValueW(hkey, subKey, name, RRF_RT_REG_SZ, type, buf, size) !== ERROR_SUCCESS) return null;
    return buf.toString('utf16le', 0, Math.max(0, (size[0] ?? n) - 2)).replace(/\0+$/, '');
  } finally {
    buf.fill(0);
  }
}

function readDword(hkey: number, subKey: string, name: string): number | null {
  try {
    const w = win32();
    const type = [0];
    const size = [4];
    const buf = Buffer.alloc(4);
    if (w.RegGetValueW(hkey, subKey, name, RRF_RT_REG_DWORD, type, buf, size) !== ERROR_SUCCESS) return null;
    return buf.readUInt32LE(0);
  } catch {
    return null;
  }
}

/** Windows 设置 → 个性化 → 颜色 →「透明效果」。读不到时当作开着。 */
export function isTransparencyEnabled(): boolean {
  const v = readDword(HKEY_CURRENT_USER, 'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', 'EnableTransparency');
  return v !== 0;
}

/**
 * 每次现读 DEEPSEEK_API_KEY：用户环境变量 → 系统环境变量 → 本进程环境变量 → DSH 官配凭据（~/.dsh/.credentials.yaml）。
 * 用户新建环境变量或在 DSH 配置官 Key 后不用重启 TokenDock，点刷新就能生效。
 */
export function readDeepSeekKey(): string | null {
  return pickDeepSeekKey(readRegistryKey, process.env['DEEPSEEK_API_KEY']) ?? readDshDeepSeekKey();
}

/** 主进程启动时调一次：进程环境里的 Key 是不是另外注入的（只返回是 / 否，不保存 Key 本身）。 */
export function deepSeekKeyInjectedAtStartup(): boolean {
  try {
    return isEnvKeyInjected(readRegistryKey, process.env['DEEPSEEK_API_KEY']);
  } catch {
    return false;
  }
}

function readRegistryKey(): RegistryRead {
  try {
    const user = readString(HKEY_CURRENT_USER, 'Environment', 'DEEPSEEK_API_KEY');
    if (user?.trim()) return { ok: true, value: user.trim() };
    const system = readString(HKEY_LOCAL_MACHINE, 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'DEEPSEEK_API_KEY');
    return { ok: true, value: system?.trim() ? system.trim() : null };
  } catch {
    return { ok: false };
  }
}
