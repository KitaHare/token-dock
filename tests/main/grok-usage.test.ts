import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findGrokExe, grokHome, readGrokUsage, stopGrokUsage } from '../../src/main/core-host/grok-usage';
import { makeTempDirectory, removeTempDirectory } from '../fixtures/usage/fixtures';

let home: string;
beforeEach(() => { home = makeTempDirectory(); });
afterEach(() => removeTempDirectory(home));

it('只找命令行版：桌面版的目录里没有 bin 时返回 null，GROK_HOME 优先', async () => {
  mkdirSync(join(home, '.grok', 'agent-host-daemon'), { recursive: true });
  expect(findGrokExe({}, 'win32', home)).toBeNull();
  await expect(readGrokUsage(null)).resolves.toBeNull();
  mkdirSync(join(home, '.grok', 'bin'));
  writeFileSync(join(home, '.grok', 'bin', 'grok.exe'), '');
  expect(findGrokExe({}, 'win32', home)).toBe(join(home, '.grok', 'bin', 'grok.exe'));
  expect(findGrokExe({ GROK_HOME: join(home, 'elsewhere') }, 'win32', home)).toBeNull();
});

it('返回命令的输出；退出码不是 0、超时都抛错，不带命令的输出', async () => {
  const run = (script: string, ms = 10_000) => readGrokUsage(process.execPath, ['-e', script], ms);
  await expect(run('console.log("{}")')).resolves.toBe('{}\n');
  await expect(run('console.error("someone@example.com"); process.exit(1)')).rejects.toThrow(/^Grok 没有返回额度$/);
  await expect(run('setTimeout(() => {}, 30000)', 300)).rejects.toThrow(/^Grok 没有返回额度$/);
});

it('GROK_HOME 只认绝对路径，不到当前目录下找程序', () => {
  expect(grokHome({ GROK_HOME: home }, 'x')).toBe(home);
  for (const GROK_HOME of ['.', 'grok', '']) expect(grokHome({ GROK_HOME }, home)).toBe(join(home, '.grok'));
});

it('只传 grok 用得上的环境变量：没有密钥、Codex 的目录和相对的 GROK_HOME', async () => {
  const names = ['XAI_API_KEY', 'CODEX_HOME', 'GROK_HOME'] as const;
  const before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = 'x';
  const seen = () => readGrokUsage(process.execPath, ['-p', `['${names.join("','")}'].map((n) => process.env[n] ?? '-').join()`]);
  try {
    expect(await seen()).toBe('-,-,-\n');
    process.env['GROK_HOME'] = home;
    expect(await seen()).toBe(`-,-,${home}\n`);
  } finally {
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
});

it('退出时结束还在查的 grok', async () => {
  const pidFile = join(home, 'pid');
  const query = readGrokUsage(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`]);
  const stopped = expect(query).rejects.toThrow(/^Grok 没有返回额度$/);
  await vi.waitFor(() => expect(readFileSync(pidFile, 'utf8')).toMatch(/^\d+$/), 8_000);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  stopGrokUsage();
  await stopped;
  expect(() => process.kill(pid, 0)).toThrow();
});
