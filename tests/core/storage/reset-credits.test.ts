import { describe, expect, it } from 'vitest';
import { UsageStore } from '../../../src/core/storage/usage-store';

const t0 = Date.parse('2026-11-26T01:00:00Z');
const day = 86_400_000;

describe('重置卡读数（第 05 轮）', () => {
  it('存进去的能读出来；数字没变只更新读数时间；更旧的读数不覆盖', () => {
    const store = UsageStore.open(':memory:');
    expect(store.latestResetCredits('codex')).toBeNull();

    store.saveResetCredits({ provider: 'codex', count: 2, expiresAt: [t0 + 5 * day, t0 + 16 * day], seenAt: t0 });
    expect(store.latestResetCredits('codex')).toEqual({ provider: 'codex', count: 2, expiresAt: [t0 + 5 * day, t0 + 16 * day], seenAt: t0 });

    store.saveResetCredits({ provider: 'codex', count: 2, expiresAt: [t0 + 5 * day, t0 + 16 * day], seenAt: t0 + 3_600_000 });
    expect(store.latestResetCredits('codex')?.seenAt).toBe(t0 + 3_600_000);

    store.saveResetCredits({ provider: 'codex', count: 1, expiresAt: [t0 + 16 * day], seenAt: t0 + 60_000 });
    expect(store.latestResetCredits('codex')).toMatchObject({ count: 2, seenAt: t0 + 3_600_000 });

    store.saveResetCredits({ provider: 'codex', count: 0, expiresAt: [], seenAt: t0 + 7_200_000 });
    expect(store.latestResetCredits('codex')).toEqual({ provider: 'codex', count: 0, expiresAt: [], seenAt: t0 + 7_200_000 });

    // 各家分开存
    expect(store.latestResetCredits('claude')).toBeNull();
    store.close();
  });
});
