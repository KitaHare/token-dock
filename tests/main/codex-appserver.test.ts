// 第 05 轮：找本机 codex.exe、和 app-server 对话读额度。用 Node 写的假 app-server，不启动真的 Codex。
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findCodexExe, readCodexRateLimits, setCodexClientVersion } from '../../src/main/core-host/codex-appserver';

const dir = mkdtempSync(join(tmpdir(), 'tokendock-appserver-'));
// 跑完删掉假脚本，不在系统临时目录里留文件夹（2026-11-27 发现每跑一次留一个）
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

/** 写一个假 app-server 脚本：按行读 JSON-RPC，按 behave 决定怎么回。 */
function fakeServer(name: string, body: string): string {
  const file = join(dir, `${name}.cjs`);
  writeFileSync(file, `
const rl = require('node:readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const seen = [];
rl.on('line', (line) => { const msg = JSON.parse(line); seen.push(msg); on(msg); });
${body}
`);
  return file;
}

describe('找 codex.exe', () => {
  it('取 bin 下修改时间最新的版本目录，跳过 .staging；CODEX_BIN 优先，指向不存在的文件就当没装', () => {
    const local = join(dir, 'local');
    const exe = (v: string, t: number) => {
      const d = join(local, 'OpenAI', 'Codex', 'bin', v);
      mkdirSync(d, { recursive: true });
      const p = join(d, 'codex.exe');
      writeFileSync(p, '');
      utimesSync(p, t, t);
      return p;
    };
    exe('1.0', 1_000);
    const newest = exe('2.0', 2_000);
    exe('3.0.staging', 3_000);
    mkdirSync(join(local, 'OpenAI', 'Codex', 'bin', 'empty'), { recursive: true });
    expect(findCodexExe({ LOCALAPPDATA: local })).toBe(newest);
    expect(findCodexExe({ LOCALAPPDATA: local, CODEX_BIN: join(dir, 'nope.exe') })).toBeNull();
    expect(findCodexExe({ LOCALAPPDATA: local, CODEX_BIN: newest })).toBe(newest);
    expect(findCodexExe({})).toBeNull();
  });
});

describe('和 app-server 对话', () => {
  it('initialize 的 clientInfo.version 默认是 0.0.0，设置后使用传入的 TokenDock 版本', async () => {
    const script = fakeServer('version', `
function on(msg) {
  if (msg.method === 'initialize') out({ id: msg.id, result: {} });
  if (msg.method === 'account/rateLimits/read') {
    const init = seen.find((m) => m.method === 'initialize');
    out({ id: msg.id, result: init.params.clientInfo.version });
  }
}`);
    const readVersion = () => readCodexRateLimits(process.execPath, [script], 10_000);
    expect(await readVersion()).toBe('0.0.0');
    try {
      setCodexClientVersion('1.2.3');
      expect(await readVersion()).toBe('1.2.3');
    } finally {
      setCodexClientVersion('0.0.0');
    }
  });

  it('假 app-server 只收到白名单环境和 Windows 空值例外，变量名保留大小写', async () => {
    const accountNames = ['LOGONSERVER', 'USERDOMAIN', 'USERNAME'];
    const script = fakeServer('environment', `
function on(msg) {
  if (msg.method === 'initialize') out({ id: msg.id, result: {} });
  if (msg.method === 'account/rateLimits/read') {
    const names = Object.keys(process.env);
    const accountLengths = Object.fromEntries(${JSON.stringify(accountNames)}.map((name) => [name, process.env[name]?.length ?? null]));
    out({ id: msg.id, result: { names, accountLengths } });
  }
}`);
    const pathName = process.platform === 'win32' ? 'PaTh' : 'PATH';
    const allowed = {
      [pathName]: dir,
      SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows',
      USERPROFILE: join(dir, 'synthetic-profile'),
      HTTPS_PROXY: 'http://127.0.0.1:9437',
      http_proxy: 'http://127.0.0.1:9438',
    };
    const blocked = {
      DEEPSEEK_API_KEY: 'synthetic-key',
      OPENAI_API_KEY: 'synthetic-key',
      GITHUB_TOKEN: 'synthetic-token',
      AWS_SECRET_ACCESS_KEY: 'synthetic-key',
      MY_SERVICE_PASSWORD: 'synthetic-password',
      SYNTHETIC_OTHER_SETTING: 'synthetic-setting',
      NODE_V8_COVERAGE: join(dir, 'synthetic-coverage'),
    };
    const parentEnv = process.env;
    let result: unknown;
    try {
      process.env = {
        ...allowed, ...blocked,
        LOGONSERVER: 'synthetic-logon', USERDOMAIN: 'synthetic-domain', USERNAME: 'synthetic-user',
      };
      result = await readCodexRateLimits(process.execPath, [script], 10_000);
    } finally {
      process.env = parentEnv;
    }
    expect(result).toEqual({
      names: expect.arrayContaining(Object.keys(allowed)),
      accountLengths: Object.fromEntries(accountNames.map((name) => [name, process.platform === 'win32' ? 0 : null])),
    });
    const received = new Set((result as { names: string[] }).names);
    expect(Object.keys(blocked).filter((name) => received.has(name))).toEqual([]);
  });

  it('initialize → initialized → account/rateLimits/read，拿到结果；对方发来的请求一律拒绝', async () => {
    const script = fakeServer('ok', `
function on(msg) {
  if (msg.method === 'initialize') {
    // 不是对象的行（审查第 1 轮第 1 条）：客户端要跳过，不能抛错
    process.stdout.write('null\\n42\\n[]\\n"x"\\n');
    // 先反过来要求客户端批准点什么，看客户端是否拒绝
    out({ id: 'ask-1', method: 'item/commandExecution/requestApproval', params: {} });
    out({ id: msg.id, result: { userAgent: 'fake' } });
  }
  if (msg.method === 'account/rateLimits/read') {
    const reply = seen.find((m) => m.id === 'ask-1');
    out({ id: msg.id, result: { rateLimitResetCredits: { availableCount: 2 }, sawInitialized: seen.some((m) => m.method === 'initialized'), declined: !!(reply && reply.error) } });
  }
}`);
    const result = await readCodexRateLimits(process.execPath, [script], 10_000);
    expect(result).toEqual({ rateLimitResetCredits: { availableCount: 2 }, sawInitialized: true, declined: true });
  });

  // 「读一半关掉输入」要等满 3 秒超时，再加起 4 个子进程，单独跑就要 4 秒多；满负荷时默认 5 秒不够
  it('对方报错、一启动就退出、读一半关掉输入：都返回 null，不抛错', async () => {
    const error = fakeServer('error', `function on(msg) { out({ id: msg.id, error: { code: 1, message: 'not logged in' } }); }`);
    expect(await readCodexRateLimits(process.execPath, [error], 10_000)).toBeNull();
    const exits = fakeServer('exits', `function on() {} process.exit(3);`);
    const t0 = Date.now();
    expect(await readCodexRateLimits(process.execPath, [exits], 10_000)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5_000); // 收到退出就该返回，不能等满 10 秒
    // 回完 initialize 就关掉自己的输入、但进程还活着：客户端接着写会碰到断开的管道
    const closes = fakeServer('closes', `
function on(msg) {
  if (msg.method === 'initialize') { process.stdin.destroy(); out({ id: msg.id, result: {} }); setTimeout(() => {}, 5000); }
}`);
    expect(await readCodexRateLimits(process.execPath, [closes], 3_000)).toBeNull();
    // 回完 initialize 立刻退出：客户端收到回话时管道另一头可能已经没了（写入报 EPIPE 不能把进程带崩）
    const quits = fakeServer('quits', `function on(msg) { if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n', () => process.exit(0)); }`);
    for (let i = 0; i < 5; i++) expect(await readCodexRateLimits(process.execPath, [quits], 3_000)).toBeNull();
    expect(await readCodexRateLimits(null)).toBeNull();
  }, 15_000);

  it('不回话：到时间返回 null', async () => {
    const silent = fakeServer('silent', `function on() {} setTimeout(() => {}, 10000);`);
    const t0 = Date.now();
    expect(await readCodexRateLimits(process.execPath, [silent], 500)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});
