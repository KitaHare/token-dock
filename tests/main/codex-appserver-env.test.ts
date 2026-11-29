import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { SpawnOptions } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { readCodexRateLimits } from '../../src/main/core-host/codex-appserver';

const spawn = vi.hoisted(() => vi.fn<(exe: string, args: string[], options: SpawnOptions) => unknown>());
vi.mock('node:child_process', () => ({ spawn }));

it('启动额度查询时显式传入白名单环境，不读取合成密钥的值', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  spawn.mockReturnValue(child);
  const pathName = process.platform === 'win32' ? 'PaTh' : 'PATH';
  const allowed = {
    [pathName]: 'synthetic-path',
    SystemRoot: 'synthetic-root',
    USERPROFILE: 'synthetic-profile',
    HTTPS_PROXY: 'http://127.0.0.1:9437',
    http_proxy: 'http://127.0.0.1:9438',
  };
  const parentEnv = process.env;
  try {
    process.env = {
      ...allowed, SYNTHETIC_OTHER_SETTING: 'synthetic-setting',
      LOGONSERVER: 'synthetic-logon', USERDOMAIN: 'synthetic-domain', USERNAME: 'synthetic-user',
    };
    Object.defineProperty(process.env, 'DEEPSEEK_API_KEY', {
      enumerable: true,
      get: () => { throw new Error('读取了合成密钥'); },
    });
    const result = readCodexRateLimits('synthetic-app-server.exe');
    child.emit('error', new Error('合成进程已退出'));
    await expect(result).resolves.toBeNull();
  } finally {
    process.env = parentEnv;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  const expected = process.platform === 'win32'
    ? { ...allowed, LOGONSERVER: '', USERDOMAIN: '', USERNAME: '' }
    : process.platform === 'darwin'
      ? { ...allowed, PATH: `/opt/homebrew/bin:/usr/local/bin:${allowed[pathName]}` }
      : allowed;
  expect(spawn).toHaveBeenCalledWith('synthetic-app-server.exe', ['app-server'], expect.objectContaining({ env: expected }));
});
