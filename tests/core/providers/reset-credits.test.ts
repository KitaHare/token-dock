import { describe, expect, it } from 'vitest';
import { RESET_EVERY_MS, RESET_FIRST_DELAY_MS, RESET_MANUAL_MIN_GAP_MS, ResetCreditService, parseCodexResetCredits, type ResetSource } from '../../../src/core/providers/reset-credits';
import { UsageStore } from '../../../src/core/storage/usage-store';

const nowSec = 1795661000;
const now = nowSec * 1000;
const day = 86_400;

// 形状照实测（evidence/round-05/spike-reset-credits.md），值是假的
const codexResult = (credits: unknown[], availableCount = credits.length) => ({
  ordinaryUsageAllowed: true,
  rateLimits: { primary: { usedPercent: 20 }, planType: 'plus' },
  rateLimitResetCredits: { availableCount, credits },
  accountId: 'acct-9f3e7c21-should-not-leak',
});

describe('解析 Codex 的重置卡（R-021）', () => {
  it('只数可用、没过期的卡；过期时间早的在前；不碰账号 id', () => {
    const r = parseCodexResetCredits(codexResult([
      { id: 'x1', resetType: 'codexRateLimits', status: 'available', expiresAt: nowSec + 16 * day, title: 'Full reset (Weekly + 5 hr)' },
      { id: 'x2', status: 'available', expiresAt: nowSec + 5 * day },
      { id: 'x3', status: 'used', expiresAt: nowSec + 9 * day },
      { id: 'x4', status: 'available', expiresAt: nowSec - 10 },
    ], 3), now);
    expect(r).toEqual({ count: 2, expiresAt: [(nowSec + 5 * day) * 1000, (nowSec + 16 * day) * 1000] });
    expect(JSON.stringify(r)).not.toContain('acct-9f3e7c21');
  });

  it('一张都没有时是 0 张；只有张数没有列表时照张数', () => {
    expect(parseCodexResetCredits(codexResult([], 0), now)).toEqual({ count: 0, expiresAt: [] });
    expect(parseCodexResetCredits({ rateLimitResetCredits: { availableCount: 3 } }, now)).toEqual({ count: 3, expiresAt: [] });
  });

  it('明细空了或和张数对不上：照张数、不显示过期时间（审查第 1 轮第 2 条）', () => {
    expect(parseCodexResetCredits(codexResult([], 2), now)).toEqual({ count: 2, expiresAt: [] });
    expect(parseCodexResetCredits(codexResult([{ status: 'available', expiresAt: nowSec + day }], 2), now)).toEqual({ count: 2, expiresAt: [] });
    expect(parseCodexResetCredits(codexResult([{ status: 'available', expiresAt: nowSec + day }], 0), now)).toEqual({ count: 0, expiresAt: [] });
    // 没有 availableCount 时只看明细
    expect(parseCodexResetCredits({ rateLimitResetCredits: { credits: [{ status: 'available', expiresAt: nowSec + day }] } }, now)).toEqual({ count: 1, expiresAt: [(nowSec + day) * 1000] });
  });

  it('张数超出安全整数范围时，按空明细读成 0 张', () => {
    expect(parseCodexResetCredits(codexResult([], 9_007_199_254_740_992), now)).toEqual({ count: 0, expiresAt: [] });
  });

  it('声明张数最多 1000 张，超出时回退到明细', () => {
    expect(parseCodexResetCredits({ rateLimitResetCredits: { availableCount: 1000 } }, now)).toEqual({ count: 1000, expiresAt: [] });
    expect(parseCodexResetCredits({ rateLimitResetCredits: { availableCount: 1001 } }, now)).toBeNull();
    expect(parseCodexResetCredits(codexResult([{ status: 'available', expiresAt: nowSec + day }], 1001), now))
      .toEqual({ count: 1, expiresAt: [(nowSec + day) * 1000] });
  });

  it('明细里的可用卡超过 1000 张时读不到结果', () => {
    const card = { status: 'available' };
    const credits = Array.from({ length: 1000 }, () => card);
    expect(parseCodexResetCredits({ rateLimitResetCredits: { credits } }, now)).toEqual({ count: 1000, expiresAt: [] });

    const oversized = [...credits, card];
    expect(parseCodexResetCredits({ rateLimitResetCredits: { credits: oversized } }, now)).toBeNull();
    expect(parseCodexResetCredits(codexResult(oversized, 1000), now)).toBeNull();
  });

  it('离谱的过期时间：卡照算，不显示时间；入库再出数不出错（审查第 1 轮第 2 条）', async () => {
    const r = parseCodexResetCredits(codexResult([
      { status: 'available', expiresAt: 8_640_000_000_001 },
      { status: 'available', expiresAt: nowSec + day },
    ]), now);
    expect(r).toEqual({ count: 2, expiresAt: [(nowSec + day) * 1000] });
    // 以前的版本可能已经把坏值存进库：读出来时跳过
    const store = UsageStore.open(':memory:');
    store.saveResetCredits({ provider: 'codex', count: 1, expiresAt: [8_640_000_000_001_000], seenAt: now });
    expect(store.latestResetCredits('codex')).toEqual({ provider: 'codex', count: 1, expiresAt: [], seenAt: now });
    const { buildSnapshot } = await import('../../../src/main/core-host/snapshot');
    const { DEFAULT_SETTINGS } = await import('../../../src/shared/contracts');
    const snap = buildSnapshot({ now, settings: DEFAULT_SETTINGS, states: [], metrics: null, backfillPercent: null,
      resets: { codex: { provider: 'codex', count: 1, expiresAt: [Number.MAX_VALUE, now + 1000], seenAt: now } } });
    expect(snap.providers.find((p) => p.id === 'codex')?.resets?.expiresAt).toEqual([new Date(now + 1000).toISOString()]);
  });

  it('格式不认识就是读不到', () => {
    for (const bad of [null, 'x', {}, { rateLimitResetCredits: null }, { rateLimitResetCredits: { availableCount: -1 } }, { rateLimitResetCredits: { availableCount: 1.5 } }]) {
      expect(parseCodexResetCredits(bad, now)).toBeNull();
    }
  });
});

describe('按时间读各家的重置卡', () => {
  function setup(source: ResetSource) {
    let t = now;
    const calls: number[] = [];
    const store = UsageStore.open(':memory:');
    const service = new ResetCreditService({
      store,
      sources: { codex: async () => { calls.push(t); return source(); }, claude: null, gemini: null, grok: null },
      now: () => t,
    });
    return { store, service, calls, advance: (ms: number) => { t += ms; } };
  }

  it('启动 30 秒后读第一次，之后每小时一次；手动刷新 5 分钟内最多一次', async () => {
    const s = setup(async () => ({ count: 2, expiresAt: [now + 5 * day * 1000] }));
    await s.service.tick();
    expect(s.calls).toHaveLength(0);
    s.advance(RESET_FIRST_DELAY_MS);
    expect(await s.service.tick()).toBe(true);
    expect(s.calls).toHaveLength(1);
    expect(s.service.latest('codex')).toMatchObject({ count: 2 });

    s.advance(RESET_MANUAL_MIN_GAP_MS - 1);
    await s.service.tick(true);
    expect(s.calls).toHaveLength(1);
    s.advance(1);
    expect(await s.service.tick(true)).toBe(false); // 数没变
    expect(s.calls).toHaveLength(2);

    s.advance(RESET_EVERY_MS - 1);
    await s.service.tick();
    expect(s.calls).toHaveLength(2);
    s.advance(1);
    await s.service.tick();
    expect(s.calls).toHaveLength(3);
  });

  it('读不到或出错时保留上次的；没有来源的家（Claude、Gemini 先留入口）不查、是 null', async () => {
    let next: () => Promise<{ count: number; expiresAt: number[] } | null> = async () => ({ count: 1, expiresAt: [] });
    const s = setup(() => next());
    s.advance(RESET_FIRST_DELAY_MS);
    await s.service.tick();
    next = async () => null;
    s.advance(RESET_EVERY_MS);
    expect(await s.service.tick()).toBe(false);
    next = async () => { throw new Error('超时'); };
    s.advance(RESET_EVERY_MS);
    expect(await s.service.tick()).toBe(false);
    expect(s.service.latest('codex')).toMatchObject({ count: 1 });
    expect(s.service.latest('claude')).toBeNull();
    expect(s.service.latest('gemini')).toBeNull();
  });

  it('入口是通的：给 claude 一个来源，它就有读数', async () => {
    const store = UsageStore.open(':memory:');
    let t = now;
    const service = new ResetCreditService({
      store, now: () => t,
      sources: { codex: null, claude: async () => ({ count: 4, expiresAt: [] }), gemini: null, grok: null },
    });
    t += RESET_FIRST_DELAY_MS;
    await service.tick();
    expect(service.latest('claude')).toMatchObject({ provider: 'claude', count: 4 });
    expect(service.latest('codex')).toBeNull();
  });

  it('同时调两次只读一次', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = setup(async () => { await gate; return { count: 1, expiresAt: [] }; });
    s.advance(RESET_FIRST_DELAY_MS);
    const a = s.service.tick();
    const b = s.service.tick(true);
    release();
    await Promise.all([a, b]);
    expect(s.calls).toHaveLength(1);
  });
});
