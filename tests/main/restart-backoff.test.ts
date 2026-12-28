import { expect, it } from 'vitest';
import { RESTART_SLOW_MS, RESTART_STABLE_MS, RestartBackoff } from '../../src/main/restart-backoff';

it('连续退出时先快后慢、一直不放弃；稳定跑过 10 分钟后从头算', () => {
  let now = 0;
  const backoff = new RestartBackoff([2_000, 4_000], () => now);
  backoff.started();
  expect([backoff.nextDelay(), backoff.nextDelay(), backoff.nextDelay(), backoff.nextDelay()])
    .toEqual([2_000, 4_000, RESTART_SLOW_MS, RESTART_SLOW_MS]);

  backoff.started();
  now += RESTART_STABLE_MS - 1;
  expect(backoff.nextDelay()).toBe(RESTART_SLOW_MS);
  backoff.started();
  now += RESTART_STABLE_MS;
  expect(backoff.nextDelay()).toBe(2_000);
});

it('查询提前唤醒后等满 5 分钟才再放行，期间的拒绝和短暂重启都不改起算时间', () => {
  let now = 0;
  const backoff = new RestartBackoff([2_000], () => now);
  expect(backoff.allowQueryWake()).toBe(true);
  backoff.started();
  now += 100;
  expect(backoff.nextDelay()).toBe(2_000);
  expect(backoff.allowQueryWake()).toBe(false);
  now = RESTART_SLOW_MS - 1;
  expect(backoff.allowQueryWake()).toBe(false);
  now += 1;
  expect(backoff.allowQueryWake()).toBe(true);
  expect(backoff.allowQueryWake()).toBe(false);
});

it('稳定运行满 10 分钟时，退出退避和查询唤醒记录一起清零', () => {
  let now = 0;
  const backoff = new RestartBackoff([2_000], () => now);
  expect(backoff.nextDelay()).toBe(2_000);
  backoff.started();
  now = RESTART_STABLE_MS - 1;
  // 在稳定期末尾记一次，区分主动清零和自然过期。
  expect(backoff.allowQueryWake()).toBe(true);
  now += 1;
  expect(backoff.nextDelay()).toBe(2_000);
  expect(backoff.allowQueryWake()).toBe(true);
});
