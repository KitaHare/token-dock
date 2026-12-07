import { ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdir, mkdtempDisposable, open, readFile, readdir, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import { createPackage } from '@electron/asar';
import { beforeEach, expect, it, vi } from 'vitest';
import { MAC_ARM64_ASSET, WINDOWS_ASSET } from '../../../src/core/update/release';
import { extractZip, ZipError } from '../../../src/core/update/zip-extract';
import { createDarwinUpdateDriver } from '../../../src/main/darwin/updater';
import type { ApplyConfig } from '../../../src/main/update/driver';
import { APPLY_PS1 } from '../../../src/main/win32/apply-script';
import { createWin32UpdateDriver } from '../../../src/main/win32/updater';

vi.mock('../../../src/core/update/zip-extract', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/core/update/zip-extract')>(),
  extractZip: vi.fn(),
}));

const env = {
  OneDrive: 'C:\\Users\\fixture\\OneDrive',
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  SystemRoot: 'C:\\Windows',
  TEMP: 'C:\\SyntheticTemp',
};
const home = 'C:\\Users\\fixture';
const freeSpace = { bsize: 4096, bavail: 200_000 };
const packageFiles = [
  'LICENSE', 'LICENSES.chromium.html', 'TokenDock.exe', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
  'd3dcompiler_47.dll', 'dxcompiler.dll', 'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat',
  'resources.pak', 'snapshot_blob.bin', 'v8_context_snapshot.bin', 'version', 'vk_swiftshader.dll',
  'vk_swiftshader_icd.json', 'vulkan-1.dll',
];
const exe = 'TokenDock.exe';
const koffi = join('resources', 'app.asar.unpacked', 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node');

async function setup(root: string) {
  const appDir = join(root, 'TokenDock');
  const dataDir = join(root, 'data');
  const tempDir = join(root, 'temp');
  await Promise.all([mkdir(appDir), mkdir(dataDir), mkdir(tempDir)]);
  return { appDir, dataDir, tempDir, options: { env, home, tempDir }, context: { appDir, dataDir, isPackaged: true, needBytes: 650 * 1024 * 1024 } };
}

beforeEach(() => {
  vi.mocked(extractZip).mockReset();
});

it('开发版预检立即返回 dev-mode', async () => {
  const driver = createWin32UpdateDriver({ env, home, tempDir: 'C:\\SyntheticNodeTemp' });
  expect(driver).toMatchObject({ supported: true, assetName: WINDOWS_ASSET });
  await expect(driver.preflight({ appDir: 'D:\\', dataDir: 'C:\\SyntheticData', isPackaged: false, needBytes: 1 }))
    .resolves.toEqual({ code: 'dev-mode' });
});

it.each([
  ['d:\\', 'D 盘根目录'],
  ['c:/somewhere/..', 'C 盘根目录'],
  ['C:\\Users\\FIXTURE\\', '用户文件夹'],
  ['C:/Users/fixture/dEsKtOp', '桌面'],
  ['C:\\Users\\fixture\\.\\Downloads', '下载'],
  ['C:\\Users\\fixture\\Documents\\', '文档'],
  ['c:/users/fixture/OneDrive/desktop', '桌面'],
  ['c:/users/fixture/onedrive/Documents', '文档'],
  ['C:\\Program Files\\', 'Program Files'],
  ['C:\\PROGRAM FILES (x86)', 'Program Files'],
  ['C:/WINDOWS', 'Windows'],
  ['C:/SyntheticTemp', '临时文件夹'],
  ['C:\\SyntheticNodeTemp', '临时文件夹'],
])('拒绝高危目录 %s，给出中文位置', async (appDir, placeName) => {
  const driver = createWin32UpdateDriver({ env, home, tempDir: 'C:\\SyntheticNodeTemp' });
  await expect(driver.preflight({ appDir, dataDir: 'C:\\SyntheticData', isPackaged: true, needBytes: 1 })).resolves.toEqual({
    code: 'unsafe-dir', unsafeKind: 'system', placeName,
  });
});

it.each([
  { description: '真实打包清单', files: packageFiles },
  { description: '发布 zip 清单', files: [...packageFiles, 'TokenDock-LICENSE.txt', 'TokenDock-README.md'] },
  { description: '带资源管理器隐藏文件的清单', files: [...packageFiles, 'DeSkToP.iNi', 'tHuMbS.Db'] },
])('$description 通过纯净度检查，写入探针不残留', async ({ files }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  const directories = ['locales', 'resources'];
  await Promise.all(directories.map((name) => mkdir(join(appDir, name))));
  await Promise.all(files.map((name) => writeFile(join(appDir, name), 'synthetic')));
  const statfs = vi.fn(async (_parent: string) => freeSpace);
  const driver = createWin32UpdateDriver({ ...options, statfs });
  await expect(driver.preflight(context)).resolves.toBeNull();
  expect(statfs).toHaveBeenCalledExactlyOnceWith(dir.path);
  expect((await readdir(appDir)).sort()).toEqual([...files, ...directories].sort());
  expect((await readdir(dir.path)).sort()).toEqual(['TokenDock', 'data', 'temp']);
});

it('混入 notes.txt 时拒绝整个文件夹，原文件仍在', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  const notes = join(appDir, 'notes.txt');
  await writeFile(notes, 'synthetic notes');
  await expect(createWin32UpdateDriver(options).preflight(context)).resolves.toEqual({ code: 'unsafe-dir', unsafeKind: 'mixed' });
  expect(await readFile(notes, 'utf8')).toBe('synthetic notes');
});

it('照说明把回滚失败的备份改回原名后（里面有 .tokendock-keep），预检照常通过', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  await writeFile(join(appDir, '.tokendock-keep'), '');
  await expect(createWin32UpdateDriver(options).preflight(context)).resolves.toBeNull();
});

it.each([
  ['与程序目录相同', (appDir: string) => appDir, true],
  ['在 resources 下多层嵌套', (appDir: string) => join(appDir, 'resources', 'portable-data'), true],
  ['大小写不同且数据目录未创建', (appDir: string) => join(appDir.toUpperCase(), 'resources', 'portable-data'), false],
] as const)('数据目录%s时拒绝更新', async (_description, dataPath, exists) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  const dataDir = dataPath(appDir);
  if (exists) await mkdir(dataDir, { recursive: true });
  const driver = createWin32UpdateDriver({ ...options, statfs: async () => freeSpace });
  await expect(driver.preflight({ ...context, dataDir })).resolves.toEqual({ code: 'unsafe-dir', unsafeKind: 'mixed' });
});

it.each(['Data', 'TokenDock-data'])('程序目录旁的数据目录 %s 通过预检', async (name) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options, context } = await setup(dir.path);
  const dataDir = join(dir.path, name);
  await mkdir(dataDir, { recursive: true });
  const driver = createWin32UpdateDriver({ ...options, statfs: async () => freeSpace });
  await expect(driver.preflight({ ...context, dataDir })).resolves.toBeNull();
});

it.each(['目录内', '目录外'])('数据目录联接位于程序%s时核对配置路径和实际路径', async (place) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  await mkdir(join(appDir, 'resources'));
  const inside = join(appDir, 'resources', 'portable-data');
  const outside = join(dir.path, 'portable-data');
  const [link, target] = place === '目录内' ? [inside, outside] : [outside, inside];
  await mkdir(target);
  await symlink(target, link, 'junction');
  const driver = createWin32UpdateDriver({ ...options, statfs: async () => freeSpace });
  await expect(driver.preflight({ ...context, dataDir: link })).resolves.toEqual({ code: 'unsafe-dir', unsafeKind: 'mixed' });
});

it.each(['TokenDock', 'parent'])('%s 写不进去时返回 not-writable', async (denied) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { appDir, options, context } = await setup(dir.path);
  const deniedDir = denied === 'TokenDock' ? appDir : dir.path;
  const write = vi.fn<typeof writeFile>(async (dest, data, flags) => {
    if (dirname(String(dest)) === deniedDir) throw new Error('synthetic denied');
    return writeFile(dest, data, flags);
  });
  const statfs = vi.fn(async () => freeSpace);
  const driver = createWin32UpdateDriver({ ...options, fs: { writeFile: write }, statfs });
  await expect(driver.preflight(context)).resolves.toEqual({ code: 'not-writable' });
  expect(statfs).not.toHaveBeenCalled();
  expect(await readdir(appDir)).toEqual([]);
  expect((await readdir(dir.path)).sort()).toEqual(['TokenDock', 'data', 'temp']);
});

it('空间不够时给出盘符和实际字节数', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options, context } = await setup(dir.path);
  const bavail = 20_000;
  const bsize = 4096;
  const driver = createWin32UpdateDriver({ ...options, statfs: async () => ({ bavail, bsize }) });
  await expect(driver.preflight(context)).resolves.toEqual({
    code: 'disk-full', needBytes: context.needBytes, freeBytes: bavail * bsize,
    drive: /^([a-z]):/i.exec(context.appDir)?.[1]?.toUpperCase(),
  });
});

async function writeExtractedFiles(staging: string, emptyOrMissing?: string) {
  const asar = join('resources', 'app.asar');
  for (const name of [exe, asar, koffi]) {
    if (name === emptyOrMissing && name === koffi) continue;
    const file = join(staging, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, name === emptyOrMissing ? '' : 'synthetic');
  }
}

it('用注入的文件系统解压和检查暂存文件，转发信号和进度并核对版本', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options } = await setup(dir.path);
  const staging = join(dir.path, 'staging');
  const zip = join(dir.path, 'package.zip');
  const signal = new AbortController().signal;
  const onProgress = vi.fn();
  const readAsarVersion = vi.fn(async () => '0.4.0');
  const files = { mkdir, open, stat };
  vi.spyOn(files, 'mkdir');
  vi.spyOn(files, 'open');
  const statFile = vi.spyOn(files, 'stat');
  vi.mocked(extractZip).mockImplementation(async (_zip, dest, options) => {
    expect(await readdir(dest)).toEqual([]);
    await writeExtractedFiles(dest);
    options?.onProgress?.(100, 100);
  });
  const driver = createWin32UpdateDriver({ ...options, fs: files, readAsarVersion });
  await expect(driver.extractAndVerify(zip, staging, '0.4.0', signal, onProgress)).resolves.toBeNull();
  expect(extractZip).toHaveBeenCalledExactlyOnceWith(zip, staging, {
    signal, onProgress, fs: expect.objectContaining({ mkdir: files.mkdir, open: files.open }),
  });
  const asar = join(staging, 'resources', 'app.asar');
  expect(statFile.mock.calls).toEqual([[join(staging, exe)], [asar], [join(staging, koffi)]]);
  expect(onProgress).toHaveBeenCalledExactlyOnceWith(100, 100);
  expect(readAsarVersion).toHaveBeenCalledExactlyOnceWith(asar);
  expect(files.open).not.toHaveBeenCalled();
});

const asarVersion = '0.4.0';
const asarMetadata = Buffer.from(JSON.stringify({ name: '测试程序', version: asarVersion }), 'utf8');
const packageEntry = { size: asarMetadata.length, offset: '0' };

function makeAsar(header: string | object = { files: { 'package.json': packageEntry } }, payload = asarMetadata): Buffer {
  const json = Buffer.from(typeof header === 'string' ? header : JSON.stringify(header), 'utf8');
  const paddedSize = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16 + paddedSize);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + paddedSize, 4);
  prefix.writeUInt32LE(4 + paddedSize, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  return Buffer.concat([prefix, payload]);
}

async function verifyAsar(root: string, archive: Buffer) {
  const { options } = await setup(root);
  const staging = join(root, 'staging');
  const asar = join(staging, 'resources', 'app.asar');
  vi.mocked(extractZip).mockImplementation(async (_zip, dest) => {
    await writeExtractedFiles(dest);
    await writeFile(asar, archive);
  });
  const openFile = vi.fn(open);
  const driver = createWin32UpdateDriver({ ...options, fs: { open: openFile } });
  const result = await driver.extractAndVerify(join(root, 'package.zip'), staging, asarVersion, new AbortController().signal);
  expect(openFile).toHaveBeenCalledExactlyOnceWith(asar, 'r');
  expect((await openFile.mock.results[0]!.value).fd).toBe(-1);
  await unlink(asar);
  return result;
}

it.each([0, 5])('默认读取 asar 里的版本（偏移 %i），并立即关闭句柄', async (offset) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const precedingFiles = offset ? { '说明.txt': { size: offset, offset: '0' } } : {};
  const archive = makeAsar({ files: { ...precedingFiles, 'package.json': { ...packageEntry, offset: String(offset) } } },
    Buffer.concat([Buffer.alloc(offset), asarMetadata]));
  await expect(verifyAsar(dir.path, archive)).resolves.toBeNull();
});

it.each([
  ['固定头部截断', () => Buffer.alloc(15)],
  ['外层 Pickle 载荷长度置零', () => {
    const archive = makeAsar();
    archive.writeUInt32LE(0, 0);
    return archive;
  }],
  ['头部 Pickle 载荷长度不符', () => {
    const archive = makeAsar();
    archive.writeUInt32LE(archive.readUInt32LE(8) - 1, 8);
    return archive;
  }],
  ['头部 Pickle 未按四字节对齐', () => {
    const valid = makeAsar();
    const dataStart = 8 + valid.readUInt32LE(4);
    const archive = Buffer.concat([valid.subarray(0, dataStart), Buffer.alloc(1), valid.subarray(dataStart)]);
    archive.writeUInt32LE(valid.readUInt32LE(4) + 1, 4);
    archive.writeUInt32LE(valid.readUInt32LE(8) + 1, 8);
    return archive;
  }],
  ['头部长度越界', () => {
    const archive = makeAsar();
    archive.writeUInt32LE(archive.length, 4);
    return archive;
  }],
  ['JSON 长度超过头部', () => {
    const archive = makeAsar();
    archive.writeUInt32LE(archive.readUInt32LE(4) + 1, 12);
    return archive;
  }],
  ['头部 JSON 损坏', () => makeAsar('{')],
  ['缺少 package.json', () => makeAsar({ files: {} })],
  ['package.json 未打包', () => makeAsar({ files: { 'package.json': { ...packageEntry, unpacked: true } } })],
  ['package.json 偏移越界', () => makeAsar({ files: { 'package.json': { ...packageEntry, offset: String(asarMetadata.length + 1) } } })],
  ['package.json 长度越界', () => makeAsar({ files: { 'package.json': { ...packageEntry, size: asarMetadata.length + 1 } } })],
  ['package.json 内容损坏', () => makeAsar({ files: { 'package.json': { ...packageEntry, size: 1 } } }, Buffer.from('{'))],
] as const)('asar %s 时返回 bad-package 并关闭句柄', async (_description, archive) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  await expect(verifyAsar(dir.path, archive())).resolves.toBe('bad-package');
});

it('读取 @electron/asar 打包的版本', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const source = join(dir.path, 'package');
  const archive = join(dir.path, 'fixture.asar');
  await mkdir(source);
  await writeFile(join(source, 'package.json'), asarMetadata);
  await createPackage(source, archive);
  await expect(verifyAsar(dir.path, await readFile(archive))).resolves.toBeNull();
});

it.each([exe, join('resources', 'app.asar'), koffi, 'version'])('包里 %s 不对时拒绝替换', async (invalid) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options } = await setup(dir.path);
  vi.mocked(extractZip).mockImplementation((_zip, dest) => writeExtractedFiles(dest, invalid));
  const driver = createWin32UpdateDriver({ ...options, readAsarVersion: async () => invalid === 'version' ? '0.3.1' : '0.4.0' });
  await expect(driver.extractAndVerify(join(dir.path, 'package.zip'), join(dir.path, 'staging'), '0.4.0', new AbortController().signal))
    .resolves.toBe('bad-package');
});

it('暂存目录里已有文件时不开始解压', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options } = await setup(dir.path);
  const staging = join(dir.path, 'staging');
  await mkdir(staging);
  await writeFile(join(staging, 'existing'), 'synthetic');
  const driver = createWin32UpdateDriver(options);
  await expect(driver.extractAndVerify(join(dir.path, 'package.zip'), staging, '0.4.0', new AbortController().signal))
    .resolves.toBe('extract-failed');
  expect(extractZip).not.toHaveBeenCalled();
});

it.each(['corrupt', 'aborted'] as const)('解压器报 %s 时按约定转换', async (code) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options } = await setup(dir.path);
  const error = new ZipError(code, 'synthetic');
  vi.mocked(extractZip).mockRejectedValue(error);
  const result = createWin32UpdateDriver(options).extractAndVerify(
    join(dir.path, 'package.zip'), join(dir.path, 'staging'), '0.4.0', new AbortController().signal,
  );
  if (code === 'aborted') await expect(result).rejects.toBe(error);
  else await expect(result).resolves.toBe('extract-failed');
});

function applyConfig(root: string): ApplyConfig {
  const workDir = join(root, '.tokendock-update-work-123456abcdef');
  const readyToken = 'a1'.repeat(12);
  return {
    parentPid: 10, appDir: join(root, 'TokenDock'), stagingDir: join(workDir, 'staging'), workDir,
    backupDir: join(root, '.tokendock-update-backup-123456abcdef'), exeName: exe, readyToken,
    acceptedFile: join(workDir, 'apply-accepted'),
    readyFile: join(root, 'data', `update-ready-${readyToken}.ok`), resultFile: join(root, 'data', 'update-result.json'),
    fromVersion: '0.3.1', toVersion: '0.4.0', waitExitTimeoutMs: 15_000, swapRetryTimeoutMs: 10_000,
    launchReadyTimeoutMs: 60_000, stableGraceMs: 3_000,
  };
}

it('从绝对路径启动 PowerShell 跳板，保留中文空格路径，收到确认后才交接', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const tempDir = join(dir.path, '临时 目录');
  await mkdir(tempDir);
  const child = new ChildProcess();
  const spawn = vi.fn((_file: string, _args: string[], _options: SpawnOptions) => child);
  const filtered = [
    'ELECTRON_RUN_AS_NODE', 'electron_no_asar', 'NODE_OPTIONS', 'NODE_V8_COVERAGE',
    'TOKENDOCK_UPDATE_VERIFY_TOKEN', 'TOKENDOCK_UPDATE_TEST_AUTOSTART',
  ];
  const extraEnv = Object.fromEntries(filtered.map((key) => [key, 'synthetic']));
  const keep = { TOKENDOCK_DATA_DIR: 'isolated-data', CLAUDE_CONFIG_DIR: 'isolated-claude', https_proxy: 'synthetic-proxy' };
  const files = { readFile };
  const readAccepted = vi.spyOn(files, 'readFile');
  const driver = createWin32UpdateDriver({ home, tempDir, spawn, env: { ...env, ...extraEnv, ...keep }, fs: files });
  const cfg = applyConfig(dir.path);
  await mkdir(cfg.workDir);
  const resolved = vi.fn();
  const launching = driver.launchApplyHelper(cfg).then(resolved);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  expect(resolved).not.toHaveBeenCalled();
  const [file, args, spawnOptions] = spawn.mock.calls[0]!;
  expect(win32.isAbsolute(file)).toBe(true);
  expect(file).toBe(win32.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  expect(args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
  const command = Buffer.from(args[5]!, 'base64').toString('utf16le');
  expect(command).toContain("$ErrorActionPreference = 'Stop'");
  expect(command).toContain(`-File "' + $script + '" -ConfigPath "' + $config + '"'`);
  const launcherEnv = ['TOKENDOCK_APPLY_POWERSHELL', 'TOKENDOCK_APPLY_SCRIPT', 'TOKENDOCK_APPLY_CONFIG'];
  for (const name of launcherEnv) expect(command).toContain(`$env:${name}`);
  const removeEnv = `Remove-Item ${launcherEnv.map((name) => `Env:${name}`).join(', ')}`;
  const startProcess = 'Start-Process -FilePath $ps -ArgumentList $argsLine -WindowStyle Hidden';
  expect(command).toContain(removeEnv);
  expect(command).toContain(startProcess);
  expect(command.indexOf(removeEnv)).toBeLessThan(command.indexOf(startProcess));
  const [helperName] = await readdir(tempDir);
  expect(helperName).toMatch(/^tokendock-updater-[0-9a-f]{12}$/);
  const script = join(tempDir, helperName!, 'apply.ps1');
  const config = join(tempDir, helperName!, 'config.json');
  expect(spawnOptions).toMatchObject({
    detached: false, stdio: 'ignore', windowsHide: true, cwd: tempDir,
    env: {
      ...env, ...keep,
      TOKENDOCK_APPLY_POWERSHELL: file,
      TOKENDOCK_APPLY_SCRIPT: script,
      TOKENDOCK_APPLY_CONFIG: config,
    },
  });
  expect(spawnOptions.shell).toBeUndefined();
  for (const name of filtered) expect(Object.keys(spawnOptions.env ?? {})).not.toContain(name);
  expect(spawnOptions.env?.NODE_V8_COVERAGE).toBeUndefined();
  const scriptBytes = await readFile(script);
  expect(scriptBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  expect(scriptBytes.subarray(3).toString('utf8')).toBe(APPLY_PS1);
  const configText = await readFile(config, 'utf8');
  expect(configText.startsWith('\uFEFF')).toBe(false);
  expect(JSON.parse(configText)).toEqual(cfg);
  child.emit('spawn');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(resolved).not.toHaveBeenCalled();
  child.emit('exit', 0, null);
  await vi.waitFor(() => expect(readAccepted).toHaveBeenCalledWith(cfg.acceptedFile, 'utf8'));
  expect(resolved).not.toHaveBeenCalled();
  await writeFile(cfg.acceptedFile, cfg.readyToken);
  await launching;
  expect(resolved).toHaveBeenCalledTimes(1);
});

it.each([
  { description: '没有写确认文件', wrongToken: false },
  { description: '确认文件的令牌不符', wrongToken: true },
])('跳板正常退出但$description，抛错并删除配置和脚本目录', async ({ wrongToken }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options, tempDir } = await setup(dir.path);
  const child = new ChildProcess();
  const spawn = vi.fn(() => child);
  const driver = createWin32UpdateDriver({ ...options, spawn, acceptTimeoutMs: 25 });
  const cfg = applyConfig(dir.path);
  if (wrongToken) {
    await mkdir(cfg.workDir);
    await writeFile(cfg.acceptedFile, cfg.readyToken.toUpperCase());
  }
  const rejected = expect(driver.launchApplyHelper(cfg)).rejects.toThrow('替换脚本确认接手超时');
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  const [helperName] = await readdir(tempDir);
  const config = join(tempDir, helperName!, 'config.json');
  expect((await stat(config)).isFile()).toBe(true);
  child.emit('exit', 0, null);
  await rejected;
  await expect(stat(config)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(tempDir)).toEqual([]);
});

it.each(['swap-failed', 'launch-failed'])('%s 后回滚失败时共用保留备份及报告逻辑', (code) => {
  expect(APPLY_PS1).toContain("Finish-Rollback '" + code + "' $restored");
  const rollback = APPLY_PS1.slice(APPLY_PS1.indexOf('function Finish-Rollback'), APPLY_PS1.indexOf('function Wait-NewAppReady'));
  expect(rollback).toContain("[IO.File]::WriteAllText([IO.Path]::Combine($cfg.backupDir, '.tokendock-keep'), '')");
  expect(rollback).toContain("Finish-Failure 'rollback-failed' $false");
});

it('退出等待后先检查配置是否已撤回，再处理超时或改名', () => {
  const flow = APPLY_PS1.slice(APPLY_PS1.indexOf('$appPrefix ='));
  const wait = flow.indexOf('Wait-AppExit $cfg.waitExitTimeoutMs $cfg.parentPid');
  const guard = flow.indexOf('if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { return }');
  expect(wait).toBeGreaterThanOrEqual(0);
  expect(guard).toBeGreaterThan(wait);
  expect(flow.indexOf("Finish-Failure 'swap-failed'")).toBeGreaterThan(guard);
  expect(flow.indexOf('Move-WithRetry')).toBeGreaterThan(guard);
});

it('新版就绪后先写成功标记，再尝试删除备份', () => {
  const success = APPLY_PS1.slice(APPLY_PS1.indexOf('if ($ready) {'), APPLY_PS1.indexOf('if ($child -and'));
  const marker = success.indexOf("[IO.File]::WriteAllText([IO.Path]::Combine($cfg.backupDir, '.tokendock-done'), '')");
  expect(marker).toBeGreaterThanOrEqual(0);
  expect(success.indexOf('Remove-Temporary $cfg.backupDir')).toBeGreaterThan(marker);
});

it('跳板发出 error 时抛错并清理临时目录', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options, tempDir } = await setup(dir.path);
  const child = new ChildProcess();
  const spawn = vi.fn(() => child);
  const driver = createWin32UpdateDriver({ ...options, spawn });
  const error = new Error('synthetic spawn error');
  const rejected = expect(driver.launchApplyHelper(applyConfig(dir.path))).rejects.toBe(error);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit('error', error);
  await rejected;
  expect(await readdir(tempDir)).toEqual([]);
});

it('跳板退出码非 0 时抛错并清理临时目录', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options, tempDir } = await setup(dir.path);
  const child = new ChildProcess();
  const spawn = vi.fn(() => child);
  const driver = createWin32UpdateDriver({ ...options, spawn });
  const rejected = expect(driver.launchApplyHelper(applyConfig(dir.path))).rejects.toThrow('PowerShell 跳板异常退出（1）');
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit('exit', 1, null);
  await rejected;
  expect(await readdir(tempDir)).toEqual([]);
});

it('跳板 15 秒未退出时终止进程并清理临时目录', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options, tempDir } = await setup(dir.path);
  const child = new ChildProcess();
  const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
  let onSpawn!: () => void;
  const spawned = new Promise<void>((resolve) => { onSpawn = resolve; });
  const spawn = vi.fn(() => {
    onSpawn();
    return child;
  });
  const driver = createWin32UpdateDriver({ ...options, spawn });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const launching = driver.launchApplyHelper(applyConfig(dir.path));
    await Promise.race([spawned, launching]);
    vi.advanceTimersByTime(14_999);
    expect(kill).not.toHaveBeenCalled();
    const rejected = expect(launching).rejects.toThrow('PowerShell 跳板启动超时');
    vi.advanceTimersByTime(1);
    await rejected;
    expect(kill).toHaveBeenCalledTimes(1);
    expect(await readdir(tempDir)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('只清理过期的成功备份及其他过期残留', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-driver-'));
  const { options, appDir, dataDir, tempDir } = await setup(dir.path);
  const unmarkedBackup = join(dir.path, '.tokendock-update-backup-unmarked');
  const keptBackup = join(dir.path, '.tokendock-update-backup-kept');
  const doneBackup = join(dir.path, '.tokendock-update-backup-done');
  const recentBackup = join(dir.path, '.tokendock-update-backup-new');
  const keepMarker = join(keptBackup, '.tokendock-keep');
  const work = join(dir.path, '.tokendock-update-work-old');
  const fresh = join(dir.path, '.tokendock-update-work-new');
  const helper = join(tempDir, 'tokendock-updater-old');
  const recentHelper = join(tempDir, 'tokendock-updater-new');
  const ready = join(dataDir, 'update-ready-old.ok');
  const recentReady = join(dataDir, 'update-ready-new.ok');
  const age = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const setAge = (path: string, minutes: number) => utimes(path, age(minutes), age(minutes));
  await Promise.all([unmarkedBackup, keptBackup, doneBackup, recentBackup, work, fresh, helper, recentHelper].map((path) => mkdir(path)));
  await Promise.all([keepMarker, join(doneBackup, '.tokendock-done'), join(recentBackup, '.tokendock-done')]
    .map((path) => writeFile(path, '')));
  await Promise.all([unmarkedBackup, join(work, 'staging')].map(async (path) => {
    const resources = join(path, 'resources');
    await mkdir(resources, { recursive: true });
    await writeFile(join(resources, 'app.asar'), 'synthetic asar');
  }));
  await Promise.all([ready, recentReady].map((path) => writeFile(path, 'synthetic')));
  await Promise.all([
    setAge(unmarkedBackup, 11), setAge(keptBackup, 24 * 60), setAge(doneBackup, 11), setAge(recentBackup, 9),
    setAge(work, 11), setAge(fresh, 9),
    setAge(helper, 61), setAge(recentHelper, 59), setAge(ready, 61), setAge(recentReady, 59),
  ]);
  const remove = vi.fn(rm);
  const driver = createWin32UpdateDriver({ ...options, fs: { rm: remove } });
  await driver.cleanupStale(appDir, dataDir);
  expect(remove).toHaveBeenCalledWith(work, { recursive: true, force: true });
  expect(remove).toHaveBeenCalledWith(doneBackup, { recursive: true, force: true });
  for (const path of [doneBackup, work, helper, ready]) await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(join(appDir, exe), 'synthetic');
  await driver.cleanupStale(appDir, dataDir);
  for (const path of [unmarkedBackup, keptBackup, recentBackup]) {
    expect(remove).not.toHaveBeenCalledWith(path, expect.anything());
    expect((await stat(path)).isDirectory()).toBe(true);
  }
  expect(await readFile(keepMarker, 'utf8')).toBe('');
  expect((await stat(fresh)).isDirectory()).toBe(true);
  expect(await readdir(tempDir)).toEqual([basename(recentHelper)]);
  expect(await readdir(dataDir)).toEqual([basename(recentReady)]);
});

it('macOS 驱动是明确不支持的占位', async () => {
  const driver = createDarwinUpdateDriver();
  expect(driver).toMatchObject({ supported: false, assetName: MAC_ARM64_ASSET });
  await expect(driver.preflight({ appDir: 'synthetic', dataDir: 'synthetic-data', needBytes: 1, isPackaged: true }))
    .rejects.toThrow('macOS 还不支持');
});
