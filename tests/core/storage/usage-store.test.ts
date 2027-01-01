import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageStore, type FileCursor } from '../../../src/core/storage/usage-store';
import type { BalanceReading, QuotaReading, SessionInfo, UsageEvent } from '../../../src/core/types';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

/** 第 3 版起库里存了每个窗口自己的读数时间；没单独给的就是整条的 seenAt。 */
function withWindowTimes(q: QuotaReading): QuotaReading {
  const w = (x: QuotaReading['fiveHour']) => (x ? { ...x, seenAt: x.seenAt ?? q.seenAt } : null);
  return { ...q, fiveHour: w(q.fiveHour), week: w(q.week) };
}

const event: UsageEvent = {
  tool: 'claude', key: 'reply', sessionId: 'session', ts: 150, model: 'test-model',
  uncachedInput: 3, cacheWrite5m: 5, cacheWrite1h: 7, cacheRead: 11, output: 13, reasoning: 4,
};
const session: SessionInfo = {
  tool: 'claude', sessionId: 'session', parentSessionId: null, title: '测试标题',
  firstTs: 100, lastTs: 200, lastModel: 'test-model', contextTokens: 30, contextLimit: 500,
};

describe('UsageStore', () => {
  let directory: string;
  let store: UsageStore;

  beforeEach(() => {
    directory = makeTempDirectory();
    store = UsageStore.open(resolve(directory, 'usage.db'));
  });

  afterEach(() => {
    store.close();
    removeTempDirectory(directory);
  });

  it('按工具和回复去重，保留较早时间与各项最大用量', () => {
    expect(store.upsertEvents([event, { ...event, tool: 'codex', ts: 200 }])).toBe(2);
    expect(store.upsertEvents([{ ...event, ts: 100, uncachedInput: 17, output: 2, reasoning: 9 }])).toBe(0);

    expect(store.sumByTool(100, 200)).toEqual({
      claude: {
        uncachedInput: 17, cacheWrite5m: 5, cacheWrite1h: 7, cacheRead: 11,
        output: 13, reasoning: 9, total: 53, events: 1,
      },
      codex: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
      antigravity: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
      zed: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
      dsh: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
      grok: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
      kimi: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
      glm: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
      minimax: {
        uncachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
        output: 0, reasoning: 0, total: 0, events: 0,
      },
    });
    expect(store.outputBetween(100, 101)).toBe(13);
    expect(store.outputBetween(101, 200)).toBe(0);
    expect(store.sumByTool(200, 201).codex.events).toBe(1);
  });

  it('Grok 按会话查用量时用会话索引同时定位工具和会话', () => {
    const { tool, ...row } = event;
    store.upsertEvents([
      { ...row, tool: 'grok' },
      { ...row, tool, key: 'other-tool' },
      { ...row, tool: 'grok', key: 'other-session', sessionId: 'other' },
    ]);
    expect(store.eventsOfSession('grok', row.sessionId)).toEqual([row]);

    // 直接检查实际预编译的语句，避免测试另写一份 SQL。
    const sql = store['statements'].eventsOfSession.sourceSQL;
    const plan = store['db'].prepare(`EXPLAIN QUERY PLAN ${sql}`).all('grok', row.sessionId);
    expect(plan).toMatchObject([{
      detail: expect.stringContaining('SEARCH usage_events USING INDEX usage_events_session (tool=? AND sessionId=?)'),
    }]);
    expect(sql).toContain('INDEXED BY usage_events_session');
  });

  it('合并会话首尾时间、父会话和最近的非空信息', () => {
    store.upsertSession(session);
    store.upsertSession({
      ...session, firstTs: 180, lastTs: 300, title: null, lastModel: 'new-model',
      contextTokens: null, contextLimit: 700,
    });
    store.upsertSession({
      ...session, firstTs: 80, lastTs: 150, parentSessionId: 'parent', title: '旧标题', contextTokens: 5,
    });

    expect(store.sessionsActiveSince(300)).toEqual([{
      ...session, firstTs: 80, lastTs: 300, parentSessionId: 'parent', lastModel: 'new-model', contextLimit: 700,
    }]);
    expect(store.sessionsActiveSince(301)).toEqual([]);
  });

  it('时钟回拨两天后重开库，保留三家的会话首尾时间', () => {
    const now = Date.UTC(2026, 10, 25, 22);
    const firstTs = now - 30_000;
    const tools = ['claude', 'codex', 'antigravity'] as const;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now);
      for (const tool of tools) store.upsertSession({ ...session, tool, firstTs, lastTs: now });

      store.close();
      vi.setSystemTime(now - 2 * 86_400_000);
      store = UsageStore.open(resolve(directory, 'usage.db'));

      for (const tool of tools) {
        expect.soft(store.rootSessionDetails(tool, session.sessionId).firstTs, tool).toBe(firstTs);
        expect.soft(store.sessionLastTs(tool, session.sessionId), tool).toBe(now);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('事务失败时一起回滚事件、会话和游标，之后仍可写入', () => {
    const cursor: FileCursor = {
      path: resolve(directory, 'fake.jsonl'), tool: 'claude', headHash: '0'.repeat(64),
      offset: 12, size: 15, mtimeMs: 123.5, state: null, lastEventTs: 150,
    };
    expect(() => store.transaction(() => {
      store.upsertEvents([event]);
      store.upsertSession(session);
      store.setCursor(cursor);
      throw new Error('测试回滚');
    })).toThrow('测试回滚');

    expect(store.sumByTool(0, 300).claude.events).toBe(0);
    expect(store.sessionsActiveSince(0)).toEqual([]);
    expect(store.getCursor(cursor.path)).toBeNull();

    store.transaction(() => {
      store.upsertEvents([event]);
      store.upsertSession(session);
      store.setCursor(cursor);
    });
    expect(store.sumByTool(0, 300).claude.events).toBe(1);
    expect(store.sessionsActiveSince(0)).toEqual([session]);
    expect(store.getCursor(cursor.path)).toEqual(cursor);
    expect(store.listCursors('claude')).toEqual([cursor]);
    expect(store.listCursors('codex')).toEqual([]);
  });

  it('额度只在值变化时保留新快照，重开后仍能读到最新时间', () => {
    const quota: QuotaReading = {
      provider: 'codex', fiveHour: { usedPercent: 2.5, resetsAt: null },
      week: { usedPercent: 8, resetsAt: 2000 }, plan: 'Plus', seenAt: 100,
    };
    expect(store.latestQuota('codex')).toBeNull();
    store.saveQuota(quota);
    store.saveQuota({ ...quota, seenAt: 99, week: null });
    expect(store.latestQuota('codex')).toEqual(withWindowTimes(quota));

    const refreshed = { ...quota, seenAt: 200 };
    store.saveQuota(refreshed);
    expect(store.latestQuota('codex')).toEqual(withWindowTimes(refreshed));

    const changed = { ...quota, fiveHour: { usedPercent: 2.5, resetsAt: 3000 }, seenAt: 300 };
    const changedPlan = { ...changed, plan: null, seenAt: 400 };
    store.saveQuota(changed);
    store.saveQuota(changedPlan);
    const claude: QuotaReading = { provider: 'claude', fiveHour: null, week: null, plan: null, seenAt: 450 };
    store.saveQuota(claude);

    const file = resolve(directory, 'usage.db');
    store.close();
    store = UsageStore.open(file);
    expect(store.latestQuota('codex')).toEqual(withWindowTimes(changedPlan));
    expect(store.latestQuota('claude')).toEqual(withWindowTimes(claude));
    expect(store.latestQuota('gemini')).toBeNull();

    const database = new DatabaseSync(file, { readOnly: true });
    try {
      expect(database.prepare('SELECT COUNT(*) AS count FROM quota_snapshots WHERE provider = ?')
        .get('codex')?.count).toBe(3);
    } finally {
      database.close();
    }
  });

  it('余额拒收更早的读数，同值合并，变化保留历史', () => {
    const balance: BalanceReading = {
      provider: 'deepseek', amount: 12.5, currency: 'CNY', granted: null, toppedUp: 10, seenAt: 100,
    };
    expect(store.latestBalance()).toBeNull();
    store.saveBalance(balance);
    store.saveBalance({ ...balance, seenAt: 99, currency: 'USD' });
    expect(store.latestBalance()).toEqual(balance);

    const refreshed = { ...balance, seenAt: 200 };
    store.saveBalance(refreshed);
    expect(store.latestBalance()).toEqual(refreshed);

    const changed = { ...refreshed, toppedUp: null, seenAt: 300 };
    store.saveBalance(changed);
    expect(store.latestBalance()).toEqual(changed);

    const database = new DatabaseSync(resolve(directory, 'usage.db'), { readOnly: true });
    try {
      expect(database.prepare('SELECT COUNT(*) AS count FROM balances').get()?.count).toBe(2);
    } finally {
      database.close();
    }
  });
});
