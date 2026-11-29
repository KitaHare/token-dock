import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, join, win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findClaudeCode, installClaudeQuotaPlugin, readClaudePluginState, type FoundClaudeCode } from '../../src/main/claude-plugin';
import { log } from '../../src/main/log';

vi.mock('../../src/main/log', () => ({ log: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: vi.fn() };
});

const windows = process.platform === 'win32';
const spawnMock = vi.mocked(spawn);
const accountNames = ['USERNAME', 'USERDOMAIN', 'LOGONSERVER'];
const forwardedNames = [
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL',
  'NoDefaultCurrentDirectoryInExePath',
];
const versionArgs = ['--version'];
const listArgs = ['plugin', 'list', '--json'];
const installArgs = ['plugin', 'install', 'tokendock-quota', '--marketplace', 'weit0529/token-dock', '--scope', 'user', '--json'];
const enableArgs = ['plugin', 'enable', 'tokendock-quota@token-dock', '--scope', 'user'];
const quotaPlugin = { id: 'tokendock-quota@token-dock' };
const currentVersion = { stdout: '2.1.330 (Claude Code)\n' };
const enabledList = { stdout: JSON.stringify([{ ...quotaPlugin, enabled: true }]) };
const disabledList = { stdout: JSON.stringify([{ ...quotaPlugin, enabled: false }]) };
const privateError = 'token=' + 'a'.repeat(44) + ', PaSsWoRd: synthetic-password, "user_id":"synthetic-user", Authorization: Bearer synthetic-bearer';
const maskedError = 'token=<已遮>, PaSsWoRd: <已遮>, "user_id":<已遮>, Authorization: <已遮>';
const privateHeaders = [
  { name: 'Cookie', error: 'Cookie: a=1; b=2; c=3\n保留下一行', masked: 'Cookie: <已遮> 保留下一行' },
  { name: '带引号的 cookie', error: '"cookie":"a=1; b=2", "note":"保留"', masked: '"cookie":<已遮>, "note":"保留"' },
  { name: 'Set-Cookie', error: 'Set-Cookie: sid=x; Path=/', masked: 'Set-Cookie: <已遮>' },
  { name: 'Authorization', error: 'Authorization: Bearer synthetic; extra=abc', masked: 'Authorization: <已遮>' },
  {
    name: '带引号的 Proxy-Authorization',
    error: String.raw`'Proxy-Authorization': 'Basic synthetic\'; more', note=保留`,
    masked: "'Proxy-Authorization': <已遮>, note=保留",
  },
];
const loadErrors = [
  { name: '字符串', error: 'Cookie: a=1; b=2; c=3', cleaned: 'Cookie: <已遮>' },
  { name: '对象', error: { message: '加载失败 someone@example.com' }, cleaned: '加载失败 <邮箱>' },
];
let dir: string;
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tokendock fake claude '));
  const home = join(dir, 'synthetic-home');
  const profile = join(dir, 'synthetic-profile');
  mkdirSync(home);
  mkdirSync(profile);
  vi.mocked(homedir).mockReturnValue(home);
  originalEnv = process.env;
  const systemRoot = originalEnv['SystemRoot'] || originalEnv['windir'] || 'C:\\Windows';
  process.env = {
    ...(windows ? { SystemRoot: systemRoot } : {}),
    PATH: dir,
    HOME: home,
    USERPROFILE: profile,
    APPDATA: join(dir, 'synthetic-appdata'),
    LOCALAPPDATA: join(dir, 'synthetic-localappdata'),
    CLAUDE_CONFIG_DIR: join(dir, 'synthetic-config'),
  };
});

afterEach(() => {
  process.env = originalEnv;
  vi.useRealTimers();
  spawnMock.mockReset();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  vi.clearAllMocks();
});

function touch(...parts: string[]): string {
  const file = join(dir, ...parts);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  return file;
}

type CommandOutput = { stdout?: string; stderr?: string; code?: number };
type FakeOptions = CommandOutput & { hang?: boolean };
type Invocation = { args: string[]; names: string[]; values: Record<string, string | null>; pid: number; cwd: string };

function invocations(): Invocation[] {
  return readFileSync(join(dir, 'invocations.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function fakeClaude(overrides: Partial<Record<'--version' | 'list' | 'install', FakeOptions>> = {}): FoundClaudeCode {
  const script = join(dir, 'fake-claude.cjs');
  const calls = join(dir, 'invocations.jsonl');
  const outputs = { '--version': currentVersion, list: enabledList, ...overrides };
  writeFileSync(script, `
const { appendFileSync } = require('node:fs');
const outputs = ${JSON.stringify(outputs)};
const args = process.argv.slice(2);
const options = outputs[args[0] === 'plugin' ? args[1] : args[0]] ?? {};
const names = Object.keys(process.env);
const values = Object.fromEntries(${JSON.stringify([...forwardedNames, ...accountNames])}.map(
  (name) => [name, process.env[name] ?? null],
));
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({
  args, pid: process.pid, cwd: process.cwd(), names, values,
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

function fakeChild() {
  return Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() });
}

function mockClaude(...outputs: CommandOutput[]): FoundClaudeCode {
  spawnMock.mockImplementation(() => {
    const output = outputs.shift();
    if (!output) throw new Error('假 Claude Code 没有预设的输出');
    const child = fakeChild();
    queueMicrotask(() => {
      child.stdout.end(output.stdout);
      child.stderr.end(output.stderr);
      child.emit('exit', output.code ?? 0, null);
      child.emit('close', output.code ?? 0, null);
    });
    return child;
  });
  return { path: join(dir, 'fake-claude.exe'), kind: 'external' };
}

function spawnedArgs(): (readonly string[] | undefined)[] {
  return spawnMock.mock.calls.map(([, args]) => args);
}

describe('找 Claude Code', () => {
  const desktopRoots = [
    ['synthetic-localappdata', 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude-code'],
    ['synthetic-localappdata', 'Claude-Data', 'anthropicpbc.claude_fnn82j28hfe8t', 'claude-code'],
    ['synthetic-localappdata', 'Claude-Data', 'claude-code'],
    ['synthetic-appdata', 'Claude', 'claude-code'],
    ['synthetic-localappdata', 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude', 'claude-code'],
    ['synthetic-localappdata', 'Packages', 'AnthropicPBC.Claude_fnn82j28hfe8t', 'LocalCache', 'Roaming', 'Claude', 'claude-code'],
  ] as const;
  const packageRoot = desktopRoots[0];
  const legacyRoot = desktopRoots[3];
  const desktopLocations = desktopRoots.map((root) => ({ location: root.slice(1).join('/'), root }));
  const readDirectory = vi.mocked(readdirSync);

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

  it.each(['%OS%', '^', '!', '&'])('跳过路径带 %s 的 cmd，继续查找', (component) => {
    const skipped = touch('bin ' + component, 'claude.cmd');
    const fallback = touch('Program Files (x86)', 'claude.cmd');
    const path = [dirname(skipped), dirname(fallback)].join(delimiter);
    expect(findClaudeCode({ PATH: path })).toEqual({ path: fallback, kind: 'external' });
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

  it.each(desktopLocations)('只有 $location 有程序时找到桌面版', ({ root }) => {
    const path = touch(...root, '2.1.330', 'bin', 'claude.exe');
    expect(findClaudeCode()).toEqual({ path, kind: 'desktop' });
  });

  it.each([undefined, ''])('APPDATA 为 %j 时仍查 LOCALAPPDATA', (appData) => {
    const path = touch(...packageRoot, '2.1.330', 'claude.exe');
    expect(findClaudeCode({ APPDATA: appData, LOCALAPPDATA: process.env['LOCALAPPDATA'] })).toEqual({ path, kind: 'desktop' });
  });

  it('旧位置残留低版本时按数字选新位置的高版本', () => {
    const oldVersion = touch(...legacyRoot, '2.1.99', 'claude.exe');
    const newVersion = touch(...packageRoot, '2.1.330', 'bin', 'claude.exe');
    utimesSync(oldVersion, 2_000, 2_000);
    utimesSync(newVersion, 1_000, 1_000);
    expect(findClaudeCode()).toEqual({ path: newVersion, kind: 'desktop' });
  });

  it('旧位置版本更高时，比较两处后选旧位置', () => {
    touch(...packageRoot, '2.1.99', 'claude.exe');
    const oldLocation = touch(...legacyRoot, '2.1.330', 'bin', 'claude.exe');
    expect(findClaudeCode()).toEqual({ path: oldLocation, kind: 'desktop' });
    expect(readDirectory).toHaveBeenCalledWith(join(dir, ...packageRoot), { withFileTypes: true });
  });

  it('跨目录同一版本选修改时间最新的程序', () => {
    const older = touch(...legacyRoot, '2.1.330', 'claude.exe');
    const newest = touch(...desktopRoots[4], '2.1.330', 'bin', 'claude.exe');
    utimesSync(older, 1_000, 1_000);
    utimesSync(newest, 2_000, 2_000);
    expect(findClaudeCode()).toEqual({ path: newest, kind: 'desktop' });
  });

  it('版本和修改时间都相同时选排在前面的根目录', () => {
    const legacy = touch(...legacyRoot, '2.1.330', 'bin', 'claude.exe');
    const first = touch(...packageRoot, '2.1.330', 'claude.exe');
    utimesSync(legacy, 1_000, 1_000);
    utimesSync(first, 1_000, 1_000);
    expect(findClaudeCode()).toEqual({ path: first, kind: 'desktop' });
  });

  it('最高版本缺少 claude.exe 时退到另一处的下一个版本', () => {
    touch(...legacyRoot, '2.1.331', 'bin', 'unrelated.exe');
    const fallback = touch(...packageRoot, '2.1.330', 'claude.exe');
    expect(findClaudeCode()).toEqual({ path: fallback, kind: 'desktop' });
  });

  it('有根目录或版本目录读不了时继续查找', async () => {
    touch(...packageRoot, '9.9.9', 'claude.exe');
    const unreadableRoot = join(dir, ...packageRoot);
    const unreadableVersion = dirname(touch(...desktopRoots[1], '9.9.8', 'claude.exe'));
    const fallback = touch(...desktopRoots[2], '2.1.330', 'claude.exe');
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    readDirectory.mockImplementation((path, options) => {
      if (path === unreadableRoot || path === unreadableVersion) throw new Error('synthetic EACCES');
      return actual.readdirSync(path, options);
    });
    try {
      expect(findClaudeCode()).toEqual({ path: fallback, kind: 'desktop' });
    } finally {
      readDirectory.mockReset();
    }
  });

  it.each([
    { location: 'PATH', parts: ['claude.exe'] },
    { location: '.local/bin', parts: ['synthetic-profile', '.local', 'bin', 'claude.exe'] },
    { location: 'npm', parts: ['synthetic-appdata', 'npm', 'claude.cmd'] },
  ])('$location 找到外装程序后跳过桌面版扫描', ({ parts }) => {
    touch(...packageRoot, '2.1.330', 'bin', 'claude.exe');
    const path = touch(...parts);
    expect(findClaudeCode()).toEqual({ path, kind: 'external' });
    expect(readDirectory).not.toHaveBeenCalled();
  });

  it.each(desktopLocations)('PATH 指到 $location 下的程序时识别为桌面版', ({ root }) => {
    const path = touch(...root, '2.1.330', 'bin', 'claude.exe');
    expect(findClaudeCode({ ...process.env, PATH: dirname(path) })).toEqual({ path, kind: 'desktop' });
  });

  it('PATH 指到名单外的 Claude-Data 子目录时识别为外装', () => {
    const path = touch('synthetic-localappdata', 'Claude-Data', 'other', 'claude-code', '2.1.330', 'bin', 'claude.exe');
    expect(findClaudeCode({ ...process.env, PATH: dirname(path) })).toEqual({ path, kind: 'external' });
  });

  it('桌面版扫描忽略名单外的包名目录', () => {
    touch('synthetic-localappdata', 'Claude-Data', 'claude_zzz', 'claude-code', '9.9.9', 'claude.exe');
    touch('synthetic-localappdata', 'Packages', 'Claude_zzz', 'LocalCache', 'Roaming', 'Claude', 'claude-code', '9.9.9', 'claude.exe');
    expect(findClaudeCode()).toBeNull();
  });

  it('六处都有程序时只列 claude-code 根目录和版本目录', () => {
    const version = '2.1.330';
    for (const root of desktopRoots) {
      touch(...root, version, 'bin', 'claude.exe');
      mkdirSync(join(dir, ...root.slice(0, -1), 'other'), { recursive: true });
    }
    mkdirSync(join(dir, 'synthetic-localappdata', 'Packages', 'Claude_zzz'), { recursive: true });
    const darwinRoot = process.platform === 'darwin'
      ? [join(dir, 'synthetic-home', 'Library', 'Application Support', 'Claude', 'claude-code')]
      : [];
    readDirectory.mockClear();

    expect(findClaudeCode()).not.toBeNull();
    const listed = new Set(readDirectory.mock.calls.map(([path]) => path));
    const allowed = new Set([
      ...desktopRoots.flatMap((root) => [join(dir, ...root), join(dir, ...root, version)]),
      ...darwinRoot,
    ]);
    expect(listed).toEqual(allowed);
  });

  it('所有位置都没有可用文件时找不到 Claude Code', () => {
    mkdirSync(join(dir, 'claude.exe'));
    touch('synthetic-appdata', 'Claude', 'claude-code', 'notes', 'bin', 'claude.exe');
    expect(findClaudeCode()).toBeNull();
    expect(findClaudeCode({})).toBeNull();
  });
});

describe('查询 Claude 插件', () => {
  it.each([
    { name: '额度插件可用', plugins: [quotaPlugin], wanted: { state: 'installed' } },
    { name: '没有插件', plugins: [], wanted: { state: 'not-installed' } },
    { name: '额度插件已停用', plugins: [{ ...quotaPlugin, enabled: false }], wanted: { state: 'not-installed' } },
  ])('$name', async ({ plugins, wanted }) => {
    const found = fakeClaude({ list: { stdout: JSON.stringify(plugins) } });
    await expect(readClaudePluginState(found)).resolves.toEqual({ claude: 'external', ...wanted });
  });

  it('只有已启用的旧额度插件时返回 not-installed', async () => {
    const plugins = [{ id: 'quota-widget@inline', enabled: true, scope: 'session' }];
    const found = mockClaude({ stdout: JSON.stringify(plugins) });
    await expect(readClaudePluginState(found)).resolves.toEqual({ state: 'not-installed', claude: 'external' });
  });

  it.each([
    { name: '新插件装在用户范围且错误数组为空', plugins: [{ ...quotaPlugin, scope: 'user', errors: [] }], wanted: { state: 'installed' } },
    { name: '新插件只装在项目范围', plugins: [{ ...quotaPlugin, scope: 'project' }], wanted: { state: 'not-installed' } },
    { name: '新插件只装在本地范围', plugins: [{ ...quotaPlugin, scope: 'local', errors: ['加载失败'] }], wanted: { state: 'not-installed' } },
    { name: '同名新插件中有一个可用', plugins: [quotaPlugin, { ...quotaPlugin, id: 'tokendock-quota@other', errors: ['加载失败'] }], wanted: { state: 'installed' } },
  ])('$name', async ({ plugins, wanted }) => {
    const found = mockClaude({ stdout: JSON.stringify(plugins) });
    await expect(readClaudePluginState(found)).resolves.toEqual({ claude: 'external', ...wanted });
  });

  it.each(loadErrors)('新插件加载出错时清洗第一条错误并提示重装（$name）', async ({ error, cleaned }) => {
    const plugins = [{ ...quotaPlugin, scope: 'user', errors: [error, '第二条错误'] }];
    const found = mockClaude({ stdout: JSON.stringify(plugins) });
    await expect(readClaudePluginState(found)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: `插件装了但加载出错：${cleaned}，可以点「安装」重装`,
    });
  });

  it('没有 ComSpec 仍能在用户目录查询，忽略 JSON 数组前的文字并传递参数', async () => {
    process.env['NoDefaultCurrentDirectoryInExePath'] = '0';
    fakeClaude({ list: { stdout: '插件列表载入中\n' + JSON.stringify([quotaPlugin], null, 2) + '\n' } });
    await expect(readClaudePluginState()).resolves.toEqual({
      state: 'installed', claude: 'external',
    });
    expect(invocations()).toEqual([expect.objectContaining({
      args: listArgs,
      cwd: realpathSync(join(dir, windows ? 'synthetic-profile' : 'synthetic-home')),
      values: expect.objectContaining({ NoDefaultCurrentDirectoryInExePath: windows ? '1' : null }),
    })]);
  });

  it.skipIf(!windows).each([undefined, 'relative-profile'])('USERPROFILE 为 %s 时用系统登记的用户目录作 cwd', async (profile) => {
    process.env['USERPROFILE'] = profile;
    // 模拟 Windows 的 homedir() 返回相对路径，userInfo() 使用真实实现。
    vi.mocked(homedir).mockReturnValue('relative-profile');
    const found = mockClaude(enabledList);
    await expect(readClaudePluginState(found)).resolves.toMatchObject({ state: 'installed' });
    expect(spawnMock.mock.calls[0]?.[2]?.cwd === userInfo().homedir).toBe(true);
  });

  it.skipIf(!windows)('批处理按名称从 PATH 启动依赖，跳过项目和用户目录中的同名程序', async () => {
    const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const found = fakeClaude();
    const dependency = 'synthetic-dependency';
    writeFileSync(join(dir, `${dependency}.cmd`), readFileSync(found.path));
    writeFileSync(found.path, `@${dependency} %*\r\n`, 'utf8');
    const marker = join(dir, 'unexpected-invocation.txt');
    const shadow = `@echo unexpected>"${marker}"\r\n`;
    writeFileSync(touch('project', `${dependency}.cmd`), shadow, 'utf8');
    writeFileSync(join(dir, 'synthetic-profile', `${dependency}.cmd`), shadow, 'utf8');
    process.env['PATHEXT'] = '.CMD';
    // 模拟应用从临时项目目录启动，同时保留被测函数显式设置的 cwd。
    spawnMock.mockImplementationOnce((file, args, options) => realSpawn(file, args, { cwd: join(dir, 'project'), ...options }));

    const result = await readClaudePluginState(found);
    expect(existsSync(marker)).toBe(false);
    expect(result).toEqual({ state: 'installed', claude: 'external' });
  });

  it.each([
    { env: { SystemRoot: 'D:\\TestWindows', windir: 'E:\\OtherWindows', ComSpec: 'unused.exe' }, root: 'D:\\TestWindows' },
    { env: { windir: 'E:\\OtherWindows' }, root: 'E:\\OtherWindows' },
    { env: {}, root: 'C:\\Windows' },
  ])('用 $root 下的 cmd.exe 绝对路径运行批处理', async ({ env, root }) => {
    delete process.env['SystemRoot'];
    Object.assign(process.env, env);
    const found = { ...mockClaude(enabledList), path: join(dir, 'claude.cmd') };
    await expect(readClaudePluginState(found)).resolves.toEqual({
      state: 'installed', claude: 'external',
    });
    expect(spawnMock).toHaveBeenCalledExactlyOnceWith(
      win32.join(root, 'System32', 'cmd.exe'),
      ['/d', '/s', '/c', `""${found.path}" plugin list --json"`],
      expect.objectContaining({
        cwd: join(dir, windows ? 'synthetic-profile' : 'synthetic-home'),
        env: windows
          ? expect.objectContaining({ NoDefaultCurrentDirectoryInExePath: '1' })
          : expect.not.objectContaining({ NoDefaultCurrentDirectoryInExePath: expect.anything() }),
        windowsVerbatimArguments: true,
      }),
    );
  });

  it('查询失败时返回清洗后的 detail', async () => {
    const found = fakeClaude({ list: { code: 2, stdout: JSON.stringify([quotaPlugin]), stderr: '登录失败 someone@example.com\n' } });
    await expect(readClaudePluginState(found)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: '登录失败 <邮箱>',
    });
  });

  it('错误说明遮掉有标签的账号和凭据', async () => {
    const found = mockClaude({ code: 2, stderr: privateError + '\n' });
    await expect(readClaudePluginState(found)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: maskedError,
    });
  });

  it.each(privateHeaders)('查询错误遮掉 $name 的完整值', async ({ error, masked }) => {
    const found = mockClaude({ code: 2, stdout: JSON.stringify({ error }) });
    await expect(readClaudePluginState(found)).resolves.toEqual({ state: 'unknown', claude: 'external', detail: masked });
  });

  it('无法解析插件列表时返回 unknown', async () => {
    const found = fakeClaude({ list: { stdout: 'unexpected [output' } });
    await expect(readClaudePluginState(found)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: 'Claude Code 插件列表格式无效',
    });
  });

  it('查询超时时返回 unknown', async () => {
    const found = fakeClaude({ list: { hang: true } });
    await expect(readClaudePluginState(found, 750)).resolves.toEqual({
      state: 'unknown', claude: 'external', detail: '查询 Claude Code 插件超时',
    });
  });

  it('没有 Claude Code 时返回 no-claude', async () => {
    await expect(readClaudePluginState()).resolves.toEqual({ state: 'no-claude' });
  });
});

describe('Claude Code 子进程收尾', () => {
  it.each([
    { stream: 'stdout', value: null },
    { stream: 'stderr', value: undefined },
  ])('$stream 不可用时返回启动失败并接住之后的 error', async ({ stream, value }) => {
    vi.useFakeTimers();
    const child = fakeChild();
    const { stdout, stderr } = child;
    Object.assign(child, { [stream]: value });
    spawnMock.mockReturnValueOnce(child);
    try {
      const found: FoundClaudeCode = { path: join(dir, 'fake-claude.exe'), kind: 'external' };
      await expect(readClaudePluginState(found)).resolves.toEqual({
        state: 'unknown', claude: 'external', detail: '无法启动 Claude Code',
      });
      // 在查询已返回后模拟 spawn 异步报告错误。
      await Promise.resolve().then(() => {
        child.emit('error', new Error('synthetic EMFILE'));
        child.emit('error', new Error('synthetic late error'));
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stdout.destroy();
      stderr.destroy();
    }
  });

  it('根进程退出而后代仍占着管道时，收两秒输出后按退出码返回', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    spawnMock.mockReturnValueOnce(child);
    try {
      const found: FoundClaudeCode = { path: join(dir, 'fake-claude.exe'), kind: 'external' };
      const settled = vi.fn();
      void readClaudePluginState(found, 1_000).then(settled);
      await vi.advanceTimersByTimeAsync(900);
      child.emit('exit', 0, null);
      // 模拟仍有写端持有管道，所以不会收到 close。
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).not.toHaveBeenCalled();
      child.stdout.write(enabledList.stdout);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith({
        state: 'installed', claude: 'external',
      });
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });

  it.skipIf(!windows)('查询超时且 taskkill 失败时回退到 child.kill', async () => {
    vi.useFakeTimers();
    const child = Object.assign(fakeChild(), { pid: 42, kill: vi.fn() });
    const killer = new ChildProcess();
    spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(killer);
    try {
      const found: FoundClaudeCode = { path: join(dir, 'fake-claude.exe'), kind: 'external' };
      const result = readClaudePluginState(found, 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawnedArgs()).toEqual([listArgs, ['/pid', '42', '/t', '/f']]);
      killer.emit('close', 1, null);
      await expect(result).resolves.toEqual({
        state: 'unknown', claude: 'external', detail: '查询 Claude Code 插件超时',
      });
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });
});

describe('安装 Claude 额度插件', () => {
  it('安装期间共享同一个 Promise，Claude Code 只收到一次安装命令', async () => {
    fakeClaude({ install: { stdout: '{"success":true}' } });
    const first = installClaudeQuotaPlugin();
    const second = installClaudeQuotaPlugin();
    expect(first).toBe(second);
    await expect(second).resolves.toEqual({ ok: true, claude: 'external' });
    expect(invocations().map(({ args }) => args)).toEqual([versionArgs, installArgs, listArgs]);
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装成功（外装的 Claude Code）']]);
  });

  it.each(['2.1.291', '2.1.99'])('版本 %s 太旧时只查版本并提示升级', async (version) => {
    const found = mockClaude({ stdout: `${version} (Claude Code)\n` });
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({
      ok: false, reason: 'failed',
      detail: `Claude Code 版本太旧（现在是 ${version}，要 2.1.292 或更新），先升级 Claude Code 再装`,
    });
    expect(spawnedArgs()).toEqual([versionArgs]);
  });

  it.each([
    { name: '2.1.292', version: { stdout: '2.1.292 (Claude Code)\n' } },
    { name: '2.1.330', version: currentVersion },
    { name: '2.10.0', version: { stdout: '2.10.0\n' } },
    { name: '版本取不到', version: { stdout: 'Claude Code 2.1.291\n' } },
    { name: '版本查询失败', version: { code: 1, stdout: '2.1.291\n' } },
  ])('$name 时继续安装并复查', async ({ version }) => {
    const found = mockClaude(version, {}, enabledList);
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({ ok: true, claude: 'external' });
    expect(spawnedArgs()).toEqual([versionArgs, installArgs, listArgs]);
  });

  it('版本查询在 30 秒超时后仍尝试安装', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const found = mockClaude({}, enabledList);
    spawnMock.mockReturnValueOnce(child);
    try {
      const result = installClaudeQuotaPlugin(found, 1_000);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(spawnedArgs()).toEqual([versionArgs]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toEqual({ ok: true, claude: 'external' });
      expect(spawnedArgs()).toEqual([versionArgs, installArgs, listArgs]);
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });

  it('安装后发现插件被停用，启用并复查成功后返回成功', async () => {
    const found = mockClaude(currentVersion, {}, disabledList, {}, enabledList);
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({ ok: true, claude: 'external' });
    expect(spawnedArgs()).toEqual([versionArgs, installArgs, listArgs, enableArgs, listArgs]);
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装成功（外装的 Claude Code）']]);
  });

  it.each([
    ...loadErrors,
    { name: '超长字符串', error: '加载失败 someone@example.com ' + '续'.repeat(250), cleaned: '加载失败 <邮箱> ' + '续'.repeat(250) },
  ])('安装成功但复查仍有加载错误时提示去插件管理处理（$name）', async ({ error, cleaned }) => {
    const plugins = [{ ...quotaPlugin, scope: 'user', enabled: true, errors: [error, '第二条错误'] }];
    const found = mockClaude(currentVersion, { code: 0 }, { stdout: JSON.stringify(plugins) });
    const result = await installClaudeQuotaPlugin(found);
    const prefix = '插件装了，但加载还是出错：';
    const suffix = '；请到 Claude Code 的插件管理里处理';
    expect(result).toEqual({
      ok: false, reason: 'failed', detail: prefix + cleaned.slice(0, 200 - prefix.length - suffix.length) + suffix,
    });
    if (!result.ok) expect(result.detail).not.toContain('重装');
    expect(spawnedArgs()).toEqual([versionArgs, installArgs, listArgs]);
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装失败（failed）']]);
  });

  it.each([
    { name: '启用失败后仍停用', outputs: [disabledList, { code: 1, stderr: privateError }, disabledList], args: [listArgs, enableArgs, listArgs] },
    { name: '启用退出码为 0 但仍停用', outputs: [disabledList, {}, disabledList], args: [listArgs, enableArgs, listArgs] },
    { name: '安装复查未找到插件', outputs: [{ stdout: '[]' }], args: [listArgs] },
    { name: '安装复查只找到项目范围的新插件', outputs: [{ stdout: JSON.stringify([{ ...quotaPlugin, scope: 'project' }]) }], args: [listArgs] },
    { name: '安装复查只找到本地范围的新插件', outputs: [{ stdout: JSON.stringify([{ ...quotaPlugin, scope: 'local', enabled: false }]) }], args: [listArgs] },
    { name: '安装复查命令失败', outputs: [{ code: 2, stderr: privateError }], args: [listArgs] },
  ])('$name 时提示在 Claude Code 里启用', async ({ outputs, args }) => {
    const found = mockClaude(currentVersion, {}, ...outputs);
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({
      ok: false, reason: 'failed', detail: '插件装上了，但没能启用；请在 Claude Code 的插件管理里启用 tokendock-quota',
    });
    expect(spawnedArgs()).toEqual([versionArgs, installArgs, ...args]);
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装失败（failed）']]);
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
    const found = fakeClaude();
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({ ok: true, claude: 'external' });
    const invocation = invocations().find(({ args }) => args[1] === 'install');
    expect(invocation?.values).toEqual({
      ...git, CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'], CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      NoDefaultCurrentDirectoryInExePath: windows ? '1' : null,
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
    const install = {
      code: 1,
      stdout: '正在安装\n' + JSON.stringify({ error, message: '其他字段' }) + '\n',
      stderr: 'stderr 的信息\n',
    };
    const found = fakeClaude({ install });
    const result = await installClaudeQuotaPlugin(found);
    const cleanPrefix = '找不到 ~\\repo 和 ~' + join('/', 'cache') + ' <邮箱> <令牌> ';
    expect(result).toEqual({ ok: false, reason: 'failed', detail: cleanPrefix + '续'.repeat(200 - cleanPrefix.length) });
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装失败（failed）']]);
  });

  it('stdout 最后一行没有可用的错误说明时取 stderr 最后一行非空文字', async () => {
    const install = {
      code: 1,
      stdout: '{"message":"较早的提示"}\n{"success":false}\n',
      stderr: '正在重试\n安装目录不可写\n\n',
    };
    const found = fakeClaude({ install });
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({
      ok: false, reason: 'failed', detail: '安装目录不可写',
    });
  });

  it('安装错误说明遮掉有标签的账号和凭据', async () => {
    const found = mockClaude(currentVersion, { code: 1, stdout: JSON.stringify({ error: privateError }) });
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({
      ok: false, reason: 'failed', detail: maskedError,
    });
    expect(spawnedArgs()).toEqual([versionArgs, installArgs]);
    expect(vi.mocked(log).mock.calls).toEqual([['Claude 额度插件：安装失败（failed）']]);
  });

  it.each(privateHeaders)('安装错误遮掉 $name 的完整值', async ({ error, masked }) => {
    const found = mockClaude(currentVersion, { code: 1, stdout: JSON.stringify({ error }) });
    await expect(installClaudeQuotaPlugin(found)).resolves.toEqual({ ok: false, reason: 'failed', detail: masked });
  });

  it('超时结束进程树并返回固定说明', async () => {
    const found = fakeClaude({ install: { hang: true } });
    await expect(installClaudeQuotaPlugin(found, 1_000)).resolves.toEqual({
      ok: false, reason: 'timeout', detail: 'Claude Code 安装插件超过 3 分钟没有完成',
    });
    // Windows 上启动的是 cmd.exe，记下 pid 的假 Claude 是它的子进程。
    if (windows) {
      const invocation = invocations().find(({ args }) => args[1] === 'install');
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
