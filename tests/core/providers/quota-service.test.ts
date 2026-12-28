import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createGuardedHttp, type RawRequest } from '../../../src/core/net/guarded-fetch';
import { mergeNewestWindows, QuotaService, type QuotaServiceDeps } from '../../../src/core/providers/quota-service';
import type { BalanceReading, QuotaProvider, QuotaReading, QuotaStore } from '../../../src/core/types';

const now = Date.parse('2026-11-25T03:52:00Z');
const resetTime = '2026-11-25T10:00:00Z';
const balanceText = JSON.stringify({
  is_available: true,
  balance_infos: [{ currency: 'CNY', total_balance: '9.25' }],
});

function memoryStore(initialBalance: BalanceReading | null = null): QuotaStore {
  const quotas = new Map<QuotaProvider, QuotaReading>();
  let balance = initialBalance;
  return {
    saveQuota: (reading) => { quotas.set(reading.provider, reading); },
    latestQuota: (provider) => quotas.get(provider) ?? null,
    saveBalance: (reading) => { balance = reading; },
    latestBalance: () => balance,
  };
}

function setupDeps(dir: string, store: QuotaStore, raw: RawRequest): QuotaServiceDeps {
  const http = createGuardedHttp(raw);
  return {
    store,
    claudeDir: dir,
    codexRoots: [join(dir, 'sessions'), join(dir, 'archived_sessions')],
    gemini: { hubDir: dir, http, listServers: async () => [] },
    deepseek: { http, getApiKey: () => 'fake-service-deepseek-key' },
    now: () => now,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it('存储成功的读数，失败的家仍显示存储里的最近读数，并可再次刷新', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  const oldBalance: BalanceReading = {
    provider: 'deepseek', amount: 5.5, currency: 'CNY', granted: null, toppedUp: null, seenAt: now - 3_000,
  };
  const store = memoryStore(oldBalance);
  await writeFile(join(dir.path, 'claude-session.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 2, resetsAt: resetTime, seenAt: new Date(now - 1_000).toISOString() } },
  }));
  const raw = vi.fn<RawRequest>()
    .mockRejectedValueOnce(new Error('temporary network error'))
    .mockResolvedValue({ status: 200, text: balanceText });
  const service = new QuotaService(setupDeps(dir.path, store, raw));

  expect(service.states().map(({ status, lastAttemptAt }) => ({ status, lastAttemptAt }))).toEqual(
    Array.from({ length: 5 }, () => ({ status: { ok: false, code: 'no-data' }, lastAttemptAt: null })),
  );
  await service.refresh();

  const claude = store.latestQuota('claude');
  expect(claude).toMatchObject({ fiveHour: { usedPercent: 2 }, seenAt: now - 1_000 });
  expect(service.states()).toEqual([
    { provider: 'claude', reading: claude, status: { ok: true }, lastAttemptAt: now, plan: null },
    { provider: 'codex', reading: null, status: { ok: false, code: 'no-data' }, lastAttemptAt: now, plan: null },
    { provider: 'gemini', reading: null, status: { ok: false, code: 'not-running' }, lastAttemptAt: now, plan: null },
    { provider: 'deepseek', reading: oldBalance, status: { ok: false, code: 'network' }, lastAttemptAt: now, plan: null },
    { provider: 'grok', reading: null, status: { ok: false, code: 'no-data' }, lastAttemptAt: now, plan: null },
  ]);

  await service.refresh(['deepseek']);
  const balance = { provider: 'deepseek', amount: 9.25, currency: 'CNY', granted: null, toppedUp: null, seenAt: now };
  expect(store.latestBalance()).toEqual(balance);
  expect(service.states()[3]).toEqual({
    provider: 'deepseek', reading: balance, status: { ok: true }, lastAttemptAt: now, plan: null,
  });
});

it('不为禁用的家发请求，显式选中时也报告 disabled', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  const raw = vi.fn<RawRequest>().mockResolvedValue({ status: 200, text: balanceText });
  let enabled = false;
  const service = new QuotaService({
    ...setupDeps(dir.path, memoryStore(), raw),
    isEnabled: (provider) => provider !== 'deepseek' || enabled,
  });

  await service.refresh();
  await service.refresh(['deepseek']);
  expect(raw).not.toHaveBeenCalled();
  expect(service.states()[3]).toEqual({
    provider: 'deepseek', reading: null, status: { ok: false, code: 'disabled' }, lastAttemptAt: null, plan: null,
  });

  enabled = true;
  await service.refresh(['deepseek']);
  expect(raw).toHaveBeenCalledTimes(1);
  expect(service.states()[3]?.status).toEqual({ ok: true });
});

it('每家各自查：同一家在查时不重复发请求，别的家不用等它（审查第 2 轮第 5 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  await writeFile(join(dir.path, 'hub_53711.json'), JSON.stringify({
    pid: 12345, httpPort: 53711, csrfToken: 'fake-service-csrf-token',
  }));

  const geminiStarted = deferred<void>();
  const deepseekStarted = deferred<void>();
  const gemini = deferred<Awaited<ReturnType<RawRequest>>>();
  const deepseek = deferred<Awaited<ReturnType<RawRequest>>>();
  const raw = vi.fn<RawRequest>((req) => {
    if (req.method === 'POST') {
      geminiStarted.resolve();
      return gemini.promise;
    }
    deepseekStarted.resolve();
    return deepseek.promise;
  });
  const deps = setupDeps(dir.path, memoryStore(), raw);
  const service = new QuotaService({
    ...deps,
    gemini: { ...deps.gemini, listServers: async () => [{ pid: 12345, listeningPorts: [53711] }] },
  });

  const refresh = service.refresh(['gemini', 'deepseek']);
  await Promise.all([geminiStarted.promise, deepseekStarted.promise]);
  // Gemini、DeepSeek 还在等的时候，Claude 照样能查完
  await service.refresh(['claude']);
  expect(service.states()[0]?.lastAttemptAt).toBe(now);
  // 全部再刷一次：在途的两家不重复发请求
  const again = service.refresh();
  expect(raw).toHaveBeenCalledTimes(2);

  deepseek.resolve({ status: 200, text: balanceText });
  gemini.resolve({
    status: 200,
    text: JSON.stringify({
      response: {
        groups: [{
          name: 'Gemini Models',
          buckets: [
            { window: '5h', remainingFraction: 0.5, resetTime },
            { window: 'weekly', remainingFraction: 0.75, resetTime },
          ],
        }],
      },
    }),
  });
  await Promise.all([refresh, again]);

  const states = service.states();
  expect(states[2]).toMatchObject({ reading: { fiveHour: { usedPercent: 50 }, week: { usedPercent: 25 } }, status: { ok: true } });
  expect(states[3]).toMatchObject({ reading: { amount: 9.25 }, status: { ok: true } });
  // 额度和余额各一次（套餐由 refreshPlan 单独读，额度刷新不查用户状态）
  expect(raw).toHaveBeenCalledTimes(2);
});

it('读到的额度比库里存的还旧时不倒退，库里的最新读数不被覆盖（审查第 1 轮第 5 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  const store = memoryStore();
  const newer: QuotaReading = {
    provider: 'claude', plan: null, seenAt: now - 1_000,
    fiveHour: { usedPercent: 73, resetsAt: Date.parse(resetTime) }, week: null,
  };
  store.saveQuota(newer);
  // mod 文件里只剩一份更旧的读数
  await writeFile(join(dir.path, 'claude-old.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 31, resetsAt: resetTime, seenAt: new Date(now - 60_000).toISOString() } },
  }));
  const service = new QuotaService(setupDeps(dir.path, store, vi.fn<RawRequest>()));
  await service.refresh(['claude']);

  const claude = service.states().find((s) => s.provider === 'claude');
  expect(claude?.reading).toMatchObject({ fiveHour: { usedPercent: 73 }, seenAt: newer.seenAt });
  expect(store.latestQuota('claude')).toMatchObject({ fiveHour: { usedPercent: 73 }, seenAt: newer.seenAt });
});

it('mod 文件没写 seenAt 时用整数毫秒的修改时间（库里是整数列，审查第 1 轮第 4 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  await writeFile(join(dir.path, 'claude-no-seen.json'), JSON.stringify({
    schema: 1, windows: { five_hour: { percentUsed: 12, resetsAt: resetTime } },
  }));
  const { utimes } = await import('node:fs/promises');
  await utimes(join(dir.path, 'claude-no-seen.json'), (now - 5_000.625) / 1000, (now - 5_000.625) / 1000);
  const store = memoryStore();
  const service = new QuotaService(setupDeps(dir.path, store, vi.fn<RawRequest>()));
  await service.refresh(['claude']);
  const seenAt = store.latestQuota('claude')?.seenAt;
  expect(Number.isInteger(seenAt)).toBe(true);
});

describe('额度读数合并', () => {
  const plus: QuotaReading = {
    provider: 'codex', plan: 'Plus', seenAt: now,
    fiveHour: { usedPercent: 73, resetsAt: now + 60_000 },
    week: { usedPercent: 25, resetsAt: now + 120_000 },
  };
  const lite: QuotaReading = {
    provider: 'codex', plan: 'Pro Lite', seenAt: now,
    fiveHour: null, week: { usedPercent: 14, resetsAt: now + 180_000 },
  };

  it('Codex 升到 Pro Lite 后去掉 Plus 留下的 5 小时，套餐和一周都取新读数', () => {
    expect(mergeNewestWindows(lite, { ...plus, seenAt: now - 1_000 })).toEqual({
      ...lite, week: { ...lite.week, seenAt: now },
    });
  });

  it('Codex 首次刷新读到同一条日志时，库里误拼的 5 小时也会消失', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
    const path = join(dir.path, 'rollout-prolite.jsonl');
    await writeFile(path, JSON.stringify({
      timestamp: new Date(now).toISOString(), type: 'event_msg',
      payload: { type: 'token_count', rate_limits: {
        plan_type: 'prolite', primary: { used_percent: 14, window_minutes: 10080, resets_at: (now + 180_000) / 1_000 }, secondary: null,
      } },
    }));
    const { UsageStore } = await import('../../../src/core/storage/usage-store');
    const store = UsageStore.open(':memory:');
    try {
      store.saveQuota({ ...lite, plan: 'Prolite', fiveHour: plus.fiveHour });
      const service = new QuotaService({
        ...setupDeps(dir.path, store, vi.fn<RawRequest>()),
        codexRollouts: () => [{ path, dateFolder: null, compressed: false, knownMtimeMs: now }],
      });
      await service.refresh(['codex']);
      const expected = { ...lite, week: { ...lite.week, seenAt: now } };
      expect(service.states().find((s) => s.provider === 'codex')?.reading).toEqual(expected);
      expect(store.latestQuota('codex')).toEqual(expected);
    } finally {
      store.close();
    }
  });

  it('Codex 更新的日志没写套餐时只沿用套餐名，不补旧窗口', () => {
    const read = { ...lite, plan: null, seenAt: now + 1_000 };
    expect(mergeNewestWindows(read, plus)).toEqual({
      ...read, plan: 'Plus', week: { ...read.week, seenAt: read.seenAt },
    });
  });

  it('Codex 只读到旧日志时保留库里的整条读数，包括套餐和各窗口的时间', () => {
    const stored = { ...plus, fiveHour: { usedPercent: 73, resetsAt: now + 60_000, seenAt: now - 2_000 } };
    const older = { ...lite, seenAt: now - 1_000, fiveHour: { usedPercent: 8, resetsAt: now } };
    expect(mergeNewestWindows(older, stored)).toEqual({ ...stored, week: { ...stored.week, seenAt: now } });
    expect(mergeNewestWindows({ ...plus, seenAt: now - 1_000 }, lite)).toEqual({ ...lite, week: { ...lite.week, seenAt: now } });
  });

  it('Codex 降回 Plus 时恢复 5 小时和一周，两个窗口都取新读数', () => {
    expect(mergeNewestWindows(plus, { ...lite, seenAt: now - 1_000 })).toEqual({
      ...plus, fiveHour: { ...plus.fiveHour, seenAt: now }, week: { ...plus.week, seenAt: now },
    });
  });

  it('Claude 只读到一周时更新周额度，保留库里时间更晚的 5 小时', () => {
    const stored: QuotaReading = {
      provider: 'claude', plan: null, seenAt: now,
      fiveHour: { usedPercent: 73, resetsAt: now + 60_000, seenAt: now },
      week: { usedPercent: 25, resetsAt: now + 120_000, seenAt: now - 2_000 },
    };
    const read = { ...stored, fiveHour: null, week: { usedPercent: 50, resetsAt: now + 120_000 }, seenAt: now - 1_000 };
    expect(mergeNewestWindows(read, stored)).toEqual({ ...stored, week: { ...read.week, seenAt: read.seenAt } });
  });
});

it('5 小时和一周分开比新旧：一个窗口这次只读到更旧的，沿用更新的那份（审查第 2 轮第 3 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  const store = memoryStore();
  const service = new QuotaService(setupDeps(dir.path, store, vi.fn<RawRequest>()));
  const file = (name: string, fiveUsed: number, fiveSeen: number, weekUsed: number, weekSeen: number) => writeFile(join(dir.path, name), JSON.stringify({
    schema: 1,
    windows: {
      five_hour: { percentUsed: fiveUsed, resetsAt: resetTime, seenAt: new Date(fiveSeen).toISOString() },
      seven_day: { percentUsed: weekUsed, resetsAt: resetTime, seenAt: new Date(weekSeen).toISOString() },
    },
  }));
  // 第一次：最新的 5 小时是 73%（会话 b），周是 25%
  await file('claude-a.json', 31, now - 60_000, 25, now - 60_000);
  await file('claude-b.json', 73, now - 10_000, 25, now - 60_000);
  await service.refresh(['claude']);
  expect(service.states()[0]?.reading).toMatchObject({ fiveHour: { usedPercent: 73 } });

  // 第二次：会话 b 的文件一时读不到（删掉），会话 a 的周额度更新了
  const { rm } = await import('node:fs/promises');
  await rm(join(dir.path, 'claude-b.json'));
  await file('claude-a.json', 31, now - 60_000, 50, now - 5_000);
  await service.refresh(['claude']);
  expect(service.states()[0]?.reading).toMatchObject({ fiveHour: { usedPercent: 73 }, week: { usedPercent: 50 } });
  expect(store.latestQuota('claude')).toMatchObject({ fiveHour: { usedPercent: 73 }, week: { usedPercent: 50 } });
});

it('逐窗比新旧：周额度比库里的周新、但比库里的 5 小时旧，照样更新；重启（重建服务）后 5 小时也不倒退（修 bug 分支第 1 轮第 3 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  const { UsageStore } = await import('../../../src/core/storage/usage-store');
  const store = UsageStore.open(':memory:');
  const file = (name: string, fiveUsed: number, fiveSeen: number, weekUsed: number, weekSeen: number) => writeFile(join(dir.path, name), JSON.stringify({
    schema: 1,
    windows: {
      five_hour: { percentUsed: fiveUsed, resetsAt: resetTime, seenAt: new Date(fiveSeen).toISOString() },
      seven_day: { percentUsed: weekUsed, resetsAt: resetTime, seenAt: new Date(weekSeen).toISOString() },
    },
  }));
  const { rm } = await import('node:fs/promises');
  await file('claude-a.json', 31, now - 60_000, 25, now - 50_000);
  await file('claude-b.json', 73, now - 10_000, 25, now - 50_000);
  await new QuotaService(setupDeps(dir.path, store, vi.fn<RawRequest>())).refresh(['claude']);
  // 会话 b 的文件读不到了；会话 a 的周额度更新了，但时间仍早于 b 的 5 小时
  await rm(join(dir.path, 'claude-b.json'));
  await file('claude-a.json', 31, now - 60_000, 50, now - 20_000);
  const service = new QuotaService(setupDeps(dir.path, store, vi.fn<RawRequest>()));
  await service.refresh(['claude']);
  expect(service.states()[0]?.reading).toMatchObject({ fiveHour: { usedPercent: 73 }, week: { usedPercent: 50 } });
  expect(store.latestQuota('claude')).toMatchObject({ fiveHour: { usedPercent: 73, seenAt: now - 10_000 }, week: { usedPercent: 50, seenAt: now - 20_000 } });
  store.close();
});

it('同一组家正在查时再调用，返回同一个 Promise（派活单 02 的约定，修 bug 分支第 1 轮第 10 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-service-'));
  const service = new QuotaService(setupDeps(dir.path, memoryStore(), vi.fn<RawRequest>()));
  const a = service.refresh(['claude']);
  expect(service.refresh(['claude'])).toBe(a);
  await a;
  expect(service.refresh(['claude'])).not.toBe(a);
});
