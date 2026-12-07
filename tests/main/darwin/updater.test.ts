import { ChildProcess, spawn, type SpawnOptions } from 'node:child_process';
import { chmod, mkdir, mkdtempDisposable, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createPackage } from '@electron/asar';
import { expect, it, vi } from 'vitest';
import { MAC_ARM64_ASSET } from '../../../src/core/update/release';
import { ZipError } from '../../../src/core/update/zip-extract';
import { APPLY_SH } from '../../../src/main/darwin/apply-script';
import { createDarwinUpdateDriver } from '../../../src/main/darwin/updater';
import type { ApplyConfig } from '../../../src/main/update/driver';

const home = '/Users/fixture';
const freeSpace = { bsize: 4096, bavail: 200_000 };

function makePlist(version = '0.4.0', bundleId = 'com.electron.tokendock', executable = 'TokenDock'): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>CFBundleExecutable</key>
    <string>${executable}</string>
    <key>CFBundleIdentifier</key>
    <string>${bundleId}</string>
    <key>CFBundleShortVersionString</key>
    <string>${version}</string>
  </dict>
</plist>
`;
}

async function createAppBundle(
  bundleDir: string,
  {
    version = '0.4.0',
    bundleId = 'com.electron.tokendock',
    executable = 'TokenDock',
    exeContent = '#!/bin/sh\nexit 0\n',
    asarVersion = version,
    withFrameworkSymlink = true,
  }: {
    version?: string;
    bundleId?: string;
    executable?: string;
    exeContent?: string;
    asarVersion?: string;
    withFrameworkSymlink?: boolean;
  } = {},
) {
  const macosDir = join(bundleDir, 'Contents', 'MacOS');
  const resourcesDir = join(bundleDir, 'Contents', 'Resources');
  const fwVersions = join(bundleDir, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions');
  await Promise.all([
    mkdir(macosDir, { recursive: true }),
    mkdir(resourcesDir, { recursive: true }),
    mkdir(join(fwVersions, 'A'), { recursive: true }),
  ]);
  const exePath = join(macosDir, executable);
  await writeFile(exePath, exeContent, 'utf8');
  if (process.platform !== 'win32') await chmod(exePath, 0o755);
  await writeFile(join(bundleDir, 'Contents', 'Info.plist'), makePlist(version, bundleId, executable), 'utf8');
  if (withFrameworkSymlink) {
    if (process.platform === 'win32') {
      await mkdir(join(fwVersions, 'Current'), { recursive: true });
    } else {
      await symlink('A', join(fwVersions, 'Current'));
    }
  }
  const asarSrc = join(dirname(bundleDir), `.asar-src-${Math.random().toString(16).slice(2)}`);
  await mkdir(asarSrc, { recursive: true });
  await writeFile(join(asarSrc, 'package.json'), JSON.stringify({ name: 'token-dock', version: asarVersion }), 'utf8');
  await createPackage(asarSrc, join(resourcesDir, 'app.asar'));
  await rm(asarSrc, { recursive: true, force: true });
}

async function setup(root: string) {
  const appDir = join(root, 'TokenDock.app');
  const dataDir = join(root, 'data');
  const tempDir = join(root, 'temp');
  await Promise.all([mkdir(dataDir), mkdir(tempDir)]);
  await createAppBundle(appDir);
  const options = { home, tempDir, arch: 'arm64' };
  const context = { appDir, dataDir, isPackaged: true, needBytes: 650 * 1024 * 1024 };
  return { appDir, dataDir, tempDir, options, context };
}

function applyConfig(root: string, overrides: Partial<ApplyConfig> = {}): ApplyConfig {
  const workDir = join(root, '.tokendock-update-work-abcdef123456');
  const readyToken = 'a1'.repeat(12);
  return {
    parentPid: 999_999,
    appDir: join(root, 'TokenDock.app'),
    stagingDir: join(workDir, 'staging'),
    workDir,
    backupDir: join(root, '.tokendock-update-backup-abcdef123456'),
    exeName: 'TokenDock',
    readyToken,
    acceptedFile: join(workDir, 'apply-accepted'),
    readyFile: join(root, 'data', `update-ready-${readyToken}.ok`),
    resultFile: join(root, 'data', 'update-result.json'),
    fromVersion: '0.4.0',
    toVersion: '0.5.0',
    waitExitTimeoutMs: 15_000,
    swapRetryTimeoutMs: 10_000,
    launchReadyTimeoutMs: 60_000,
    stableGraceMs: 3_000,
    ...overrides,
  };
}

it('仅在 Apple Silicon (arm64) 启用自动更新，Intel 架构明确关闭', () => {
  expect(createDarwinUpdateDriver({ arch: 'arm64' })).toMatchObject({ supported: true, assetName: MAC_ARM64_ASSET });
  expect(createDarwinUpdateDriver({ arch: 'x64' })).toMatchObject({ supported: false, assetName: MAC_ARM64_ASSET });
});

it('开发版预检立即返回 dev-mode', async () => {
  const driver = createDarwinUpdateDriver({ home, tempDir: '/tmp/synthetic-temp', arch: 'arm64' });
  await expect(driver.preflight({ appDir: '/Applications/TokenDock.app', dataDir: '/Users/fixture/.token-dock', isPackaged: false, needBytes: 1 }))
    .resolves.toEqual({ code: 'dev-mode' });
});

it.each([
  ['/', '系统根目录'],
  ['/Applications', '应用程序'],
  ['/System/Applications/TokenDock.app', 'System'],
  ['/Library', '资源库'],
  ['/Users', '用户'],
  ['/tmp', '临时文件夹'],
  ['/private/tmp', '临时文件夹'],
  ['/Users/fixture', '用户文件夹'],
  ['/Users/fixture/Desktop', '桌面'],
  ['/Users/fixture/Downloads', '下载'],
  ['/Users/fixture/Documents', '文档'],
  ['/Users/fixture/Applications', '应用程序'],
  ['/private/var/folders/aa/bb/T/AppTranslocation/1234-ABCD/d/TokenDock.app', 'App Translocation 临时路径'],
])('拒绝高危路径 %s 并给出中文位置', async (appDir, placeName) => {
  const driver = createDarwinUpdateDriver({ home, tempDir: '/tmp/synthetic-temp', arch: 'arm64' });
  await expect(driver.preflight({ appDir, dataDir: '/Users/fixture/.token-dock', isPackaged: true, needBytes: 1 })).resolves.toEqual({
    code: 'unsafe-dir', unsafeKind: 'system', placeName,
  });
});

it('正常 TokenDock.app 通过预检，允许 .DS_Store 与 .tokendock-keep，写入探针不残留', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  await writeFile(join(appDir, '.DS_Store'), 'synthetic');
  await writeFile(join(appDir, '.tokendock-keep'), '');
  const statfs = vi.fn(async () => freeSpace);
  const driver = createDarwinUpdateDriver({ ...options, statfs });
  await expect(driver.preflight(context)).resolves.toBeNull();
  expect(statfs).toHaveBeenCalledExactlyOnceWith(dir.path);
  expect((await readdir(appDir)).sort()).toEqual(['.DS_Store', '.tokendock-keep', 'Contents']);
  expect((await readdir(dir.path)).sort()).toEqual(['TokenDock.app', 'data', 'temp']);
});

it('拒绝非 .app 目录、混入其他文件、Bundle ID 不符或数据目录嵌套在包内', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  const driver = createDarwinUpdateDriver({ ...options, statfs: async () => freeSpace });

  // 非 .app 目录
  const plainDir = join(dir.path, 'TokenDock');
  await mkdir(plainDir);
  await expect(driver.preflight({ ...context, appDir: plainDir })).resolves.toEqual({ code: 'unsafe-dir', unsafeKind: 'mixed' });

  // 数据目录嵌套在 .app 内
  await expect(driver.preflight({ ...context, dataDir: join(appDir, 'Contents', 'data') }))
    .resolves.toEqual({ code: 'unsafe-dir', unsafeKind: 'mixed' });

  // .app 顶层混入额外文件
  const notes = join(appDir, 'notes.txt');
  await writeFile(notes, 'synthetic notes');
  await expect(driver.preflight(context)).resolves.toEqual({ code: 'unsafe-dir', unsafeKind: 'mixed' });
  await rm(notes);

  // Bundle ID 不符
  await writeFile(join(appDir, 'Contents', 'Info.plist'), makePlist('0.4.0', 'com.example.other'), 'utf8');
  await expect(driver.preflight(context)).resolves.toEqual({ code: 'unsafe-dir', unsafeKind: 'mixed' });
});

it.each(['app', 'parent'])('%s 不可写时返回 not-writable 且不查空间', async (denied) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  const deniedDir = denied === 'app' ? appDir : dir.path;
  const write = vi.fn<typeof writeFile>(async (dest, data, flags) => {
    if (dirname(String(dest)) === deniedDir) throw new Error('synthetic EACCES');
    return writeFile(dest, data, flags);
  });
  const statfs = vi.fn(async () => freeSpace);
  const driver = createDarwinUpdateDriver({ ...options, fs: { writeFile: write }, statfs });
  await expect(driver.preflight(context)).resolves.toEqual({ code: 'not-writable' });
  expect(statfs).not.toHaveBeenCalled();
});

it('磁盘空间不足时返回 disk-full 且不带 Windows 盘符', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { options, context } = await setup(dir.path);
  const driver = createDarwinUpdateDriver({ ...options, statfs: async () => ({ bavail: 20_000, bsize: 4096 }) });
  await expect(driver.preflight(context)).resolves.toEqual({
    code: 'disk-full', needBytes: context.needBytes, freeBytes: 20_000 * 4096,
  });
});

it('extractAndVerify 用 ditto 解压、校验 Info.plist 与 app.asar 版本并提升 TokenDock.app 到 stagingDir', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { options } = await setup(dir.path);
  const workDir = join(dir.path, '.tokendock-update-work-test01');
  const staging = join(workDir, 'staging');
  const zip = join(workDir, 'package.zip');
  await mkdir(workDir);
  await writeFile(zip, 'synthetic zip');

  const onProgress = vi.fn();
  const spawnMock = vi.fn((file: string, args: string[], _opts: SpawnOptions) => {
    expect(file).toBe('/usr/bin/ditto');
    expect(args.slice(0, 4)).toEqual(['-x', '-k', '--noqtn', '--norsrc']);
    expect(args[4]).toBe(zip);
    const dest = args[5]!;
    const child = new ChildProcess();
    void createAppBundle(join(dest, 'TokenDock.app'), { version: '0.5.0', asarVersion: '0.5.0' }).then(() => {
      child.emit('exit', 0, null);
    });
    return child;
  });

  const driver = createDarwinUpdateDriver({ ...options, spawn: spawnMock });
  await expect(driver.extractAndVerify(zip, staging, '0.5.0', new AbortController().signal, onProgress)).resolves.toBeNull();
  expect(onProgress).toHaveBeenCalledWith(100, 100);
  // TokenDock.app 已被提升为 stagingDir 本身，unzip 临时目录已清理
  expect((await stat(join(staging, 'Contents', 'MacOS', 'TokenDock'))).isFile()).toBe(true);
  expect((await stat(join(staging, 'Contents', 'Resources', 'app.asar'))).isFile()).toBe(true);
  await expect(stat(join(workDir, 'unzip'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('extractAndVerify 拒绝版本不一致、非空 staging、ditto 失败与取消信号', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { options } = await setup(dir.path);

  // 版本不匹配（Info.plist 0.5.0 但 app.asar 0.4.9）
  {
    const workDir = join(dir.path, 'work-mismatch');
    const staging = join(workDir, 'staging');
    await mkdir(workDir);
    const spawnMock = vi.fn((_f: string, args: string[]) => {
      const child = new ChildProcess();
      void createAppBundle(join(args[5]!, 'TokenDock.app'), { version: '0.5.0', asarVersion: '0.4.9' }).then(() => {
        child.emit('exit', 0, null);
      });
      return child;
    });
    const driver = createDarwinUpdateDriver({ ...options, spawn: spawnMock });
    await expect(driver.extractAndVerify(join(workDir, 'p.zip'), staging, '0.5.0', new AbortController().signal)).resolves.toBe('bad-package');
  }

  // staging 非空 -> extract-failed
  {
    const workDir = join(dir.path, 'work-nonempty');
    const staging = join(workDir, 'staging');
    await mkdir(staging, { recursive: true });
    await writeFile(join(staging, 'leftover'), 'x');
    const driver = createDarwinUpdateDriver(options);
    await expect(driver.extractAndVerify(join(workDir, 'p.zip'), staging, '0.5.0', new AbortController().signal)).resolves.toBe('extract-failed');
  }

  // ditto 退出码非 0 -> extract-failed
  {
    const workDir = join(dir.path, 'work-fail');
    const staging = join(workDir, 'staging');
    await mkdir(workDir);
    const spawnMock = vi.fn(() => {
      const child = new ChildProcess();
      setImmediate(() => child.emit('exit', 1, null));
      return child;
    });
    const driver = createDarwinUpdateDriver({ ...options, spawn: spawnMock });
    await expect(driver.extractAndVerify(join(workDir, 'p.zip'), staging, '0.5.0', new AbortController().signal)).resolves.toBe('extract-failed');
  }

  // 取消信号 -> 杀掉 ditto 并抛 ZipError('aborted')
  {
    const workDir = join(dir.path, 'work-abort');
    const staging = join(workDir, 'staging');
    await mkdir(workDir);
    const controller = new AbortController();
    const child = new ChildProcess();
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    const spawnMock = vi.fn(() => {
      setImmediate(() => controller.abort());
      return child;
    });
    const driver = createDarwinUpdateDriver({ ...options, spawn: spawnMock });
    await expect(driver.extractAndVerify(join(workDir, 'p.zip'), staging, '0.5.0', controller.signal))
      .rejects.toMatchObject({ name: 'ZipError', code: 'aborted' } satisfies Partial<ZipError>);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  }
});

it.runIf(process.platform !== 'win32')('extractAndVerify 拒绝越出 .app 包外的相对和绝对符号链接', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-symlink-'));
  const { options } = await setup(dir.path);
  const outsideFile = join(dir.path, 'outside.txt');
  await writeFile(outsideFile, 'secret');

  for (const [label, target] of [['relative', '../../../../outside.txt'], ['absolute', outsideFile]] as const) {
    const workDir = join(dir.path, `work-${label}`);
    const staging = join(workDir, 'staging');
    await mkdir(workDir);
    const spawnMock = vi.fn((_f: string, args: string[]) => {
      const child = new ChildProcess();
      const bundle = join(args[5]!, 'TokenDock.app');
      void createAppBundle(bundle, { version: '0.5.0' }).then(async () => {
        await symlink(target, join(bundle, 'Contents', 'Resources', 'escape-link'));
        child.emit('exit', 0, null);
      });
      return child;
    });
    const driver = createDarwinUpdateDriver({ ...options, spawn: spawnMock });
    await expect(driver.extractAndVerify(join(workDir, 'p.zip'), staging, '0.5.0', new AbortController().signal)).resolves.toBe('bad-package');
  }
});

it('launchApplyHelper 过滤敏感环境变量、写入脚本和配置并等待接手确认', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { options, tempDir } = await setup(dir.path);
  const cfg = applyConfig(dir.path);
  await mkdir(cfg.workDir, { recursive: true });

  const child = new ChildProcess();
  const unref = vi.spyOn(child, 'unref').mockImplementation(() => child);
  let spawnArgs: string[] = [];
  let spawnOpts: SpawnOptions = {};
  const spawnMock = vi.fn((file: string, args: string[], opts: SpawnOptions) => {
    expect(file).toBe('/bin/sh');
    spawnArgs = args;
    spawnOpts = opts;
    return child;
  });

  const filtered = [
    'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ASAR', 'NODE_OPTIONS', 'NODE_V8_COVERAGE',
    'TOKENDOCK_UPDATE_VERIFY_TOKEN', 'TOKENDOCK_UPDATE_TEST_AUTOSTART',
  ];
  const driver = createDarwinUpdateDriver({
    ...options,
    env: { PATH: '/usr/bin:/bin', ...Object.fromEntries(filtered.map((k) => [k, '1'])) },
    spawn: spawnMock,
  });

  const launching = driver.launchApplyHelper(cfg);
  await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
  expect(spawnOpts.detached).toBe(true);
  expect(spawnOpts.stdio).toBe('ignore');
  expect(unref).toHaveBeenCalledTimes(1);
  for (const name of filtered) expect(Object.keys(spawnOpts.env ?? {})).not.toContain(name);
  expect(spawnOpts.env?.NODE_V8_COVERAGE).toBeUndefined();

  const [scriptPath, configPath] = spawnArgs;
  expect(await readFile(scriptPath!, 'utf8')).toBe(APPLY_SH);
  expect(JSON.parse(await readFile(configPath!, 'utf8'))).toEqual(cfg);

  await writeFile(cfg.acceptedFile, cfg.readyToken, 'utf8');
  await launching;
  expect((await readdir(tempDir)).length).toBe(1);
});

it('launchApplyHelper 接手超时或子进程异常退出时撤回配置并清理临时目录', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { options, tempDir } = await setup(dir.path);
  const cfg = applyConfig(dir.path);
  await mkdir(cfg.workDir, { recursive: true });

  // 超时未写 acceptedFile
  {
    const child = new ChildProcess();
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    vi.spyOn(child, 'unref').mockImplementation(() => child);
    const driver = createDarwinUpdateDriver({ ...options, spawn: () => child, acceptTimeoutMs: 30 });
    await expect(driver.launchApplyHelper(cfg)).rejects.toThrow('替换脚本确认接手超时');
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(await readdir(tempDir)).toEqual([]);
  }

  // 脚本异常退出
  {
    const child = new ChildProcess();
    vi.spyOn(child, 'unref').mockImplementation(() => child);
    const driver = createDarwinUpdateDriver({
      ...options,
      spawn: () => {
        setImmediate(() => child.emit('exit', 1, null));
        return child;
      },
      acceptTimeoutMs: 500,
    });
    await expect(driver.launchApplyHelper(cfg)).rejects.toThrow('替换脚本异常退出（1）');
    expect(await readdir(tempDir)).toEqual([]);
  }
});

it('cleanupStale 只清理过期的成功备份及其他过期残留，保留未标记和 .tokendock-keep 备份', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-driver-'));
  const { options, appDir, dataDir, tempDir } = await setup(dir.path);
  const unmarkedBackup = join(dir.path, '.tokendock-update-backup-unmarked');
  const keptBackup = join(dir.path, '.tokendock-update-backup-kept');
  const doneBackup = join(dir.path, '.tokendock-update-backup-done');
  const recentBackup = join(dir.path, '.tokendock-update-backup-new');
  const work = join(dir.path, '.tokendock-update-work-old');
  const fresh = join(dir.path, '.tokendock-update-work-new');
  const helper = join(tempDir, 'tokendock-updater-old');
  const recentHelper = join(tempDir, 'tokendock-updater-new');
  const ready = join(dataDir, 'update-ready-old.ok');
  const recentReady = join(dataDir, 'update-ready-new.ok');
  const age = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const setAge = (p: string, minutes: number) => utimes(p, age(minutes), age(minutes));

  await Promise.all([unmarkedBackup, keptBackup, doneBackup, recentBackup, work, fresh, helper, recentHelper].map((p) => mkdir(p)));
  await Promise.all([
    writeFile(join(keptBackup, '.tokendock-keep'), ''),
    writeFile(join(doneBackup, '.tokendock-done'), ''),
    writeFile(join(recentBackup, '.tokendock-done'), ''),
    writeFile(ready, 'synthetic'),
    writeFile(recentReady, 'synthetic'),
  ]);
  await Promise.all([
    setAge(unmarkedBackup, 11), setAge(keptBackup, 24 * 60), setAge(doneBackup, 11), setAge(recentBackup, 9),
    setAge(work, 11), setAge(fresh, 9),
    setAge(helper, 61), setAge(recentHelper, 59), setAge(ready, 61), setAge(recentReady, 59),
  ]);

  const driver = createDarwinUpdateDriver(options);
  await driver.cleanupStale(appDir, dataDir);

  for (const removed of [doneBackup, work, helper, ready]) {
    await expect(stat(removed)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  for (const preserved of [unmarkedBackup, keptBackup, recentBackup, fresh]) {
    expect((await stat(preserved)).isDirectory()).toBe(true);
  }
  expect(await readdir(tempDir)).toEqual([basename(recentHelper)]);
  expect(await readdir(dataDir)).toEqual([basename(recentReady)]);
});

it('APPLY_SH 静态不变量：撤回检查在改名前、写 .tokendock-done 在删备份前、回滚失败保留备份', () => {
  const guardIdx = APPLY_SH.indexOf('if [ ! -f "$CONFIG_PATH" ]; then');
  const swapIdx = APPLY_SH.indexOf('move_with_retry "$APP_DIR_CLEAN" "$BACKUP_DIR"');
  expect(guardIdx).toBeGreaterThan(0);
  expect(swapIdx).toBeGreaterThan(guardIdx);

  const doneIdx = APPLY_SH.indexOf(': > "${BACKUP_DIR}/.tokendock-done"');
  const rmBackupIdx = APPLY_SH.indexOf('/bin/rm -rf "$BACKUP_DIR"');
  expect(doneIdx).toBeGreaterThan(0);
  expect(rmBackupIdx).toBeGreaterThan(doneIdx);

  expect(APPLY_SH).toContain(': > "${BACKUP_DIR}/.tokendock-keep"');
  expect(APPLY_SH).toContain('finish_failure "rollback-failed" 0');
});

it.runIf(process.platform === 'darwin')('真机执行 APPLY_SH：含空格与中文路径的升级成功并清理残留', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), '更新 测试-darwin-ok-'));
  const appDir = join(dir.path, 'TokenDock.app');
  const dataDir = join(dir.path, 'data');
  const tempDir = join(dir.path, 'temp');
  const cfg = applyConfig(dir.path, {
    appDir,
    waitExitTimeoutMs: 5_000,
    swapRetryTimeoutMs: 2_000,
    launchReadyTimeoutMs: 5_000,
    stableGraceMs: 400,
  });
  await Promise.all([mkdir(dataDir), mkdir(tempDir), mkdir(cfg.workDir, { recursive: true })]);

  // 旧版和模拟新版（新版写入 readyFile 后短暂驻留，然后自然退出）
  const markerFile = join(dataDir, 'launched.txt');
  await createAppBundle(appDir, { version: '0.4.0', exeContent: `#!/bin/sh\necho old > "${markerFile}"\n` });
  await createAppBundle(cfg.stagingDir, {
    version: '0.5.0',
    exeContent: [
      '#!/bin/sh',
      `printf '{"token":"%s"}' "$TOKENDOCK_UPDATE_VERIFY_TOKEN" > "${cfg.readyFile}"`,
      `echo "new:$TOKENDOCK_UPDATE_VERIFY_TOKEN" > "${markerFile}"`,
      'sleep 1.2',
      '',
    ].join('\n'),
  });

  // 模拟很快退出的父进程
  const fakeParent = spawn('/bin/sleep', ['0.4'], { stdio: 'ignore' });
  cfg.parentPid = fakeParent.pid!;

  const driver = createDarwinUpdateDriver({ home, tempDir, arch: 'arm64' });
  await driver.launchApplyHelper(cfg);

  await vi.waitFor(async () => {
    const result = JSON.parse(await readFile(cfg.resultFile, 'utf8'));
    expect(result).toMatchObject({ from: '0.4.0', to: '0.5.0', ok: true, code: null });
    expect(result.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  }, { timeout: 10_000, interval: 100 });

  expect((await readFile(markerFile, 'utf8')).trim()).toBe(`new:${cfg.readyToken}`);
  expect(await readFile(join(appDir, 'Contents', 'Info.plist'), 'utf8')).toContain('<string>0.5.0</string>');
  await expect(stat(cfg.backupDir)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(cfg.workDir)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(cfg.readyFile)).rejects.toMatchObject({ code: 'ENOENT' });
  await vi.waitFor(async () => expect(await readdir(tempDir)).toEqual([]), { timeout: 3_000 });
});

it.runIf(process.platform === 'darwin')('真机执行 APPLY_SH：新版秒退时自动回滚旧版并重开旧版', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), '更新 测试-darwin-rb-'));
  const appDir = join(dir.path, 'TokenDock.app');
  const dataDir = join(dir.path, 'data');
  const tempDir = join(dir.path, 'temp');
  const cfg = applyConfig(dir.path, {
    appDir,
    waitExitTimeoutMs: 5_000,
    swapRetryTimeoutMs: 2_000,
    launchReadyTimeoutMs: 4_000,
    stableGraceMs: 400,
  });
  await Promise.all([mkdir(dataDir), mkdir(tempDir), mkdir(cfg.workDir, { recursive: true })]);

  const relaunchMarker = join(dataDir, 'old-relaunched.txt');
  await createAppBundle(appDir, {
    version: '0.4.0',
    exeContent: `#!/bin/sh\necho "old-ok:\${TOKENDOCK_UPDATE_VERIFY_TOKEN:-none}" > "${relaunchMarker}"\n`,
  });
  // 新版立刻以退出码 3 崩溃
  await createAppBundle(cfg.stagingDir, {
    version: '0.5.0',
    exeContent: '#!/bin/sh\nexit 3\n',
  });

  const fakeParent = spawn('/bin/sleep', ['0.3'], { stdio: 'ignore' });
  cfg.parentPid = fakeParent.pid!;

  const driver = createDarwinUpdateDriver({ home, tempDir, arch: 'arm64' });
  await driver.launchApplyHelper(cfg);

  await vi.waitFor(async () => {
    const result = JSON.parse(await readFile(cfg.resultFile, 'utf8'));
    expect(result).toMatchObject({ from: '0.4.0', to: '0.5.0', ok: false, code: 'launch-failed' });
  }, { timeout: 10_000, interval: 100 });

  await vi.waitFor(async () => {
    expect((await readFile(relaunchMarker, 'utf8')).trim()).toBe('old-ok:none');
  }, { timeout: 3_000 });

  expect(await readFile(join(appDir, 'Contents', 'Info.plist'), 'utf8')).toContain('<string>0.4.0</string>');
  await expect(stat(cfg.backupDir)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(cfg.workDir)).rejects.toMatchObject({ code: 'ENOENT' });
  await vi.waitFor(async () => expect(await readdir(tempDir)).toEqual([]), { timeout: 3_000 });
});

it.runIf(process.platform === 'darwin')('真机执行 APPLY_SH：新版写就绪标记后在稳定期内崩溃也会自动回滚', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-darwin-grace-rb-'));
  const appDir = join(dir.path, 'TokenDock.app');
  const dataDir = join(dir.path, 'data');
  const tempDir = join(dir.path, 'temp');
  const cfg = applyConfig(dir.path, {
    appDir,
    waitExitTimeoutMs: 5_000,
    swapRetryTimeoutMs: 2_000,
    launchReadyTimeoutMs: 4_000,
    stableGraceMs: 800,
  });
  await Promise.all([mkdir(dataDir), mkdir(tempDir), mkdir(cfg.workDir, { recursive: true })]);

  const relaunchMarker = join(dataDir, 'old-relaunched.txt');
  await createAppBundle(appDir, {
    version: '0.4.0',
    exeContent: `#!/bin/sh\necho "restored" > "${relaunchMarker}"\n`,
  });
  await createAppBundle(cfg.stagingDir, {
    version: '0.5.0',
    exeContent: [
      '#!/bin/sh',
      `printf '{"token":"%s"}' "$TOKENDOCK_UPDATE_VERIFY_TOKEN" > "${cfg.readyFile}"`,
      'sleep 0.1',
      'exit 1',
      '',
    ].join('\n'),
  });

  const fakeParent = spawn('/bin/sleep', ['0.2'], { stdio: 'ignore' });
  cfg.parentPid = fakeParent.pid!;

  const driver = createDarwinUpdateDriver({ home, tempDir, arch: 'arm64' });
  await driver.launchApplyHelper(cfg);

  await vi.waitFor(async () => {
    const result = JSON.parse(await readFile(cfg.resultFile, 'utf8'));
    expect(result).toMatchObject({ from: '0.4.0', to: '0.5.0', ok: false, code: 'launch-failed' });
  }, { timeout: 10_000, interval: 100 });

  await vi.waitFor(async () => {
    expect((await readFile(relaunchMarker, 'utf8')).trim()).toBe('restored');
  }, { timeout: 3_000 });
  expect(await readFile(join(appDir, 'Contents', 'Info.plist'), 'utf8')).toContain('<string>0.4.0</string>');
});
