// macOS 下找运行中的 Antigravity 语言服务及其本机监听端口：
// 1. 常规轮询（已有上次核验过的 PID 且未到 5 分钟全扫周期）：
//    仅针对缓存 PID 并行核验 `ps -o pid=,uid=,comm=`、`ps -o pid=,command=` 与 `lsof -nP -l -F ptn`，
//    省去每 20 秒一次的 `ps -xo` 全进程表枚举，同时每次轮询仍实时校验 UID、可执行文件名、命令行与 IPv4 LISTEN 端口归属；
//    一旦进程退出、命令行不符或无监听端口，立即在同一轮退回全量两步扫描。
// 2. 全量两步扫描（首次、无缓存或每 5 分钟兜底）：
//    先用 `ps -ww -xo pid=,comm=` 筛出当前用户的 language_server*，再仅对候选 PID 查命令行与 `lsof`。
// 命令行只在内存里做正则匹配，不保存、不写日志。
import { execFile } from 'node:child_process';
import type { AntigravityServer } from '../../core/providers/antigravity';

const LANGUAGE_SERVER_COMM = /(?:^|\/)language_server[^/]*$/i;
const ANTIGRAVITY_DIR = /--app_data_dir(?:=|\s+)"?antigravity"?(\s|$)/;
// 只认可 IPv4 的 127.0.0.1 或 *(0.0.0.0) 监听套接字，与实际发往 http://127.0.0.1:<port> 的目标地址族一致（避免 IPv6 [::1] 同号端口误匹配）
const LSOF_LISTEN = /^\S+\s+(\d+)\s+\S+\s+\S+\s+IPv4\s+.*?\sTCP\s+(?:127\.0\.0\.1|\*):(\d+)\s+\(LISTEN\)\s*$/;
const LSOF_FIELD_ADDR = /^n(?:127\.0\.0\.1|\*):(\d+)$/;
const EXEC_TIMEOUT_MS = 5_000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const MINIMAL_ENV = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };

/** 缓存 PID 命中期间每隔 5 分钟做一次全量扫描，兜底发现新开的第二个 Antigravity 实例。 */
export const FULL_SCAN_INTERVAL_MS = 5 * 60_000;

export type ProcessRunner = (file: string, args: string[], options?: { allowExit1?: boolean }) => Promise<string>;

export interface ListAntigravityOptions {
  now?: () => number;
  currentUid?: number;
  useCache?: boolean;
}

let cachedPids: number[] = [];
let lastFullScanAt = -Infinity;

export function resetAntigravityServerCache(): void {
  cachedPids = [];
  lastFullScanAt = -Infinity;
}

export function isLanguageServerComm(comm: string): boolean {
  return LANGUAGE_SERVER_COMM.test(comm.trim());
}

export function isAntigravityCommandLine(commandLine: string): boolean {
  return ANTIGRAVITY_DIR.test(commandLine);
}

/** 第一步：解析 `ps -ww -xo pid=,comm=` 输出，只返回可执行文件名以 language_server 开头的 PID。 */
export function parsePsCommOutput(output: string): number[] {
  const pids: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const comm = m[2] ?? '';
    if (Number.isInteger(pid) && pid > 0 && isLanguageServerComm(comm)) {
      pids.push(pid);
    }
  }
  return pids;
}

/** 快速核验：解析 `ps -ww -o pid=,uid=,comm= -p <pids>` 输出，校验当前用户 UID 与可执行文件名。 */
export function parsePsUidCommOutput(output: string, expectedUid?: number): number[] {
  const pids: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const uid = Number(m[2]);
    const comm = m[3] ?? '';
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (expectedUid !== undefined && uid !== expectedUid) continue;
    if (isLanguageServerComm(comm)) pids.push(pid);
  }
  return pids;
}

/** 第二步：解析 `ps -ww -o pid=,command= -p <pids>` 输出，只返回命令行带 `--app_data_dir antigravity` 的 PID。 */
export function parsePsCommandOutput(output: string): number[] {
  const pids: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const commandLine = m[2] ?? '';
    if (Number.isInteger(pid) && pid > 0 && isAntigravityCommandLine(commandLine)) {
      pids.push(pid);
    }
  }
  return pids;
}

/** 兼容解析表格格式的 `lsof -nP -i4TCP -sTCP:LISTEN -a -p <pids>` 输出。 */
export function parseLsofOutput(output: string): Map<number, number[]> {
  const result = new Map<number, number[]>();
  for (const line of output.split(/\r?\n/)) {
    const m = LSOF_LISTEN.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const port = Number(m[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(port) || port < 1 || port > 65_535) continue;
    const list = result.get(pid) ?? [];
    if (!list.includes(port)) list.push(port);
    result.set(pid, list);
  }
  return result;
}

/** 第三步：解析字段格式的 `lsof -nP -l -F ptn -i4TCP -sTCP:LISTEN -a -p <pids>` 输出，仅收 IPv4 127.0.0.1 / * 端口。 */
export function parseLsofFieldOutput(output: string): Map<number, number[]> {
  const result = new Map<number, number[]>();
  let pid = 0;
  let fdType = '';
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const tag = line[0];
    if (tag === 'p') {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
      fdType = '';
    } else if (tag === 'f') {
      fdType = '';
    } else if (tag === 't') {
      fdType = line.slice(1);
    } else if (tag === 'n' && pid > 0 && fdType === 'IPv4') {
      const m = LSOF_FIELD_ADDR.exec(line);
      if (!m) continue;
      const port = Number(m[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
      const list = result.get(pid) ?? [];
      if (!list.includes(port)) list.push(port);
      result.set(pid, list);
    }
  }
  return result;
}

function runFixed(file: string, args: string[], options?: { allowExit1?: boolean }): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER, encoding: 'utf8', env: MINIMAL_ENV },
      (err, stdout) => {
        if (err) {
          // 只有 lsof 的「退出码 1」（没有匹配套接字）可以照常处理 stdout；超时、超出 maxBuffer 或 ps 失败一律返回空字符串
          if (options?.allowExit1 && !err.killed && err.code === 1) return resolve(stdout ?? '');
          return resolve('');
        }
        resolve(stdout ?? '');
      },
    );
  });
}

const LSOF_ARGS = ['-nP', '-l', '-F', 'ptn', '-i4TCP', '-sTCP:LISTEN', '-a', '-p'] as const;

export async function listAntigravityServers(
  run: ProcessRunner = runFixed,
  options?: ListAntigravityOptions,
): Promise<AntigravityServer[]> {
  const useCache = options?.useCache ?? (run === runFixed);
  const now = (options?.now ?? Date.now)();
  const currentUid = options?.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);

  if (useCache && cachedPids.length > 0 && now - lastFullScanAt < FULL_SCAN_INTERVAL_MS) {
    const pidArg = cachedPids.join(',');
    const [commOut, cmdOut, lsofOut] = await Promise.all([
      run('/bin/ps', ['-ww', '-o', 'pid=,uid=,comm=', '-p', pidArg]),
      run('/bin/ps', ['-ww', '-o', 'pid=,command=', '-p', pidArg]),
      run('/usr/sbin/lsof', [...LSOF_ARGS, pidArg], { allowExit1: true }),
    ]);
    const validComm = new Set(parsePsUidCommOutput(commOut, currentUid));
    const validCmd = parsePsCommandOutput(cmdOut);
    const ports = parseLsofFieldOutput(lsofOut);
    const verified = validCmd.filter((pid) => validComm.has(pid) && (ports.get(pid)?.length ?? 0) > 0);
    if (verified.length > 0) {
      cachedPids = verified;
      return verified.map((pid) => ({ pid, listeningPorts: ports.get(pid) ?? [] }));
    }
    cachedPids = [];
  }

  const commOut = await run('/bin/ps', ['-ww', '-xo', 'pid=,comm=']);
  const candidates = parsePsCommOutput(commOut);
  if (candidates.length === 0) {
    if (useCache) {
      cachedPids = [];
      lastFullScanAt = now;
    }
    return [];
  }
  const cmdOut = await run('/bin/ps', ['-ww', '-o', 'pid=,command=', '-p', candidates.join(',')]);
  const pids = parsePsCommandOutput(cmdOut);
  if (pids.length === 0) {
    if (useCache) {
      cachedPids = [];
      lastFullScanAt = now;
    }
    return [];
  }
  const lsofOut = await run('/usr/sbin/lsof', [...LSOF_ARGS, pids.join(',')], { allowExit1: true });
  const ports = parseLsofFieldOutput(lsofOut);
  if (useCache) {
    cachedPids = pids.filter((pid) => (ports.get(pid)?.length ?? 0) > 0);
    lastFullScanAt = now;
  }
  return pids.map((pid) => ({ pid, listeningPorts: ports.get(pid) ?? [] }));
}
