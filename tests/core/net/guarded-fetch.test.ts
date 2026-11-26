import { expect, it, vi } from 'vitest';
import { ALLOWED_HOSTS, createGuardedHttp, LITELLM_URL, NetError, type RawRequest } from '../../../src/core/net/guarded-fetch';

const credential = 'fake-guard-credential-991';
const request = (url: string): Parameters<RawRequest>[0] => ({
  url,
  method: 'GET',
  headers: { Authorization: 'Bearer ' + credential },
  timeoutMs: 1_000,
});

it('DeepSeek 和环回地址仍允许原有的协议和端口', async () => {
  expect(ALLOWED_HOSTS).toEqual(['api.deepseek.com', '127.0.0.1', 'raw.githubusercontent.com']);
  const raw = vi.fn<RawRequest>().mockResolvedValue({ status: 200, text: '{}' });
  const http = createGuardedHttp(raw);
  const deepseek = request('https://api.deepseek.com:443/user/balance');
  const gemini = request('http://127.0.0.1:53711/local-service');

  await expect(http.request(deepseek, 'api.deepseek.com')).resolves.toEqual({ status: 200, text: '{}' });
  await expect(http.request(gemini, '127.0.0.1')).resolves.toEqual({ status: 200, text: '{}' });
  expect(raw.mock.calls).toEqual([[deepseek], [gemini]]);
});

it('允许价格表的 GET，并将响应大小上限原样传给传输层', async () => {
  const raw = vi.fn<RawRequest>().mockResolvedValue({ status: 200, text: '{}' });
  const req = { ...request(LITELLM_URL), headers: {}, maxBytes: 20 * 1024 * 1024 };

  await expect(createGuardedHttp(raw).request(req, 'raw.githubusercontent.com'))
    .resolves.toEqual({ status: 200, text: '{}' });
  expect(raw).toHaveBeenCalledExactlyOnceWith(req);
});

it.each([
  ['POST', LITELLM_URL],
  ['GET', 'https://raw.githubusercontent.com/BerriAI/litellm/main/README.md'],
  ['GET', LITELLM_URL + '?download=1'],
  ['GET', LITELLM_URL.replace('raw.githubusercontent.com', 'raw.githubusercontent.com:443')],
] as const)('拦截不符合价格表白名单的请求 %#', async (method, url) => {
  const raw = vi.fn<RawRequest>();
  await expect(createGuardedHttp(raw).request({ ...request(url), method }, 'raw.githubusercontent.com'))
    .rejects.toMatchObject({ code: 'blocked' });
  expect(raw).not.toHaveBeenCalled();
});

it.each([
  ['https://elsewhere.invalid/user/balance', 'elsewhere.invalid'],
  ['https://api.deepseek.com.elsewhere.invalid/user/balance', 'api.deepseek.com'],
  ['https://api.deepseek.com/user/balance', '127.0.0.1'],
  ['http://api.deepseek.com/user/balance', 'api.deepseek.com'],
  ['https://127.0.0.1:53711/local-service', '127.0.0.1'],
  ['https://user:' + credential + '@api.deepseek.com/user/balance', 'api.deepseek.com'],
  ['http://@127.0.0.1:53711/local-service', '127.0.0.1'],
  ['https://api.deepseek.com:444/user/balance', 'api.deepseek.com'],
  ['http://127.1:53711/local-service', '127.0.0.1'],
  ['http://127.0.0.1:65536/local-service', '127.0.0.1'],
  ['/user/balance', 'api.deepseek.com'],
])('网址不符合规则时拒绝且不调用底层请求 %#', async (url, expectedHost) => {
  const raw = vi.fn<RawRequest>();
  const error = await createGuardedHttp(raw).request(request(url), expectedHost).catch((failure: unknown) => failure);

  expect(error).toBeInstanceOf(NetError);
  expect(error).toMatchObject({ code: 'blocked' });
  expect(String(error)).not.toContain(credential);
  expect(raw).not.toHaveBeenCalled();
});

it('重定向只返回 http-error，响应里的凭据不出现在错误里', async () => {
  const raw = vi.fn<RawRequest>().mockResolvedValue({ status: 302, text: 'redirect credential ' + credential });
  const req = request('https://api.deepseek.com/user/balance');
  const error = await createGuardedHttp(raw).request(req, 'api.deepseek.com').catch((failure: unknown) => failure);

  expect(raw).toHaveBeenCalledExactlyOnceWith(req);
  expect(error).toBeInstanceOf(NetError);
  expect(error).toMatchObject({ code: 'http-error' });
  expect(String(error)).not.toContain(credential);
  expect(JSON.stringify(error)).not.toContain(credential);
});

it('底层超时转换成 network，错误消息和异常对象都不带请求头', async () => {
  const raw = vi.fn<RawRequest>().mockRejectedValue(new Error('timed out with Authorization: Bearer ' + credential));
  const error = await createGuardedHttp(raw)
    .request(request('https://api.deepseek.com/user/balance'), 'api.deepseek.com')
    .catch((failure: unknown) => failure);

  expect(error).toBeInstanceOf(NetError);
  expect(error).toMatchObject({ code: 'network' });
  expect(String(error)).not.toContain(credential);
  expect(JSON.stringify(error)).not.toContain(credential);
  expect(error).not.toHaveProperty('cause');
});
