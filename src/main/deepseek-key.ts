// DeepSeek Key 取哪一份（纯逻辑，方便测试；读注册表在 win32/registry.ts）。
export type RegistryRead = { ok: true; value: string | null } | { ok: false };

/**
 * 进程环境里的 Key 是不是另外注入的（命令行、开发时设的），而不是从注册表的环境变量继承来的。
 * 在数据核心进程一启动就判断一次（审查第 2 轮第 4 条：等到第一次查余额才判断，那时用户可能已经删了或换了变量）。
 * 判断不了时按「继承来的」处理，以注册表的当前值为准。
 */
let envInjected = false;

export function noteDeepSeekKeyOrigin(read: () => RegistryRead, processEnv: string | undefined): void {
  const env = processEnv?.trim() ? processEnv.trim() : null;
  const reg = read();
  envInjected = env !== null && reg.ok && reg.value !== env;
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
