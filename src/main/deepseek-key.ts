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

/** 只接受单行标量。注释前必须有分隔空白，引号内的空白保留到最后一起校验。 */
function parseKeyValue(raw: string): string | null {
  const match = raw.match(/^[ \t]*(?:"((?:[^"\\]|\\["\\])*)"|'((?:[^']|'')*)'|([^"' \t]+))(?:[ \t]+#.*)?[ \t]*$/);
  if (!match || match[3]?.startsWith('#')) return null;
  const value = match[1] !== undefined ? match[1].replace(/\\(["\\])/g, '$1')
    : match[2] !== undefined ? match[2].replace(/''/g, "'")
    : match[3]!;
  if (!/^[!-~]{1,512}$/.test(value) || /^(?:null|~)$/i.test(value) || /^[|>&*!{\[@\x60%]/.test(value)) return null;
  return value;
}

/** refs 的第一个字段确定直接子字段缩进，跳过更深的嵌套映射和块文本。 */
export function parseDshDeepSeekKey(yaml: string): string | null {
  let inRefs = false;
  let seenRefs = false;
  let childIndent: number | undefined;
  let keyLine = false;
  let key: string | null = null;
  for (const rawLine of yaml.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trimStart();
    if (!line || line.startsWith('#')) continue;
    const indent = rawLine.length - line.length;
    if (indent === 0) {
      inRefs = /^refs[ \t]*:[ \t]*(?:#.*)?$/.test(line);
      if (inRefs && seenRefs) return null;
      if (inRefs) seenRefs = true;
      continue;
    }
    if (!inRefs) continue;
    childIndent ??= indent;
    if (indent < childIndent || !rawLine.startsWith(' '.repeat(childIndent))) return null;
    if (indent > childIndent) {
      if (keyLine) return null; // 目标值有续行，不能只取第一行
      continue;
    }
    const match = line.match(/^DEEPSEEK_API_KEY[ \t]*:(.*)$/);
    keyLine = match !== null;
    if (!match) continue;
    if (key !== null) return null;
    key = parseKeyValue(match[1]!);
    if (key === null) return null;
  }
  return key;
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
