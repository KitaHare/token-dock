import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { findGrokExe, readGrokUsage } from '../../src/main/core-host/grok-usage';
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

it('不把密钥类环境变量传给它', async () => {
  process.env['XAI_API_KEY'] = 'secret';
  try {
    expect(await readGrokUsage(process.execPath, ['-p', 'String(process.env.XAI_API_KEY)'])).toBe('undefined\n');
  } finally {
    delete process.env['XAI_API_KEY'];
  }
});
