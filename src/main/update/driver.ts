// 检查更新里按平台分的部分：预检、解压并核对、启动替换脚本、清理残留。两端共用的流程在 service.ts。
// 第 13 轮 13-self-update，plan/13-self-update/PLAN.md 2.3。接口由主控定死（第 0 步）；Windows 实现在 main/win32/updater.ts，
// macOS 这一轮只占位（main/darwin/updater.ts，supported: false），由 KitaHare 另开 PR 实现（R-038、Q-002）。
import type { UpdateErrorCode } from '../../shared/contracts';

export interface PreflightContext {
  /** 程序文件夹（Windows：dirname(process.execPath)）。 */
  appDir: string;
  /** 数据目录的绝对路径。 */
  dataDir: string;
  /** 需要的剩余空间：max(4 × zip 大小, 650 MiB)。 */
  needBytes: number;
  isPackaged: boolean;
}

/** 预检没过时的原因；unsafe-dir 还分「混有别的文件」和「放在桌面、下载这类文件夹」，界面按它选说法。 */
export interface PreflightFailure {
  code: Extract<UpdateErrorCode, 'dev-mode' | 'not-writable' | 'unsafe-dir' | 'disk-full'>;
  /** unsafe-dir：mixed = 文件夹里有不认识的东西；system = 盘根、用户目录、桌面、下载、文档、Program Files、Windows、Temp 这类。 */
  unsafeKind?: 'mixed' | 'system';
  /** unsafe-dir 且 system：那个文件夹的中文叫法，例如「下载」「桌面」「D 盘根目录」。 */
  placeName?: string;
  /** disk-full：盘符（例如 'D'）、需要和剩余的字节数。 */
  drive?: string;
  needBytes?: number;
  freeBytes?: number;
}

/** 交给替换脚本的参数（写成 UTF-8 的 config.json，PLAN.md 2.3）。 */
export interface ApplyConfig {
  parentPid: number;
  appDir: string;
  stagingDir: string;
  workDir: string;
  backupDir: string;
  exeName: string;
  /** 主进程用 crypto.randomBytes(12) 生成的 24 位十六进制（不用 UUID：check-privacy --runtime 会拦）。 */
  readyToken: string;
  /** `<工作目录>/apply-accepted`，由替换脚本确认接手时写入令牌。 */
  acceptedFile: string;
  /** `<数据目录>/update-ready-<readyToken>.ok` */
  readyFile: string;
  /** `<数据目录>/update-result.json` */
  resultFile: string;
  fromVersion: string;
  toVersion: string;
  waitExitTimeoutMs: number;
  swapRetryTimeoutMs: number;
  launchReadyTimeoutMs: number;
  stableGraceMs: number;
}

export interface PlatformUpdateDriver {
  readonly supported: boolean;
  /** 本平台的整合包名（core/update/release.ts 的 WINDOWS_ASSET 等）。 */
  readonly assetName: string;
  /** 预检；通过返回 null。 */
  preflight(ctx: PreflightContext): Promise<PreflightFailure | null>;
  /** 解压到 stagingDir（同盘、空目录）并核对；通过返回 null。onProgress 给界面显示解压进度。 */
  extractAndVerify(
    zip: string,
    stagingDir: string,
    targetVersion: string,
    signal: AbortSignal,
    onProgress?: (doneBytes: number, totalBytes: number) => void,
  ): Promise<Extract<UpdateErrorCode, 'extract-failed' | 'bad-package'> | null>;
  /** 写好脚本和参数，等替换脚本确认接手后返回；失败抛错（service 报 antivirus-blocked，程序不退出）。 */
  launchApplyHelper(cfg: ApplyConfig): Promise<void>;
  /** 启动时清理残留的工作目录、备份（超过 10 分钟）和临时脚本目录（超过 1 小时）；带 TOKENDOCK_UPDATE_VERIFY_TOKEN 启动时不调用。 */
  cleanupStale(appDir: string, dataDir: string): Promise<void>;
}
