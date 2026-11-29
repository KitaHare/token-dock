// macOS 适配层的单元测试：Antigravity 进程与监听端口解析、DeepSeek Key 读取、Codex 查找、磨砂判断和菜单栏细线几何。
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findClaudeCode } from '../../src/main/claude-plugin';
import { findCodexExe } from '../../src/main/core-host/codex-appserver';
import { createCodexAppServerCache, parseCodexAppServerRateLimits } from '../../src/core/providers/codex-quota';
import { readDarwinDeepSeekKey } from '../../src/main/darwin/deepseek-key';
import { isAntigravityCommandLine, parseLsofOutput, parsePsOutput } from '../../src/main/darwin/processes';
import { edgeLineRect, edgeWindowRect } from '../../src/main/geometry';
import { decideGlass } from '../../src/main/glass-policy';

const dir = mkdtempSync(join(tmpdir(), 'tokendock-darwin-'));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

describe('macOS Antigravity 进程与端口解析', () => {
  it('只认 language_server 且命令行带 --app_data_dir antigravity 的进程', () => {
    const ps = [
      '  123 /Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity --port 1234',
      '  456 /Applications/Other.app/Contents/MacOS/language_server --app_data_dir windsurf',
      '  789 /usr/bin/python3 --app_data_dir antigravity',
      ' 1024 /Applications/My App.app/bin/language_server_macos_arm --app_data_dir="antigravity"',
    ].join('\n');
    expect(isAntigravityCommandLine('/Applications/Antigravity.app/bin/language_server --app_data_dir antigravity')).toBe(true);
    expect(isAntigravityCommandLine('/Applications/Other.app/bin/language_server --app_data_dir other')).toBe(false);
    expect(parsePsOutput(ps)).toEqual([123, 1024]);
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
});

describe('macOS DeepSeek Key 与 Codex 查找', () => {
  it('环境变量优先，否则读数据目录下的 deepseek.key', () => {
    const data = join(dir, 'data');
    mkdirSync(data, { recursive: true });
    expect(readDarwinDeepSeekKey({}, data)).toBeNull();
    writeFileSync(join(data, 'deepseek.key'), '  synthetic-from-file  \n');
    expect(readDarwinDeepSeekKey({}, data)).toBe('synthetic-from-file');
    expect(readDarwinDeepSeekKey({ DEEPSEEK_API_KEY: 'synthetic-from-env' }, data)).toBe('synthetic-from-env');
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

  it('macOS 上能找到桌面版内置（按版本号选最新）和外装的 Claude Code', () => {
    const fakeHome = join(dir, 'mac-home');
    const oldBin = join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.99', 'old', 'claude.app', 'Contents', 'MacOS', 'claude');
    const desktopBin = join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.331', 'abc123', 'claude.app', 'Contents', 'MacOS', 'claude');
    mkdirSync(join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.99', 'old', 'claude.app', 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.331', 'abc123', 'claude.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(oldBin, '');
    writeFileSync(desktopBin, '');
    utimesSync(oldBin, 2_000, 2_000);
    utimesSync(desktopBin, 1_000, 1_000);
    expect(findClaudeCode({ HOME: fakeHome, PATH: join(dir, 'nope') }, 'darwin')).toEqual({ path: desktopBin, kind: 'desktop' });

    const localBin = join(fakeHome, '.local', 'bin', 'claude');
    mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true });
    writeFileSync(localBin, '');
    expect(findClaudeCode({ HOME: fakeHome, PATH: join(dir, 'nope') }, 'darwin')).toEqual({ path: localBin, kind: 'external' });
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

  it('顶部自动隐藏细线贴着 workArea.y，避开 macOS 菜单栏', () => {
    const bounds = { x: 0, y: 0, width: 1512, height: 982 };
    const workArea = { x: 0, y: 38, width: 1512, height: 900 };
    expect(edgeLineRect('top', bounds, workArea).y).toBe(38);
    expect(edgeWindowRect('top', bounds, workArea).y).toBe(38);
  });

  it('从 codex app-server 的 account/rateLimits/read 返回值解析实时 5 小时、周额度和套餐', () => {
    const now = Date.UTC(2026, 10, 28, 15, 0, 0);
    const reading = parseCodexAppServerRateLimits({
      rateLimits: {
        limitId: 'codex',
        planType: 'team',
        primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1_795_896_660 },
        secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: 1_796_394_259 },
      },
    }, now);
    expect(reading).toEqual({
      provider: 'codex',
      plan: 'Team',
      seenAt: now,
      fiveHour: { usedPercent: 2, resetsAt: 1_795_896_660_000 },
      week: { usedPercent: 28, resetsAt: 1_796_394_259_000 },
    });
    expect(parseCodexAppServerRateLimits({ rateLimits: { limitId: 'other' } }, now)).toBeNull();
  });

  it('codex app-server 失败结果同样进入 2 分钟冷却，且手动刷新使额度和重置卡共享同一次新查询', async () => {
    let clock = 1_000_000;
    let calls = 0;
    let nextResult: unknown | null = null;
    const cache = createCodexAppServerCache(async () => {
      calls += 1;
      return nextResult;
    }, 120_000, () => clock);

    // 首次失败：15 秒后自动轮询不重复拉起子进程
    expect(await cache.read(false)).toEqual({ raw: null, at: clock });
    clock += 15_000;
    expect(await cache.read(false)).toEqual({ raw: null, at: 1_000_000 });
    expect(calls).toBe(1);

    // 冷却期满后查到 3 张重置卡
    clock += 120_000;
    nextResult = { rateLimitResetCredits: { availableCount: 3 } };
    expect((await cache.read(false)).raw).toEqual({ rateLimitResetCredits: { availableCount: 3 } });
    expect(calls).toBe(2);

    // 手动刷新（invalidate 后即使重置卡分支先完成，额度分支随后调 cache.read() 也复用本轮结果，只查一次）
    clock += 5_000;
    nextResult = { rateLimitResetCredits: { availableCount: 2 } };
    cache.invalidate();
    const resetRes = await cache.read();
    const quotaRes = await cache.read();
    expect(calls).toBe(3);
    expect(quotaRes.raw).toEqual({ rateLimitResetCredits: { availableCount: 2 } });
    expect(resetRes.raw).toEqual({ rateLimitResetCredits: { availableCount: 2 } });
  });
});
