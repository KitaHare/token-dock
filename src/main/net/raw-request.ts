// 数据核心的传输层（core/net/guarded-fetch.ts 的 RawRequest），白名单在 guarded-fetch 里检查。
// - 127.0.0.1（Antigravity 本机服务）：用 Node 自己的 http，不走代理。
// - 其他（api.deepseek.com、第二期的 LiteLLM 价格表）：用 Electron 的 net.fetch，自动跟随系统代理。
// 响应体有大小上限：默认 1MB，请求可以自己给（价格表 20MB）；超了就报错，不悄悄返回空（第 04 轮 PLAN.md 2.7）。
// 两边都不跟随跳转（跳转可能把令牌带离本机）。只能在这个文件夹里写联网代码（scripts/check-network.mjs）。
import http from 'node:http';
import { net } from 'electron';
import type { RawRequest } from '../../core/net/guarded-fetch';

const MAX_BODY = 1024 * 1024;
const limitOf = (req: Parameters<RawRequest>[0]): number =>
  typeof req.maxBytes === 'number' && Number.isFinite(req.maxBytes) && req.maxBytes > 0 ? req.maxBytes : MAX_BODY;

function loopback(req: Parameters<RawRequest>[0]): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(req.url);
    const r = http.request(
      {
        host: '127.0.0.1',
        port: Number(url.port) || 80,
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers: { ...req.headers, ...(req.body !== undefined ? { 'Content-Length': Buffer.byteLength(req.body) } : {}) },
        agent: false,
        timeout: req.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > limitOf(req)) {
            r.destroy(new Error('响应太大'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}

async function remote(req: Parameters<RawRequest>[0]): Promise<{ status: number; text: string }> {
  const res = await net.fetch(req.url, {
    method: req.method,
    headers: req.headers,
    ...(req.body !== undefined ? { body: req.body } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(req.timeoutMs),
  });
  // 边读边数字节，超过上限马上停，不把整个响应读进内存
  const limit = limitOf(req);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error('响应太大');
      }
      chunks.push(value);
    }
  }
  return { status: res.status, text: Buffer.concat(chunks).toString('utf8') };
}

export const rawRequest: RawRequest = (req) => (req.url.startsWith('http://127.0.0.1:') ? loopback(req) : remote(req));
