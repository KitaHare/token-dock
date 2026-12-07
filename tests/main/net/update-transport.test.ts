import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSET_DOWNLOAD_PREFIX, LATEST_RELEASE_API, WINDOWS_ASSET } from '../../../src/core/update/release';
import { downloadFile, fetchLatestRelease, TransportError, type DownloadOptions } from '../../../src/main/net/update-transport';

const electron = vi.hoisted(() => ({ request: vi.fn(), fromPartition: vi.fn(), isolatedSession: {} }));
vi.mock('electron', () => ({ net: { request: electron.request }, session: { fromPartition: electron.fromPartition } }));

const appVersion = '0.3.1';
const tag = 'v0.4.0';
const assetUrl = `${ASSET_DOWNLOAD_PREFIX}${tag}/${WINDOWS_ASSET}`;
const signedUrl = 'https://release-assets.githubusercontent.com/files/1?sig=sample-secret';
const payload = Buffer.from([0, 0x4d, 0x5a, 0xff]);
const releaseJson = { tag_name: tag, draft: false, prerelease: false, assets: [] };

type Reply = (request: FakeRequest) => void;
const replies: Reply[] = [];
const visited: string[] = [];
const requests: FakeRequest[] = [];

class FakeResponse extends PassThrough {
  constructor(readonly statusCode: number, readonly headers: IncomingHttpHeaders) {
    super();
  }
}

class FakeRequest extends EventEmitter {
  readonly headers: Record<string, string> = {};
  aborted = false;
  private response?: FakeResponse;
  private pendingRedirect?: string;

  constructor(private readonly url: string) {
    super();
  }

  setHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  end(): void {
    this.send(this.url);
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.response?.emit('aborted');
    this.response?.destroy();
    this.emit('abort');
    this.emit('close');
  }

  followRedirect(): void {
    const url = this.pendingRedirect;
    if (!url) throw new Error('没有等待中的跳转');
    this.pendingRedirect = undefined;
    this.send(url);
  }

  redirect(target: string): void {
    this.pendingRedirect = target;
    this.emit('redirect', 302, 'GET', target, {});
    if (this.pendingRedirect) this.abort();
  }

  respond(status: number, headers: IncomingHttpHeaders = {}): FakeResponse {
    const response = new FakeResponse(status, headers);
    this.response = response;
    this.emit('response', response);
    response.once('end', () => this.emit('close'));
    return response;
  }

  private send(url: string): void {
    visited.push(url);
    const reply = replies.shift();
    queueMicrotask(() => {
      if (this.aborted) return;
      if (reply) reply(this);
      else this.emit('error', new Error('没有配置响应'));
    });
  }
}

const body = (status: number, value: Buffer | string = '', headers?: IncomingHttpHeaders): Reply => (request) => {
  request.respond(status, headers).end(value);
};
const redirect = (target: string): Reply => (request) => request.redirect(target);

function clearRequests(): void {
  requests.length = 0;
  visited.length = 0;
  electron.request.mockClear();
}

beforeEach(() => {
  clearRequests();
  replies.length = 0;
  electron.fromPartition.mockClear().mockReturnValue(electron.isolatedSession);
  electron.request.mockImplementation(({ url }: { url: string }) => {
    const request = new FakeRequest(url);
    requests.push(request);
    return request;
  });
});

afterEach(() => vi.useRealTimers());

async function expectRelease(): Promise<void> {
  replies.push(body(200, JSON.stringify(releaseJson)));
  await expect(fetchLatestRelease(appVersion)).resolves.toEqual({ kind: 'json', json: releaseJson });
}

describe('fetchLatestRelease', () => {
  it('用独立会话及指定请求头查询最新正式版', async () => {
    await expectRelease();
    expect(electron.fromPartition).toHaveBeenCalledWith('tokendock-update');
    expect(electron.request).toHaveBeenCalledWith({
      url: LATEST_RELEASE_API, method: 'GET', session: electron.isolatedSession,
      redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store',
    });
    expect(requests[0]?.headers).toEqual({
      'User-Agent': 'TokenDock/0.3.1', Accept: 'application/vnd.github+json',
    });
  });

  it('把 404 当作没有正式版', async () => {
    await expectRelease();
    replies.push(body(404, 'not found'));
    await expect(fetchLatestRelease(appVersion)).resolves.toEqual({ kind: 'not-found' });
  });

  it('报告 403 或 429 的限流及重置时间', async () => {
    await expectRelease();
    replies.push(body(403, '', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1730000000' }), body(429));
    await expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'rate-limited', resetAt: 1_730_000_000_000 });
    await expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'rate-limited', resetAt: null });
  });

  it.each([403, 500])('把普通 HTTP %s 作为请求失败', async (status) => {
    await expectRelease();
    replies.push(body(status, '', { 'x-ratelimit-remaining': '1' }));
    await expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'http-error' });
  });

  it('达到 JSON 大小上限时仍能读，超过时取消请求', async () => {
    const padded = '{}'.padEnd(512 * 1024);
    replies.push(body(200, padded));
    await expect(fetchLatestRelease(appVersion)).resolves.toEqual({ kind: 'json', json: {} });
    replies.push((request) => {
      const response = request.respond(200);
      response.write(padded);
      response.end(' ');
    });
    await expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'too-large' });
    expect(requests.at(-1)?.aborted).toBe(true);
  });

  it('拒绝损坏的 JSON', async () => {
    await expectRelease();
    replies.push(body(200, '{"broken":'));
    await expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'http-error' });
  });

  it('收到跳转就取消查询，不向跳转目标发送请求', async () => {
    await expectRelease();
    clearRequests();
    replies.push(redirect(signedUrl));
    await expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'http-error' });
    expect(visited).toEqual([LATEST_RELEASE_API]);
    expect(requests[0]?.aborted).toBe(true);
  });

  it('网络报错时返回 network', async () => {
    await expectRelease();
    replies.push((request) => request.emit('error', new Error('模拟连接失败')));
    await expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'network' });
  });

  it('收到一部分响应后允许取消查询', async () => {
    await expectRelease();
    const aborter = new AbortController();
    replies.push((request) => {
      request.respond(200).write('{');
      aborter.abort();
    });
    await expect(fetchLatestRelease(appVersion, aborter.signal)).rejects.toMatchObject({ code: 'aborted' });
    expect(requests.at(-1)?.aborted).toBe(true);
  });

  it('15 秒总时限到时取消查询', async () => {
    await expectRelease();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    replies.push((request) => request.respond(200).write('{'));
    const result = expect(fetchLatestRelease(appVersion)).rejects.toMatchObject({ code: 'network' });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(requests.at(-1)?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(requests.at(-1)?.aborted).toBe(true);
  });
});

describe('downloadFile', () => {
  let root: string;
  let dest: string;
  let part: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tokendock-download-'));
    dest = join(root, WINDOWS_ASSET);
    part = `${dest}.part`;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function download(overrides: Partial<DownloadOptions> = {}): Promise<void> {
    return downloadFile({ url: assetUrl, tag, name: WINDOWS_ASSET, dest, expectedBytes: payload.length, appVersion, ...overrides });
  }

  async function expectDownloadSuccess(): Promise<void> {
    replies.push(redirect(signedUrl), body(200, payload));
    await download();
    expect(await readFile(dest)).toEqual(payload);
    expect(await readdir(root)).toEqual([WINDOWS_ASSET]);
    await rm(dest);
    clearRequests();
  }

  it('跟随白名单跳转，覆盖旧 .part，按字节报告进度并提交文件', async () => {
    await writeFile(part, '旧的下载');
    const first = Buffer.alloc(128 * 1024, 0x42);
    const total = first.length + payload.length;
    const progress: [number, number][] = [];
    replies.push(redirect(signedUrl), (request) => {
      const response = request.respond(200);
      response.write(first);
      response.end(payload);
    });
    await download({ expectedBytes: total, onProgress: (bytes, size) => progress.push([bytes, size]) });
    expect(visited).toEqual([assetUrl, signedUrl]);
    expect(await readFile(dest)).toEqual(Buffer.concat([first, payload]));
    expect(await readdir(root)).toEqual([WINDOWS_ASSET]);
    expect(progress).toEqual([[first.length, total], [total, total]]);
  });

  it('阻止跳到白名单外且不发送下一跳', async () => {
    await expectDownloadSuccess();
    replies.push(redirect('https://release-assets.githubusercontent.com.example.invalid/?sig=sample-secret'));
    const result = await download().catch((error: unknown) => error);
    expect(result).toBeInstanceOf(TransportError);
    expect(result).toMatchObject({ code: 'redirect-blocked' });
    expect((result as Error).message).not.toContain('sample-secret');
    expect(visited).toEqual([assetUrl]);
    expect(await readdir(root)).toEqual([]);
  });

  it('最多跟随三次，第四个跳转目标收不到请求', async () => {
    const targets = Array.from({ length: 4 }, (_, index) => `https://objects.githubusercontent.com/${index}?sig=sample-secret`);
    const allowed = targets.slice(0, 3);
    replies.push(...allowed.map(redirect), body(200, payload));
    await download();
    expect(await readFile(dest)).toEqual(payload);
    expect(visited).toEqual([assetUrl, ...allowed]);
    await rm(dest);
    clearRequests();

    replies.push(...targets.map(redirect));
    await expect(download()).rejects.toMatchObject({ code: 'redirect-blocked' });
    expect(visited).toEqual([assetUrl, ...allowed]);
    expect(await readdir(root)).toEqual([]);
  });

  it('初始附件地址不合格时不会发送请求', async () => {
    await expectDownloadSuccess();
    await expect(download({ url: `${assetUrl}?sig=sample-secret` })).rejects.toMatchObject({ code: 'redirect-blocked' });
    expect(visited).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it('收到超出期望大小的内容时立刻停止并清理 .part', async () => {
    await expectDownloadSuccess();
    replies.push((request) => {
      const response = request.respond(200);
      response.write(payload);
      response.end('!');
    });
    await expect(download()).rejects.toMatchObject({ code: 'too-large' });
    expect(requests[0]?.aborted).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it('内容短于声明大小时清理 .part', async () => {
    await expectDownloadSuccess();
    replies.push(body(200, payload.subarray(0, 2)));
    await expect(download()).rejects.toMatchObject({ code: 'http-error' });
    expect(await readdir(root)).toEqual([]);
  });

  it('HTTP 状态不是 200 时清理旧 .part', async () => {
    await expectDownloadSuccess();
    await writeFile(part, '旧的下载');
    replies.push(body(206, payload));
    await expect(download()).rejects.toMatchObject({ code: 'http-error' });
    expect(await readdir(root)).toEqual([]);
  });

  it('中途断开时清理 .part，网络错误不带跳转签名参数', async () => {
    await expectDownloadSuccess();
    replies.push(redirect(signedUrl), (request) => {
      const response = request.respond(200);
      response.write(payload.subarray(0, 2));
      response.destroy(new Error(`模拟连接重置 ${signedUrl}`));
    });
    const result = await download().catch((error: unknown) => error);
    expect(result).toBeInstanceOf(TransportError);
    expect(result).toMatchObject({ code: 'network' });
    expect((result as Error).message).not.toContain('sample-secret');
    expect(await readdir(root)).toEqual([]);
  });

  it('下载中取消时关闭写入并清理 .part', async () => {
    await expectDownloadSuccess();
    const aborter = new AbortController();
    replies.push((request) => request.respond(200).write(payload.subarray(0, 2)));
    await expect(download({ signal: aborter.signal, onProgress: () => aborter.abort() })).rejects.toMatchObject({ code: 'aborted' });
    expect(requests[0]?.aborted).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it('每次收到内容时重置计时，60 秒停滞后清理 .part', async () => {
    await expectDownloadSuccess();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let response!: FakeResponse;
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    replies.push((request) => {
      response = request.respond(200);
      response.write(payload.subarray(0, 1));
      start();
    });

    const result = expect(download()).rejects.toMatchObject({ code: 'stalled' });
    await started;
    await vi.advanceTimersByTimeAsync(59_000);
    expect(requests[0]?.aborted).toBe(false);
    response.write(payload.subarray(1, 2));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(requests[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(requests[0]?.aborted).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });
});
