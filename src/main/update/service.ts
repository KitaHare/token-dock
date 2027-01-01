import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAC_ARM64_ASSET, compareVersions, parseLatestRelease, parseSha256File, parseVersion, type AssetInfo, type ParsedRelease } from '../../core/update/release';
import { ZipError } from '../../core/update/zip-extract';
import type { Settings, UpdateErrorCode, UpdatePhase, UpdateState } from '../../shared/contracts';
import { TransportError, type TransportErrorCode } from '../net/update-transport';
import { readCheckRecord, writeCheckRecord, type CheckRecord } from './check-record';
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
  settings: Pick<Settings, 'autoCheckUpdates' | 'skippedUpdateVersion'>;
  saveSkippedVersion(version: string | null): void;
  notify(version: string): void;
  onManualUpdate(running: boolean, checkedAt?: number): void;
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
  checkedAt?: number;
}

type Latest = Exclude<ParsedRelease, { kind: 'none' }> | { kind: 'current'; version: string | null };
export type SilentResult =
  | { kind: 'success'; checkedAt: number }
  | { kind: 'incomplete' }
  | { kind: 'failure'; resetAt?: number | null }
  | { kind: 'skipped' };

const STARTABLE = new Set<UpdatePhase>(['idle', 'available', 'up-to-date', 'cancelled', 'error']);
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

function loggedVersion(v: string | null): string {
  return v && /^v?\d+\.\d+\.\d+$/.test(v) ? v : '-';
}

function exceptionName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) ? name : 'Error';
}

export class UpdateService {
  private state: UpdateState;
  private run: UpdateRun | null = null;
  private silent: AbortController | null = null;
  private knownVersion: string | null = null;
  // 只跟踪 targetVersion 的 Release 信息错误和补齐说明。静默检查无法验证 .sha256 的内容。
  private releaseNotice: 'incomplete' | 'complete' | null = null;
  private autoCheckUpdates: boolean;
  private readonly lifetime = new AbortController();
  private readonly resultFile: string;
  private readonly now: () => number;
  private readyWritten = false;

  constructor(private readonly deps: UpdateServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.autoCheckUpdates = deps.settings.autoCheckUpdates;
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
      availableVersion: null,
      skippedVersion: deps.settings.skippedUpdateVersion,
    };
  }

  getState(): UpdateState {
    const { progress, lastResult } = this.state;
    return { ...this.state, progress: progress && { ...progress }, lastResult: lastResult && { ...lastResult } };
  }

  setAutoCheckUpdates(enabled: boolean): void {
    this.autoCheckUpdates = enabled;
    if (!enabled) this.abortSilent();
    this.publishAvailability();
  }

  restoreKnownVersion(version: string | null): void {
    if (this.setKnownVersion(version)) this.publish();
  }

  // 先更新版本和跳过记录，返回是否需要广播。静默检查还要在同一次广播前确定布局。
  private setKnownVersion(version: string | null): boolean {
    const current = parseVersion(this.deps.appVersion);
    const remote = version && parseVersion(version);
    this.knownVersion = current && remote && compareVersions(remote, current) > 0 ? remote.join('.') : null;
    const skipped = this.state.skippedVersion && parseVersion(this.state.skippedVersion);
    if (this.knownVersion && remote && skipped && compareVersions(remote, skipped) > 0) {
      this.setSkipped(null);
      return true;
    }
    return this.state.availableVersion !== this.availableVersion();
  }

  skipVersion(version: string): UpdateState {
    if (!version || version !== this.state.availableVersion) return this.getState();
    this.setSkipped(version);
    this.transition('idle', { targetVersion: null, remoteVersion: null, openedForFailure: false, lastResult: null });
    return this.getState();
  }

  clearSkippedVersion(): UpdateState {
    if (this.state.skippedVersion !== null) {
      this.setSkipped(null);
      this.publish();
    }
    return this.getState();
  }

  private setSkipped(version: string | null): void {
    this.state.skippedVersion = version;
    this.deps.saveSkippedVersion(version);
  }

  private abortSilent(): void {
    this.silent?.abort();
    this.silent = null;
  }

  async checkSilently(): Promise<SilentResult> {
    if (!this.autoCheckUpdates || !this.state.supported || this.lifetime.signal.aborted ||
        this.silent || this.run || !STARTABLE.has(this.state.phase)) return { kind: 'skipped' };
    const controller = new AbortController();
    this.silent = controller;
    try {
      const result = await this.fetchAndParseLatest(controller.signal);
      controller.signal.throwIfAborted();
      if (result.kind === 'error') {
        this.deps.log(`检查更新 silent error=${result.code}`);
        const missingAsset = result.code === 'no-asset';
        // 版本不明时保留补齐说明。只有手动检查过的目标版本才能显示附件错误。
        if (this.releaseNotice === 'complete' && result.version !== null) {
          this.clearIncompleteRelease();
          if (result.version === this.state.targetVersion) {
            this.releaseNotice = 'incomplete';
            this.fail(result.code);
          } else {
            this.transition('idle', { targetVersion: null, remoteVersion: null });
          }
        } else if (missingAsset && this.clearIncompleteRelease()) {
          this.publish();
        }
        return { kind: missingAsset ? 'incomplete' : 'failure' };
      }
      const { checkedAt, changed } = this.recordCheck(result);
      const { phase, targetVersion } = this.state;
      const available = this.availableVersion();
      // 只有本次静默检查确认了新版本，才能替换无目标或其他版本的取消、出错说明。
      if (available && (phase === 'cancelled' || phase === 'error') && targetVersion !== available) {
        this.transition('available', { targetVersion: available, remoteVersion: null });
      } else if (this.releaseNotice === 'incomplete' && result.kind === 'release' && targetVersion === result.release.version) {
        // 跳过只影响标记和弹卡，不影响本次实际确认的附件信息。
        this.releaseNotice = 'complete';
        this.state.message = `GitHub 上的 ${targetVersion} 现在已经齐全，点「重试」即可更新，或点「打开下载页面」手动更新。`;
        this.state.canRetry = true;
        this.publish();
      } else if (this.releaseNotice === 'complete' && targetVersion !== this.knownVersion) {
        // 已撤回，或退回到另一个被跳过的版本。
        this.transition(result.kind === 'current' ? 'up-to-date' : 'idle', {
          targetVersion: null, remoteVersion: result.kind === 'current' ? result.version : null,
        });
      } else if (changed) {
        this.publish();
      }
      this.deps.log(`检查更新 silent ${result.kind} version=${loggedVersion(this.knownVersion)}`);
      // 只有这里发出弹卡请求。恢复记录、恢复提醒、重新打开开关只同步标记。
      if (this.state.availableVersion) this.deps.notify(this.state.availableVersion);
      return { kind: 'success', checkedAt };
    } catch (error) {
      if (controller.signal.aborted) return { kind: 'skipped' };
      if (error instanceof TransportError) {
        this.deps.log(`检查更新 silent error=${error.code}`);
        if (error.code === 'rate-limited') return { kind: 'failure', resetAt: error.resetAt };
      } else this.logException('silent', error);
      return { kind: 'failure' };
    } finally {
      if (this.silent === controller) this.silent = null;
    }
  }

  start(): UpdateState {
    if (!this.state.supported || this.lifetime.signal.aborted || this.run || !STARTABLE.has(this.state.phase)) {
      return this.getState();
    }
    this.abortSilent();
    this.deps.onManualUpdate(true);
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
    const current = parseVersion(this.deps.appVersion);
    const skipped = this.state.skippedVersion && parseVersion(this.state.skippedVersion);
    if (current && skipped && compareVersions(current, skipped) >= 0) this.setSkipped(null);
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
    this.abortSilent();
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
    if (outcome || run.controller.signal.aborted) this.deps.onManualUpdate(false, run.checkedAt);
  }

  private async fetchAndParseLatest(signal: AbortSignal): Promise<Latest> {
    const { appVersion, driver } = this.deps;
    signal.throwIfAborted();
    const response = await this.deps.fetchLatestRelease(appVersion, signal);
    signal.throwIfAborted();
    if (response.kind === 'not-found') return { kind: 'current', version: null };
    const parsed = parseLatestRelease(response.json, driver.assetName);
    if (parsed.kind === 'none') return { kind: 'current', version: null };

    const version = parsed.kind === 'release' ? parsed.release.version : parsed.version;
    const current = parseVersion(appVersion);
    const remote = version === null ? null : parseVersion(version);
    if (current && remote && compareVersions(remote, current) <= 0) {
      return { kind: 'current', version };
    }
    if (parsed.kind === 'error') return parsed;
    if (!current || !remote) return { kind: 'error', code: 'bad-release', version: null };
    return parsed;
  }

  private saveRecord(record: CheckRecord): void {
    try {
      writeCheckRecord(this.deps.dataDir, record);
    } catch (error) {
      this.logException('record', error);
    }
  }

  private recordCheck(result: Exclude<Latest, { kind: 'error' }>) {
    const checkedAt = this.now();
    const latestVersion = result.kind === 'release' ? result.release.version : null;
    this.saveRecord({ lastCheckedAt: checkedAt, latestVersion });
    return { checkedAt, changed: this.setKnownVersion(latestVersion) };
  }

  private clearIncompleteRelease(): boolean {
    // 附件可能仍在上传。撤下重启时会恢复的标记，保留上次成功时间和补查安排。
    const { lastCheckedAt, latestVersion } = readCheckRecord(this.deps.dataDir);
    if (latestVersion !== null) this.saveRecord({ lastCheckedAt, latestVersion: null });
    return this.setKnownVersion(null);
  }

  private async prepareAndLaunch(run: UpdateRun): Promise<Outcome | undefined> {
    const { appDir, appVersion, dataDir, isPackaged, driver } = this.deps;
    const { signal } = run.controller;
    const parsed = await this.fetchAndParseLatest(signal);
    signal.throwIfAborted();
    if (parsed.kind === 'error') {
      if (parsed.code === 'no-asset') this.clearIncompleteRelease();
      this.releaseNotice = 'incomplete';
      this.state.targetVersion = parsed.version;
      return { phase: 'error', errorCode: parsed.code };
    }
    const { checkedAt, changed } = this.recordCheck(parsed);
    run.checkedAt = checkedAt;
    if (changed) this.publish();
    if (parsed.kind === 'current') return { phase: 'up-to-date', remoteVersion: parsed.version };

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
    if (phase !== 'error') this.releaseNotice = null;
    this.state = {
      ...this.state, phase, progress: null, message: null, errorCode: null,
      canRetry: false, showDownloadPage: false, cancelledAfterDownload: false, ...changes,
    };
    const { currentVersion, remoteVersion, targetVersion, progress, errorCode, lastResult } = this.state;
    const fields = [phase, `current=${loggedVersion(currentVersion)}`];
    if (targetVersion) fields.push(`target=${loggedVersion(targetVersion)}`);
    if (remoteVersion) fields.push(`remote=${loggedVersion(remoteVersion)}`);
    if (progress) fields.push(`bytes=${progress.receivedBytes}/${progress.totalBytes}`);
    if (errorCode) fields.push(`error=${errorCode}`);
    if (phase === 'idle' && lastResult?.ok) fields.push(`from=${loggedVersion(lastResult.from)}`, `to=${loggedVersion(lastResult.to)}`);
    this.deps.log(`检查更新 ${fields.join(' ')}`);
    this.publish();
  }

  private availableVersion(): string | null {
    const known = parseVersion(this.knownVersion ?? ''), skipped = parseVersion(this.state.skippedVersion ?? '');
    return this.state.supported && this.autoCheckUpdates && STARTABLE.has(this.state.phase) &&
      known && (!skipped || compareVersions(known, skipped) > 0) ? this.knownVersion : null;
  }

  private publishAvailability(): void {
    if (this.state.availableVersion !== this.availableVersion()) this.publish();
  }

  private publish(): void {
    const version = this.availableVersion();
    this.state.availableVersion = version;
    const { phase } = this.state;
    if (version && (phase === 'idle' || phase === 'up-to-date' || phase === 'available')) {
      this.state.phase = 'available';
      this.state.targetVersion = version;
      this.state.remoteVersion = null;
    } else if (!version && phase === 'available') {
      this.state.phase = 'idle';
      this.state.targetVersion = null;
    }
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
