import { expect, it, vi } from 'vitest';
import { createGuardedHttp, type RawRequest } from '../../../src/core/net/guarded-fetch';
import { readDeepSeekBalance } from '../../../src/core/providers/deepseek';

const now = Date.parse('2026-11-25T03:52:00Z');
const fakeKey = 'fake-deepseek-secret-093';
const usd = { currency: 'USD', total_balance: '1.25', granted_balance: '0.25', topped_up_balance: '1.00' };

it('优先显示人民币，并把各项金额转成数字', async () => {
  const raw = vi.fn<RawRequest>().mockResolvedValue({
    status: 200,
    text: JSON.stringify({
      is_available: true,
      balance_infos: [usd, { currency: 'CNY', total_balance: '42.50', granted_balance: '0.00', topped_up_balance: '42.50' }],
      ignored: fakeKey,
    }),
  });
  const result = await readDeepSeekBalance({ http: createGuardedHttp(raw), getApiKey: () => fakeKey }, now);

  expect(raw).toHaveBeenCalledExactlyOnceWith({
    method: 'GET',
    url: 'https://api.deepseek.com/user/balance',
    headers: { Authorization: 'Bearer ' + fakeKey },
    timeoutMs: 15_000,
  });
  expect(result).toEqual({
    reading: { provider: 'deepseek', amount: 42.5, currency: 'CNY', granted: 0, toppedUp: 42.5, seenAt: now },
    status: { ok: true },
  });
  expect(JSON.stringify(result)).not.toContain(fakeKey);
});

it('未设置 Key 时不请求，后续读取新 Key 并显示第一项余额', async () => {
  const raw = vi.fn<RawRequest>().mockResolvedValue({
    status: 200,
    text: JSON.stringify({ is_available: true, balance_infos: [usd, { currency: 'EUR', total_balance: '10.50' }] }),
  });
  let key: string | null = null;
  const deps = { http: createGuardedHttp(raw), getApiKey: () => key };
  await expect(readDeepSeekBalance(deps, now)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'no-key' },
  });
  expect(raw).not.toHaveBeenCalled();

  key = fakeKey;
  await expect(readDeepSeekBalance(deps, now)).resolves.toEqual({
    reading: { provider: 'deepseek', amount: 1.25, currency: 'USD', granted: 0.25, toppedUp: 1, seenAt: now },
    status: { ok: true },
  });
  key = 'fake-deepseek-rotated-020';
  await readDeepSeekBalance(deps, now + 1_000);
  expect(raw.mock.calls.map(([req]) => req.headers.Authorization)).toEqual([
    'Bearer ' + fakeKey,
    'Bearer fake-deepseek-rotated-020',
  ]);
});

it('返回安全的网络、HTTP 和格式错误代码', async () => {
  const raw = vi.fn<RawRequest>()
    .mockRejectedValueOnce(new Error('request timed out: ' + fakeKey))
    .mockResolvedValueOnce({ status: 401, text: 'unexpected credential: ' + fakeKey })
    .mockResolvedValueOnce({ status: 200, text: '{"balance_infos":[' + fakeKey });
  const deps = { http: createGuardedHttp(raw), getApiKey: () => fakeKey };

  for (const code of ['network', 'http-error', 'bad-format']) {
    const result = await readDeepSeekBalance(deps, now);
    expect(result).toEqual({ reading: null, status: { ok: false, code } });
    expect(JSON.stringify(result)).not.toContain(fakeKey);
  }
});
