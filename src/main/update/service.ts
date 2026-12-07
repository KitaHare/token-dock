import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAC_ARM64_ASSET, compareVersions, parseLatestRelease, parseSha256File, parseVersion, type AssetInfo } from '../../core/update/release';
import { ZipError } from '../../core/update/zip-extract';
import type { UpdateErrorCode, UpdatePhase, UpdateState } from '../../shared/contracts';
import { TransportError, type TransportErrorCode } from '../net/update-transport';
import type { ApplyConfig, PlatformUpdateDriver, PreflightFailure } from './driver';
import { rawFs, rawRmSync } from './raw-fs';

export interface UpdateServiceDeps {
  appVersion: string;
  isPackaged: boolean;
  appDir: string;
  dataDir: string;
  driver: PlatformUpdateDriver;
  fetchLatestRelease: typeof import('../net/update-transport').fetchLatestRelease;
  downloadFile: typeof import('../net/update-transport').downloadFile;
  sha256File(path: string, signal: AbortSignal): Promise<string>;
  send(state: UpdateState): void;
  quitForUpdate(): Promise<void>;
  log(line: string): void;
  now?: () => number;
}

type ApplyResult = { from: string; to: string } & (
  { ok: true; code: null } | { ok: false; code: 'swap-failed' | 'launch-failed' | 'rollback-failed' }
);
type Outcome = { phase: 'up-to-date'; remoteVersion: string | null } | {
  phase: 'error';
  errorCode: UpdateErrorCode;
  details?: PreflightFailure;
  resetAt?: number | null;
};
interface UpdateRun {
  controller: AbortController;
  workDir: string | null;
}

const STARTABLE = new Set<UpdatePhase>(['idle', 'up-to-date', 'cancelled', 'error']);
const CANCELLABLE = new Set<UpdatePhase>(['checking', 'downloading', 'verifying', 'extracting']);
const NO_RETRY = new Set<UpdateErrorCode>(['unsafe-dir', 'not-writable', 'redirect-blocked', 'dev-mode', 'rollback-failed']);
const TRANSPORT_ERRORS: Record<Exclude<TransportErrorCode, 'aborted'>, UpdateErrorCode> = {
  network: 'network',
  stalled: 'stalled',
  'rate-limited': 'rate-limited',
  'http-error': 'http-error',
  'too-large': 'http-error',
  'redirect-blocked': 'redirect-blocked',
  io: 'not-writable',
};
const MIB = 1024 * 1024;

function errorMessage(
  code: UpdateErrorCode, current: string, target: string | null,
  details: PreflightFailure | undefined, resetAt: number | null | undefined, now: number,
  assetName: string,
): string | null {
  switch (code) {
    case 'network':
      return '连不上 GitHub。检查网络或系统代理后点「重试」，或点「打开下载页面」手动更新。';
    case 'http-error':
      return 'GitHub 返回了错误，没查到更新。过一会儿点「重试」，或点「打开下载页面」手动更新。';
    case 'rate-limited': {
      const when = resetAt == null ? '过一会儿' : `约 ${Math.max(1, Math.ceil((resetAt - now) / 60_000))} 分钟后`;
      return `GitHub 暂时限制了查询次数，${when}可以再点「重试」；现在也可以点「打开下载页面」手动更新。`;
    }
    case 'bad-release':
      return 'GitHub 上的版本信息不完整，没法自动更新。过一会儿点「重试」，或点「打开下载页面」手动更新。';
    case 'no-asset': {
      const platform = assetName === MAC_ARM64_ASSET ? 'macOS' : 'Windows';
      return `GitHub 上有新版本 ${target}，但还没有 ${platform} 安装包（可能还在上传）。过一会儿点「重试」，或点「打开下载页面」手动更新。`;
    }
    case 'redirect-blocked':
      return '下载地址跳到了 GitHub 以外的网站，已停止下载。请点「打开下载页面」手动更新。';
    case 'stalled':
      return '下载中断了：60 秒没有收到数据。可以点「重试」重新下载，或点「打开下载页面」手动更新。';
    case 'checksum-mismatch':
      return '下载的文件不完整或损坏（和校验值对不上），已删掉。可以点「重试」，或点「打开下载页面」手动更新。';
    case 'extract-failed':
      return '解压新版本失败，临时文件已删掉。可以点「重试」，或点「打开下载页面」手动更新。';
    case 'bad-package':
      return '解出来的新版本缺文件（可能被杀毒软件删了），已删掉。可以点「重试」，或点「打开下载页面」手动更新。';
    case 'unsafe-dir': {
      const move = '先退出 TokenDock，把它单独放进一个文件夹再打开；或点「打开下载页面」手动更新。';
      if (details?.unsafeKind !== 'system') {
        return `自动更新会把 TokenDock 所在的整个文件夹换掉，但这个文件夹里还有别的文件。${move}`;
      }
      const place = details.placeName ?? '系统文件夹';
      const location = place.endsWith('盘根目录') ? ` ${place}` : `「${place}」文件夹里`;
      return `TokenDock 直接放在${location}，自动更新会把整个文件夹换掉。${move}`;
    }
    case 'not-writable':
      return 'TokenDock 所在的文件夹（或上一级）不能写入，没法自动更新。先退出 TokenDock，把它挪到自己有权限的文件夹再打开；或点「打开下载页面」手动更新。';
    case 'disk-full': {
      const disk = details?.drive ? `${details.drive} 盘` : '磁盘';
      const need = Math.round((details?.needBytes ?? 0) / MIB);
      const free = Math.round((details?.freeBytes ?? 0) / MIB);
      return `TokenDock 所在的 ${disk}空间不够：更新要 ${need} MB，现在只剩 ${free} MB。清出空间后点「重试」，或点「打开下载页面」手动更新。`;
    }
    case 'antivirus-blocked':
      return '更新脚本没能启动，可能被杀毒软件拦下了。在杀毒软件里放行后点「重试」，或点「打开下载页面」手动更新。';
    case 'swap-failed':
      return `程序文件被别的程序占用，没换成新版本，还在用 ${current}。关掉打开着这个文件夹的窗口后点「重试」，或点「打开下载页面」手动更新。`;
    case 'launch-failed':
      return `新版本 ${target} 没能启动，已换回 ${current}。可以过一会儿点「重试」，或点「打开下载页面」手动更新。`;
    case 'rollback-failed':
      return `新版本 ${target} 没能启动，也没能自动换回 ${current}。旧版本还在程序文件夹旁边的「.tokendock-update-backup-…」文件夹里，照说明把它改回原来的名字就能用；或点「打开下载页面」重新下载。`;
    case 'dev-mode':
      return `GitHub 上有新版本 ${target}。开发模式下不能自动更新，请点「打开下载页面」。`;
    case 'unsupported':
      return null;
  }
}

function parseResult(text: string): ApplyResult | null {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { from, to, ok, code, at } = value as Record<string, unknown>;
  if (typeof from !== 'string' || !parseVersion(from) || typeof to !== 'string' || !parseVersion(to) ||
      typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(at) ||
      !Number.isFinite(Date.parse(at))) return null;
  if (ok === true && code === null) return { from, to, ok, code };
  if (ok === false && (code === 'swap-failed' || code === 'launch-failed' || code === 'rollback-failed')) return { from, to, ok, code };
  return null;
}

function exceptionName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) ? name : 'Error';
}

export class UpdateService {
  private state: UpdateState;
  private run: UpdateRun | null = null;
  private readonly lifetime = new AbortController();
  private readonly resultFile: string;
  private readonly now: () => number;
  private readyWritten = false;

  constructor(private readonly deps: UpdateServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.resultFile = join(deps.dataDir, 'update-result.json');
    this.state = {
      supported: deps.driver.supported,
      currentVersion: deps.appVersion,
      phase: 'idle',
      targetVersion: null,
      remoteVersion: null,
      progress: null,
      errorCode: null,
      message: null,
      showDownloadPage: false,
      canRetry: false,
      cancelledAfterDownload: false,
      lastResult: null,
      openedForFailure: false,
    };
  }

  getState(): UpdateState {
    const { progress, lastResult } = this.state;
    return { ...this.state, progress: progress && { ...progress }, lastResult: lastResult && { ...lastResult } };
  }

  start(): UpdateState {
    if (!this.state.supported || this.lifetime.signal.aborted || this.run || !STARTABLE.has(this.state.phase)) {
      return this.getState();
    }
    const run = { controller: new AbortController(), workDir: null };
    this.run = run;
    this.transition('checking', { targetVersion: null, remoteVersion: null, openedForFailure: false });
    const checking = this.getState();
    void this.performUpdate(run);
    return checking;
  }

  cancel(): UpdateState {
    if (CANCELLABLE.has(this.state.phase)) this.run?.controller.abort();
    return this.getState();
  }

  async onStartup(env: NodeJS.ProcessEnv): Promise<boolean> {
    const result = await this.readResult();
    if (this.state.supported && env['TOKENDOCK_UPDATE_VERIFY_TOKEN'] === undefined) {
      void this.deps.driver.cleanupStale(this.deps.appDir, this.deps.dataDir)
        .catch((error: unknown) => this.logException('cleanup', error));
    }
    if (!result) return false;
    if (result.ok) {
      this.transition('idle', { lastResult: result });
      return false;
    }
    this.state.lastResult = result;
    this.state.openedForFailure = true;
    this.state.targetVersion = result.to;
    this.fail(result.code, undefined, undefined, result.from);
    return true;
  }

  async markReady(env: NodeJS.ProcessEnv): Promise<void> {
    const token = env['TOKENDOCK_UPDATE_VERIFY_TOKEN'];
    if (this.readyWritten || !token || !/^[0-9a-f]{24}$/.test(token)) return;
    this.readyWritten = true;
    const readyFile = join(this.deps.dataDir, `update-ready-${token}.ok`);
    const temporary = `${readyFile}.tmp`;
    try {
      await rawFs.writeFile(temporary, JSON.stringify({ token, version: this.deps.appVersion, pid: process.pid }), 'utf8');
      await rawFs.rename(temporary, readyFile);
    } catch (error) {
      await rawFs.unlink(temporary).catch(() => {});
      this.logException('ready', error);
      return;
    }
    // 脚本收到就绪标记后还要等稳定期，此时启动时的结果读取已经结束。
    void this.readResultAfterReady();
  }

  acknowledgeOpenedForFailure(): void {
    this.state.openedForFailure = false;
    this.state.lastResult = null;
  }

  dispose(): void {
    this.lifetime.abort();
    this.cancel();
    const run = this.run;
    if (!run?.workDir || this.state.phase === 'applying') return;
    try {
      rawRmSync(run.workDir, { recursive: true, force: true });
      run.workDir = null;
    } catch (error) {
      this.logException('cleanup', error);
    }
  }

  private async performUpdate(run: UpdateRun): Promise<void> {
    let outcome: Outcome | undefined;
    try {
      outcome = await this.prepareAndLaunch(run);
    } catch (error) {
      const cancelled = run.controller.signal.aborted ||
        ((error instanceof TransportError || error instanceof ZipError) && error.code === 'aborted');
      if (cancelled) run.controller.abort();
      else if (error instanceof TransportError && error.code !== 'aborted') {
        outcome = { phase: 'error', errorCode: TRANSPORT_ERRORS[error.code], resetAt: error.resetAt };
      } else {
        this.logException(this.state.phase, error);
        outcome = { phase: 'error', errorCode: 'http-error' };
      }
    }

    if (run.workDir) {
      await rawFs.rm(run.workDir, { recursive: true, force: true })
        .catch((error: unknown) => this.logException('cleanup', error));
    }
    this.run = null;

    if (run.controller.signal.aborted) {
      this.transition('cancelled', {
        canRetry: true,
        showDownloadPage: true,
        cancelledAfterDownload: this.state.phase !== 'checking',
      });
    } else if (outcome?.phase === 'error') {
      this.fail(outcome.errorCode, outcome.details, outcome.resetAt);
    } else if (outcome?.phase === 'up-to-date') {
      this.transition('up-to-date', { remoteVersion: outcome.remoteVersion });
    }
  }

  private async prepareAndLaunch(run: UpdateRun): Promise<Outcome | undefined> {
    const { appDir, appVersion, dataDir, isPackaged, driver } = this.deps;
    const { signal } = run.controller;
    signal.throwIfAborted();
    const response = await this.deps.fetchLatestRelease(appVersion, signal);
    signal.throwIfAborted();
    if (response.kind === 'not-found') return { phase: 'up-to-date', remoteVersion: null };
    const parsed = parseLatestRelease(response.json, driver.assetName);
    if (parsed.kind === 'none') return { phase: 'up-to-date', remoteVersion: null };

    const version = parsed.kind === 'release' ? parsed.release.version : parsed.version;
    const current = parseVersion(appVersion);
    const remote = version === null ? null : parseVersion(version);
    if (current && remote && compareVersions(remote, current) <= 0) {
      return { phase: 'up-to-date', remoteVersion: version };
    }
    if (parsed.kind === 'error') {
      this.state.targetVersion = parsed.version;
      return { phase: 'error', errorCode: parsed.code };
    }
    if (!current || !remote) return { phase: 'error', errorCode: 'bad-release' };

    const { release } = parsed;
    this.state.targetVersion = release.version;

    const needBytes = Math.max(4 * release.zip.size, 650 * MIB);
    const preflight = { appDir, dataDir, needBytes, isPackaged };
    const failure = await driver.preflight(preflight);
    signal.throwIfAborted();
    if (failure) return { phase: 'error', errorCode: failure.code, details: failure };

    const suffix = randomBytes(6).toString('hex');
    const parent = dirname(appDir);
    const workDir = join(parent, `.tokendock-update-work-${suffix}`);
    await rawFs.mkdir(workDir);
    run.workDir = workDir;
    signal.throwIfAborted();
    const checksumFile = join(workDir, 'package.zip.sha256');
    await this.download(release.sha256, release.tag, checksumFile, signal);
    signal.throwIfAborted();
    const checksumText = await rawFs.readFile(checksumFile, { encoding: 'utf8', signal });
    signal.throwIfAborted();
    const checksum = parseSha256File(checksumText, release.zip.name);
    if (checksum === null) return { phase: 'error', errorCode: 'bad-release' };

    const zip = join(workDir, 'package.zip');
    const totalBytes = release.zip.size;
    this.transition('downloading', { progress: { receivedBytes: 0, totalBytes } });
    const reportDownload = this.progressReporter(run, 'downloading');
    signal.throwIfAborted();
    await this.download(release.zip, release.tag, zip, signal, (received) => reportDownload(received, totalBytes));
    signal.throwIfAborted();

    this.transition('verifying', { progress: { receivedBytes: totalBytes, totalBytes } });
    signal.throwIfAborted();
    const digest = await this.deps.sha256File(zip, signal);
    signal.throwIfAborted();
    if (digest !== checksum) return { phase: 'error', errorCode: 'checksum-mismatch' };

    const stagingDir = join(workDir, 'staging');
    this.transition('extracting');
    signal.throwIfAborted();
    const extraction = await driver.extractAndVerify(zip, stagingDir, release.version, signal, this.progressReporter(run, 'extracting'));
    signal.throwIfAborted();
    if (extraction) return { phase: 'error', errorCode: extraction };

    // 复查下载解压期间的目录变化，接受从这里到替换脚本改名之间仍有几秒窗口。
    // 换文件夹是同盘改名，不再要空间；下载和解压的文件还占着盘，再按 needBytes 算会误报 disk-full
    const finalFailure = await driver.preflight({ ...preflight, needBytes: 0 });
    signal.throwIfAborted();
    if (finalFailure) return { phase: 'error', errorCode: finalFailure.code, details: finalFailure };

    this.transition('applying');
    const readyToken = randomBytes(12).toString('hex');
    const cfg: ApplyConfig = {
      parentPid: process.pid,
      appDir,
      stagingDir,
      workDir,
      backupDir: join(parent, `.tokendock-update-backup-${suffix}`),
      exeName: basename(process.execPath),
      readyToken,
      acceptedFile: join(workDir, 'apply-accepted'),
      readyFile: join(dataDir, `update-ready-${readyToken}.ok`),
      resultFile: this.resultFile,
      fromVersion: appVersion,
      toVersion: release.version,
      waitExitTimeoutMs: 15_000,
      swapRetryTimeoutMs: 10_000,
      launchReadyTimeoutMs: 60_000,
      stableGraceMs: 3_000,
    };
    try {
      await driver.launchApplyHelper(cfg);
    } catch {
      return { phase: 'error', errorCode: 'antivirus-blocked' };
    }
    run.workDir = null; // 替换脚本接手暂存目录。
    await this.deps.quitForUpdate().catch((error: unknown) => this.logException('applying', error));
  }

  private download(
    asset: AssetInfo, tag: string, dest: string, signal: AbortSignal,
    onProgress?: (receivedBytes: number, totalBytes: number) => void,
  ): Promise<void> {
    return this.deps.downloadFile({
      url: asset.url, name: asset.name, expectedBytes: asset.size, tag, dest, appVersion: this.deps.appVersion, signal, onProgress,
    });
  }

  private progressReporter(run: UpdateRun, phase: 'downloading' | 'extracting') {
    let lastAt = this.now();
    let lastPercent = 0;
    return (receivedBytes: number, totalBytes: number): void => {
      if (this.run !== run || run.controller.signal.aborted || this.state.phase !== phase) return;
      this.state.progress = { receivedBytes, totalBytes };
      const now = this.now();
      const percent = totalBytes > 0 ? Math.floor(100 * receivedBytes / totalBytes) : 0;
      if (now - lastAt < 150 && Math.abs(percent - lastPercent) < 1) return;
      lastAt = now;
      lastPercent = percent;
      this.publish();
    };
  }

  private fail(code: UpdateErrorCode, details?: PreflightFailure, resetAt?: number | null, current = this.state.currentVersion): void {
    this.transition('error', {
      errorCode: code,
      message: errorMessage(code, current, this.state.targetVersion, details, resetAt, this.now(), this.deps.driver.assetName),
      canRetry: !NO_RETRY.has(code),
      showDownloadPage: true,
    });
  }

  private transition(phase: UpdatePhase, changes: Partial<UpdateState> = {}): void {
    this.state = {
      ...this.state, phase, progress: null, message: null, errorCode: null,
      canRetry: false, showDownloadPage: false, cancelledAfterDownload: false, ...changes,
    };
    const { currentVersion, remoteVersion, targetVersion, progress, errorCode, lastResult } = this.state;
    const loggedVersion = (v: string | null) => v && /^v?\d+\.\d+\.\d+$/.test(v) ? v : '-';
    const fields = [phase, `current=${loggedVersion(currentVersion)}`];
    if (targetVersion) fields.push(`target=${loggedVersion(targetVersion)}`);
    if (remoteVersion) fields.push(`remote=${loggedVersion(remoteVersion)}`);
    if (progress) fields.push(`bytes=${progress.receivedBytes}/${progress.totalBytes}`);
    if (errorCode) fields.push(`error=${errorCode}`);
    if (phase === 'idle' && lastResult?.ok) fields.push(`from=${loggedVersion(lastResult.from)}`, `to=${loggedVersion(lastResult.to)}`);
    this.deps.log(`检查更新 ${fields.join(' ')}`);
    this.publish();
  }

  private publish(): void {
    if (!this.lifetime.signal.aborted) this.deps.send(this.getState());
  }

  private logException(where: string, error: unknown): void {
    this.deps.log(`检查更新 ${where} ${exceptionName(error)}`);
  }

  private async readResult(): Promise<ApplyResult | null> {
    try {
      const text = await rawFs.readFile(this.resultFile, 'utf8');
      await rawFs.unlink(this.resultFile).catch((error: unknown) => this.logException('result', error));
      return parseResult(text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        this.logException('result', error);
      }
      return null;
    }
  }

  private async readResultAfterReady(): Promise<void> {
    const { signal } = this.lifetime;
    try {
      // 给脚本留出稳定期和清理备份的时间，应用退出时停止等待读取。
      for (let elapsed = 0; elapsed < 120_000; elapsed += 250) {
        await delay(250, undefined, { signal, ref: false });
        const result = await this.readResult();
        if (!result) continue;
        if (result.ok && result.to === this.deps.appVersion && !signal.aborted) {
          if (this.state.phase === 'idle') this.transition('idle', { lastResult: result });
          else {
            this.state.lastResult = result;
            this.publish();
          }
        }
        return;
      }
    } catch (error) {
      if (!signal.aborted) this.logException('result', error);
    }
  }
}
