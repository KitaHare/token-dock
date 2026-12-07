import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

async function scan(root: string, env?: NodeJS.ProcessEnv) {
  const worker = new Worker(resolve('scripts/check-network.mjs'), { argv: [root], stdout: true, stderr: true, env });
  const exit = new Promise<number>((done, reject) => {
    worker.once('exit', done);
    worker.once('error', reject);
  });
  const [status, stdout, stderr] = await Promise.all([exit, text(worker.stdout), text(worker.stderr)]);
  return { status, stdout, stderr };
}

it('临时源码里的 fetch( 返回退出码 1 并标出文件和行', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await writeFile(join(dir.path, 'request.ts'), [
    '// fetch(url) 只是注释',
    '/* net.request(url)',
    '   XMLHttpRequest */',
    'const url = "https://example.invalid"; fetch(url);',
  ].join('\r\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/request\.ts:4 /);
  expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(1);
});

it('报告全部禁用调用和网络模块导入，包括 TSX 和跨注释的调用', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  const source = [
    "import type { Server } from 'node:http';",
    "import 'node:https';",
    "const sockets = import('node:net');",
    "require('http');",
    "export { get } from 'https';",
    "import 'net';",
    'net.fetch(url);',
    'net /* some comment */ . request(url);',
    'http.request(url);',
    'https.request(url);',
    'new WebSocket(url);',
    'new XMLHttpRequest();',
    'new EventSource(url);',
    'const template = `https://example.invalid/${globalThis.fetch /* test */ (url)}`;',
    'const view = <span>{fetch(url)}</span>;',
  ];
  await writeFile(join(dir.path, 'violations.tsx'), source.join('\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(source.length);
  for (const line of source.keys()) {
    expect(result.stderr).toContain('violations.tsx:' + (line + 1) + ' ');
  }
});

it('跳过注释、白名单入口、非 TypeScript 文件，干净时只输出一行', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await mkdir(join(dir.path, 'core', 'net'), { recursive: true });
  await mkdir(join(dir.path, 'main', 'net', 'inner'), { recursive: true });
  await writeFile(join(dir.path, 'core', 'net', 'guarded-fetch.ts'), 'fetch(url);\n');
  await writeFile(join(dir.path, 'main', 'net', 'inner', 'transport.ts'), 'net.fetch(url);\n');
  await writeFile(join(dir.path, 'skip.js'), 'new WebSocket(url);\n');
  await writeFile(join(dir.path, 'clean.ts'), [
    "// import 'node:http';",
    '/* net.fetch(url)',
    '   net.request(url) */',
    'const url = "https://example.invalid";',
    'const raw = "/* quote */";',
    'const label = `https://example.invalid/${1 /* fetch(url) */}`;',
  ].join('\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout.trimEnd()).toBe('联网检查通过');
});

it('.tsx 里 JSX 文案带英文撇号时，后面的 fetch( 也能查出来（审查第 2 轮第 9 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await writeFile(join(dir.path, 'View.tsx'), [
    'export function View() {',
    '  return <p>Don\'t worry</p>;',
    '}',
    'export function load() {',
    '  return fetch("https://example.invalid");',
    '}',
  ].join('\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/View\.tsx:5 /);
});

it('.tsx：fetch 和括号之间夹了注释、后面还有单引号字符串，也能查出来（修 bug 分支第 1 轮第 7 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await writeFile(join(dir.path, 'Sneaky.tsx'), [
    'export function View() {',
    '  return <p>Don\'t worry</p>;',
    '}',
    'export const go = () => fetch /* 注释 */ ("https://example.invalid");',
    "export const label = 'ok';",
  ].join('\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Sneaky\.tsx:4 /);
});

it('.tsx：只在注释里提到 fetch( 不算违规', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await writeFile(join(dir.path, 'Quiet.tsx'), [
    '// 这里不用 fetch(url)，数据由主进程推过来',
    '/* net.request 也不用 */',
    'export const url = "https://example.invalid/a//b";',
    'export const View = () => <p>Don\'t fetch anything</p>;',
  ].join('\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(0);
});

it('启动其他程序（child_process）只许在白名单文件里（第 05 轮；审查第 1 轮第 17 条；issue #1；macOS 适配）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await mkdir(join(dir.path, 'main', 'core-host'), { recursive: true });
  await mkdir(join(dir.path, 'main', 'darwin'), { recursive: true });
  await mkdir(join(dir.path, 'main', 'win32'), { recursive: true });
  await writeFile(join(dir.path, 'main', 'core-host', 'codex-appserver.ts'), "import { spawn } from 'node:child_process';\n");
  await writeFile(join(dir.path, 'main', 'claude-plugin.ts'), "import { spawn } from 'node:child_process';\n");
  await writeFile(join(dir.path, 'main', 'darwin', 'processes.ts'), "import { execFile } from 'node:child_process';\n");
  await writeFile(join(dir.path, 'main', 'win32', 'updater.ts'), "import { spawn } from 'node:child_process';\n");
  await writeFile(join(dir.path, 'main', 'darwin', 'updater.ts'), "import { spawn } from 'node:child_process';\n");
  await writeFile(join(dir.path, 'other.ts'), ["import { exec } from 'child_process';", "const cp = require('node:child_process');"].join('\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/other\.ts:1 .*child_process/);
  expect(result.stderr).toMatch(/other\.ts:2 .*child_process/);
  expect(result.stderr).not.toContain('codex-appserver');
  expect(result.stderr).not.toContain('claude-plugin');
  expect(result.stderr).not.toContain('darwin/processes');
  expect(result.stderr).not.toContain('win32/updater');
  expect(result.stderr).not.toContain('darwin/updater');
});

it('联网入口文件只免联网检查，在里面启动其他程序照样报出来（审查第 2 轮第 7 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await mkdir(join(dir.path, 'main', 'net'), { recursive: true });
  await mkdir(join(dir.path, 'core', 'net'), { recursive: true });
  await writeFile(join(dir.path, 'main', 'net', 'raw-request.ts'), ["import { net } from 'electron';", 'net.fetch(url);', "import { spawn } from 'node:child_process';"].join('\n'));
  await writeFile(join(dir.path, 'core', 'net', 'guarded-fetch.ts'), ['fetch(url);', "const cp = require('child_process');"].join('\n'));

  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  const lines = result.stderr.trim().split(/\r?\n/);
  expect(lines).toHaveLength(2);
  expect(result.stderr).toMatch(/raw-request\.ts:3 .*child_process/);
  expect(result.stderr).toMatch(/guarded-fetch\.ts:2 .*child_process/);
});

const releaseCall = "shell.openExternal('https://github.com/weit0529/token-dock/releases/latest')";

it('下载页入口允许固定地址，联网白名单文件也不能打开外部地址', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await mkdir(join(dir.path, 'main', 'update'), { recursive: true });
  await mkdir(join(dir.path, 'main', 'net'));
  await writeFile(join(dir.path, 'main', 'update', 'open-release-page.ts'), `await ${releaseCall};\n`);
  expect(await scan(dir.path)).toMatchObject({ status: 0, stderr: '' });

  await writeFile(join(dir.path, 'main', 'net', 'other.ts'), `await ${releaseCall};\n`);
  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/main\/net\/other\.ts:1 .*openExternal/);
});

it.each([
  ['调用两次', `await ${releaseCall};\nawait ${releaseCall};`],
  ['用变量', "const url = 'https://github.com/weit0529/token-dock/releases/latest'; await shell.openExternal(url);"],
  ['换字面量', "await shell.openExternal('https://example.invalid');"],
  ['只写在注释', `// ${releaseCall}`],
])('下载页入口%s会被拒绝', async (_description, source) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await mkdir(join(dir.path, 'main', 'update'), { recursive: true });
  await writeFile(join(dir.path, 'main', 'update', 'open-release-page.ts'), source);
  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/open-release-page\.ts:\d+ openExternal/);
});

it('正式主进程的构建结果不能带更新测试开关，测试构建可以', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  const src = join(dir.path, 'src');
  const out = join(dir.path, 'out', 'main', 'chunks');
  await mkdir(src);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'update.js'), 'process.env.TOKENDOCK_UPDATE_TEST_URL;');
  const production = await scan(src, { ...process.env, TOKENDOCK_UPDATE_TEST_BUILD: '0' });
  expect(production.status).toBe(1);
  expect(production.stderr).toMatch(/out\/main\/chunks\/update\.js 正式构建里有检查更新的测试开关/);
  expect(await scan(src, { ...process.env, TOKENDOCK_UPDATE_TEST_BUILD: '1' })).toMatchObject({ status: 0, stderr: '' });
});

it('Windows 更新驱动可以启动替换脚本，更新服务不能启动其他程序', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-network-'));
  await mkdir(join(dir.path, 'main', 'win32'), { recursive: true });
  await mkdir(join(dir.path, 'main', 'update'));
  const source = "import { spawn } from 'node:child_process';";
  await writeFile(join(dir.path, 'main', 'win32', 'updater.ts'), source);
  await writeFile(join(dir.path, 'main', 'update', 'service.ts'), source);
  const result = await scan(dir.path);
  expect(result.status).toBe(1);
  expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  expect(result.stderr).toMatch(/main\/update\/service\.ts:1 .*child_process/);
});
