// DeepSeek Key 取哪一份（纯逻辑，方便测试；读注册表在 win32/registry.ts）。
export type RegistryRead = { ok: true; value: string | null } | { ok: false };

/**
 * 进程环境里的 Key 是不是另外注入的（命令行、开发时设的），而不是从注册表的环境变量继承来的。
 * 由主进程在 TokenDock 启动时判断一次（isEnvKeyInjected），随初始化消息交给数据核心（setDeepSeekKeyInjected）；
 * 数据核心崩溃重启后沿用同一个判断（修 bug 分支审查第 1 轮第 1 条）。判断不了时按「继承来的」处理，以注册表为准。
 */
let envInjected = false;

export function isEnvKeyInjected(read: () => RegistryRead, processEnv: string | undefined): boolean {
  const env = processEnv?.trim() ? processEnv.trim() : null;
  const reg = read();
  return env !== null && reg.ok && reg.value !== env;
}

export function setDeepSeekKeyInjected(injected: boolean): void {
  envInjected = injected;
}

/**
 * 以注册表的当前值为准：用户删掉环境变量后立刻不再用（审查第 1 轮第 6 条）。
 * 只有启动时就确认是另外注入的 Key，或者注册表读不了时，才用进程环境里的。
 */
export function pickDeepSeekKey(read: () => RegistryRead, processEnv: string | undefined): string | null {
  const env = processEnv?.trim() ? processEnv.trim() : null;
  const reg = read();
  if (!reg.ok) return env;
  if (reg.value) return reg.value;
  return envInjected ? env : null;
}

/** 只给测试用。 */
export function resetDeepSeekKeyOrigin(): void {
  envInjected = false;
}
