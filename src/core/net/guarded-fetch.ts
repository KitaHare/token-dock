/** 传输层负责超时和系统代理，127.0.0.1 不走代理。任何请求都不得跟随跳转。 */
export type RawRequest = (req: {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** 响应体字节上限，传输层默认 1 MiB。 */
  maxBytes?: number;
}) => Promise<{ status: number; text: string }>;

export interface GuardedHttp {
  request(req: Parameters<RawRequest>[0], expectedHost: string): Promise<{ status: number; text: string }>;
}

const LITELLM_HOST = 'raw.githubusercontent.com';
export const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const ALLOWED_HOSTS: readonly string[] = Object.freeze(['api.deepseek.com', '127.0.0.1', LITELLM_HOST]);

export class NetError extends Error {
  constructor(readonly code: 'network' | 'http-error' | 'blocked', message: string) {
    super(message);
    this.name = 'NetError';
  }
}

function isAllowedRequest({ url, method }: Parameters<RawRequest>[0], expectedHost: string): boolean {
  if (!ALLOWED_HOSTS.includes(expectedHost)) return false;
  if (expectedHost === LITELLM_HOST) return method === 'GET' && url === LITELLM_URL;

  const loopback = expectedHost === '127.0.0.1';
  const scheme = loopback ? 'http' : 'https';
  // 检查原始 authority，避免 URL 归一化接受简写 IP、转义的主机名或空 userinfo。
  const authority = /^(https?):\/\/([a-z0-9.]+)(?::\d+)?(?=[/?#]|$)/.exec(url);
  if (authority?.[1] !== scheme || authority[2] !== expectedHost) return false;

  try {
    const parsed = new URL(url);
    return parsed.protocol === `${scheme}:` && parsed.hostname === expectedHost
      && !parsed.username && !parsed.password && (loopback || !parsed.port);
  } catch {
    return false;
  }
}

export function createGuardedHttp(raw: RawRequest): GuardedHttp {
  return {
    async request(req, expectedHost) {
      if (!isAllowedRequest(req, expectedHost)) {
        throw new NetError('blocked', '请求地址不在联网白名单内');
      }

      let response: Awaited<ReturnType<RawRequest>>;
      try {
        response = await raw(req);
      } catch {
        throw new NetError('network', '网络请求失败或超时');
      }

      const { status, text } = response;
      if (!(status >= 200 && status < 300)) {
        throw new NetError('http-error', '请求返回了非 2xx 状态');
      }
      return { status, text };
    },
  };
}
