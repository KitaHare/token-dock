// macOS 下找运行中的 Antigravity 语言服务及其本机监听端口：
// 两步最小化扫描（与 Windows 版同等原则）：
// 1. 先用 `ps -ww -xo pid=,comm=` 只看当前用户的可执行文件名，筛出 language_server*；
// 2. 仅对这些候选 PID 用 `ps -ww -o pid=,command= -p ...` 取命令行检查 `--app_data_dir antigravity`；
// 3. 再用 `lsof -nP -i4TCP -sTCP:LISTEN` 确认 IPv4 回环/通配监听端口。
// 命令行只在内存里做正则匹配，不保存、不写日志。
import { execFile } from 'node:child_process';
import type { AntigravityServer } from '../../core/providers/antigravity';

const LANGUAGE_SERVER_COMM = /(?:^|\/)language_server[^/]*$/i;
const ANTIGRAVITY_DIR = /--app_data_dir(?:=|\s+)"?antigravity"?(\s|$)/;
// 只认可 IPv4 的 127.0.0.1 或 *(0.0.0.0) 监听套接字，与实际发往 http://127.0.0.1:<port> 的目标地址族一致（避免 IPv6 [::1] 同号端口误匹配）
const LSOF_LISTEN = /^\S+\s+(\d+)\s+\S+\s+\S+\s+IPv4\s+.*?\sTCP\s+(?:127\.0\.0\.1|\*):(\d+)\s+\(LISTEN\)\s*$/;
const EXEC_TIMEOUT_MS = 5_000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const MINIMAL_ENV = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };

export type ProcessRunner = (file: string, args: string[], options?: { allowExit1?: boolean }) => Promise<string>;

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

/** 第三步：解析 `lsof -nP -i4TCP -sTCP:LISTEN -a -p <pids>` 输出，得到 pid → IPv4 127.0.0.1/0.0.0.0 监听端口列表。 */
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

export async function listAntigravityServers(run: ProcessRunner = runFixed): Promise<AntigravityServer[]> {
  const commOut = await run('/bin/ps', ['-ww', '-xo', 'pid=,comm=']);
  const candidates = parsePsCommOutput(commOut);
  if (candidates.length === 0) return [];
  const cmdOut = await run('/bin/ps', ['-ww', '-o', 'pid=,command=', '-p', candidates.join(',')]);
  const pids = parsePsCommandOutput(cmdOut);
  if (pids.length === 0) return [];
  const lsofOut = await run('/usr/sbin/lsof', ['-nP', '-i4TCP', '-sTCP:LISTEN', '-a', '-p', pids.join(',')], { allowExit1: true });
  const ports = parseLsofOutput(lsofOut);
  return pids.map((pid) => ({ pid, listeningPorts: ports.get(pid) ?? [] }));
}
