// 数据核心的传输层（core/net/guarded-fetch.ts 的 RawRequest），白名单在 guarded-fetch 里检查。
// - 127.0.0.1（Antigravity 本机服务）：用 Node 自己的 http，不走代理。
// - 其他（只有 api.deepseek.com）：用 Electron 的 net.fetch，自动跟随系统代理。
// 两边都不跟随跳转（跳转可能把令牌带离本机）。只能在这个文件夹里写联网代码（scripts/check-network.mjs）。
import http from 'node:http';
import { net } from 'electron';
import type { RawRequest } from '../../core/net/guarded-fetch';

const MAX_BODY = 1024 * 1024;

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
          if (size > MAX_BODY) {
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
  const text = await res.text();
  return { status: res.status, text: text.length > MAX_BODY ? '' : text };
}

export const rawRequest: RawRequest = (req) => (req.url.startsWith('http://127.0.0.1:') ? loopback(req) : remote(req));
