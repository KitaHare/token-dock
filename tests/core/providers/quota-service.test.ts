import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGuardedHttp, type RawRequest } from '../../../src/core/net/guarded-fetch';
import { QuotaService, type QuotaServiceDeps } from '../../../src/core/providers/quota-service';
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
    Array.from({ length: 4 }, () => ({ status: { ok: false, code: 'no-data' }, lastAttemptAt: null })),
  );
  await service.refresh();

  const claude = store.latestQuota('claude');
  expect(claude).toMatchObject({ fiveHour: { usedPercent: 2 }, seenAt: now - 1_000 });
  expect(service.states()).toEqual([
    { provider: 'claude', reading: claude, status: { ok: true }, lastAttemptAt: now },
    { provider: 'codex', reading: null, status: { ok: false, code: 'no-data' }, lastAttemptAt: now },
    { provider: 'gemini', reading: null, status: { ok: false, code: 'not-running' }, lastAttemptAt: now },
    { provider: 'deepseek', reading: oldBalance, status: { ok: false, code: 'network' }, lastAttemptAt: now },
  ]);

  await service.refresh(['deepseek']);
  const balance = { provider: 'deepseek', amount: 9.25, currency: 'CNY', granted: null, toppedUp: null, seenAt: now };
  expect(store.latestBalance()).toEqual(balance);
  expect(service.states()[3]).toEqual({
    provider: 'deepseek', reading: balance, status: { ok: true }, lastAttemptAt: now,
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
    provider: 'deepseek', reading: null, status: { ok: false, code: 'disabled' }, lastAttemptAt: null,
  });

  enabled = true;
  await service.refresh(['deepseek']);
  expect(raw).toHaveBeenCalledTimes(1);
  expect(service.states()[3]?.status).toEqual({ ok: true });
});

it('并行查询选中的家，同时刷新返回同一个 Promise 也不增加请求', async () => {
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
  expect(service.refresh(['claude'])).toBe(refresh);
  await Promise.all([geminiStarted.promise, deepseekStarted.promise]);
  expect(service.refresh()).toBe(refresh);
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
  await refresh;

  const states = service.states();
  expect(states[0]?.lastAttemptAt).toBeNull();
  expect(states[2]).toMatchObject({ reading: { fiveHour: { usedPercent: 50 }, week: { usedPercent: 25 } }, status: { ok: true } });
  expect(states[3]).toMatchObject({ reading: { amount: 9.25 }, status: { ok: true } });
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
  expect(claude?.reading).toEqual(newer);
  expect(store.latestQuota('claude')).toEqual(newer);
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
