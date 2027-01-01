import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { ASSET_DOWNLOAD_PREFIX, MAC_ARM64_ASSET, WINDOWS_ASSET, parseLatestRelease, parseSha256File, type ReleaseInfo, type Version } from '../../../src/core/update/release';
import { ZipError } from '../../../src/core/update/zip-extract';
import { TransportError, type TransportErrorCode } from '../../../src/main/net/update-transport';
import type { PlatformUpdateDriver, PreflightFailure } from '../../../src/main/update/driver';
import { readCheckRecord } from '../../../src/main/update/check-record';
import { rawFs, rawRmSync } from '../../../src/main/update/raw-fs';
import { UpdateScheduler } from '../../../src/main/update/scheduler';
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

// vi.waitFor 默认只等 1 秒；GitHub 的 Windows 机器建、删临时文件偶尔更慢（PR #62、#63 各失败过一次）。等到了就立刻返回，不会变慢。
const waitFor = <T>(callback: () => T | Promise<T>) => vi.waitFor(callback, { timeout: 10_000 });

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

async function useRealReleaseParser() {
  const actual = await vi.importActual<typeof import('../../../src/core/update/release')>('../../../src/core/update/release');
  vi.mocked(parseLatestRelease).mockImplementation(actual.parseLatestRelease);
}

function releaseJson(version: string) {
  const tag = 'v' + version;
  const assets = [release.zip, release.sha256].map(({ name, size }) => ({
    name, size, browser_download_url: ASSET_DOWNLOAD_PREFIX + tag + '/' + name,
  }));
  return { tag_name: tag, draft: false, prerelease: false, assets };
}

beforeEach(() => {
  vi.mocked(rawFs.rm).mockClear();
  vi.mocked(rawRmSync).mockClear();
  vi.mocked(parseLatestRelease).mockReset().mockReturnValue({ kind: 'release', release });
  vi.mocked(parseSha256File).mockReset().mockImplementation((text, name) => text === checksum && name === WINDOWS_ASSET ? digest : null);
});

async function setup(root: string, appVersion = currentVersion, supported = true, skippedUpdateVersion: string | null = null) {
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
    settings: { autoCheckUpdates: true, skippedUpdateVersion },
    saveSkippedVersion: vi.fn<UpdateServiceDeps['saveSkippedVersion']>(),
    notify: vi.fn<UpdateServiceDeps['notify']>(),
    onManualUpdate: vi.fn<UpdateServiceDeps['onManualUpdate']>(),
    log: vi.fn<UpdateServiceDeps['log']>(),
    quitForUpdate: vi.fn<UpdateServiceDeps['quitForUpdate']>().mockResolvedValue(undefined),
    now: () => clock,
  };
  const service = new UpdateService(deps);
  const atPhase = (phase: UpdateState['phase']) => waitFor(() => {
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
  await waitFor(() => expect(deps.quitForUpdate).toHaveBeenCalledTimes(1));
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

it('校验文件格式错误时不下载 zip，静默确认附件信息也不能改掉 bad-release 说明', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, expectClean } = await setup(dir.path);
  deps.downloadFile.mockImplementationOnce(async ({ dest }) => { await writeFile(dest, 'invalid'); });
  service.start();
  const failed = await atPhase('error');
  expect(failed).toMatchObject({
    errorCode: 'bad-release', message: badReleaseMessage, showDownloadPage: true, canRetry: true,
  });
  expect(await service.checkSilently()).toMatchObject({ kind: 'success' });
  expect(service.getState()).toEqual(failed);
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
  await waitFor(async () => expect(await readFile(zip.dest + '.part', 'utf8')).toBe('partial'));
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
    await waitFor(() => expect(service.getState()).toMatchObject({ phase: 'idle', lastResult: { ok: true, to: targetVersion } }));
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

it.each([
  ['断网', new TransportError('network', 'sensitive address')],
  ['503', new TransportError('http-error', 'sensitive HTTP 503')],
  ['限流', new TransportError('rate-limited', 'sensitive header', now + 60_000)],
  ['超时', new TransportError('stalled', 'sensitive address')],
  ['坏 JSON', new SyntaxError('sensitive text')],
  ['版本格式不合法', null],
] as const)('静默检查遇到%s：不改状态、标记和记录，不发错误或泄漏正文', async (_, error) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, advanceTime } = await setup(dir.path);
  expect(await service.checkSilently()).toEqual({ kind: 'success', checkedAt: now });
  const before = service.getState();
  const file = join(deps.dataDir, 'update-check.json');
  const record = await readFile(file, 'utf8');
  expect(JSON.parse(record)).toEqual({ lastCheckedAt: now, latestVersion: targetVersion });
  advanceTime(86_400_000);
  deps.send.mockClear();
  deps.notify.mockClear();
  if (error) deps.fetchLatestRelease.mockRejectedValueOnce(error);
  else vi.mocked(parseLatestRelease).mockReturnValueOnce({ kind: 'error', code: 'bad-release', version: null });
  const result = await service.checkSilently();
  expect(result.kind).toBe('failure');
  if (error instanceof TransportError && error.code === 'rate-limited') expect(result).toMatchObject({ resetAt: now + 60_000 });
  expect(service.getState()).toEqual(before);
  expect(deps.send).not.toHaveBeenCalled();
  expect(deps.notify).not.toHaveBeenCalled();
  expect(deps.log.mock.calls.flat().join('\n')).not.toContain('sensitive');
  expect(await readFile(file, 'utf8')).toBe(record);
});

it('静默检查只查正式版，不下载；完整附件才提醒，缺附件撤标记但不进冷却', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, driver, advanceTime } = await setup(dir.path);
  await useRealReleaseParser();
  const json = releaseJson(targetVersion);
  deps.fetchLatestRelease.mockResolvedValue({ kind: 'json', json });
  for (const asset of json.assets) {
    deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json: { ...json, assets: [asset] } });
    expect(await service.checkSilently()).toEqual({ kind: 'incomplete' });
    expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null });
  }
  expect(await readdir(deps.dataDir)).toEqual([]);
  expect(deps.notify).not.toHaveBeenCalled();
  await service.checkSilently();
  expect(deps.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    phase: 'available', availableVersion: targetVersion, targetVersion, skippedVersion: null,
  }));
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(targetVersion);
  expect(await readdir(deps.dataDir)).toEqual(['update-check.json']);
  advanceTime(5000);
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json: { ...json, assets: [] } });
  await service.checkSilently();
  expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, targetVersion: null });
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: now, latestVersion: null });
  expect(deps.downloadFile).not.toHaveBeenCalled();
  expect(driver.preflight).not.toHaveBeenCalled();
});

it.each(['静默', '手动'])('%s检查确认缺少 .sha256 后，冷却期内重启不再恢复旧标记', async (mode) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, advanceTime } = await setup(dir.path, '0.7.1');
  await useRealReleaseParser();
  const json = releaseJson('0.7.2');
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json });
  await service.checkSilently();
  expect(service.getState().availableVersion).toBe('0.7.2');
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: now, latestVersion: '0.7.2' });
  advanceTime(60_000);
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json: { ...json, assets: json.assets.slice(0, 1) } });
  if (mode === '手动') {
    service.start();
    expect(await atPhase('error')).toMatchObject({ errorCode: 'no-asset', targetVersion: '0.7.2' });
  } else {
    expect(await service.checkSilently()).toEqual({ kind: 'incomplete' });
  }
  expect(service.getState().availableVersion).toBeNull();
  service.dispose();

  vi.useFakeTimers({ now: deps.now() + 60_000 });
  const restarted = new UpdateService({ ...deps, now: Date.now });
  const scheduler = new UpdateScheduler({
    service: restarted, now: Date.now, log: deps.log,
    setTimer(callback, ms) {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
  });
  try {
    const record = readCheckRecord(deps.dataDir);
    scheduler.start({ record, enabled: true, packaged: true, loopback: false, verifying: false, openedForFailure: false });
    expect(restarted.getState()).toMatchObject({ phase: 'idle', targetVersion: null, availableVersion: null });
    expect(record).toEqual({ lastCheckedAt: now, latestVersion: null });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deps.fetchLatestRelease).toHaveBeenCalledTimes(2);
    expect(deps.notify).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.dispose();
    vi.useRealTimers();
  }
});

it.each(['404', '草稿或预发布', '同版', '本机更高'])('静默和手动查到%s都清标记、记录成功时间', async (which) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, advanceTime, atPhase } = await setup(dir.path);
  if (which === '404') deps.fetchLatestRelease.mockResolvedValue({ kind: 'not-found' });
  else if (which === '草稿或预发布') vi.mocked(parseLatestRelease).mockReturnValue({ kind: 'none' });
  else vi.mocked(parseLatestRelease).mockReturnValue({
    kind: 'release', release: { ...release, version: which === '同版' ? currentVersion : '0.2.0' },
  });
  service.restoreKnownVersion(targetVersion);
  await service.checkSilently();
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: now, latestVersion: null });
  expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, targetVersion: null });
  service.restoreKnownVersion(targetVersion);
  advanceTime(1000);
  expect(service.start()).toMatchObject({ phase: 'checking', availableVersion: null });
  expect(await atPhase('up-to-date')).toMatchObject({ availableVersion: null, targetVersion: null });
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: now + 1000, latestVersion: null });
  expect(deps.notify).not.toHaveBeenCalled();
  expect(deps.downloadFile).not.toHaveBeenCalled();
  vi.mocked(parseLatestRelease).mockReturnValue({ kind: 'release', release });
  deps.fetchLatestRelease.mockResolvedValue({ kind: 'json', json: {} });
  await service.checkSilently();
  expect(service.getState()).toMatchObject({ phase: 'available', targetVersion, availableVersion: targetVersion });
});

it('恢复缓存和撤销跳过只恢复标记，开关关着时不联网也不删记录', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps } = await setup(dir.path);
  for (const version of ['1.3', '0.3.0', currentVersion, '0.4.0-beta']) {
    service.restoreKnownVersion(version);
    expect(service.getState().availableVersion).toBeNull();
  }
  service.restoreKnownVersion(targetVersion);
  const marked = service.getState();
  expect(marked).toMatchObject({ phase: 'available', targetVersion, availableVersion: targetVersion });
  expect(service.skipVersion('0.4.1')).toEqual(marked);
  expect(deps.saveSkippedVersion).not.toHaveBeenCalled();
  expect(service.skipVersion(targetVersion)).toMatchObject({
    phase: 'idle', targetVersion: null, availableVersion: null, skippedVersion: targetVersion,
  });
  expect(service.clearSkippedVersion()).toEqual(marked);
  expect(deps.fetchLatestRelease).not.toHaveBeenCalled();
  expect(deps.notify).not.toHaveBeenCalled();
  await service.checkSilently();
  service.skipVersion(targetVersion);
  service.setAutoCheckUpdates(false);
  expect(service.clearSkippedVersion()).toMatchObject({ phase: 'idle', skippedVersion: null, availableVersion: null });
  expect(await service.checkSilently()).toEqual({ kind: 'skipped' });
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: now, latestVersion: targetVersion });
  service.setAutoCheckUpdates(true);
  expect(service.getState()).toEqual(marked);
  expect(deps.fetchLatestRelease).toHaveBeenCalledTimes(1);
  expect(deps.notify).toHaveBeenCalledTimes(1);
});

it('跳过的版本不再提醒，更高版本清掉跳过并正常提醒', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps } = await setup(dir.path);
  service.restoreKnownVersion(targetVersion);
  service.skipVersion(targetVersion);
  await service.checkSilently();
  expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, skippedVersion: targetVersion });
  expect(deps.notify).not.toHaveBeenCalled();
  vi.mocked(parseLatestRelease).mockReturnValueOnce({ kind: 'release', release: { ...release, version: '0.10.0' } });
  await service.checkSilently();
  expect(service.getState()).toMatchObject({ phase: 'available', availableVersion: '0.10.0', targetVersion: '0.10.0', skippedVersion: null });
  expect(deps.saveSkippedVersion.mock.calls).toEqual([[targetVersion], [null]]);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith('0.10.0');
});

it.each(['0.3.0', currentVersion, targetVersion])('启动清除本机已达到的跳过版本 %s，保留较高版本', async (skipped) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps } = await setup(dir.path, currentVersion, true, skipped);
  await service.onStartup({});
  expect(service.getState().skippedVersion).toBe(skipped === targetVersion ? skipped : null);
  expect(deps.saveSkippedVersion.mock.calls).toEqual(skipped === targetVersion ? [] : [[null]]);
});

it('手动检查即使跳过也下载，检查成功时记时间，下载失败不抹去跳过', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path, currentVersion, true, targetVersion);
  deps.downloadFile.mockRejectedValueOnce(new TransportError('network', 'synthetic'));
  service.start();
  expect(await atPhase('error')).toMatchObject({ availableVersion: null, skippedVersion: targetVersion });
  expect(deps.downloadFile).toHaveBeenCalledTimes(1);
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: now, latestVersion: targetVersion });
  expect(deps.onManualUpdate.mock.calls).toEqual([[true], [false, now]]);
  expect(deps.notify).not.toHaveBeenCalled();
});

it('跳过更高版本后 GitHub 退回较低的新版本：仍不标、不弹（第 24 轮验收判卷第 2 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps } = await setup(dir.path);
  service.restoreKnownVersion('0.10.0');
  service.skipVersion('0.10.0');
  await service.checkSilently();
  expect(service.getState()).toMatchObject({ phase: 'idle', availableVersion: null, skippedVersion: '0.10.0' });
  expect(deps.notify).not.toHaveBeenCalled();
});

it.each(['cancelled', 'error'] as const)('查到版本号前 %s，静默检查成功后依次显示两个新版本', async (phase) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path, '0.7.1');
  await useRealReleaseParser();
  if (phase === 'error') deps.fetchLatestRelease.mockRejectedValueOnce(new TransportError('network', 'synthetic'));
  service.start();
  if (phase === 'cancelled') service.cancel();
  expect(await atPhase(phase)).toMatchObject({ targetVersion: null });

  for (const version of ['0.7.2', '0.7.3']) {
    deps.send.mockClear();
    deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json: releaseJson(version) });
    await service.checkSilently();
    expect(deps.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      phase: 'available', targetVersion: version, availableVersion: version, message: null, errorCode: null,
      showDownloadPage: false, canRetry: false, cancelledAfterDownload: false,
    }));
  }
});

it('缓存 0.7.2 时手动查到 0.7.3 的 zip 大小不合法，广播本次错误，只有静默检查成功才能清掉', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path, '0.7.1');
  await useRealReleaseParser();
  service.restoreKnownVersion('0.7.2');
  expect(service.getState().availableVersion).toBe('0.7.2');
  const json = releaseJson('0.7.3');
  json.assets[0]!.size = 0;
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json });
  deps.send.mockClear();
  service.start();
  const failed = await atPhase('error');
  expect(deps.send.mock.calls.map(([state]) => state.phase)).toEqual(['checking', 'error']);
  expect(deps.send.mock.lastCall![0]).toMatchObject({
    phase: 'error', targetVersion: '0.7.3', errorCode: 'bad-release', message: badReleaseMessage, showDownloadPage: true,
  });
  service.setAutoCheckUpdates(false);
  service.setAutoCheckUpdates(true);
  expect(service.getState()).toEqual(failed);
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json: releaseJson('0.7.2') });
  await service.checkSilently();
  expect(deps.send.mock.lastCall![0]).toMatchObject({
    phase: 'available', targetVersion: '0.7.2', availableVersion: '0.7.2', errorCode: null, message: null, showDownloadPage: false,
  });
});

it.each([
  {
    cached: '0.7.2', code: 'no-asset',
    message: 'GitHub 上有新版本 0.7.3，但还没有 Windows 安装包（可能还在上传）。过一会儿点「重试」，或点「打开下载页面」手动更新。',
  },
  { cached: '0.7.2', code: 'bad-release', message: badReleaseMessage },
  { cached: '0.7.3', code: 'bad-release', message: badReleaseMessage },
])('缓存 $cached，手动更新 0.7.3 遇到 $code，静默确认同版附件齐全后只更新说明和标记', async ({ cached, code, message }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path, '0.7.1');
  await useRealReleaseParser();
  service.restoreKnownVersion(cached);
  const json = releaseJson('0.7.3');
  if (code === 'no-asset') json.assets.pop();
  else json.assets[0]!.size = 0;
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json });
  service.start();
  await atPhase('error');
  const failed = deps.send.mock.lastCall![0];
  expect(failed).toMatchObject({ phase: 'error', targetVersion: '0.7.3', errorCode: code, message, showDownloadPage: true });

  deps.send.mockClear();
  deps.fetchLatestRelease.mockResolvedValue({ kind: 'json', json: releaseJson('0.7.3') });
  await service.checkSilently();
  expect(deps.send).toHaveBeenCalledExactlyOnceWith({
    ...failed, availableVersion: '0.7.3', canRetry: true,
    message: 'GitHub 上的 0.7.3 现在已经齐全，点「重试」即可更新，或点「打开下载页面」手动更新。',
  });
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith('0.7.3');
  await service.checkSilently();
  expect(deps.send).toHaveBeenCalledTimes(1);
});

it.each([
  ['404', null, 'success'],
  ['退回本机版本', currentVersion, 'success'],
  ['再次缺附件', targetVersion, 'incomplete'],
  ['同版附件大小为 0', targetVersion, 'failure'],
  ['其他版本缺附件', '0.5.0', 'incomplete'],
  ['其他版本附件大小为 0', '0.5.0', 'failure'],
] as const)('附件补齐后，断网和限流保留说明，%s 时改为最新结果', async (_, version, kind) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase, advanceTime } = await setup(dir.path);
  await useRealReleaseParser();
  const idle = service.getState();
  const incomplete = releaseJson(targetVersion);
  incomplete.assets.pop();
  const json = version === null ? null : releaseJson(version);
  if (json && kind === 'incomplete') json.assets.pop();
  if (json && kind === 'failure') json.assets[0]!.size = 0;
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json: incomplete })
    .mockResolvedValue(json ? { kind: 'json', json } : { kind: 'not-found' });
  service.start();
  const failed = await atPhase('error');
  expect(failed.errorCode).toBe('no-asset');
  expect((await service.checkSilently()).kind).toBe(kind);
  expect(service.getState()).toEqual(failed);

  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json: releaseJson(targetVersion) });
  await service.checkSilently();
  const complete = service.getState();
  expect(complete.message).toContain('现在已经齐全');

  for (const code of ['network', 'rate-limited'] as const) {
    deps.fetchLatestRelease.mockRejectedValueOnce(new TransportError(code, 'synthetic'));
    await service.checkSilently();
    expect(service.getState()).toEqual(complete);
  }
  deps.send.mockClear();
  deps.notify.mockClear();
  advanceTime(60_000);
  expect((await service.checkSilently()).kind).toBe(kind);
  if (kind === 'success') expect(service.getState()).toMatchObject({
    phase: 'up-to-date', remoteVersion: version, targetVersion: null,
    availableVersion: null, message: null, errorCode: null, canRetry: false,
  });
  else if (version !== targetVersion) expect(service.getState()).toEqual(idle);
  else if (kind === 'incomplete') expect(service.getState()).toEqual(failed);
  else expect(service.getState()).toEqual({ ...failed, errorCode: 'bad-release', message: badReleaseMessage });
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: kind === 'success' ? now + 60_000 : now, latestVersion: null });
  expect(deps.send).toHaveBeenCalledExactlyOnceWith(service.getState());
  expect(deps.notify).not.toHaveBeenCalled();
  expect(deps.downloadFile).not.toHaveBeenCalled();
});

it.each(['no-asset', 'bad-release'])('跳过期间 %s 的附件补齐，恢复提醒时说明已更新，不联网也不弹卡', async (code) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path, currentVersion, true, targetVersion);
  await useRealReleaseParser();
  const json = releaseJson(targetVersion);
  if (code === 'no-asset') json.assets.pop();
  else json.assets[0]!.size = 0;
  deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'json', json })
    .mockResolvedValue({ kind: 'json', json: releaseJson(targetVersion) });
  service.start();
  expect(await atPhase('error')).toMatchObject({ errorCode: code, targetVersion });
  await service.checkSilently();
  expect(service.getState()).toMatchObject({ availableVersion: null, skippedVersion: targetVersion });
  expect(service.clearSkippedVersion()).toMatchObject({
    availableVersion: targetVersion, skippedVersion: null, message: expect.stringContaining(`${targetVersion} 现在已经齐全`),
  });
  expect(deps.fetchLatestRelease).toHaveBeenCalledTimes(2);
  expect(deps.downloadFile).not.toHaveBeenCalled();
  expect(deps.notify).not.toHaveBeenCalled();
});

it('从 0.7.2 的标记开始更新，下载 0.7.3 时断网，静默查到同版仍保留网络错误说明', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path, '0.7.1');
  await useRealReleaseParser();
  service.restoreKnownVersion('0.7.2');
  deps.fetchLatestRelease.mockResolvedValue({ kind: 'json', json: releaseJson('0.7.3') });
  deps.downloadFile.mockRejectedValueOnce(new TransportError('network', 'synthetic'));
  service.start();
  await atPhase('error');
  const failed = deps.send.mock.lastCall![0];
  expect(failed).toMatchObject({
    phase: 'error', targetVersion: '0.7.3', errorCode: 'network', message: expect.stringContaining('连不上 GitHub'),
  });
  await service.checkSilently();
  expect(service.getState()).toEqual(failed);
  expect(deps.send.mock.lastCall![0]).toEqual(failed);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith('0.7.3');
});

it.each(['cancelled', 'error'] as const)('%s后又查到另一个新版本：换成「发现新版本」，跳过的是看得见的那个（第 24 轮验收判卷第 3 条）', async (phase) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path);
  deps.downloadFile.mockRejectedValueOnce(new TransportError(phase === 'error' ? 'network' : 'aborted', 'synthetic'));
  service.start();
  expect(await atPhase(phase)).toMatchObject({ targetVersion, availableVersion: targetVersion });
  vi.mocked(parseLatestRelease).mockReturnValueOnce({ kind: 'release', release: { ...release, version: '0.10.0' } });
  await service.checkSilently();
  expect(service.getState()).toMatchObject({
    phase: 'available', targetVersion: '0.10.0', availableVersion: '0.10.0',
    message: null, errorCode: null, showDownloadPage: false, canRetry: false, cancelledAfterDownload: false,
  });
});

it.each(['cancelled', 'error'] as const)('手动更新%s后静默查到同版保留原说明和标记，跳过才清空出错字段', async (phase) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path, currentVersion, true, '0.3.2');
  deps.downloadFile.mockRejectedValueOnce(new TransportError(phase === 'error' ? 'network' : 'aborted', 'synthetic'));
  service.start();
  const state = await atPhase(phase);
  expect(state).toMatchObject({ targetVersion, availableVersion: targetVersion, skippedVersion: null, canRetry: true, showDownloadPage: true });
  if (phase === 'error') expect(state).toMatchObject({ errorCode: 'network', message: expect.stringContaining('连不上 GitHub') });
  expect(deps.saveSkippedVersion).toHaveBeenCalledWith(null);
  expect(deps.notify).not.toHaveBeenCalled();
  deps.fetchLatestRelease.mockRejectedValueOnce(new TransportError('network', 'synthetic'));
  deps.send.mockClear();
  await service.checkSilently();
  expect(service.getState()).toEqual(state);
  expect(deps.send).not.toHaveBeenCalled();
  expect(await service.checkSilently()).toMatchObject({ kind: 'success' });
  expect(service.getState()).toEqual(state);
  expect(service.skipVersion(targetVersion)).toMatchObject({
    phase: 'idle', message: null, errorCode: null, progress: null, targetVersion: null, availableVersion: null,
    skippedVersion: targetVersion, showDownloadPage: false, canRetry: false, cancelledAfterDownload: false,
  });
});

it.each(['手动开始', '关开关', '退出'])('%s会中止静默请求，迟到的结果不能重新显示标记或写记录', async (action) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-service-'));
  const { service, deps, atPhase } = await setup(dir.path);
  let finish!: () => void;
  deps.fetchLatestRelease.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ kind: 'json', json: {} });
  }));
  const checking = service.checkSilently();
  const signal = deps.fetchLatestRelease.mock.calls[0]![1]!;
  expect(service.getState().phase).toBe('idle');
  expect(deps.send).not.toHaveBeenCalled();
  expect((await service.checkSilently()).kind).toBe('skipped');
  if (action === '手动开始') {
    deps.fetchLatestRelease.mockResolvedValueOnce({ kind: 'not-found' });
    service.start();
    expect((await service.checkSilently()).kind).toBe('skipped');
    await atPhase('up-to-date');
  } else if (action === '关开关') service.setAutoCheckUpdates(false);
  else service.dispose();
  expect(signal.aborted).toBe(true);
  finish();
  expect((await checking).kind).toBe('skipped');
  expect(service.getState().availableVersion).toBeNull();
  expect(readCheckRecord(deps.dataDir)).toEqual({ lastCheckedAt: action === '手动开始' ? now : null, latestVersion: null });
  expect(deps.notify).not.toHaveBeenCalled();
});

it('检查记录缺失或损坏按全空处理，版本号与时间戳都校验', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-record-'));
  const empty = { lastCheckedAt: null, latestVersion: null };
  expect(readCheckRecord(dir.path)).toEqual(empty);
  const path = join(dir.path, 'update-check.json');
  for (const text of ['{', 'null', '{}', '{"lastCheckedAt":1,"latestVersion":"x"}',
    '{"lastCheckedAt":-1,"latestVersion":"1.2.3"}', '{"lastCheckedAt":"1","latestVersion":null}']) {
    await writeFile(path, text);
    expect(readCheckRecord(dir.path)).toEqual(empty);
  }
});
