import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

async function run(script: string, arg: string, env: NodeJS.ProcessEnv = {}) {
  const worker = new Worker(resolve('scripts', script), {
    argv: [arg], stdout: true, stderr: true,
    env: { ...process.env, TOKENDOCK_UPDATE_TEST_BUILD: '0', ...env },
  });
  const exit = new Promise<number>((done, reject) => {
    worker.once('exit', done);
    worker.once('error', reject);
  });
  const [status, stdout, stderr] = await Promise.all([exit, text(worker.stdout), text(worker.stderr)]);
  return { status, stdout, stderr };
}

it('正式构建检查覆盖整个测试前缀及预加载脚本，打包自检也拒绝残留变量', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-check-build-'));
  const src = join(dir.path, 'src');
  const output = join(dir.path, 'out', 'preload');
  await mkdir(src);
  await mkdir(output, { recursive: true });
  const path = join(output, 'index.cjs');
  await writeFile(path, 'process.env.TOKENDOCK_UPDATE_TEST_SCHEDULE;');
  const scan = await run('check-network.mjs', src);
  expect(scan.status).toBe(1);
  expect(scan.stderr).toContain('out/preload/index.cjs 正式构建里有检查更新的测试开关');
  const archive = join(dir.path, 'app.asar');
  await writeFile(archive, 'TOKENDOCK_UPDATE_TEST_DEBUG_PORT');
  const check = await run('check-package.mjs', archive);
  expect(check.status).toBe(1);
  expect(check.stdout).toContain('正式包里有检查更新的测试开关');
});

it('运行时隐私扫描覆盖更新记录，报文件名和行号但不输出正文', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-check-privacy-'));
  await writeFile(join(dir.path, 'update-check.json'), '{"latestVersion":"synthetic@example.invalid"}');
  const scan = await run('check-privacy.mjs', '--runtime', { TOKENDOCK_DATA_DIR: dir.path });
  expect(scan.status).toBe(1);
  expect(scan.stderr).toContain('update-check.json:1');
  expect(scan.stderr).not.toContain('synthetic@example.invalid');
});
