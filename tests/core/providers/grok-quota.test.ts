import { describe, expect, it } from 'vitest';
import { readGrokQuota } from '../../../src/core/providers/grok-quota';

const NOW = Date.UTC(2026, 11, 28);
const usage = { status: 'ok', plan: 'Premium', period: 'weekly', usedPercent: 1.3, resetsAt: '2026-12-30T01:48:28Z', payAsYouGo: { mode: 'unlimited', usedCents: 0 } };
const read = (value: unknown) => readGrokQuota({ readUsage: async () => (typeof value === 'string' ? value : JSON.stringify(value)) }, () => NOW);

describe('Grok 订阅额度', () => {
  it('只有一周的窗口', async () => {
    expect(await read(usage)).toEqual({
      reading: { provider: 'grok', fiveHour: null, week: { usedPercent: 1.3, resetsAt: Date.UTC(2026, 11, 30, 1, 48, 28) }, plan: 'Premium', seenAt: NOW },
      status: { ok: true },
    });
  });

  it('超额用时按用完算', async () => {
    expect((await read({ ...usage, usedPercent: 130 })).reading?.week?.usedPercent).toBe(100);
  });

  it.each([['supergrok heavy', 'SuperGrok Heavy'], ['someone@example.com', null], ['Zhang San', null], [7, null]])('套餐名只接受认识的：%s', async (plan, shown) => {
    expect((await read({ ...usage, plan })).reading?.plan).toBe(shown);
  });

  it.each([['不是 JSON', 'Error'], ['状态不对', { ...usage, status: 'error' }], ['不是一周', { ...usage, period: 'monthly' }], ['没有百分比', { ...usage, usedPercent: null }]])('%s：格式不认识', async (_name, value) => {
    expect((await read(value)).status).toEqual({ ok: false, code: 'bad-format' });
  });

  it('没装命令行版和查询失败分开', async () => {
    expect((await readGrokQuota({ readUsage: async () => null }, () => NOW)).status).toEqual({ ok: false, code: 'no-data' });
    expect((await readGrokQuota({ readUsage: async () => { throw new Error('超时'); } }, () => NOW)).status).toEqual({ ok: false, code: 'network' });
  });
});
