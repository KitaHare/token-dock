import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import {
  isEnvKeyInjected,
  parseDshDeepSeekKey,
  pickDeepSeekKey,
  readDshDeepSeekKey,
  resetDeepSeekKeyOrigin,
  setDeepSeekKeyInjected,
  type RegistryRead,
} from '../../src/main/deepseek-key';

const noteDeepSeekKeyOrigin = (read: () => RegistryRead, env: string | undefined) => setDeepSeekKeyInjected(isEnvKeyInjected(read, env));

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

it('数据核心重启后沿用 TokenDock 启动时的判断：继承来的 Key 删掉后不再用（修 bug 分支第 1 轮第 1 条）', () => {
  let reg: RegistryRead = { ok: true, value: 'fake-inherited' };
  const read = () => reg;
  const injected = isEnvKeyInjected(read, 'fake-inherited'); // 主进程启动时判断
  reg = { ok: true, value: null }; // 用户删了变量
  // 数据核心重启：拿到的是主进程启动时的判断，而不是现在重新判断（现在判断会把旧值误认成注入的）
  setDeepSeekKeyInjected(injected);
  expect(pickDeepSeekKey(read, 'fake-inherited')).toBeNull();
  expect(isEnvKeyInjected(read, 'fake-inherited')).toBe(true); // 说明重新判断确实会误判
});

it('只从 DSH .credentials.yaml 顶层 refs 解析 DEEPSEEK_API_KEY，兼容引号与注释并忽略其他段', () => {
  expect(parseDshDeepSeekKey([
    'version: 1',
    'records:',
    '  DEEPSEEK_API_KEY: wrong-section',
    'refs:',
    '  COMMANDCODE_API_KEY: other',
    '  DEEPSEEK_API_KEY: fake-dsh-key # inline note',
  ].join('\n'))).toBe('fake-dsh-key');
  expect(parseDshDeepSeekKey('refs:\n  DEEPSEEK_API_KEY: "fake-quoted-key"\n')).toBe('fake-quoted-key');
  expect(parseDshDeepSeekKey("refs:\n  DEEPSEEK_API_KEY: 'fake-single-key'\n")).toBe('fake-single-key');
  expect(parseDshDeepSeekKey('refs:\n  DEEPSEEK_API_KEY: null\n')).toBeNull();
  expect(parseDshDeepSeekKey('refs:\n  COMMANDCODE_API_KEY: other\n')).toBeNull();
});

it.each(['nested:', 'note: |', 'note: >'])('忽略 refs 下 %s 里的同名行，只认直接子字段', (field) => {
  const yaml = [
    'refs: # synthetic',
    '  # 忽略空行和注释',
    '',
    '    ' + field,
    '      DEEPSEEK_API_KEY: wrong',
  ].join('\n');
  expect(parseDshDeepSeekKey(yaml)).toBeNull();
  expect(parseDshDeepSeekKey(yaml + '\n    DEEPSEEK_API_KEY: fake-direct\n')).toBe('fake-direct');
});

it('忽略嵌套 refs 和其他段，直接字段重复或缩进不明确时拒绝读取', () => {
  const entry = '  DEEPSEEK_API_KEY: fake-direct';
  expect(parseDshDeepSeekKey('other:\n  refs:\n    DEEPSEEK_API_KEY: wrong')).toBeNull();
  expect(parseDshDeepSeekKey('refs:\n  other: value\nrecords:\n' + entry)).toBeNull();
  expect(parseDshDeepSeekKey('refs:\n    other: value\n' + entry)).toBeNull();
  expect(parseDshDeepSeekKey('refs:\n' + entry + '\n    continuation')).toBeNull();
  expect(parseDshDeepSeekKey('refs:\n' + entry + '\n  note: |\n    DEEPSEEK_API_KEY: wrong')).toBe('fake-direct');
  expect(parseDshDeepSeekKey(['refs:', entry, '  other: value', entry].join('\n'))).toBeNull();
  expect(parseDshDeepSeekKey(['refs:', entry, 'refs:', entry].join('\n'))).toBeNull();
});

it('标量后的注释不进 Key，保留值里的 # 和引号转义，最长 512 个字符', () => {
  const parse = (value: string) => parseDshDeepSeekKey('refs:\r\n  DEEPSEEK_API_KEY: ' + value + '\r\n');
  expect(parse('fake#value # 注释')).toBe('fake#value');
  expect(parse('"fake#value" # 注释')).toBe('fake#value');
  expect(parse("'fake-value' # 注释")).toBe('fake-value');
  expect(parse("'fake''quoted'")).toBe("fake'quoted");
  expect(parse('"fake\\"quoted"')).toBe('fake"quoted');
  expect(parse('a'.repeat(512))).toBe('a'.repeat(512));
});

it.each([
  '', '   ', '""', "''", '# private-note', '#note', 'null', 'NULL', '~', '"null"', "'~'",
  '|', '>-', '&anchor', '*alias', '!tag', '{a:b}', '[a]', '@var', '\x60var', '%directive',
  '"open', "'open", 'close"', "close'", '"mixed\'', '"value" extra', '"value"#note',
  'abc def', 'abc\tdef', '" abc"', "'abc '", 'abc\x01', 'abc\x7f', 'abcé', '密钥', 'a'.repeat(513),
])('DSH 凭据拒绝空值、特殊结构和非法标量（样例 %#）', (value) => {
  expect(parseDshDeepSeekKey('refs:\n  DEEPSEEK_API_KEY: ' + value)).toBeNull();
});

it('readDshDeepSeekKey 从 DSH 目录只读读取 refs.DEEPSEEK_API_KEY，文件不存在时安全返回 null', () => {
  const dir = join(tmpdir(), `td-dsh-key-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  try {
    expect(readDshDeepSeekKey(dir)).toBeNull();
    writeFileSync(join(dir, '.credentials.yaml'), 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: fake-from-dsh\n', 'utf8');
    expect(readDshDeepSeekKey(dir)).toBe('fake-from-dsh');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
