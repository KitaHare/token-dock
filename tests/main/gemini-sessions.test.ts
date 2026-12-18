import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getActiveSessions } from '../../src/core/analytics/sessions';
import { UsageStore } from '../../src/core/storage/usage-store';
import type { Tool } from '../../src/core/types';
import { CoreHost, type HostDeps } from '../../src/main/core-host/host';
import { DEFAULT_SETTINGS } from '../../src/shared/contracts';

const start = Date.UTC(2026, 10, 26, 17);
let store: UsageStore;
let host: CoreHost | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  store = UsageStore.open(':memory:');
});

afterEach(() => {
  host?.stop();
  host = undefined;
  store.close();
  vi.useRealTimers();
});

function activate(tool: Tool): void {
  store.upsertSession({
    tool, sessionId: `${tool}-root`, parentSessionId: null, title: `${tool} 标题`,
    firstTs: start - 12_000, lastTs: start - 1, lastModel: null, contextTokens: null, contextLimit: null,
  });
}

function createHost(overrides: Partial<HostDeps> = {}) {
  const logReads: number[] = [];
  const sideReads: { source: string; at: number }[] = [];
  const read = (source: string) => { sideReads.push({ source, at: Date.now() - start }); };
  const sync = vi.fn(async () => { read('summaries'); return { opened: false, updated: 0 }; });
  const poll = vi.fn(async () => { read('conversations'); return { activityChanged: false }; });
  const recentOutput = vi.fn((_now: number) => 6000);
  host = new CoreHost({
    store,
    ingest: {
      runFastPass: async () => {}, runBackfill: async () => {},
      pollActive: async () => { logReads.push(Date.now() - start); },
    },
    quota: { refresh: async () => {}, states: () => [] },
    analytics: {
      overview: () => { throw new Error('未查询概览'); },
      trends: () => { throw new Error('未查询趋势'); },
      share: () => { throw new Error('未查询百分比'); },
      usedModels: () => [], sessions: (tool, now) => getActiveSessions(store, null, tool, now),
    },
    antigravitySummaries: { sync }, antigravity: { poll, recentOutput },
    codexTitles: { sync: async () => { read('codex-titles'); return 0; } },
    geminiSessions: true,
    emit: () => {}, log: () => {},
    ...overrides,
  }, DEFAULT_SETTINGS);
  return { host, logReads, sideReads, sync, poll, recentOutput };
}

it('对话库每 5–6 秒读一次且先读摘要，Codex 标题每 30 秒读一次', async () => {
  const { host, sideReads, logReads } = createHost();
  activate('antigravity');
  await host.start();
  await vi.advanceTimersByTimeAsync(33_000);

  const geminiReads = sideReads.filter(({ source }) => source !== 'codex-titles');
  expect(geminiReads).toEqual([0, 6000, 12_000, 18_000, 24_000, 30_000].flatMap((at) => [
    { source: 'summaries', at }, { source: 'conversations', at },
  ]));
  expect(sideReads.filter(({ source }) => source === 'codex-titles').map(({ at }) => at)).toEqual([0, 30_000]);
  expect(logReads).toEqual([3000, 18_000, 33_000]);
});

it.each(['claude', 'codex'] as const)('%s 有运行会话时每 3 秒读日志', async (tool) => {
  const { host, logReads } = createHost();
  activate('antigravity');
  activate(tool);
  await host.start();
  await vi.advanceTimersByTimeAsync(9000);
  expect(logReads).toEqual([3000, 6000, 9000]);
});

it('手动刷新立即读三个来源，并把 Gemini 速率和运行会话填进快照', async () => {
  const { host, sideReads, recentOutput } = createHost();
  activate('antigravity');
  await host.start();
  await vi.advanceTimersByTimeAsync(1000);
  await host.refreshNow();

  const refresh = sideReads.filter(({ at }) => at === 1000).map(({ source }) => source);
  expect(refresh).toHaveLength(3);
  expect(refresh).toContain('codex-titles');
  expect(refresh.filter((source) => source !== 'codex-titles')).toEqual(['summaries', 'conversations']);
  expect(recentOutput).toHaveBeenLastCalledWith(start + 1000);

  const snapshot = host.snapshot();
  expect(snapshot).toMatchObject({ geminiSessionsIncluded: true, runningSessions: 1, tokensPerSecond: 100 });
  expect(snapshot.providers.find((card) => card.id === 'gemini')).toMatchObject({
    activeSessions: 1, sessions: [{ sessionId: 'antigravity-root', title: 'antigravity 标题' }],
  });
});

it('摘要读取未结束时合并并发刷新，Codex 标题仍可按自己的节拍读', async () => {
  const reads: string[] = [];
  let finishSummary!: () => void;
  const pending = new Promise<void>((resolve) => { finishSummary = resolve; });
  const sync = vi.fn(async () => { reads.push('summary-start'); await pending; reads.push('summary-end'); });
  const poll = vi.fn(async () => { reads.push('conversation'); });
  const { host, sideReads } = createHost({ antigravitySummaries: { sync }, antigravity: { poll } });
  await host.start();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sideReads).toEqual([{ source: 'codex-titles', at: 0 }, { source: 'codex-titles', at: 30_000 }]);
  const refreshes = [host.refreshNow(), host.refreshNow()];
  expect(sync).toHaveBeenCalledOnce();
  expect(poll).not.toHaveBeenCalled();
  finishSummary();
  await Promise.all(refreshes);
  expect(reads).toEqual(['summary-start', 'summary-end', 'conversation']);
});

it('Gemini 已入库的坏步骤时间不影响三家卡片更新', async () => {
  activate('claude');
  activate('codex');
  activate('antigravity');
  store.upsertSession({
    tool: 'antigravity', sessionId: 'bad-gemini-time', parentSessionId: null, title: null,
    firstTs: null, lastTs: 8_640_000_000_001_000, lastModel: null, contextTokens: null, contextLimit: null,
  });
  const log = vi.fn();
  const { host } = createHost({ log });
  await host.start();
  await host.refreshNow();

  const snapshot = host.snapshot();
  expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/统计出错|RangeError/));
  expect(snapshot.runningSessions).toBe(3);
  for (const [id, sessionId] of [
    ['claude', 'claude-root'], ['codex', 'codex-root'], ['gemini', 'antigravity-root'],
  ]) {
    expect(snapshot.providers.find((card) => card.id === id)).toMatchObject({
      activeSessions: 1, sessions: [{ sessionId }],
    });
  }
});

it('Gemini 会话关闭时不读摘要，继续读对话和显示速率', async () => {
  const { host, sync, poll } = createHost({ geminiSessions: false });
  activate('antigravity');
  await host.start();
  await vi.advanceTimersByTimeAsync(6000);
  await host.refreshNow();
  expect(sync).not.toHaveBeenCalled();
  expect(poll.mock.calls.length).toBeGreaterThanOrEqual(2);

  const snapshot = host.snapshot();
  expect(snapshot).toMatchObject({ geminiSessionsIncluded: false, runningSessions: 0, tokensPerSecond: 100 });
  expect(snapshot.providers.find((card) => card.id === 'gemini')).toMatchObject({ activeSessions: 0, sessions: [] });
});

it('Zed 对话库每 15 秒读一次，手动刷新也读', async () => {
  const reads: number[] = [];
  const zed = { poll: vi.fn(async () => { reads.push(Date.now() - start); return { activityChanged: false }; }) };
  const { host } = createHost({ zed });
  await host.start();
  await vi.advanceTimersByTimeAsync(31_000);
  expect(reads).toEqual([0, 15_000, 30_000]);

  await host.refreshNow();
  expect(reads).toEqual([0, 15_000, 30_000, 31_000]);
});

it('Zed 读出错只记日志，不影响别的来源', async () => {
  const logs: string[] = [];
  const zed = { poll: vi.fn(async () => { throw new TypeError('坏了'); }) };
  const { host, sideReads } = createHost({ zed, log: (line) => logs.push(line) });
  await host.start();
  await vi.advanceTimersByTimeAsync(1000);
  expect(logs.some((line) => line.startsWith('读 Zed 对话出错'))).toBe(true);
  expect(sideReads.some(({ source }) => source === 'conversations')).toBe(true);
});
