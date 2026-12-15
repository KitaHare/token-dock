// macOS 适配层的单元测试：Antigravity 两步进程与监听端口解析、DeepSeek Key 权限检查、Codex/Claude 查找与子进程 PATH、磨砂判断和菜单栏细线几何。
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { claudeCodeEnv, findClaudeCode } from '../../src/main/claude-plugin';
import { codexAppServerEnv, findCodexExe } from '../../src/main/core-host/codex-appserver';
import { readDarwinDeepSeekKey } from '../../src/main/darwin/deepseek-key';
import {
  FULL_SCAN_INTERVAL_MS,
  isAntigravityCommandLine,
  isLanguageServerComm,
  listAntigravityServers,
  parseLsofFieldOutput,
  parseLsofOutput,
  parseMacChromeOutput,
  parsePsCommOutput,
  parsePsCommandOutput,
  parsePsUidCommOutput,
  queryMacChromeVisibility,
  resetAntigravityServerCache,
  type ProcessRunner,
} from '../../src/main/darwin/processes';
import { edgeLineRect, edgeWindowRect, inHotZone } from '../../src/main/geometry';
import { decideGlass } from '../../src/main/glass-policy';

const dir = mkdtempSync(join(tmpdir(), 'tokendock-darwin-'));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

describe('macOS Antigravity 两步进程与端口解析', () => {
  it('第一步 comm 筛选：支持带空格路径的 language_server，忽略 vim、python3 和非 language_server 进程', () => {
    const comm = [
      '  123 /Applications/Antigravity.app/Contents/Resources/bin/language_server',
      '  456 /usr/bin/vim',
      '  789 /usr/bin/python3',
      ' 1024 /Applications/My App.app/bin/language_server_macos_arm',
      ' 2048 /Applications/Other.app/Contents/MacOS/language_server',
    ].join('\n');
    expect(isLanguageServerComm('/Applications/My App.app/bin/language_server_macos_arm')).toBe(true);
    expect(isLanguageServerComm('/usr/bin/vim')).toBe(false);
    expect(isLanguageServerComm('/usr/bin/python3')).toBe(false);
    expect(parsePsCommOutput(comm)).toEqual([123, 1024, 2048]);
  });

  it('第二步命令行筛选：只认带 --app_data_dir antigravity 的候选进程，windsurf 不算', () => {
    const cmd = [
      '  123 /Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity --port 1234',
      ' 1024 /Applications/My App.app/bin/language_server_macos_arm --app_data_dir="antigravity"',
      ' 2048 /Applications/Other.app/Contents/MacOS/language_server --app_data_dir windsurf',
    ].join('\n');
    expect(isAntigravityCommandLine('/Applications/Antigravity.app/bin/language_server --app_data_dir antigravity')).toBe(true);
    expect(isAntigravityCommandLine('/Applications/Other.app/bin/language_server --app_data_dir windsurf')).toBe(false);
    expect(parsePsCommandOutput(cmd)).toEqual([123, 1024]);
  });

  it('没有候选 language_server 时，不运行第二次 ps 和 lsof（不读取无关进程命令行）', async () => {
    const run = vi.fn<ProcessRunner>(async () => [
      '  100 /usr/bin/vim',
      '  200 /usr/bin/python3',
    ].join('\n'));
    expect(await listAntigravityServers(run)).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('/bin/ps', ['-ww', '-xo', 'pid=,comm=']);
  });

  it('有候选进程时，仅对候选 PID 取命令行，并对命中 Antigravity 的 PID 查 lsof', async () => {
    const run = vi.fn<ProcessRunner>(async (file, args) => {
      if (file === '/bin/ps' && args.includes('pid=,comm=')) {
        return [
          '  123 /Applications/Antigravity.app/Contents/Resources/bin/language_server',
          '  456 /Applications/Other.app/Contents/MacOS/language_server',
          '  789 /usr/bin/python3',
        ].join('\n');
      }
      if (file === '/bin/ps' && args.includes('-p')) {
        return [
          '  123 /Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity',
          '  456 /Applications/Other.app/Contents/MacOS/language_server --app_data_dir windsurf',
        ].join('\n');
      }
      return 'p123\nf7\ntIPv4\nn127.0.0.1:64292\n';
    });
    expect(await listAntigravityServers(run)).toEqual([{ pid: 123, listeningPorts: [64292] }]);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenNthCalledWith(2, '/bin/ps', ['-ww', '-o', 'pid=,command=', '-p', '123,456']);
    expect(run).toHaveBeenNthCalledWith(3, '/usr/sbin/lsof', ['-nP', '-l', '-F', 'ptn', '-i4TCP', '-sTCP:LISTEN', '-a', '-p', '123'], { allowExit1: true });
  });

  it('缓存 PID 命中时走定向并行校验（不再全表 ps -xo），进程变更或超时后自动退回全量扫描', async () => {
    resetAntigravityServerCache();
    let now = 1_000_000;
    let activePid = 123;
    const run = vi.fn<ProcessRunner>(async (file, args) => {
      if (file === '/bin/ps' && args.includes('pid=,comm=')) {
        return `  ${activePid} /Applications/Antigravity.app/Contents/Resources/bin/language_server\n`;
      }
      if (file === '/bin/ps' && args.includes('pid=,uid=,comm=')) {
        const requested = args[args.length - 1] ?? '';
        if (!requested.split(',').includes(String(activePid))) return '';
        return `  ${activePid} 501 /Applications/Antigravity.app/Contents/Resources/bin/language_server\n`;
      }
      if (file === '/bin/ps' && args.includes('pid=,command=')) {
        const requested = args[args.length - 1] ?? '';
        if (!requested.split(',').includes(String(activePid))) return '';
        return `  ${activePid} /Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity\n`;
      }
      if (file === '/usr/sbin/lsof') {
        const requested = args[args.length - 1] ?? '';
        if (!requested.split(',').includes(String(activePid))) return '';
        return `p${activePid}\nf7\ntIPv4\nn127.0.0.1:64292\n`;
      }
      return '';
    });

    // 1) 首次全量扫描：发现 PID 123
    expect(await listAntigravityServers(run, { useCache: true, now: () => now, currentUid: 501 }))
      .toEqual([{ pid: 123, listeningPorts: [64292] }]);
    expect(run.mock.calls.some(([f, a]) => f === '/bin/ps' && a.includes('-xo'))).toBe(true);

    // 2) 20 秒后再次轮询：直接定向校验 PID 123，不再调用全表 ps -xo
    run.mockClear();
    now += 20_000;
    expect(await listAntigravityServers(run, { useCache: true, now: () => now, currentUid: 501 }))
      .toEqual([{ pid: 123, listeningPorts: [64292] }]);
    expect(run.mock.calls.some(([f, a]) => f === '/bin/ps' && a.includes('-xo'))).toBe(false);
    expect(run).toHaveBeenCalledWith('/bin/ps', ['-ww', '-o', 'pid=,uid=,comm=', '-p', '123']);

    // 3) UID 不匹配时拒绝（防止 PID 复用被其他用户进程顶替），并退回全量扫描
    run.mockClear();
    now += 20_000;
    expect(parsePsUidCommOutput('  123 0 /Applications/Antigravity.app/bin/language_server\n', 501)).toEqual([]);

    // 4) Antigravity 重启换了新 PID 456：定向校验失效，同一次轮询立刻退回全量扫描并发现 456
    activePid = 456;
    expect(await listAntigravityServers(run, { useCache: true, now: () => now, currentUid: 501 }))
      .toEqual([{ pid: 456, listeningPorts: [64292] }]);
    expect(run.mock.calls.some(([f, a]) => f === '/bin/ps' && a.includes('-xo'))).toBe(true);

    // 5) 超过 FULL_SCAN_INTERVAL_MS 后自动做一次全量兜底扫描
    run.mockClear();
    now += FULL_SCAN_INTERVAL_MS;
    expect(await listAntigravityServers(run, { useCache: true, now: () => now, currentUid: 501 }))
      .toEqual([{ pid: 456, listeningPorts: [64292] }]);
    expect(run.mock.calls.some(([f, a]) => f === '/bin/ps' && a.includes('-xo'))).toBe(true);

    resetAntigravityServerCache();
  });

  it('从 lsof -F ptn 字段输出里只解析 IPv4 的 127.0.0.1 / * 监听端口，拒绝 IPv6 与非回环地址', () => {
    const fields = [
      'p123',
      'f7', 'tIPv4', 'n127.0.0.1:64292',
      'f8', 'tIPv4', 'n127.0.0.1:64293',
      'f9', 'tIPv6', 'n[::1]:64294',
      'f10', 'tIPv4', 'n192.168.1.2:9999',
      'p1024',
      'f11', 'tIPv4', 'n*:5555',
      'f12', 'tIPv6', 'n*:6666',
    ].join('\n');
    const ports = parseLsofFieldOutput(fields);
    expect(ports.get(123)).toEqual([64292, 64293]);
    expect(ports.get(1024)).toEqual([5555]);
  });

  it('从 lsof 输出里只解析 IPv4 的 127.0.0.1 / * 监听端口，拒绝 IPv6 [::1] 与非回环地址', () => {
    const lsof = [
      'COMMAND    PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
      'language_  123   user    7u  IPv4 0x1234567890abcdef      0t0  TCP 127.0.0.1:64292 (LISTEN)',
      'language_  123   user    8u  IPv4 0x1234567890abcde0      0t0  TCP 127.0.0.1:64293 (LISTEN)',
      'language_  123   user    9u  IPv6 0x1234567890abcde1      0t0  TCP [::1]:64294 (LISTEN)',
      'language_  123   user   10u  IPv4 0x1234567890abcde2      0t0  TCP 192.168.1.2:9999 (LISTEN)',
      'language_ 1024   user   11u  IPv4 0x1234567890abcde3      0t0  TCP *:5555 (LISTEN)',
      'language_ 1024   user   12u  IPv6 0x1234567890abcde4      0t0  TCP *:6666 (LISTEN)',
    ].join('\n');
    const ports = parseLsofOutput(lsof);
    expect(ports.get(123)).toEqual([64292, 64293]);
    expect(ports.get(1024)).toEqual([5555]);
  });

  it('macOS 系统栏可见状态解析：区分全屏隐藏、程序坞/菜单栏呼出、离屏菜单栏、多屏与刘海安全区', async () => {
    const primary = { x: 0, y: 0, width: 1408, height: 881 };
    // 全屏且程序坞与菜单栏都隐藏
    expect(parseMacChromeOutput('{"w":[],"s":[[0,0,1408,881,0]]}', primary))
      .toEqual({ dockVisible: false, menuBarVisible: false, safeAreaTop: 0 });
    // 普通桌面或全屏呼出：layer 20 程序坞 + layer 24 菜单栏 + 刘海高度 37
    expect(parseMacChromeOutput(JSON.stringify({
      w: [
        [20, 0, 0, 1408, 881],
        [24, 0, 0, 1408, 30],
      ],
      s: [[0, 0, 1408, 881, 37]],
    }), primary)).toEqual({ dockVisible: true, menuBarVisible: true, safeAreaTop: 37 });
    // 离屏隐藏的菜单栏（Y=-30）与另一块屏幕上的程序坞不误报为主屏可见
    expect(parseMacChromeOutput(JSON.stringify({
      w: [
        [20, 1408, 0, 1920, 1080],
        [24, 0, -30, 1408, 30],
        [24, 1408, 0, 1920, 30],
      ],
      s: [[0, 0, 1408, 881, 0]],
    }), primary)).toEqual({ dockVisible: false, menuBarVisible: false, safeAreaTop: 0 });
    // 命令失败或非法输出返回 null，由调用方维持安全默认态
    expect(parseMacChromeOutput('', primary)).toBeNull();
    expect(parseMacChromeOutput('not-json', primary)).toBeNull();

    const run = vi.fn<ProcessRunner>(async () => '{"w":[[20,0,0,1408,881]],"s":[[0,0,1408,881,0]]}');
    expect(await queryMacChromeVisibility(primary, run))
      .toEqual({ dockVisible: true, menuBarVisible: false, safeAreaTop: 0 });
    expect(run).toHaveBeenCalledWith('/usr/bin/osascript', ['-l', 'JavaScript', '-e', expect.stringContaining('CGWindowListCopyWindowInfo')]);
  });
});

describe('macOS DeepSeek Key 权限检查与 Codex / Claude 查找', () => {
  it('环境变量优先；deepseek.key 仅允许 0600 普通文件，拒绝 0644 和符号链接', () => {
    const data = join(dir, 'data');
    mkdirSync(data, { recursive: true });
    expect(readDarwinDeepSeekKey({}, data)).toBeNull();
    expect(readDarwinDeepSeekKey({ DEEPSEEK_API_KEY: 'synthetic-from-env' }, data)).toBe('synthetic-from-env');

    if (process.platform !== 'win32') {
      const keyFile = join(data, 'deepseek.key');
      writeFileSync(keyFile, '  synthetic-from-file  \n');
      chmodSync(keyFile, 0o600);
      expect(readDarwinDeepSeekKey({}, data)).toBe('synthetic-from-file');
      expect(readDarwinDeepSeekKey({ DEEPSEEK_API_KEY: 'synthetic-from-env' }, data)).toBe('synthetic-from-env');

      chmodSync(keyFile, 0o644);
      expect(readDarwinDeepSeekKey({}, data)).toBeNull();

      const symDir = join(dir, 'data-symlink');
      mkdirSync(symDir, { recursive: true });
      const target = join(dir, 'target.key');
      writeFileSync(target, 'synthetic-target\n');
      chmodSync(target, 0o600);
      symlinkSync(target, join(symDir, 'deepseek.key'));
      expect(readDarwinDeepSeekKey({}, symDir)).toBeNull();
    }
  });

  it('macOS 上能从 ChatGPT.app / Codex.app 应用包或 PATH 找到 codex', () => {
    const apps = join(dir, 'apps');
    const older = join(apps, 'Codex.app', 'Contents', 'Resources', 'codex');
    const newer = join(apps, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex');
    mkdirSync(join(apps, 'Codex.app', 'Contents', 'Resources'), { recursive: true });
    mkdirSync(join(apps, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(older, '');
    writeFileSync(newer, '');
    utimesSync(older, 1_000, 1_000);
    utimesSync(newer, 2_000, 2_000);
    expect(findCodexExe({ HOME: dir }, 'darwin', [apps])).toBe(newer);

    if (process.platform !== 'win32') {
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const cli = join(binDir, 'codex');
      writeFileSync(cli, '');
      expect(findCodexExe({ PATH: binDir }, 'darwin', [join(dir, 'empty-apps')])).toBe(cli);
    }
  });

  it('macOS 上能找到桌面版内置（按版本号选最新）、外装及注入目录里的 Claude Code', () => {
    const fakeHome = join(dir, 'mac-home');
    const oldBin = join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.99', 'old', 'claude.app', 'Contents', 'MacOS', 'claude');
    const desktopBin = join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.331', 'abc123', 'claude.app', 'Contents', 'MacOS', 'claude');
    mkdirSync(join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.99', 'old', 'claude.app', 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.331', 'abc123', 'claude.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(oldBin, '');
    writeFileSync(desktopBin, '');
    utimesSync(oldBin, 2_000, 2_000);
    utimesSync(desktopBin, 1_000, 1_000);
    expect(findClaudeCode({ HOME: fakeHome, PATH: '/usr/bin:/bin' }, 'darwin', [])).toEqual({ path: desktopBin, kind: 'desktop' });

    // PATH 只有 /usr/bin:/bin（模拟 Finder 启动）时，能从注入的目录找到 claude
    const injectedBrew = join(dir, 'fake-homebrew-bin');
    mkdirSync(injectedBrew, { recursive: true });
    const brewClaude = join(injectedBrew, 'claude');
    writeFileSync(brewClaude, '');
    expect(findClaudeCode({ HOME: fakeHome, PATH: '/usr/bin:/bin' }, 'darwin', [injectedBrew])).toEqual({ path: brewClaude, kind: 'external' });

    const localBin = join(fakeHome, '.local', 'bin', 'claude');
    mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true });
    writeFileSync(localBin, '');
    expect(findClaudeCode({ HOME: fakeHome, PATH: '/usr/bin:/bin' }, 'darwin', [injectedBrew])).toEqual({ path: localBin, kind: 'external' });
  });

  it('darwin 子进程 PATH 含可执行文件所在目录与 Homebrew 目录（去重），win32 子进程 PATH 保持不变', () => {
    const macClaudeEnv = claudeCodeEnv({ PATH: '/usr/bin:/bin:/opt/homebrew/bin' }, 'darwin', '/custom/node-bin/claude');
    expect(macClaudeEnv['PATH']).toBe('/custom/node-bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');

    const winClaudeEnv = claudeCodeEnv({ Path: 'C:\\Windows\\System32' }, 'win32', 'C:\\Tools\\claude.exe');
    expect(winClaudeEnv['Path']).toBe('C:\\Windows\\System32');
    expect(winClaudeEnv['PATH']).toBeUndefined();

    const macCodexEnv = codexAppServerEnv({ PATH: '/usr/bin:/bin:/usr/local/bin' }, 'darwin', '/custom/codex-bin/codex');
    expect(macCodexEnv['PATH']).toBe('/custom/codex-bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');

    const winCodexEnv = codexAppServerEnv({ PaTh: 'C:\\Windows\\System32' }, 'win32', 'C:\\Tools\\codex.exe');
    expect(winCodexEnv['PaTh']).toBe('C:\\Windows\\System32');
    expect(winCodexEnv['PATH']).toBeUndefined();
  });

  it('TMPDIR 仅在 darwin 传给 claude 和 codex 子进程，win32 与 linux 均不传', () => {
    const hasAnyTmpdir = (env: NodeJS.ProcessEnv) => Object.keys(env).some((k) => k.toUpperCase() === 'TMPDIR');
    for (const buildEnv of [claudeCodeEnv, codexAppServerEnv]) {
      const winEnv = buildEnv({ TMPDIR: 'C:\\tmp1', TmpDir: 'C:\\tmp2' }, 'win32');
      expect(hasAnyTmpdir(winEnv)).toBe(false);

      const linuxEnv = buildEnv({ TMPDIR: '/tmp/synthetic-linux' }, 'linux');
      expect(hasAnyTmpdir(linuxEnv)).toBe(false);

      const darwinWithTmp = buildEnv({ TMPDIR: '/var/folders/synthetic/' }, 'darwin');
      expect(darwinWithTmp['TMPDIR']).toBe('/var/folders/synthetic/');

      const darwinWithoutTmp = buildEnv({}, 'darwin');
      expect('TMPDIR' in darwinWithoutTmp).toBe(false);
    }
  });
});

describe('macOS 磨砂与菜单栏避让', () => {
  it('macOS 下不校验 Windows 版本号，仍遵守高对比度、降低透明度和强制退路', () => {
    const base = { forced: false, isDarwin: true, windowsBuild: 0, highContrast: false, transparencyEnabled: true, energySaver: false };
    expect(decideGlass(base)).toEqual({ mode: 'frosted' });
    expect(decideGlass({ ...base, transparencyEnabled: false })).toEqual({ mode: 'fallback', reason: 'transparency-off' });
    expect(decideGlass({ ...base, highContrast: true })).toEqual({ mode: 'fallback', reason: 'high-contrast' });
    expect(decideGlass({ ...base, forced: true })).toEqual({ mode: 'fallback', reason: 'forced' });
  });

  it('顶部自动隐藏细线贴着物理顶边 bounds.y，甩到顶边即可触发', () => {
    const bounds = { x: 0, y: 0, width: 1512, height: 982 };
    const workArea = { x: 0, y: 38, width: 1512, height: 900 };

    expect(edgeLineRect('top', bounds, workArea).y).toBe(0);
    expect(edgeWindowRect('top', bounds, workArea).y).toBe(0);
    expect(inHotZone('top', { x: 756, y: 0 }, bounds, workArea)).toBe(true);
    expect(inHotZone('top', { x: 756, y: 38 }, bounds, workArea)).toBe(false);
  });
});
