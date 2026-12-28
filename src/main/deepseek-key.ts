// DeepSeek Key 取哪一份（纯逻辑，方便测试；读注册表在 win32/registry.ts）。
// 环境变量未配置时，可只读兜底读取 DeepSeek 官方 Harness（~/.dsh/.credentials.yaml 的 refs.DEEPSEEK_API_KEY）。
// Key 只在内存里用一下，不缓存、不写日志、不落盘（C-002）。
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type RegistryRead = { ok: true; value: string | null } | { ok: false };

const MAX_CREDENTIALS_BYTES = 64 * 1024;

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

/** 从 DSH 的 .credentials.yaml 文本中只提取顶层 refs 下的 DEEPSEEK_API_KEY（不依赖第三方 YAML 解析器）。 */
export function parseDshDeepSeekKey(yaml: string): string | null {
  let inRefs = false;
  for (const rawLine of yaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      inRefs = /^refs\s*:\s*(?:#.*)?$/.test(trimmed);
      continue;
    }
    if (!inRefs) continue;
    const match = trimmed.match(/^DEEPSEEK_API_KEY\s*:\s*(.*)$/);
    if (!match) continue;
    let value = match[1]!.trim();
    if (!value) return null;
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1).replace(/''/g, "'").trim();
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (!value || value === 'null' || value === '~') return null;
    return value;
  }
  return null;
}

/**
 * 只读兜底：从 DeepSeek 官方 Harness（~/.dsh/.credentials.yaml，支持 DSH_HOME）读取 refs.DEEPSEEK_API_KEY。
 * 拒绝符号链接与过大文件；POSIX 下校验文件属主为当前用户。
 */
export function readDshDeepSeekKey(dshHome?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const home = dshHome?.trim() || env['DSH_HOME']?.trim() || join(homedir(), '.dsh');
  const file = join(home, '.credentials.yaml');
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CREDENTIALS_BYTES) return null;
    if (process.platform !== 'win32' && st.uid !== process.getuid?.()) return null;
    return parseDshDeepSeekKey(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 只给测试用。 */
export function resetDeepSeekKeyOrigin(): void {
  envInjected = false;
}
