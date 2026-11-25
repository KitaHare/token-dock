import { beforeEach, expect, it } from 'vitest';
import { noteDeepSeekKeyOrigin, pickDeepSeekKey, resetDeepSeekKeyOrigin, type RegistryRead } from '../../src/main/deepseek-key';

beforeEach(() => resetDeepSeekKeyOrigin());

it('以注册表的当前值为准：用户删掉环境变量后不再用启动时继承的 Key（审查第 1 轮第 6 条）', () => {
  let reg: RegistryRead = { ok: true, value: 'fake-key-1' };
  const read = () => reg;
  noteDeepSeekKeyOrigin(read, 'fake-key-1');
  expect(pickDeepSeekKey(read, 'fake-key-1')).toBe('fake-key-1');
  reg = { ok: true, value: 'fake-key-2' };
  expect(pickDeepSeekKey(read, 'fake-key-1')).toBe('fake-key-2');
  reg = { ok: true, value: null };
  expect(pickDeepSeekKey(read, 'fake-key-1')).toBeNull();
});

it('启动后、第一次查余额前删掉或换掉变量，也不用旧 Key（审查第 2 轮第 4 条）', () => {
  let reg: RegistryRead = { ok: true, value: 'fake-old' };
  const read = () => reg;
  noteDeepSeekKeyOrigin(read, 'fake-old'); // 启动时：继承来的
  reg = { ok: true, value: null }; // 第一次查之前用户删了
  expect(pickDeepSeekKey(read, 'fake-old')).toBeNull();
  reg = { ok: true, value: 'fake-new' }; // 又换了一个
  expect(pickDeepSeekKey(read, 'fake-old')).toBe('fake-new');
  reg = { ok: true, value: null };
  expect(pickDeepSeekKey(read, 'fake-old')).toBeNull();
});

it('另外注入的 Key（注册表里没有）照用；没判断过来历时以注册表为准；注册表读不了时退回进程环境', () => {
  noteDeepSeekKeyOrigin(() => ({ ok: true, value: null }), 'fake-injected');
  expect(pickDeepSeekKey(() => ({ ok: true, value: null }), 'fake-injected')).toBe('fake-injected');
  resetDeepSeekKeyOrigin();
  expect(pickDeepSeekKey(() => ({ ok: true, value: null }), 'fake-unknown')).toBeNull();
  expect(pickDeepSeekKey(() => ({ ok: false }), 'fake-env')).toBe('fake-env');
  expect(pickDeepSeekKey(() => ({ ok: true, value: null }), undefined)).toBeNull();
});
