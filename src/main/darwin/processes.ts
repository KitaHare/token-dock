// macOS 下找运行中的 Antigravity 语言服务及其本机监听端口：
// 双重校验与 Windows 版一致（进程名以 language_server 开头、命令行含 --app_data_dir antigravity，且端口确实被该进程监听）。
// 命令行里可能含本机令牌，只在内存里做正则匹配，不保存、不写日志。
import { execFile } from 'node:child_process';
import type { AntigravityServer } from '../../core/providers/antigravity';

const ANTIGRAVITY_DIR = /--app_data_dir(?:=|\s+)"?antigravity"?(\s|$)/;
const LANGUAGE_SERVER_EXE = /(?:^|\/)language_server[^/\s]*(?=\s|$)/i;
// 只认可 IPv4 的 127.0.0.1 或 *(0.0.0.0) 监听套接字，与实际发往 http://127.0.0.1:<port> 的目标地址族一致（避免 IPv6 [::1] 同号端口误匹配）
const LSOF_LISTEN = /^\S+\s+(\d+)\s+\S+\s+\S+\s+IPv4\s+.*?\sTCP\s+(?:127\.0\.0\.1|\*):(\d+)\s+\(LISTEN\)\s*$/;
const EXEC_TIMEOUT_MS = 5_000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;

export function isAntigravityCommandLine(commandLine: string): boolean {
  return LANGUAGE_SERVER_EXE.test(commandLine) && ANTIGRAVITY_DIR.test(commandLine);
}

/** 解析 `ps -axo pid=,command=` 输出，只返回匹配 Antigravity 语言服务的 PID。 */
export function parsePsOutput(output: string): number[] {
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

/** 解析 `lsof -nP -i4TCP -sTCP:LISTEN -a -p <pids>` 输出，得到 pid → IPv4 127.0.0.1/0.0.0.0 监听端口列表。 */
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

function runFixed(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER, encoding: 'utf8' }, (err, stdout) => {
      // lsof 在没有匹配套接字时会返回退出码 1，此时 stdout 为空，不当成异常抛出
      if (err && !stdout) return resolve('');
      resolve(stdout ?? '');
    });
  });
}

export async function listAntigravityServers(): Promise<AntigravityServer[]> {
  const psOut = await runFixed('/bin/ps', ['-axo', 'pid=,command=']);
  const pids = parsePsOutput(psOut);
  if (pids.length === 0) return [];
  const lsofOut = await runFixed('/usr/sbin/lsof', ['-nP', '-i4TCP', '-sTCP:LISTEN', '-a', '-p', pids.join(',')]);
  const ports = parseLsofOutput(lsofOut);
  return pids.map((pid) => ({ pid, listeningPorts: ports.get(pid) ?? [] }));
}
