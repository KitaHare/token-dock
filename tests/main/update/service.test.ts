import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { ASSET_DOWNLOAD_PREFIX, MAC_ARM64_ASSET, WINDOWS_ASSET, parseLatestRelease, parseSha256File, type ReleaseInfo, type Version } from '../../../src/core/update/release';
import { ZipError } from '../../../src/core/update/zip-extract';
import { TransportError, type TransportErrorCode } from '../../../src/main/net/update-transport';
import type { PlatformUpdateDriver, PreflightFailure } from '../../../src/main/update/driver';
import { rawFs, rawRmSync } from '../../../src/main/update/raw-fs';
import { UpdateService, type UpdateServiceDeps } from '../../../src/main/update/service';
import type { UpdateState } from '../../../src/shared/contracts';

vi.mock('../../../src/core/update/release', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/core/update/release')>(),
  parseLatestRelease: vi.fn(),
  parseSha256File: vi.fn(),
  parseVersion: (text: string): Version | null => {
    const parts = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text);
    return parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3])] : null;
  },
  compareVersions: (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2],
}));

vi.mock('../../../src/main/update/raw-fs', async (importOriginal) => {
  const { rawFs, rawRmSync } = await importOriginal<typeof import('../../../src/main/update/raw-fs')>();
  return { rawFs: { ...rawFs, rm: vi.fn(rawFs.rm) }, rawRmSync: vi.fn(rawRmSync) };
});

const miB = 1024 * 1024;
const now = Date.UTC(2026, 11, 6);
const digest = 'a'.repeat(64);
const zipBytes = 'synthetic zip';
const currentVersion = '0.3.1';
const targetVersion = '0.4.0';
const readyToken = '2b'.repeat(12);
const checksum = `${digest}  ${WINDOWS_ASSET}\n`;
const release: ReleaseInfo = {
  tag: `v${targetVersion}`,
  version: targetVersion,
  zip: { name: WINDOWS_ASSET, url: `${ASSET_DOWNLOAD_PREFIX}v${targetVersion}/${WINDOWS_ASSET}`, size: 180 * miB },
  sha256: {
    name: `${WINDOWS_ASSET}.sha256`,
    url: `${ASSET_DOWNLOAD_PREFIX}v${targetVersion}/${WINDOWS_ASSET}.sha256`,
    size: Buffer.byteLength(checksum),
  },
};
const okResult = { from: currentVersion, to: targetVersion, ok: true, code: null, at: '2026-12-06T15:06:00.1234567Z' };

beforeEach(() => {
  vi.mocked(rawFs.rm).mockClear();
  vi.mocked(rawRmSync).mockClear();
  vi.mocked(parseLatestRelease).mockReset().mockReturnValue({ kind: 'release', release });
  vi.mocked(parseSha256File).mockReset().mockImplementation((text, name) => text === checksum && name === WINDOWS_ASSET ? digest : null);
});

async function setup(root: string, appVersion = currentVersion, supported = true) {
  const appDir = join(root, 'TokenDock');
  const dataDir = join(root, 'data');
  await Promise.all([mkdir(appDir), mkdir(dataDir)]);
  const driver = {
    supported, assetName: WINDOWS_ASSET,
    preflight: vi.fn<PlatformUpdateDriver['preflight']>().mockResolvedValue(null),
    extractAndVerify: vi.fn<PlatformUpdateDriver['extractAndVerify']>().mockResolvedValue(null),
    launchApplyHelper: vi.fn<PlatformUpdateDriver['launchApplyHelper']>().mockResolvedValue(undefined),
    cleanupStale: vi.fn<PlatformUpdateDriver['cleanupStale']>().mockResolvedValue(undefined),
  };
  let clock = now;
  const deps = {
    driver, appVersion, dataDir, appDir, isPackaged: true,
    fetchLatestRelease: vi.fn<UpdateServiceDeps['fetchLatestRelease']>().mockResolvedValue({ kind: 'json', json: { tag_name: release.tag } }),
    downloadFile: vi.fn<UpdateServiceDeps['downloadFile']>(async ({ dest, name }) => {
      await writeFile(dest, name === release.sha256.name ? checksum : zipBytes, 'utf8');
    }),
    sha256File: vi.fn<UpdateServiceDeps['sha256File']>().mockResolvedValue(digest),
    send: vi.fn<UpdateServiceDeps['send']>(),
    log: vi.fn<UpdateServiceDeps['log']>(),
    quitForUpdate: vi.fn<UpdateServiceDeps['quitForUpdate']>().mockResolvedValue(undefined),
    now: () => clock,
  };
  const service = new UpdateService(deps);
  const atPhase = (phase: UpdateState['phase']) => vi.waitFor(() => {
    const state = service.getState();
    expect(state.phase).toBe(phase);
    return state;
  });
  const expectClean = async () => expect((await readdir(root)).sort()).toEqual(['TokenDock', 'data']);
  return {
    deps, driver, service, atPhase, expectClean, resultFile: join(dataDir, 'update-result.json'),
    advanceTime(ms: number) { clock += ms; },
  };
}

it('构造、启动检查结果、报就绪、读状态都不会联网', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver } = await setup(dir.path);
  expect(await service.onStartup({})).toBe(false);
  await service.markReady({});
  expect(service.getState()).toMatchObject({ phase: 'idle', supported: true, lastResult: null });
  expect(driver.cleanupStale).toHaveBeenCalledExactlyOnceWith(deps.appDir, deps.dataDir);
  expect(deps.fetchLatestRelease).not.toHaveBeenCalled();
  expect(deps.downloadFile).not.toHaveBeenCalled();
});

it('平台不支持时 start 和 cancel 保持空闲，清理驱动也不会被调用', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver } = await setup(dir.path, currentVersion, false);
  await service.onStartup({});
  const state = service.getState();
  expect(state).toMatchObject({ supported: false, phase: 'idle' });
  expect(service.start()).toEqual(state);
  expect(service.cancel()).toEqual(state);
  expect(deps.fetchLatestRelease).not.toHaveBeenCalled();
  expect(driver.cleanupStale).not.toHaveBeenCalled();
});

it.each([
  { scenario: '404', remote: null, json: null, noRelease: false },
  { scenario: '草稿', remote: null, json: { draft: true }, noRelease: true },
  { scenario: '预发布', remote: null, json: { prerelease: true }, noRelease: true },
  { scenario: '同版', remote: targetVersion, json: { tag_name: release.tag }, noRelease: false },
  { scenario: '本机更高', remote: targetVersion, json: { tag_name: release.tag }, noRelease: false },
])('$scenario 算已是最新，连点只查一次且不下载', async ({ scenario, remote, json, noRelease }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const version = scenario === '本机更高' ? '0.10.0' : targetVersion;
  const { service, deps, driver, atPhase } = await setup(dir.path, version);
  deps.fetchLatestRelease.mockResolvedValue(json ? { kind: 'json', json } : { kind: 'not-found' });
  if (noRelease) vi.mocked(parseLatestRelease).mockReturnValue({ kind: 'none' });
  expect(service.start()).toMatchObject({ phase: 'checking', message: null });
  expect(service.start()).toMatchObject({ phase: 'checking' });
  expect(await atPhase('up-to-date')).toMatchObject({
    remoteVersion: remote, targetVersion: null, message: null, progress: null, showDownloadPage: false,
  });
  expect(deps.fetchLatestRelease).toHaveBeenCalledExactlyOnceWith(version, expect.any(AbortSignal));
  if (json) expect(parseLatestRelease).toHaveBeenCalledExactlyOnceWith(json, WINDOWS_ASSET);
  else expect(parseLatestRelease).not.toHaveBeenCalled();
  expect(deps.downloadFile).not.toHaveBeenCalled();
  expect(driver.preflight).not.toHaveBeenCalled();
});

it.each([
  { code: 'no-asset', version: currentVersion },
  { code: 'no-asset', version: '0.2.9' },
  { code: 'bad-release', version: currentVersion },
  { code: 'bad-release', version: '0.2.9' },
] as const)('远端 $version 返回 $code 时仍算已是最新，不下载', async ({ code, version }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver, atPhase, expectClean } = await setup(dir.path);
  vi.mocked(parseLatestRelease).mockReturnValue({ kind: 'error', code, version });
  service.start();
  expect(await atPhase('up-to-date')).toMatchObject({ remoteVersion: version, targetVersion: null, message: null });
  expect(deps.downloadFile).not.toHaveBeenCalled();
  expect(driver.preflight).not.toHaveBeenCalled();
  await expectClean();
});

it.each([release.zip.size, miB])('验证、解压并交接替换脚本，zip %d 字节', async (size) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver, advanceTime } = await setup(dir.path);
  vi.mocked(parseLatestRelease).mockReturnValue({ kind: 'release', release: { ...release, zip: { ...release.zip, size } } });
  const sequence: string[] = [];
  driver.preflight.mockImplementation(async () => {
    sequence.push('preflight');
    return null;
  });
  deps.downloadFile.mockImplementation(async ({ dest, name, onProgress }) => {
    sequence.push(name);
    await writeFile(dest, name === release.sha256.name ? checksum : zipBytes, 'utf8');
    if (!onProgress) return;
    for (let i = 1; i <= 100; i++) onProgress(i, 500);
    advanceTime(150);
    onProgress(101, 500);
    onProgress(Math.ceil(size / 100), 500);
  });
  deps.sha256File.mockImplementation(async (path) => {
    sequence.push('hash');
    expect(await readFile(path, 'utf8')).toBe(zipBytes);
    return digest;
  });
  driver.extractAndVerify.mockImplementation(async (_zip, _dir, _version, _signal, progress) => {
    sequence.push('extract');
    for (let i = 1; i <= 100; i++) progress?.(i, 50_000);
    progress?.(1_000, 50_000);
    return null;
  });
  driver.launchApplyHelper.mockImplementation(async () => { sequence.push('launch'); });
  deps.quitForUpdate.mockImplementation(async () => { sequence.push('quit'); });

  service.start();
  await vi.waitFor(() => expect(deps.quitForUpdate).toHaveBeenCalledTimes(1));
  expect(sequence).toEqual(['preflight', release.sha256.name, WINDOWS_ASSET, 'hash', 'extract', 'preflight', 'launch', 'quit']);
  const states = deps.send.mock.calls.map(([state]) => state);
  expect([...new Set(states.map(({ phase }) => phase))]).toEqual(['checking', 'downloading', 'verifying', 'extracting', 'applying']);
  expect(states.every(({ message }) => message === null)).toBe(true);
  const downloadStates = states.filter(({ phase }) => phase === 'downloading');
  const extractStates = states.filter(({ phase }) => phase === 'extracting');
  expect(downloadStates.map(({ progress }) => progress)).toEqual([0, 101, Math.ceil(size / 100)]
    .map((receivedBytes) => ({ receivedBytes, totalBytes: size })));
  expect(extractStates.map(({ progress }) => progress)).toEqual([null, { receivedBytes: 1_000, totalBytes: 50_000 }]);
  expect(states.find(({ phase }) => phase === 'verifying')?.progress).toEqual({ receivedBytes: size, totalBytes: size });
  expect(deps.log.mock.calls).toHaveLength(5);
  const preflight = { appDir: deps.appDir, dataDir: deps.dataDir, isPackaged: true, needBytes: Math.max(4 * size, 650 * miB) };
  expect(driver.preflight.mock.calls).toEqual([[preflight], [{ ...preflight, needBytes: 0 }]]);

  const cfg = driver.launchApplyHelper.mock.calls[0]![0];
  const suffix = basename(cfg.workDir).replace(/^\.tokendock-update-work-/, '');
  expect(suffix).toMatch(/^[a-f0-9]{12}$/);
  expect(cfg.readyToken).toMatch(/^[a-f0-9]{24}$/);
  expect(cfg).toEqual({
    parentPid: process.pid, appDir: deps.appDir, workDir: join(dir.path, `.tokendock-update-work-${suffix}`),
    stagingDir: join(cfg.workDir, 'staging'), backupDir: join(dir.path, `.tokendock-update-backup-${suffix}`),
    exeName: basename(process.execPath), readyToken: cfg.readyToken,
    acceptedFile: join(cfg.workDir, 'apply-accepted'),
    readyFile: join(deps.dataDir, `update-ready-${cfg.readyToken}.ok`), resultFile: join(deps.dataDir, 'update-result.json'),
    fromVersion: currentVersion, toVersion: targetVersion, waitExitTimeoutMs: 15_000, swapRetryTimeoutMs: 10_000,
    launchReadyTimeoutMs: 60_000, stableGraceMs: 3_000,
  });
  const sha = deps.downloadFile.mock.calls[0]![0];
  const zip = deps.downloadFile.mock.calls[1]![0];
  expect(sha).toMatchObject({
    dest: join(cfg.workDir, 'package.zip.sha256'), name: release.sha256.name, expectedBytes: release.sha256.size,
    url: release.sha256.url, tag: release.tag, appVersion: currentVersion,
  });
  expect(sha.onProgress).toBeUndefined();
  expect(zip).toMatchObject({
    dest: join(cfg.workDir, 'package.zip'), name: WINDOWS_ASSET, expectedBytes: size,
    url: release.zip.url, tag: release.tag, appVersion: currentVersion,
  });
  expect(driver.extractAndVerify).toHaveBeenCalledExactlyOnceWith(zip.dest, cfg.stagingDir, targetVersion, zip.signal, expect.any(Function));
  expect(deps.log.mock.calls.flat().join('\n')).not.toContain(cfg.readyToken);
  expect(service.cancel().phase).toBe('applying');
  service.dispose();
  expect(await readFile(zip.dest, 'utf8')).toBe(zipBytes);
});

const httpMessage = 'GitHub 返回了错误，没查到更新。过一会儿点「重试」，或点「打开下载页面」手动更新。';
const badReleaseMessage = 'GitHub 上的版本信息不完整，没法自动更新。过一会儿点「重试」，或点「打开下载页面」手动更新。';
const writeMessage = 'TokenDock 所在的文件夹（或上一级）不能写入，没法自动更新。先退出 TokenDock，把它挪到自己有权限的文件夹再打开；或点「打开下载页面」手动更新。';
const transportCases: { code: TransportErrorCode; mapped: string; message: string; resetAt?: number; canRetry?: boolean }[] = [
  { code: 'network', mapped: 'network', message: '连不上 GitHub。检查网络或系统代理后点「重试」，或点「打开下载页面」手动更新。' },
  { code: 'http-error', mapped: 'http-error', message: httpMessage },
  { code: 'too-large', mapped: 'http-error', message: httpMessage },
  { code: 'stalled', mapped: 'stalled', message: '下载中断了：60 秒没有收到数据。可以点「重试」重新下载，或点「打开下载页面」手动更新。' },
  {
    code: 'redirect-blocked', mapped: 'redirect-blocked', canRetry: false,
    message: '下载地址跳到了 GitHub 以外的网站，已停止下载。请点「打开下载页面」手动更新。',
  },
  { code: 'io', mapped: 'not-writable', message: writeMessage, canRetry: false },
  {
    code: 'rate-limited', mapped: 'rate-limited', resetAt: now + 22 * 60_000 + 1,
    message: 'GitHub 暂时限制了查询次数，约 23 分钟后可以再点「重试」；现在也可以点「打开下载页面」手动更新。',
  },
  {
    code: 'rate-limited', mapped: 'rate-limited', resetAt: now - 1,
    message: 'GitHub 暂时限制了查询次数，约 1 分钟后可以再点「重试」；现在也可以点「打开下载页面」手动更新。',
  },
  {
    code: 'rate-limited', mapped: 'rate-limited',
    message: 'GitHub 暂时限制了查询次数，过一会儿可以再点「重试」；现在也可以点「打开下载页面」手动更新。',
  },
];

it.each(transportCases)('传输 $code 映射到 $mapped，删掉下载到一半的文件', async ({ code, mapped, message, resetAt, canRetry }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, expectClean } = await setup(dir.path);
  const privateMessage = 'synthetic redirect with ?signature=temporary';
  deps.downloadFile.mockImplementationOnce(async ({ dest }) => {
    await writeFile(dest + '.part', 'partial');
    throw new TransportError(code, privateMessage, resetAt);
  });
  service.start();
  expect(await atPhase('error')).toMatchObject({
    errorCode: mapped, message, showDownloadPage: true, canRetry: canRetry ?? true, progress: null,
  });
  expect(deps.quitForUpdate).not.toHaveBeenCalled();
  expect(deps.log.mock.calls.flat().join('\n')).not.toContain(privateMessage);
  await expectClean();
});

it.each([
  { code: 'bad-release' as const, version: null, message: badReleaseMessage },
  { code: 'bad-release' as const, version: targetVersion, message: badReleaseMessage },
  { code: 'bad-release' as const, version: currentVersion, message: badReleaseMessage, appVersion: 'invalid' },
  {
    code: 'no-asset' as const, version: targetVersion,
    message: 'GitHub 上有新版本 0.4.0，但还没有 Windows 安装包（可能还在上传）。过一会儿点「重试」，或点「打开下载页面」手动更新。',
  },
])('版本解析返回 $code（远端 $version）时不下载，显示指定文案', async ({ code, version, message, appVersion }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, expectClean } = await setup(dir.path, appVersion);
  vi.mocked(parseLatestRelease).mockReturnValue({ kind: 'error', code, version });
  service.start();
  expect(await atPhase('error')).toMatchObject({ errorCode: code, targetVersion: version, message, showDownloadPage: true, canRetry: true });
  expect(deps.downloadFile).not.toHaveBeenCalled();
  await expectClean();
});

const preflightCases: { failure: PreflightFailure; message: string; canRetry?: boolean }[] = [
  { failure: { code: 'dev-mode' }, message: 'GitHub 上有新版本 0.4.0。开发模式下不能自动更新，请点「打开下载页面」。' },
  { failure: { code: 'not-writable' }, message: writeMessage },
  {
    failure: { code: 'unsafe-dir', unsafeKind: 'mixed' },
    message: '自动更新会把 TokenDock 所在的整个文件夹换掉，但这个文件夹里还有别的文件。先退出 TokenDock，把它单独放进一个文件夹再打开；或点「打开下载页面」手动更新。',
  },
  {
    failure: { code: 'unsafe-dir', unsafeKind: 'system', placeName: '下载' },
    message: 'TokenDock 直接放在「下载」文件夹里，自动更新会把整个文件夹换掉。先退出 TokenDock，把它单独放进一个文件夹再打开；或点「打开下载页面」手动更新。',
  },
  {
    failure: { code: 'unsafe-dir', unsafeKind: 'system', placeName: 'D 盘根目录' },
    message: 'TokenDock 直接放在 D 盘根目录，自动更新会把整个文件夹换掉。先退出 TokenDock，把它单独放进一个文件夹再打开；或点「打开下载页面」手动更新。',
  },
  {
    failure: { code: 'disk-full', drive: 'D', needBytes: 649.6 * miB, freeBytes: 210.4 * miB }, canRetry: true,
    message: 'TokenDock 所在的 D 盘空间不够：更新要 650 MB，现在只剩 210 MB。清出空间后点「重试」，或点「打开下载页面」手动更新。',
  },
];

it.each(preflightCases)('预检 $failure.code $failure.placeName 失败时保留目标版本且不开始下载', async ({ failure, message, canRetry }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver, atPhase, expectClean } = await setup(dir.path);
  driver.preflight.mockResolvedValue(failure);
  service.start();
  expect(await atPhase('error')).toMatchObject({
    errorCode: failure.code, message, canRetry: canRetry ?? false, showDownloadPage: true, targetVersion,
  });
  expect(deps.downloadFile).not.toHaveBeenCalled();
  await expectClean();
});

it('解压后复查预检失败时清理工作目录，不启动替换脚本也不退出', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver, atPhase, expectClean } = await setup(dir.path);
  driver.preflight.mockResolvedValueOnce(null).mockResolvedValueOnce({ code: 'unsafe-dir', unsafeKind: 'mixed' });
  service.start();
  expect(await atPhase('error')).toMatchObject({ errorCode: 'unsafe-dir', canRetry: false, showDownloadPage: true });
  expect(driver.preflight).toHaveBeenCalledTimes(2);
  expect(driver.extractAndVerify).toHaveBeenCalledTimes(1);
  expect(deps.send.mock.calls.some(([state]) => state.phase === 'applying')).toBe(false);
  expect(driver.launchApplyHelper).not.toHaveBeenCalled();
  expect(deps.quitForUpdate).not.toHaveBeenCalled();
  await expectClean();
});

it('校验文件格式错误时不下载 zip，清理工作目录并报 bad-release', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, expectClean } = await setup(dir.path);
  deps.downloadFile.mockImplementationOnce(async ({ dest }) => { await writeFile(dest, 'invalid'); });
  service.start();
  expect(await atPhase('error')).toMatchObject({
    errorCode: 'bad-release', message: badReleaseMessage, showDownloadPage: true, canRetry: true,
  });
  expect(deps.downloadFile.mock.calls.map(([options]) => options.name)).toEqual([release.sha256.name]);
  await expectClean();
});

it.each([
  ['checksum-mismatch', '下载的文件不完整或损坏（和校验值对不上），已删掉。可以点「重试」，或点「打开下载页面」手动更新。'],
  ['extract-failed', '解压新版本失败，临时文件已删掉。可以点「重试」，或点「打开下载页面」手动更新。'],
  ['bad-package', '解出来的新版本缺文件（可能被杀毒软件删了），已删掉。可以点「重试」，或点「打开下载页面」手动更新。'],
  ['antivirus-blocked', '更新脚本没能启动，可能被杀毒软件拦下了。在杀毒软件里放行后点「重试」，或点「打开下载页面」手动更新。'],
] as const)('%s 时下载页和重试可用，工作目录已清理且不退出', async (code, message) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver, atPhase, expectClean } = await setup(dir.path);
  if (code === 'checksum-mismatch') deps.sha256File.mockResolvedValue('b'.repeat(64));
  else if (code === 'antivirus-blocked') driver.launchApplyHelper.mockRejectedValue(new Error('synthetic spawn failure'));
  else driver.extractAndVerify.mockImplementation(async (_zip, staging) => {
    const resources = join(staging, 'resources');
    await mkdir(resources, { recursive: true });
    await writeFile(join(resources, 'app.asar'), 'synthetic asar');
    return code;
  });
  service.start();
  expect(await atPhase('error')).toMatchObject({ errorCode: code, message, canRetry: true, showDownloadPage: true });
  expect(driver.launchApplyHelper).toHaveBeenCalledTimes(code === 'antivirus-blocked' ? 1 : 0);
  expect(deps.quitForUpdate).not.toHaveBeenCalled();
  expect(rawFs.rm).toHaveBeenCalledExactlyOnceWith(dirname(deps.downloadFile.mock.calls[0]![0].dest), { recursive: true, force: true });
  await expectClean();
});

it('意外异常只记异常名，重试时清除旧错误', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, expectClean } = await setup(dir.path);
  const sensitive = join(dir.path, 'synthetic-user-path');
  deps.sha256File.mockRejectedValueOnce(new TypeError(sensitive));
  service.start();
  expect(await atPhase('error')).toMatchObject({
    errorCode: 'http-error', message: httpMessage, canRetry: true, showDownloadPage: true,
  });
  const log = deps.log.mock.calls.flat().join('\n');
  expect(log).toContain('TypeError');
  expect(log).not.toContain(sensitive);
  await expectClean();
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'not-found' });
  expect(service.start()).toMatchObject({ phase: 'checking', errorCode: null, message: null, targetVersion: null, showDownloadPage: false });
  await atPhase('up-to-date');
});

it.each(['checking', 'downloading', 'verifying', 'extracting'] as const)('%s 取消后等当前操作收尾再清理和推状态', async (phase) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver, atPhase, expectClean } = await setup(dir.path);
  let done!: () => void;
  const closing = new Promise<void>((resolve) => { done = resolve; });
  if (phase === 'checking') deps.fetchLatestRelease.mockImplementation(async () => {
    await closing;
    return { kind: 'not-found' };
  });
  if (phase === 'downloading') deps.downloadFile.mockImplementation(async ({ dest, name }) => {
    await writeFile(dest, name === release.sha256.name ? checksum : 'partial');
    if (name === WINDOWS_ASSET) await closing;
  });
  if (phase === 'verifying') deps.sha256File.mockImplementation(async () => {
    await closing;
    return digest;
  });
  if (phase === 'extracting') driver.extractAndVerify.mockImplementation(async () => {
    await closing;
    throw new ZipError('aborted', 'synthetic abort');
  });
  service.start();
  await atPhase(phase);
  service.cancel();
  expect(service.getState().phase).toBe(phase);
  expect(service.start().phase).toBe(phase);
  expect(rawFs.rm).not.toHaveBeenCalled();
  done();
  expect(await atPhase('cancelled')).toMatchObject({
    errorCode: null, message: null, canRetry: true, showDownloadPage: true, cancelledAfterDownload: phase !== 'checking',
  });
  expect(deps.quitForUpdate).not.toHaveBeenCalled();
  expect(driver.launchApplyHelper).not.toHaveBeenCalled();
  if (phase === 'checking') expect(rawFs.rm).not.toHaveBeenCalled();
  else expect(rawFs.rm).toHaveBeenCalledExactlyOnceWith(dirname(deps.downloadFile.mock.calls[0]![0].dest), { recursive: true, force: true });
  await expectClean();
});

it('传输报告 aborted 同样按取消收尾', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, expectClean } = await setup(dir.path);
  deps.downloadFile.mockRejectedValueOnce(new TransportError('aborted', 'synthetic abort'));
  service.start();
  expect(await atPhase('cancelled')).toMatchObject({ errorCode: null, cancelledAfterDownload: false });
  await expectClean();
});

it('普通退出中止下载并同步清理已有工作目录', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, expectClean } = await setup(dir.path);
  deps.downloadFile.mockImplementation(async ({ dest, name, signal }) => {
    if (name === release.sha256.name) {
      await writeFile(dest, checksum);
      return;
    }
    await writeFile(dest + '.part', 'partial');
    await new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  service.start();
  await atPhase('downloading');
  const zip = deps.downloadFile.mock.calls[1]![0];
  await vi.waitFor(async () => expect(await readFile(zip.dest + '.part', 'utf8')).toBe('partial'));
  expect(dirname(zip.dest)).not.toBe(deps.appDir);
  service.dispose();
  expect(zip.signal?.aborted).toBe(true);
  expect(rawRmSync).toHaveBeenCalledExactlyOnceWith(dirname(zip.dest), { recursive: true, force: true });
  await expectClean();
  await atPhase('cancelled');
  expect(rawFs.rm).not.toHaveBeenCalled();
});

it('成功结果支持 BOM，读后删除结果文件，状态快照彼此独立', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, resultFile } = await setup(dir.path, targetVersion);
  await writeFile(resultFile, '\uFEFF' + JSON.stringify(okResult), 'utf8');
  expect(await service.onStartup({})).toBe(false);
  const { at: _, ...result } = okResult;
  expect(service.getState()).toMatchObject({ phase: 'idle', lastResult: result });
  const first = service.getState();
  first.lastResult!.to = '1.0.0';
  expect(service.getState().lastResult?.to).toBe(targetVersion);
  service.acknowledgeOpenedForFailure();
  expect(service.getState().lastResult).toBeNull();
  await expect(readFile(resultFile)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['swap-failed', '程序文件被别的程序占用，没换成新版本，还在用 0.3.1。关掉打开着这个文件夹的窗口后点「重试」，或点「打开下载页面」手动更新。', true],
  ['launch-failed', '新版本 0.4.0 没能启动，已换回 0.3.1。可以过一会儿点「重试」，或点「打开下载页面」手动更新。', true],
  ['rollback-failed', '新版本 0.4.0 没能启动，也没能自动换回 0.3.1。旧版本还在程序文件夹旁边的「.tokendock-update-backup-…」文件夹里，照说明把它改回原来的名字就能用；或点「打开下载页面」重新下载。', false],
] as const)('启动读到 %s，设置首次打开时显示失败状态', async (code, message, canRetry) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, resultFile } = await setup(dir.path, code === 'rollback-failed' ? targetVersion : currentVersion);
  await writeFile(resultFile, JSON.stringify({ ...okResult, ok: false, code }));
  expect(await service.onStartup({})).toBe(true);
  expect(service.getState()).toMatchObject({
    phase: 'error', errorCode: code, message, showDownloadPage: true, canRetry, openedForFailure: true,
    lastResult: { from: currentVersion, to: targetVersion, ok: false, code },
  });
  service.acknowledgeOpenedForFailure();
  expect(service.getState()).toMatchObject({ phase: 'error', openedForFailure: false, lastResult: null });
  await expect(readFile(resultFile)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  '{invalid', JSON.stringify({ ...okResult, from: '0.3' }),
  JSON.stringify({ ...okResult, ok: 'true' }), JSON.stringify({ ...okResult, code: 'network' }),
  JSON.stringify({ ...okResult, ok: false }), JSON.stringify({ ...okResult, at: false }),
])('坏的结果文件 %s 被忽略并删除', async (badResult) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, resultFile } = await setup(dir.path);
  await writeFile(resultFile, badResult);
  expect(await service.onStartup({})).toBe(false);
  expect(service.getState()).toMatchObject({ phase: 'idle', lastResult: null, openedForFailure: false });
  await expect(readFile(resultFile)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('带令牌启动不清理备份，只在合法令牌下写一次就绪文件，并接收稍后的成功结果', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, driver, deps, resultFile } = await setup(dir.path, targetVersion);
  const env = { TOKENDOCK_UPDATE_VERIFY_TOKEN: readyToken };
  try {
    expect(await service.onStartup(env)).toBe(false);
    expect(driver.cleanupStale).not.toHaveBeenCalled();
    await service.markReady({});
    await service.markReady({ TOKENDOCK_UPDATE_VERIFY_TOKEN: readyToken.toUpperCase() });
    await service.markReady({ TOKENDOCK_UPDATE_VERIFY_TOKEN: '../invalid' });
    expect(await readdir(deps.dataDir)).toEqual([]);
    await Promise.all([service.markReady(env), service.markReady(env)]);
    const name = `update-ready-${readyToken}.ok`;
    expect(await readdir(deps.dataDir)).toEqual([name]);
    const marker = join(deps.dataDir, name);
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual({ token: readyToken, version: targetVersion, pid: process.pid });
    await writeFile(marker, 'synthetic consumed marker');
    await service.markReady(env);
    expect(await readFile(marker, 'utf8')).toBe('synthetic consumed marker');

    await writeFile(resultFile, JSON.stringify(okResult), 'utf8');
    await vi.waitFor(() => expect(service.getState()).toMatchObject({ phase: 'idle', lastResult: { ok: true, to: targetVersion } }));
    await expect(readFile(resultFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(deps.fetchLatestRelease).not.toHaveBeenCalled();
    expect(deps.downloadFile).not.toHaveBeenCalled();
  } finally {
    service.dispose();
  }
});

it('macOS 驱动缺包时文案提示 macOS 安装包', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, driver, atPhase, expectClean } = await setup(dir.path);
  driver.assetName = MAC_ARM64_ASSET;
  vi.mocked(parseLatestRelease).mockReturnValue({ kind: 'error', code: 'no-asset', version: targetVersion });
  service.start();
  expect(await atPhase('error')).toMatchObject({
    errorCode: 'no-asset',
    targetVersion,
    message: `GitHub 上有新版本 ${targetVersion}，但还没有 macOS 安装包（可能还在上传）。过一会儿点「重试」，或点「打开下载页面」手动更新。`,
    showDownloadPage: true,
    canRetry: true,
  });
  await expectClean();
});
