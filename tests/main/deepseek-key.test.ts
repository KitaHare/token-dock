import { beforeEach, expect, it } from 'vitest';
import { pickDeepSeekKey, resetDeepSeekKeyOrigin, type RegistryRead } from '../../src/main/deepseek-key';

beforeEach(() => resetDeepSeekKeyOrigin());

it('以注册表的当前值为准：用户删掉环境变量后不再用启动时继承的 Key（审查第 1 轮第 6 条）', () => {
  let reg: RegistryRead = { ok: true, value: 'fake-key-1' };
  const read = () => reg;
  expect(pickDeepSeekKey(read, 'fake-key-1')).toBe('fake-key-1');
  reg = { ok: true, value: 'fake-key-2' };
  expect(pickDeepSeekKey(read, 'fake-key-1')).toBe('fake-key-2');
  reg = { ok: true, value: null };
  expect(pickDeepSeekKey(read, 'fake-key-1')).toBeNull();
});

it('Key 是命令行注入的（注册表里没有）时照用；注册表读不了时退回进程环境', () => {
  expect(pickDeepSeekKey(() => ({ ok: true, value: null }), 'fake-injected')).toBe('fake-injected');
  resetDeepSeekKeyOrigin();
  expect(pickDeepSeekKey(() => ({ ok: false }), 'fake-env')).toBe('fake-env');
  resetDeepSeekKeyOrigin();
  expect(pickDeepSeekKey(() => ({ ok: true, value: null }), undefined)).toBeNull();
});
