// 问本机 Grok Build 命令行要订阅额度：`grok usage --json`。它会临时拉起自己的后台服务，要 10–20 秒，偶尔超时。
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexAppServerEnv } from './codex-appserver';

/** 比 Grok 自己的超时长，正常不会由这里中断。 */
const TIMEOUT_MS = 60_000;

export function findGrokExe(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string | null {
  const name = platform === 'win32' ? 'grok.exe' : 'grok';
  const candidates = [join(env['GROK_HOME'] || join(home, '.grok'), 'bin', name), ...(platform === 'win32' ? [] : [join(home, '.local', 'bin', name)])];
  return candidates.find((file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  }) ?? null;
}

/** 没装返回 null；启动失败、超时、出错都抛错（调用方保留上次的值）。输出不写日志、不存。 */
export async function readGrokUsage(exe: string | null = findGrokExe(), args: string[] = ['usage', '--json'], timeoutMs = TIMEOUT_MS): Promise<string | null> {
  if (!exe) return null;
  const env = codexAppServerEnv(process.env, process.platform, exe);
  if (process.env['GROK_HOME']) env['GROK_HOME'] = process.env['GROK_HOME'];
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { env, timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(new Error('Grok 没有返回额度'));
      else resolve(stdout);
    });
    child.stdin?.end();
  });
}
