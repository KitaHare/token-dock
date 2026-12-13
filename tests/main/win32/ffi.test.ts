import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const query = vi.fn<(_server: null, _session: number, _info: number, buffer: [Buffer | null], bytes: [number]) => number>();
const free = vi.fn();
const decode = vi.fn((buffer: Buffer, offset: number) => buffer.readInt32LE(offset));
const load = vi.fn(() => ({
  func: (signature: string) => signature.includes('WTSQuerySessionInformationW') ? query : free,
}));

vi.mock('node:module', () => ({
  createRequire: () => () => ({ load, decode }),
}));

function mockPlatform(platform: NodeJS.Platform) {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mockPlatform('win32');
});

afterEach(() => vi.unstubAllGlobals());

it('非 Windows 返回 null，不加载 WTS', async () => {
  mockPlatform('darwin');
  const { isSessionLocked } = await import('../../../src/main/win32/ffi');
  expect(isSessionLocked()).toBeNull();
  expect(load).not.toHaveBeenCalled();
});

it.each([
  { level: 1, flags: 0, bytes: 20, locked: true },
  { level: 1, flags: 1, bytes: 20, locked: false },
  { level: 1, flags: -1, bytes: 20, locked: null },
  { level: 2, flags: 1, bytes: 20, locked: null },
  { level: 1, flags: 1, bytes: 19, locked: null },
])('会话 Level=$level、SessionFlags=$flags、长度=$bytes 时返回 $locked 并释放缓冲区', async ({ level, flags, bytes, locked }) => {
  const { isSessionLocked } = await import('../../../src/main/win32/ffi');
  const info = Buffer.alloc(20);
  info.writeUInt32LE(level, 0);
  info.writeInt32LE(flags, 16);
  query.mockImplementationOnce((_server, _session, _info, buffer, size) => {
    buffer[0] = info;
    size[0] = bytes;
    return 1;
  });
  expect(isSessionLocked()).toBe(locked);
  expect(query).toHaveBeenCalledWith(null, 0xffffffff, 25, expect.anything(), expect.anything());
  expect(free).toHaveBeenCalledExactlyOnceWith(info);
  expect(decode.mock.calls.map(([, offset]) => offset)).toEqual(bytes < 20 ? [] : level === 1 ? [0, 16] : [0]);
});

it('加载失败、调用异常或查询失败时返回 null，不阻止下次查询', async () => {
  const { isSessionLocked } = await import('../../../src/main/win32/ffi');
  load.mockImplementationOnce(() => { throw new Error('load'); });
  expect(isSessionLocked()).toBeNull();
  query.mockImplementationOnce(() => { throw new Error('query'); }).mockReturnValueOnce(0);
  expect(isSessionLocked()).toBeNull();
  expect(isSessionLocked()).toBeNull();
  expect(query).toHaveBeenCalledTimes(2);
  expect(free).not.toHaveBeenCalled();
});
