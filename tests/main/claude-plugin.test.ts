import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findClaudeCode, installClaudeQuotaPlugin, readClaudePluginState, type FoundClaudeCode } from '../../src/main/claude-plugin';
import { log } from '../../src/main/log';

vi.mock('../../src/main/log', () => ({ log: vi.fn() }));

const windows = process.platform === 'win32';
const accountNames = ['USERNAME', 'USERDOMAIN', 'LOGONSERVER'];
const forwardedNames = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL'];
let dir: string;
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tokendock fake claude '));
  originalEnv = process.env;
  const systemRoot = originalEnv['SystemRoot'] || 'C:\\Windows';
  process.env = {
    ...(windows ? { SystemRoot: systemRoot, ComSpec: join(systemRoot, 'System32', 'cmd.exe') } : {}),
    PATH: dir,
    HOME: join(dir, 'synthetic-home'),
    USERPROFILE: join(dir, 'synthetic-profile'),
    APPDATA: join(dir, 'synthetic-appdata'),
    CLAUDE_CONFIG_DIR: join(dir, 'synthetic-config'),
  };
});

afterEach(() => {
  process.env = originalEnv;
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  vi.clearAllMocks();
});

function touch(...parts: string[]): string {
  const file = join(dir, ...parts);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  return file;
}

type FakeOptions = { stdout?: string; stderr?: string; code?: number; hang?: boolean };
type Invocation = { args: string[]; names: string[]; values: Record<string, string | null>; pid: number };

function invocations(): Invocation[] {
  return readFileSync(join(dir, 'invocations.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function fakeClaude(options: FakeOptions): FoundClaudeCode {
  const script = join(dir, 'fake-claude.cjs');
  const calls = join(dir, 'invocations.jsonl');
  writeFileSync(script, `
const { appendFileSync } = require('node:fs');
const options = ${JSON.stringify(options)};
const names = Object.keys(process.env);
const values = Object.fromEntries(${JSON.stringify([...forwardedNames, ...accountNames])}.map(
  (name) => [name, process.env[name] ?? null],
));
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({
  args: process.argv.slice(2), pid: process.pid, names, values,
}) + '\\n');
if (options.stdout) process.stdout.write(options.stdout);
if (options.stderr) process.stderr.write(options.stderr);
process.exitCode = options.code ?? 0;
if (options.hang) setTimeout(() => {}, 8_000);
`, 'utf8');
  const path = join(dir, windows ? 'claude.cmd' : 'claude.exe');
  if (windows) {
    writeFileSync(path, `@"${process.execPath}" "${script}" %*\r\n`, 'utf8');
  } else {
    const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
    writeFileSync(path, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o700 });
  }
  return { path, kind: 'external' };
}

describe('找 Claude Code', () => {
  it('按 PATH 目录顺序找，每个目录里先 exe 后 cmd，跳过同名目录', () => {
    const first = join(dir, 'first bin');
    const second = join(dir, 'second');
    const script = touch('first bin', 'claude.cmd');
    mkdirSync(join(first, 'claude.exe'));
    touch('second', 'claude.cmd');
    const exe = touch('second', 'claude.exe');

    expect(findClaudeCode({ Path: `"${first}"${delimiter}${second}` })).toEqual({ path: script, kind: 'external' });
    expect(findClaudeCode({ PATH: second })).toEqual({ path: exe, kind: 'external' });
  });

  it('PATH 里找不到时依次找官方安装、npm 和桌面版', () => {
    const home = join(dir, 'profile');
    const appData = join(dir, 'appdata');
    const env = { USERPROFILE: home, APPDATA: appData, PATH: join(dir, 'missing') };
    const desktop = touch('appdata', 'Claude', 'claude-code', '2.1.330', 'claude.exe');
    expect(findClaudeCode(env)).toEqual({ path: desktop, kind: 'desktop' });
    const npm = touch('appdata', 'npm', 'claude.cmd');
    expect(findClaudeCode(env)).toEqual({ path: npm, kind: 'external' });
    const local = touch('profile', '.local', 'bin', 'claude.exe');
    expect(findClaudeCode(env)).toEqual({ path: local, kind: 'external' });
  });

  it('桌面版按版本号的数字排序，同一版本选修改时间最新的程序', () => {
    const root = ['appdata', 'Claude', 'claude-code'];
    const oldVersion = touch(...root, '2.1.99', 'bin', 'claude.exe');
    const direct = touch(...root, '2.1.330', 'claude.exe');
    const oldBin = touch(...root, '2.1.330', 'other', 'claude.exe');
    const newest = touch(...root, '2.1.330', 'bin', 'claude.exe');
    touch(...root, 'staging', 'bin', 'claude.exe');
    touch(...root, '99.99.99-dev', 'claude.exe');
    touch(...root, '2.1.331', 'unrelated.exe');
    utimesSync(oldVersion, 4_000, 4_000);
    utimesSync(direct, 1_000, 1_000);
    utimesSync(oldBin, 2_000, 2_000);
    utimesSync(newest, 3_000, 3_000);

    expect(findClaudeCode({ APPDATA: join(dir, 'appdata') })).toEqual({ path: newest, kind: 'desktop' });
  });

  it('从 PATH 找到桌面版程序时仍认成桌面版', () => {
    const path = touch('appdata', 'Claude', 'claude-code', '2.1.330', 'bin', 'claude.exe');
    touch('profile', '.local', 'bin', 'claude.exe');
    expect(findClaudeCode({
      PATH: dirname(path), APPDATA: join(dir, 'appdata'), USERPROFILE: join(dir, 'profile'),
    })).toEqual({ path, kind: 'desktop' });
  });

  it('所有位置都没有可用文件时找不到 Claude Code', () => {
    mkdirSync(join(dir, 'claude.exe'));
    touch('synthetic-appdata', 'Claude', 'claude-code', 'notes', 'bin', 'claude.exe');
    expect(findClaudeCode()).toBeNull();
    expect(findClaudeCode({})).toBeNull();
  });
});

describe('查询 Claude 插件', () => {
  const tokendock = { id: 'tokendock-quota@token-dock' };
  const legacy = { id: 'quota-widget@inline', enabled: true };
  it.each([
    { name: '只有新插件', plugins: [tokendock], wanted: { state: 'installed', tokendock: true, legacy: false } },
    { name: '只有旧插件', plugins: [legacy], wanted: { state: 'installed', tokendock: false, legacy: true } },
    { name: '两个插件都有', plugins: [tokendock, legacy], wanted: { state: 'installed', tokendock: true, legacy: true } },
    { name: '没有插件', plugins: [], wanted: { state: 'not-installed' } },
    { name: '插件均已停用', plugins: [{ ...tokendock, enabled: false }, { ...legacy, enabled: false }], wanted: { state: 'not-installed' } },
  ])('$name', async ({ plugins, wanted }) => {
    const found = fakeClaude({ stdout: JSON.stringify(plugins) });
    await expect(readClaudePluginState(found)).resolves.toEqual({ claude: 'external', ...wanted });
  });

  it('忽略 JSON 数组前的文字并传递查询参数', async () => {
    fakeClaude({ stdout: '插件列表载入中\n' + JSON.stringify([tokendock], null, 2) + '\n' });
    await expect(readClaudePluginState()).resolves.toEqual({
      state: 'installed', claude: 'external', tokendock: true, legacy: false,
    });
    expect(invocations().map(({ args }) => args)).toEqual([['plugin', 'list', '--json']]);
  });

  it('查询失败时返回清洗后的 detail', async () => {
    const found = fakeClaude({ code: 2, stdout: JSON.stringify([tokendock]), stderr: '登录失败 someone@example.com\n' });
    await expect(readClaudePluginState(found)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: '登录失败 <邮箱>',
    });
  });

  it('无法解析插件列表时返回 unknown', async () => {
    const found = fakeClaude({ stdout: 'unexpected [output' });
    await expect(readClaudePluginState(found)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: 'Claude Code 插件列表格式无效',
    });
  });

  it('查询超时时返回 unknown', async () => {
    const found = fakeClaude({ hang: true });
    await expect(readClaudePluginState(found, 750)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: '查询 Claude Code 插件超时',
    });
  });

  it('没有 Claude Code 时返回 no-claude', async () => {
    await expect(readClaudePluginState()).resolves.toEqual({ state: 'no-claude' });
  });
});

describe('安装 Claude 额度插件', () => {
  it('安装期间共享同一个 Promise，Claude Code 只收到一次安装命令', async () => {
    fakeClaude({ stdout: '{"success":true}' });
    const first = installClaudeQuotaPlugin();
    const second = installClaudeQuotaPlugin();
    expect(first).toBe(second);
    await expect(second).resolves.toEqual({ ok: true, claude: 'external' });
    expect(invocations().map(({ args }) => args)).toEqual([
      ['plugin', 'install', 'tokendock-quota', '--marketplace', 'weit0529/token-dock', '--scope', 'user', '--json'],
    ]);
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装成功（外装的 Claude Code）']]);
  });

  it('子进程只收到允许的环境，Windows 的账号变量为空', async () => {
    const blocked = {
      DEEPSEEK_API_KEY: 'fake', GITHUB_TOKEN: 'fake', OTHER_SECRET: 'fake', SERVICE_PASSWORD: 'fake',
      ACCESS_CREDENTIAL: 'fake', AUTH_COOKIE: 'fake', LOGIN_SESSION: 'fake', SYNTHETIC_UNRELATED: 'fake',
      NODE_V8_COVERAGE: join(dir, 'coverage'),
    };
    const git = { GIT_SSH_COMMAND: 'ssh -F synthetic-config', GIT_CONFIG_GLOBAL: join(dir, 'synthetic-gitconfig') };
    Object.assign(process.env, blocked, git, {
      USERNAME: 'synthetic-user', USERDOMAIN: 'synthetic-domain', LOGONSERVER: 'synthetic-logon',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
    });
    const found = fakeClaude({});
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({ ok: true, claude: 'external' });
    const [invocation] = invocations();
    expect(invocation?.values).toEqual({
      ...git, CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'], CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...Object.fromEntries(accountNames.map((name) => [name, windows ? '' : null])),
    });
    expect(invocation?.names.filter((name) => name.toUpperCase() in blocked)).toEqual([]);
  });

  it('优先使用 stdout 最后一行 JSON 的错误字段，清洗后只给界面，日志只记结果', async () => {
    const home = 'C:\\Users\\Jane';
    const profile = process.env['USERPROFILE']!;
    const token = 'aB3D6eF9_'.repeat(5);
    const email = 'someone@example.com';
    const prefix = `找不到 ${home}\\repo 和 ${join(profile, 'cache')} ${email} ${token}`;
    const error = prefix + '\n' + '续'.repeat(250);
    const found = fakeClaude({
      code: 1,
      stdout: '正在安装\n' + JSON.stringify({ error, message: '其他字段' }) + '\n',
      stderr: 'stderr 的信息\n',
    });
    const result = await installClaudeQuotaPlugin(found);
    const cleanPrefix = '找不到 ~\\repo 和 ~' + join('/', 'cache') + ' <邮箱> <令牌> ';
    expect(result).toEqual({ ok: false, reason: 'failed', detail: cleanPrefix + '续'.repeat(200 - cleanPrefix.length) });
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装失败（failed）']]);
  });

  it('stdout 最后一行没有可用的错误说明时取 stderr 最后一行非空文字', async () => {
    const found = fakeClaude({
      code: 1,
      stdout: '{"message":"较早的提示"}\n{"success":false}\n',
      stderr: '正在重试\n安装目录不可写\n\n',
    });
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({
      ok: false, reason: 'failed', detail: '安装目录不可写',
    });
  });

  it('超时结束进程树并返回固定说明', async () => {
    const found = fakeClaude({ hang: true });
    await expect(installClaudeQuotaPlugin(found, 1_000)).resolves.toEqual({
      ok: false, reason: 'timeout', detail: 'Claude Code 安装插件超过 3 分钟没有完成',
    });
    // Windows 上启动的是 cmd.exe，记下 pid 的假 Claude 是它的子进程。
    if (windows) {
      const [invocation] = invocations();
      if (!invocation) throw new Error('假 Claude Code 没有启动');
      await vi.waitFor(() => expect(() => process.kill(invocation.pid, 0)).toThrow());
    }
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装失败（timeout）']]);
  });

  it('没有 Claude Code 时返回 no-claude', async () => {
    await expect(installClaudeQuotaPlugin()).resolves.toEqual({
      ok: false, reason: 'no-claude', detail: '没找到 Claude Code',
    });
  });
});
