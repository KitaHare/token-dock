import { expect, it } from 'vitest';
import { getActiveSessions } from '../../../src/core/analytics/sessions';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { SessionInfo } from '../../../src/core/types';

// 第 11 轮验收 B-4、E-3：Gemini 子对话最近 1 分钟的输出并到根会话那一行（只认一层）。
const now = +new Date(2026, 11, 5, 12);

function gemini(sessionId: string, lastTs: number, parentSessionId: string | null = null): SessionInfo {
  return {
    tool: 'antigravity', sessionId, parentSessionId, firstTs: now - 600_000, lastTs,
    title: null, lastModel: 'gemini-fixture', contextTokens: null, contextLimit: null,
  };
}

function withStore(run: (store: UsageStore) => void): void {
  const store = UsageStore.open(':memory:');
  try { run(store); } finally { store.close(); }
}

it('B-4 根会话有两个子对话在输出：根会话那一行含子对话输出，子对话不单独成行；没有子对话的照旧', () => {
  withStore((store) => {
    store.upsertSession(gemini('R', now - 3_000));
    store.upsertSession(gemini('C1', now - 1_000, 'R'));
    store.upsertSession(gemini('C2', now - 2_000, 'R'));
    store.upsertSession(gemini('S', now - 4_000));
    const recent = new Map([['R', 120], ['C1', 180], ['C2', 60], ['S', 150]]);
    const result = getActiveSessions(store, null, 'antigravity', now, recent);
    expect(result.total).toBe(2);
    expect(result.list.map(({ sessionId, tokensPerSecond, subagents }) => ({ sessionId, tokensPerSecond, subagents }))).toEqual([
      { sessionId: 'R', tokensPerSecond: 6, subagents: 2 },
      { sessionId: 'S', tokensPerSecond: Math.round(150 / 60), subagents: 0 },
    ]);
  });
});

it('E-3 A 根会话自己没输出、子对话在输出：根会话那一行按子对话算', () => {
  withStore((store) => {
    store.upsertSession(gemini('R', now - 200_000));
    store.upsertSession(gemini('C1', now - 1_000, 'R'));
    const result = getActiveSessions(store, null, 'antigravity', now, new Map([['C1', 300]]));
    expect(result.list.map(({ sessionId, tokensPerSecond }) => ({ sessionId, tokensPerSecond }))).toEqual([
      { sessionId: 'R', tokensPerSecond: 5 },
    ]);
  });
});

it('E-3 B 子对话的父会话不在库里：不报错，那一行的数都是有效数字', () => {
  withStore((store) => {
    store.upsertSession(gemini('C2', now - 1_000, 'R_gone'));
    const result = getActiveSessions(store, null, 'antigravity', now, new Map([['C2', 180]]));
    expect(result.total).toBe(1);
    const [row] = result.list;
    expect(row).toMatchObject({ sessionId: 'R_gone', title: null, tokensPerSecond: 3, subagents: 1, isRunning: true });
    expect(Number.isFinite(row!.totalTokens)).toBe(true);
    expect(Number.isNaN(Date.parse(row!.startedAt))).toBe(false);
  });
});

it('E-3 C 两层嵌套：孙对话只并到它的直接父对话，不往上递归', () => {
  withStore((store) => {
    store.upsertSession(gemini('R', now - 3_000));
    store.upsertSession(gemini('C1', now - 2_000, 'R'));
    store.upsertSession(gemini('G', now - 1_000, 'C1'));
    const result = getActiveSessions(store, null, 'antigravity', now, new Map([['R', 60], ['C1', 120], ['G', 240]]));
    expect(result.list.map(({ sessionId, tokensPerSecond }) => ({ sessionId, tokensPerSecond }))).toEqual([
      { sessionId: 'C1', tokensPerSecond: 4 },
      { sessionId: 'R', tokensPerSecond: 3 },
    ]);
  });
});
