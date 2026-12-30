// 问本机 Grok Build 命令行要订阅额度：`grok usage --json`。它会临时拉起自己的后台服务，要 10–20 秒，偶尔超时。
import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { codexAppServerEnv } from './codex-appserver';

/** 比 Grok 自己的超时长，正常不会由这里中断。 */
const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 256 * 1024;

/** Grok 的数据目录。GROK_HOME 只认绝对路径，不到当前工作目录下找程序。 */
export function grokHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const custom = env['GROK_HOME'];
  return custom && isAbsolute(custom) ? custom : join(home, '.grok');
}

export function findGrokExe(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string | null {
  const name = platform === 'win32' ? 'grok.exe' : 'grok';
  const candidates = [join(grokHome(env, home), 'bin', name), ...(platform === 'win32' ? [] : [join(home, '.local', 'bin', name)])];
  return candidates.find((file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  }) ?? null;
}

const running = new Set<ChildProcess>();

/** 连它拉起的后台服务一起结束。Windows 上结束 grok 时后台服务会跟着退出（2026-12-28 实测）；别的系统结束整个进程组。 */
function stop(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' || child.pid === undefined) child.kill();
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // 已经退出了
  }
}

/** 退出 TokenDock 时调用，不留下还在查的 grok。 */
export function stopGrokUsage(): void {
  for (const child of running) stop(child);
}

function grokEnv(exe: string): NodeJS.ProcessEnv {
  const env = codexAppServerEnv(process.env, process.platform, exe);
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'CODEX_HOME') delete env[name];
  const custom = process.env['GROK_HOME'];
  if (custom && isAbsolute(custom)) env['GROK_HOME'] = custom;
  return env;
}

/** 没装返回 null；启动失败、超时、出错都抛错（调用方保留上次的值）。输出不写日志、不存。 */
export async function readGrokUsage(exe: string | null = findGrokExe(), args: string[] = ['usage', '--json'], timeoutMs = TIMEOUT_MS): Promise<string | null> {
  if (!exe) return null;
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env: grokEnv(exe), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
    running.add(child);
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(child);
      if (ok) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new Error('Grok 没有返回额度'));
    };
    const abort = () => {
      stop(child);
      finish(false);
    };
    const timer = setTimeout(abort, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) abort();
      else chunks.push(chunk);
    });
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}
