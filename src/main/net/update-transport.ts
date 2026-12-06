// 检查更新的联网传输层（只在用户点「检查更新」后调用，C-014）。联网代码只能放在 src/main/net/（scripts/check-network.mjs）。
// 第 13 轮 13-self-update，plan/13-self-update/PLAN.md 2.2。接口由主控定死（第 0 步），实现见派活单 dispatch/13-1-fetch.md。

export type TransportErrorCode =
  /** 连不上、DNS、TLS、连接被重置 */
  | 'network'
  /** 60 秒没有收到新字节 */
  | 'stalled'
  /** 403/429 且是限流（x-ratelimit-remaining 为 0 或 429） */
  | 'rate-limited'
  /** 其他非 2xx（404 不算错误，见 fetchLatestRelease） */
  | 'http-error'
  /** 跳转目标不在白名单、跳转超过 3 次、地址不合格 */
  | 'redirect-blocked'
  /** 响应体超过上限（JSON 512 KiB、.sha256 1 KiB、zip 超过 expectedBytes） */
  | 'too-large'
  /** 被 AbortSignal 取消 */
  | 'aborted'
  /** 写盘失败 */
  | 'io';

export class TransportError extends Error {
  constructor(
    readonly code: TransportErrorCode,
    message: string,
    /** 限流时 GitHub 给的重置时间（毫秒时间戳，来自 x-ratelimit-reset）；没有为 null。 */
    readonly resetAt: number | null = null,
  ) {
    super(message);
    this.name = 'TransportError';
  }
}

export type LatestReleaseResponse =
  | { kind: 'json'; json: unknown }
  /** 404：还没有正式版，按「已是最新」处理 */
  | { kind: 'not-found' };

/**
 * GET `LATEST_RELEASE_API`（core/update/release.ts）。net.fetch（系统代理），不跟随跳转，15 秒超时，上限 512 KiB，
 * 带 `User-Agent: TokenDock/<版本>`、`Accept: application/vnd.github+json`，`credentials: 'omit'`。出错抛 TransportError。
 */
export async function fetchLatestRelease(appVersion: string, signal?: AbortSignal): Promise<LatestReleaseResponse> {
  void appVersion; void signal;
  throw new Error('未实现：dispatch/13-1-fetch.md');
}

export interface DownloadOptions {
  /** 附件地址，必须通过 isAllowedAssetUrl。 */
  url: string;
  tag: string;
  name: string;
  /** 写到哪个文件（先写 `<dest>.part`，完整下完再改名成 dest）。 */
  dest: string;
  /** 期望的字节数（Release JSON 里的 size）；超过立刻停（too-large），下完不等于也算错（http-error）。 */
  expectedBytes: number;
  appVersion: string;
  signal?: AbortSignal;
  /** 收到数据就回调（调用方自己节流）。 */
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

/**
 * 下载附件：`redirect: 'manual'`，最多跟 3 次跳转，每一跳都过 isAllowedRedirect；`credentials: 'omit'`；边下边写盘；
 * 60 秒没有新字节算 stalled；出错时删掉 .part 再抛 TransportError（报错文字不带跳转地址的查询参数）。
 * SHA-256 不在这里算（下载完由调用方从磁盘重读）。
 */
export async function downloadFile(options: DownloadOptions): Promise<void> {
  void options;
  throw new Error('未实现：dispatch/13-1-fetch.md');
}
