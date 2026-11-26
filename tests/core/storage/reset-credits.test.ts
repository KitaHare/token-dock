import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

  it('跳过超范围的张数，重新打开用量库也能读到最近一条有效读数', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-reset-credits-'));
    const file = join(dir.path, 'usage.db');
    const reading = { provider: 'codex' as const, count: 2, expiresAt: [t0 + 5 * day, t0 + 16 * day], seenAt: t0 };
    const store = UsageStore.open(file);
    try {
      store.saveResetCredits(reading);
      using raw = new DatabaseSync(file);
      const insert = raw.prepare("INSERT INTO reset_credits (provider, count, expiresAt, seenAt) VALUES (?, ?, '[]', ?)");
      insert.run('codex', 9_007_199_254_740_992n, t0 + 1);
      insert.run('claude', 1001, t0 + 1);
      insert.run('claude', -1, t0 + 2);
      expect(store.latestResetCredits('codex')).toEqual(reading);
      expect(store.latestResetCredits('claude')).toBeNull();
    } finally {
      store.close();
    }

    const reopened = UsageStore.open(file);
    try {
      expect(reopened.latestResetCredits('codex')).toEqual(reading);
    } finally {
      reopened.close();
    }
  });

  it('库里有更新的坏行时，再存同样的读数刷新的是那条有效读数的时间（派活单 07 回执里报的边角问题）', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'tokendock-reset-credits-'));
    const file = join(dir.path, 'usage.db');
    const reading = { provider: 'codex' as const, count: 2, expiresAt: [t0 + 5 * day], seenAt: t0 };
    const store = UsageStore.open(file);
    try {
      store.saveResetCredits(reading);
      using raw = new DatabaseSync(file);
      raw.prepare("INSERT INTO reset_credits (provider, count, expiresAt, seenAt) VALUES ('codex', ?, '[]', ?)").run(9_007_199_254_740_992n, t0 + 1);
      store.saveResetCredits({ ...reading, seenAt: t0 + 2 });
      expect(store.latestResetCredits('codex')).toEqual({ ...reading, seenAt: t0 + 2 });
    } finally {
      store.close();
    }
  });
});
