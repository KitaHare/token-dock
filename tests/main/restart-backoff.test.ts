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
