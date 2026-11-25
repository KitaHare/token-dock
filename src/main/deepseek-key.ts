// DeepSeek Key 取哪一份（纯逻辑，方便测试；读注册表在 win32/registry.ts）。
export type RegistryRead = { ok: true; value: string | null } | { ok: false };

/** 进程启动时继承的 Key 是不是从注册表里的环境变量来的（第一次读时判断一次）。 */
let envCameFromRegistry: boolean | null = null;

/**
 * 以注册表的当前值为准：用户删掉环境变量后立刻不再用（审查第 1 轮第 6 条）。
 * 只有进程环境里的 Key 不是从注册表继承来的（比如命令行注入），或者注册表读不了时，才用进程环境里的。
 */
export function pickDeepSeekKey(read: () => RegistryRead, processEnv: string | undefined): string | null {
  const env = processEnv?.trim() ? processEnv.trim() : null;
  const reg = read();
  if (envCameFromRegistry === null) envCameFromRegistry = env !== null && reg.ok && reg.value === env;
  if (!reg.ok) return env;
  if (reg.value) return reg.value;
  return envCameFromRegistry ? null : env;
}

/** 只给测试用：重置「启动时继承的 Key 从哪来」的判断。 */
export function resetDeepSeekKeyOrigin(): void {
  envCameFromRegistry = null;
}
