import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractZip, ZipError, type ExtractOptions, type ZipErrorCode } from '../../../src/core/update/zip-extract';
import { makeZip, type FixtureEntry } from './helpers/make-zip';

let root: string;
let staging: string;
let zipPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tokendock-zip-'));
  staging = join(root, 'staging');
  zipPath = join(root, 'test.zip');
  await mkdir(staging);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function extractBaseline(entries: FixtureEntry[], options?: ExtractOptions): Promise<string> {
  const baseline = join(root, 'baseline');
  await mkdir(baseline);
  await writeFile(zipPath, makeZip(entries));
  await expect(extractZip(zipPath, baseline, options)).resolves.toBeUndefined();
  return baseline;
}

async function expectRejected(zip: Buffer, code: ZipErrorCode, options?: ExtractOptions): Promise<ZipError> {
  await writeFile(zipPath, zip);
  const before = await readdir(root);
  const result = await extractZip(zipPath, staging, options).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(ZipError);
  expect(result).toHaveProperty('code', code);
  expect(await readdir(root)).toEqual(before);
  return result as ZipError;
}

describe('解压 ZIP', () => {
  it('支持 Store、Deflate、UTF-8、CP437、数据描述符和 Zip64', async () => {
    const stored = Buffer.from([0, 1, 0xf0, 0xff]);
    const deflated = Buffer.from('中文内容'.repeat(18_000));
    const legacyName = Buffer.concat([Buffer.from('nest\\caf'), Buffer.from([0x82]), Buffer.from('.txt')]);
    const zip64Data = Buffer.alloc(85, 0x95);
    const entries: FixtureEntry[] = [
      { name: 'empty/', method: 8 },
      { name: 'nest/empty.txt' },
      { name: 'nest/raw.bin', data: stored },
      { name: 'nest/中文.txt', method: 8, flags: 0x808, data: deflated },
      { name: legacyName, flags: 0, data: Buffer.from('CP437') },
      { name: 'nest/big.bin', method: 8, zip64: true, data: zip64Data },
    ];
    const comment = Buffer.alloc(65_535, 0x41);
    comment.writeUInt32LE(0x06054b50, 100);
    await writeFile(zipPath, makeZip(entries, { zip64: true, comment }));
    const total = stored.length + deflated.length + 'CP437'.length + zip64Data.length;
    const progress: number[] = [];
    await extractZip(zipPath, staging, { onProgress: (done, expected) => {
      expect(expected).toBe(total);
      expect(done).toBeGreaterThan(progress.at(-1) ?? 0);
      progress.push(done);
    } });

    expect((await stat(join(staging, 'empty'))).isDirectory()).toBe(true);
    expect(await readFile(join(staging, 'nest', 'empty.txt'))).toEqual(Buffer.alloc(0));
    expect(await readFile(join(staging, 'nest', 'raw.bin'))).toEqual(stored);
    expect(await readFile(join(staging, 'nest', '中文.txt'))).toEqual(deflated);
    expect(await readFile(join(staging, 'nest', 'café.txt'))).toEqual(Buffer.from('CP437'));
    expect(await readFile(join(staging, 'nest', 'big.bin'))).toEqual(zip64Data);
    expect(progress.at(-1)).toBe(total);
  });

  it('按 Windows 发版包的布局直接解到目标目录', async () => {
    const files = {
      'TokenDock.exe': Buffer.from([0x4d, 0x5a, 0x00]),
      'resources/app.asar': Buffer.from([0x04, 0x00, 0x1f, 0x3f]),
      'locales/zh-CN.pak': Buffer.from('模拟语言包'),
      version: Buffer.from('0.4.0\n'),
      'TokenDock-LICENSE.txt': Buffer.from('模拟许可文件'),
    };
    await writeFile(zipPath, makeZip(Object.entries(files).map(([name, data]) => ({ name, data, method: 8 }))));
    await extractZip(zipPath, staging);
    expect((await readdir(staging)).sort()).toEqual(['TokenDock-LICENSE.txt', 'TokenDock.exe', 'locales', 'resources', 'version']);
    for (const [name, data] of Object.entries(files)) {
      expect(await readFile(join(staging, name))).toEqual(data);
    }
  });

  it('通过注入的文件系统创建目录、读 ZIP 和写条目，解压结果一致', async () => {
    const baseline = await extractBaseline([
      { name: 'empty/' },
      { name: 'resources/app.asar', data: Buffer.from('synthetic asar'), method: 8 },
    ]);
    const fs = { mkdir, open };
    const createDir = vi.spyOn(fs, 'mkdir');
    const openFile = vi.spyOn(fs, 'open');
    await extractZip(zipPath, staging, { fs });

    const asar = join('resources', 'app.asar');
    expect(createDir.mock.calls).toEqual([
      [join(staging, 'empty'), { recursive: true }],
      [join(staging, 'resources'), { recursive: true }],
    ]);
    expect(openFile.mock.calls).toEqual([[zipPath, 'r'], [join(staging, asar), 'wx']]);
    expect((await readdir(staging)).sort()).toEqual((await readdir(baseline)).sort());
    expect(await readdir(join(staging, 'empty'))).toEqual([]);
    expect(await readFile(join(staging, asar))).toEqual(await readFile(join(baseline, asar)));
  });

  it.each([
    '', '../evil', '/abs', '\\abs', 'C:/x', 'a\\..\\..\\x', 'CON.txt', 'aux/x', 'com1.txt', 'LPT².txt',
    'trail./file.txt', 'trail /file.txt', 'a/file.txt.', 'a/file.txt ', 'a/file:stream', 'a/line\nfeed',
  ])('拒绝不安全路径 %j', async (name) => {
    const valid = { name: 'nested/readme.txt', data: Buffer.from('test') };
    await extractBaseline([valid]);
    await expectRejected(makeZip([{ ...valid, name }]), 'unsafe-path');
    expect(await readdir(staging)).toEqual([]);
  });

  it.each([
    { externalAttr: 0o120777 << 16 >>> 0 },
    { flags: 0x801 },
    { method: 12 },
  ])('拒绝不支持的条目 %j', async (overrides) => {
    const valid = { name: 'readme.txt', data: Buffer.from('test') };
    await extractBaseline([valid]);
    await expectRejected(makeZip([{ ...valid, ...overrides }]), 'unsupported-entry');
    expect(await readdir(staging)).toEqual([]);
  });

  it.each([{ declaredSize: 2 }, { declaredSize: 8 }, { crc: 0 }])('拒绝与实际解压不符的大小或 CRC %j', async (overrides) => {
    const valid = { name: 'readme.txt', data: Buffer.from('test'), method: 8 };
    await extractBaseline([valid]);
    await expectRejected(makeZip([{ ...valid, ...overrides }]), 'corrupt');
  });

  it.each<ExtractOptions>([{ maxTotalBytes: 7 }, { maxEntryBytes: 3 }])('超过大小上限 %j 时先于任何写入失败', async (options) => {
    const entries = [{ name: 'first.bin', data: Buffer.alloc(3) }, { name: 'second.bin', data: Buffer.alloc(5) }];
    await extractBaseline([entries[0]!], options);
    await expectRejected(makeZip(entries), 'too-large', options);
    expect(await readdir(staging)).toEqual([]);
  });

  it('拒绝中央目录的 20001 个条目', async () => {
    const entries = Array.from({ length: 20_001 }, (_, index) => ({ name: 'file-' + index }));
    const zip = makeZip(entries);
    const end = zip.subarray(zip.length - 22);
    const directoryOffset = end.readUInt32LE(16);
    end.writeUInt32LE(0, 16);
    // 只保留中央目录和结束记录，测试无需解压真实文件。
    await expectRejected(zip.subarray(directoryOffset), 'too-large');
    expect(await readdir(staging)).toEqual([]);
  });

  it('拒绝超过 8 MiB 一个字节的中央目录', async () => {
    const size = 8 * 1024 ** 2 + 1;
    const zip = Buffer.alloc(size + 22);
    const end = zip.subarray(size);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt32LE(size, 12);
    await expectRejected(zip, 'too-large');
    expect(await readdir(staging)).toEqual([]);
  });

  it('拒绝重复的文件路径', async () => {
    const first = { name: 'nested/item', data: Buffer.from('first') };
    const second = { name: 'nested/item', data: Buffer.from('second') };
    await extractBaseline([first, { ...second, name: 'nested/another-item' }]);
    await expectRejected(makeZip([first, second]), 'corrupt');
    await expectRejected(makeZip([first, { ...second, name: 'nested\\item' }]), 'corrupt');
  });

  it('本地文件头与中央目录不一致时拒绝解压', async () => {
    const entries = [{ name: 'item', data: Buffer.from('local header'), method: 8 }];
    await extractBaseline(entries);
    const zip = makeZip(entries);
    zip.writeUInt16LE(0xffff, 28);
    await expectRejected(zip, 'corrupt');
    expect(await readdir(staging)).toEqual([]);
  });

  it('写盘失败时只显示条目名', async () => {
    const valid = { name: 'item', data: Buffer.from('test') };
    await extractBaseline([valid]);
    const name = 'x'.repeat(300);
    const error = await expectRejected(makeZip([{ ...valid, name }]), 'io');
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(root);
  });

  it('写出一部分后可以取消，并立即删除解压目录和输入文件', async () => {
    const entries = [{ name: 'big.bin', data: Buffer.alloc(256 * 1024, 0x5c), method: 8 }];
    await extractBaseline(entries);
    const aborter = new AbortController();
    let written = 0;
    await expectRejected(makeZip(entries), 'aborted', {
      signal: aborter.signal,
      onProgress: (done) => {
        written = done;
        aborter.abort();
      },
    });
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(entries[0]!.data.length);
    await rm(staging, { recursive: true });
    await rm(zipPath);
    expect(await readdir(root)).toEqual(['baseline']);
  });
});
