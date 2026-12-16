// 第 17 轮 17-fix-codex-pro：套餐没有 5 小时限制（Codex Pro / Pro Lite）时，界面只按一周显示（BUGFIX.md B-1 至 B-3、B-5）。
import { describe, expect, it } from 'vitest';
import type { ProviderCard, QuotaWindow } from '../../src/shared/contracts';
import { noFiveHour, resetLine, srText } from '../../src/renderer/src/text';

const now = Date.parse('2026-12-16T09:00:00Z');
const win = (remainingPercent: number): QuotaWindow => ({
  remainingPercent,
  resetsAt: '2026-12-20T00:00:00.000Z',
  isReset: false,
  isLow: false,
  seenAt: '2026-12-16T08:59:00.000Z',
});

function codex(extra: Partial<ProviderCard>): ProviderCard {
  return {
    id: 'codex',
    displayName: 'GPT',
    plan: 'Pro Lite',
    status: 'live',
    issue: null,
    notice: null,
    updatedAt: '2026-12-16T08:59:00.000Z',
    today: { tokens: null, costUsd: null, unpricedModels: [] },
    month: { tokens: null, costUsd: null, unpricedModels: [] },
    activeSessions: 0,
    sessions: [],
    resets: null,
    ...extra,
  };
}

describe('没有 5 小时限制的套餐', () => {
  it('读到了一周、没有 5 小时 → 算没有 5 小时限制，读屏说明不写「5 小时剩」', () => {
    const card = codex({ week: win(86) });
    expect(noFiveHour(card)).toBe(true);
    const text = srText(card, now, 60);
    expect(text).toContain('没有 5 小时限制');
    expect(text).toContain('一周剩 86%');
    expect(text).not.toContain('5 小时剩');
  });

  it('两个窗口都有（Plus）→ 照旧', () => {
    const card = codex({ plan: 'Plus', fiveHour: win(40), week: win(86) });
    expect(noFiveHour(card)).toBe(false);
    expect(srText(card, now, 60)).toContain('5 小时剩 40%');
  });

  it('读取中、从没读到时不算', () => {
    expect(noFiveHour(codex({ status: 'loading' }))).toBe(false);
    expect(noFiveHour(codex({ status: 'never', week: undefined }))).toBe(false);
  });
});

describe('没有 5 小时限制时周额度过了重置时间', () => {
  it('好久没用（顶部已有提示）时周额度下面只写短句，不和顶部提示重复', () => {
    const card = codex({ status: 'stale', issue: 'idle', week: { ...win(100), isReset: true } });
    expect(resetLine(card, 'week', now)).toBe('已过重置时间');
  });

  it('刚用过、顶部没有提示时照旧写完整的一句', () => {
    const card = codex({ week: { ...win(100), isReset: true } });
    expect(resetLine(card, 'week', now)).toBe('已过重置时间，下次使用 Codex 时更新');
  });
});

describe('Claude 只读到一个窗口、好久没用且已过重置时间（审查第 1 轮第 2 条）', () => {
  const empty: QuotaWindow = { remainingPercent: null, resetsAt: null, isReset: false, isLow: false, seenAt: '2026-12-16T07:00:00.000Z' };
  const claude = (extra: Partial<ProviderCard>) => codex({ id: 'claude', displayName: 'Claude', plan: 'Pro', status: 'stale', issue: 'idle', ...extra });

  it('只有一周：周额度下面只写短句（读屏不重复见 no-five-hour-render.test.ts）', () => {
    const card = claude({ fiveHour: empty, week: { ...win(100), isReset: true } });
    expect(resetLine(card, 'week', now)).toBe('已过重置时间');
  });

  it('只有 5 小时：同样只写短句', () => {
    const card = claude({ fiveHour: { ...win(100), isReset: true }, week: empty });
    expect(resetLine(card, 'fiveHour', now)).toBe('已过重置时间');
  });
});
