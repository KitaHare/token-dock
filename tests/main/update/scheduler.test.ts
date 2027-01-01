import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseTestSchedule, UpdateScheduler } from '../../../src/main/update/scheduler';
import type { SilentResult } from '../../../src/main/update/service';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const start = Date.UTC(2026, 11, 20);
const version = '0.7.1';
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => vi.useRealTimers());

function setup(options: Partial<Parameters<UpdateScheduler['start']>[0]> = {}, schedule?: string) {
  const service = {
    checkSilently: vi.fn<() => Promise<SilentResult>>(async () => ({ kind: 'success', checkedAt: Date.now() })),
    restoreKnownVersion: vi.fn(),
    setAutoCheckUpdates: vi.fn(),
  };
  const waits: number[] = [];
  const scheduler = new UpdateScheduler({
    service,
    now: Date.now,
    setTimer(callback, ms) {
      waits.push(ms);
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    log: vi.fn(),
    timing: parseTestSchedule(schedule),
  });
  scheduler.start({
    enabled: true, packaged: true, loopback: false, verifying: false, openedForFailure: false,
    record: { lastCheckedAt: null, latestVersion: null }, ...options,
  });
  return { scheduler, ...service, waits };
}

it('启动 30 秒后检查，周期从拿到结果起算，每段计时不超过一小时', async () => {
  const { checkSilently, waits } = setup();
  checkSilently.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return { kind: 'success', checkedAt: Date.now() };
  });
  await advance(29_999);
  expect(checkSilently).not.toHaveBeenCalled();
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(DAY + 1_999);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(DAY);
  expect(checkSilently).toHaveBeenCalledTimes(3);
  expect(Math.max(...waits)).toBe(HOUR);
});

it.each([
  { age: 0, delay: DAY },
  { age: 6 * HOUR - 1, delay: 18 * HOUR + 1 },
  { age: 6 * HOUR, delay: 30_000 },
  { age: DAY + HOUR, delay: 30_000 },
  { age: -HOUR, delay: 30_000 },
])('距上次成功 $age 毫秒：立即恢复版本，等 $delay 毫秒检查', async ({ age, delay }) => {
  const { checkSilently, restoreKnownVersion } = setup({ record: { lastCheckedAt: start - age, latestVersion: version } });
  expect(restoreKnownVersion).toHaveBeenCalledExactlyOnceWith(version);
  await advance(delay - 1);
  expect(checkSilently).not.toHaveBeenCalled();
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
});

it.each([{ verifying: true }, { openedForFailure: true }])('更新后特殊启动 %j 不做启动检查，保留周期', async (options) => {
  const { checkSilently, restoreKnownVersion } = setup({
    ...options, record: { lastCheckedAt: start - 8 * HOUR, latestVersion: version },
  });
  expect(restoreKnownVersion).toHaveBeenCalledExactlyOnceWith(version);
  await advance(16 * HOUR - 1);
  expect(checkSilently).not.toHaveBeenCalled();
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
});

it('开发版不开计时器，切换开关也不会联网；接上假 GitHub 的测试版可以查', async () => {
  const dev = setup({ packaged: false });
  dev.scheduler.setEnabled(false);
  dev.scheduler.setEnabled(true);
  await advance(2 * DAY);
  expect(dev.checkSilently).not.toHaveBeenCalled();
  const test = setup({ packaged: false, loopback: true }, 'startup=3,cooldown=20,period=60,retry=10,resume=3');
  test.checkSilently.mockResolvedValueOnce({ kind: 'incomplete' });
  await advance(2_999);
  expect(test.checkSilently).not.toHaveBeenCalled();
  await advance(1);
  expect(test.checkSilently).toHaveBeenCalledTimes(1);
  await advance(10_000);
  expect(test.checkSilently).toHaveBeenCalledTimes(2);
  await advance(60_000);
  expect(test.checkSilently).toHaveBeenCalledTimes(3);
});

it.each([
  'startup=1', 'startup=1,cooldown=20,period=0,retry=5,resume=1',
  'startup=3,cooldown=10,period=20,retry=3,retry=1', 'startup=1,cooldown=10,period=1.5,retry=1,resume=1',
  'startup=1,cooldown=20,period=60,retry=1,resume=1,other=2',
])('缩短时长格式错误整组忽略 %s', async (value) => {
  const { checkSilently } = setup({ loopback: true }, value);
  await advance(29_999);
  expect(checkSilently).not.toHaveBeenCalled();
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
});

it('关着自动检查时只读版本，打开后按上次成功计算；超过冷却或从没查过等 30 秒', async () => {
  const { scheduler, checkSilently, restoreKnownVersion, setAutoCheckUpdates } = setup({
    enabled: false, record: { lastCheckedAt: start - HOUR, latestVersion: version },
  });
  expect(restoreKnownVersion).toHaveBeenCalledExactlyOnceWith(version);
  await advance(HOUR);
  scheduler.setEnabled(true);
  expect(setAutoCheckUpdates).toHaveBeenLastCalledWith(true);
  await advance(21 * HOUR);
  expect(checkSilently).not.toHaveBeenCalled();
  scheduler.setEnabled(false);
  expect(setAutoCheckUpdates).toHaveBeenLastCalledWith(false);
  await advance(2 * DAY);
  expect(checkSilently).not.toHaveBeenCalled();
  scheduler.setEnabled(true);
  await advance(29_999);
  expect(checkSilently).not.toHaveBeenCalled();
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  scheduler.dispose();
  const fresh = setup({ enabled: false });
  await advance(2 * DAY);
  expect(fresh.checkSilently).not.toHaveBeenCalled();
  fresh.scheduler.setEnabled(true);
  await advance(30_000);
  expect(fresh.checkSilently).toHaveBeenCalledTimes(1);
});

it('暂停时没有检查，越过截止时间在唤醒 30 秒后补查，未到期仍按原计划', async () => {
  const { scheduler, checkSilently } = setup();
  await advance(10_000);
  scheduler.setActive(false);
  await advance(10_000);
  scheduler.setActive(true);
  await advance(10_000);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  scheduler.setActive(false);
  vi.setSystemTime(Date.now() + 3 * DAY);
  await advance(2 * HOUR);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  scheduler.setActive(true);
  await advance(29_999);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(DAY);
  expect(checkSilently).toHaveBeenCalledTimes(3);
});

it('墙上时间跳过截止时间时下一段结束即查，不重复补查；倒退到上次成功之前则冷却失效', async () => {
  const { checkSilently } = setup({ record: { lastCheckedAt: start, latestVersion: null } });
  vi.setSystemTime(start + 3 * DAY);
  await advance(HOUR);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  vi.setSystemTime(start);
  await advance(HOUR + 29_999);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
});

it.each([
  { reset: null, delay: 300_000 },
  { reset: -1, delay: 300_000 },
  { reset: 2 * HOUR + 1, delay: 300_000 },
  { reset: 90_000, delay: 150_000 },
  { reset: 2 * HOUR, delay: 2 * HOUR + 60_000 },
])('失败后重置时间偏移 $reset，只在 $delay 毫秒后补查一次，再失败等下一周期', async ({ reset, delay }) => {
  const { checkSilently } = setup();
  checkSilently.mockResolvedValue({ kind: 'failure', resetAt: reset === null ? null : start + 30_000 + reset });
  await advance(30_000 + delay - 1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(DAY - 1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(3);
});

const retryAt = start + 30_000 + 5 * MINUTE;
it.each([
  { resetAt: start + 65 * MINUTE, next: start + 66 * MINUTE },
  { resetAt: retryAt + 2 * HOUR, next: retryAt + 2 * HOUR + MINUTE },
  { resetAt: start + 6 * MINUTE, next: start + 10 * MINUTE },
  { resetAt: undefined, next: start + 10 * MINUTE },
  { resetAt: retryAt - 1, next: start + 10 * MINUTE },
  { resetAt: retryAt + 2 * HOUR + 1, next: start + 10 * MINUTE },
])('补查失败，重置时间为 $resetAt 时，下一周期到 $next 才发请求', async ({ resetAt, next }) => {
  const { checkSilently } = setup({ record: { lastCheckedAt: start - DAY + 10 * MINUTE, latestVersion: null } });
  checkSilently.mockResolvedValueOnce({ kind: 'failure' }).mockResolvedValueOnce({ kind: 'failure', resetAt });
  await advance(30_000);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(5 * MINUTE);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(next - retryAt - 1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(3);
});

it.each([
  { reopen: 410_000, next: 66 * MINUTE },
  { reopen: 66 * MINUTE - 10_000, next: 66 * MINUTE + 20_000 },
])('补查限流后在第 $reopen 毫秒重开，等到启动延迟和限流都结束才检查', async ({ reopen, next }) => {
  const { scheduler, checkSilently } = setup({ record: { lastCheckedAt: start - DAY + 10 * MINUTE, latestVersion: null } });
  checkSilently.mockResolvedValueOnce({ kind: 'failure' }).mockResolvedValueOnce({ kind: 'failure', resetAt: start + 65 * MINUTE });
  await advance(400_000);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  scheduler.setEnabled(false);
  await advance(reopen - 400_000);
  scheduler.setEnabled(true);
  await advance(next - reopen - 1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(3);
});

it('缓存的版本缺附件，5 分钟后只补查一次，再缺附件仍按上次成功的周期查', async () => {
  const { checkSilently } = setup({ record: { lastCheckedAt: start - 8 * HOUR, latestVersion: '0.7.2' } });
  checkSilently.mockResolvedValue({ kind: 'incomplete' });
  await advance(30_000 + 300_000 - 1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(16 * HOUR - 30_000 - 300_000 - 1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(3);
});

it('补查成功重新计算周期；关开关再开不会把失败记进冷却', async () => {
  const { scheduler, checkSilently } = setup();
  checkSilently.mockResolvedValueOnce({ kind: 'failure' }).mockResolvedValueOnce({ kind: 'failure' });
  await advance(30_000);
  scheduler.setEnabled(false);
  scheduler.setEnabled(true);
  await advance(30_000);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  await advance(300_000);
  expect(checkSilently).toHaveBeenCalledTimes(3);
  await advance(DAY - 1);
  expect(checkSilently).toHaveBeenCalledTimes(3);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(4);
});

it('一键更新中到期不查，取消后重排；手动检查已明确版本则按该次成功时间算周期', async () => {
  const { scheduler, checkSilently } = setup();
  scheduler.onManualUpdate(true);
  await advance(60_000);
  expect(checkSilently).not.toHaveBeenCalled();
  scheduler.onManualUpdate(false);
  await advance(30_000);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(HOUR);
  scheduler.onManualUpdate(true);
  const checkedAt = Date.now();
  await advance(HOUR);
  scheduler.onManualUpdate(false, checkedAt);
  await advance(DAY - HOUR - 1);
  expect(checkSilently).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(checkSilently).toHaveBeenCalledTimes(2);
});

it('在途检查完成时已经关过开关，旧结果不改新计划；退出后不再查', async () => {
  const { scheduler, checkSilently } = setup();
  let finish!: () => void;
  checkSilently.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ kind: 'failure' });
  }));
  await advance(30_000);
  scheduler.setEnabled(false);
  scheduler.setEnabled(true);
  finish();
  await advance(30_000);
  expect(checkSilently).toHaveBeenCalledTimes(2);
  scheduler.dispose();
  await advance(2 * DAY);
  expect(checkSilently).toHaveBeenCalledTimes(2);
});
