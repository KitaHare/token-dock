// 检查更新的联网传输层（只在用户点「检查更新」后调用，C-014）。联网代码只能放在 src/main/net/（scripts/check-network.mjs）。
// 第 13 轮 13-self-update，plan/13-self-update/PLAN.md 2.2。接口由主控定死（第 0 步），实现见派活单 dispatch/13-1-fetch.md。
import { createWriteStream, type WriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import http from 'node:http';
import type { Readable } from 'node:stream';
import { net, session } from 'electron';
import { isAllowedAssetUrl, isAllowedRedirect, LATEST_RELEASE_API } from '../../core/update/release';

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

const MAX_RELEASE_BYTES = 512 * 1024;
const RELEASE_TIMEOUT_MS = 15_000;
const DOWNLOAD_STALL_MS = 60_000;
const MAX_REDIRECTS = 3;

type UpdateResponse = Pick<Readable, 'on' | 'pause' | 'resume'> & {
  statusCode?: number;
  headers: http.IncomingHttpHeaders;
};

interface RequestOptions {
  mode: 'latest' | 'download';
  url: string;
  appVersion: string;
  maxBytes: number;
  signal?: AbortSignal;
}

type OpenBody = (response: UpdateResponse, fail: (error: TransportError) => void) => (chunk: Buffer, received: number) => void;

function aborted(): TransportError {
  return new TransportError('aborted', '已取消更新请求');
}

function httpError(status: number): TransportError {
  return new TransportError('http-error', `更新请求返回 HTTP ${status}`);
}

function writeError(): TransportError {
  return new TransportError('io', '无法写入更新文件');
}

function headerValue(response: UpdateResponse, name: string): string | undefined {
  const value = response.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function rateLimitError(response: UpdateResponse): TransportError {
  const reset = headerValue(response, 'x-ratelimit-reset')?.trim() ?? '';
  const millis = /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
  return new TransportError('rate-limited', 'GitHub 更新请求达到频率限制', Number.isSafeInteger(millis) ? millis : null);
}

/** 返回收到的字节数。查版本遇到 404 返回 null。 */
function requestBody(options: RequestOptions, openBody: OpenBody): Promise<number | null> {
  const { mode, url, appVersion, maxBytes, signal } = options;
  const latest = mode === 'latest';
  const headers: Record<string, string> = { 'User-Agent': `TokenDock/${appVersion}` };
  if (latest) headers.Accept = 'application/vnd.github+json';

  return new Promise((resolve, reject) => {
    let abortRequest: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    let redirects = 0;
    let received = 0;

    function finish(result: number | null | TransportError, stopRequest = false): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (result instanceof TransportError) reject(result);
      else resolve(result);
      if (stopRequest) abortRequest?.();
    }

    const fail = (error: TransportError) => finish(error, true);
    const onAbort = () => fail(aborted());
    const onNetworkError = () => fail(new TransportError('network', '更新网络请求失败'));

    function resetTimer(): void {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fail(latest ? new TransportError('network', '检查更新请求超时')
          : new TransportError('stalled', '下载更新时长时间未收到数据'));
      }, latest ? RELEASE_TIMEOUT_MS : DOWNLOAD_STALL_MS);
    }

    function canFollow(status: number, target: string, allow: (url: string) => boolean): boolean {
      if (settled) return false;
      if (latest) {
        fail(httpError(status));
        return false;
      }
      if (redirects >= MAX_REDIRECTS || !allow(target)) {
        fail(new TransportError('redirect-blocked', '更新下载跳转被拦截'));
        return false;
      }
      redirects += 1;
      return true;
    }

    function onResponse(response: UpdateResponse): void {
      // 即使已经取消，继续接住底层请求随后发出的错误事件。
      response.on('error', onNetworkError);
      response.on('aborted', onNetworkError);
      response.on('close', onNetworkError);
      if (settled) return;

      const status = response.statusCode ?? 0;
      if (latest && status === 404) {
        finish(null, true);
        return;
      }
      if (latest && (status === 429 || (status === 403 && headerValue(response, 'x-ratelimit-remaining')?.trim() === '0'))) {
        fail(rateLimitError(response));
        return;
      }
      if (status !== 200) {
        fail(httpError(status));
        return;
      }

      try {
        const consume = openBody(response, fail);
        response.on('end', () => finish(received));
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          if (!latest) resetTimer();
          received += chunk.length;
          if (received > maxBytes) {
            fail(new TransportError('too-large', '更新响应超过大小上限'));
            return;
          }
          try {
            consume(chunk, received);
          } catch {
            fail(writeError());
          }
        });
      } catch {
        fail(writeError());
      }
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    resetTimer();

    try {
      if (__ENABLE_UPDATE_TEST_SERVER__) {
        const loopbackBase = /^http:\/\/127\.0\.0\.1:\d{2,5}$/;
        const testUrl = process.env['TOKENDOCK_UPDATE_TEST_URL'] ?? '';
        const testAssetUrl = process.env['TOKENDOCK_UPDATE_TEST_ASSET_URL'] ?? '';
        if (loopbackBase.test(testUrl)) {
          const initialUrl = latest ? `${testUrl}${new URL(LATEST_RELEASE_API).pathname}`
            : url.replace('https://github.com/', `${testUrl}/`);
          const allow = (target: string) => loopbackBase.test(testAssetUrl) && target.startsWith(`${testAssetUrl}/`);
          let active: http.ClientRequest | undefined;
          abortRequest = () => active?.destroy();

          function send(target: string): void {
            const request = http.request(new URL(target), { method: 'GET', headers, agent: false });
            active = request;
            request.on('error', () => {
              if (request === active) onNetworkError();
            });
            request.on('response', (response) => {
              const status = response.statusCode ?? 0;
              const location = response.headers.location;
              if (location && [301, 302, 303, 307, 308].includes(status)) {
                response.on('error', () => {});
                if (canFollow(status, location, allow)) {
                  response.destroy();
                  try {
                    send(location);
                  } catch {
                    onNetworkError();
                  }
                }
                return;
              }
              onResponse(response);
            });
            request.end();
          }

          send(initialUrl);
          return;
        }
      }

      const request = net.request({
        url,
        method: 'GET',
        session: session.fromPartition('tokendock-update'),
        redirect: 'manual',
        credentials: 'omit',
        useSessionCookies: false,
        cache: 'no-store',
      });
      abortRequest = () => request.abort();
      request.on('error', onNetworkError);
      request.on('abort', onNetworkError);
      request.on('redirect', (status, _method, target) => {
        if (canFollow(status, target, isAllowedRedirect)) request.followRedirect();
      });
      // Electron 的 IncomingMessage 继承 Readable，类型声明没有列出 pause/resume。
      request.on('response', (response) => onResponse(response as typeof response & UpdateResponse));
      for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
      request.end();
    } catch {
      onNetworkError();
    }
  });
}

/**
 * GET `LATEST_RELEASE_API`（core/update/release.ts）。net.request（系统代理），不跟随跳转，15 秒超时，上限 512 KiB，
 * 带 `User-Agent: TokenDock/<版本>`、`Accept: application/vnd.github+json`，`credentials: 'omit'`。出错抛 TransportError。
 */
export async function fetchLatestRelease(appVersion: string, signal?: AbortSignal): Promise<LatestReleaseResponse> {
  const chunks: Buffer[] = [];
  const received = await requestBody({ mode: 'latest', url: LATEST_RELEASE_API, appVersion, maxBytes: MAX_RELEASE_BYTES, signal },
    () => (chunk) => { chunks.push(chunk); });
  if (received === null) return { kind: 'not-found' };
  try {
    const json: unknown = JSON.parse(Buffer.concat(chunks, received).toString('utf8'));
    return { kind: 'json', json };
  } catch {
    throw new TransportError('http-error', 'GitHub 更新响应不是有效的 JSON');
  }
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
  const { url, tag, name, dest, expectedBytes, appVersion, signal, onProgress } = options;
  const part = `${dest}.part`;
  let output: WriteStream | undefined;
  let closed: Promise<void> | undefined;
  let diskError: TransportError | undefined;
  try {
    if (!isAllowedAssetUrl(url, tag, name)) throw new TransportError('redirect-blocked', '更新附件地址不在白名单内');
    if (signal?.aborted) throw aborted();
    await rm(part, { force: true });

    const received = await requestBody({ mode: 'download', url, appVersion, maxBytes: expectedBytes, signal }, (response, fail) => {
      const stream = createWriteStream(part, { flags: 'wx', signal });
      output = stream;
      closed = new Promise((resolve) => stream.once('close', resolve));
      stream.on('error', () => {
        diskError = signal?.aborted ? aborted() : writeError();
        fail(diskError);
      });
      return (chunk, bytes) => {
        if (!stream.write(chunk)) {
          response.pause();
          stream.once('drain', () => response.resume());
        }
        onProgress?.(bytes, expectedBytes);
      };
    });

    if (received !== expectedBytes) throw new TransportError('http-error', '更新附件大小与发布信息不符');
    output?.end();
    await closed;
    if (signal?.aborted) throw aborted();
    if (diskError) throw diskError;
    await rename(part, dest);
  } catch (error) {
    output?.destroy();
    await closed;
    try {
      await rm(part, { force: true });
    } catch {
      throw new TransportError('io', '无法清理未完成的更新文件');
    }
    if (error instanceof TransportError) throw error;
    throw writeError();
  }
}
