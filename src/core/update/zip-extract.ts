// 自写的 zip 解压器（node:zlib，不调用 tar.exe、不加依赖；用户 2026-12-06 09:47「2B」）。
// 第 13 轮 13-self-update，plan/13-self-update/PLAN.md 2.2。接口由主控定死（第 0 步），实现见派活单 dispatch/13-1-fetch.md。
// 在 Electron 主进程调用时须传入 original-fs，否则无法写入 .asar 文件。
import * as nodeFs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';

export type ZipErrorCode =
  /** 不是 zip、结构坏了、声明的大小和实际解出来的对不上、CRC 不对 */
  | 'corrupt'
  /** 有 `..`、绝对路径、盘符、设备名、越出目标目录的条目 */
  | 'unsafe-path'
  /** 符号链接、加密条目、不支持的压缩方式（只支持 Store 和 Deflate） */
  | 'unsupported-entry'
  /** 超过中央目录大小、条目数或解压大小上限 */
  | 'too-large'
  /** 被取消 */
  | 'aborted'
  /** 写盘失败（没权限、盘满等） */
  | 'io';

export class ZipError extends Error {
  constructor(readonly code: ZipErrorCode, message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export type ZipFs = Pick<typeof nodeFs, 'mkdir' | 'open'>;

export interface ExtractOptions {
  /** 文件系统，默认使用 node:fs/promises。 */
  fs?: ZipFs;
  /** 取消：返回前关掉所有打开的文件句柄，抛 ZipError('aborted')；已写出的文件由调用方删整个目标目录。 */
  signal?: AbortSignal;
  /** 解压进度（已写出字节、总字节 = 中央目录里所有条目的解压后大小之和）。 */
  onProgress?: (doneBytes: number, totalBytes: number) => void;
  /** 解压后总大小上限，默认 2 GiB。 */
  maxTotalBytes?: number;
  /** 单个文件解压后大小上限，默认 1 GiB。 */
  maxEntryBytes?: number;
}

const EOCD_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const CENTRAL_HEADER_BYTES = 46;
const LOCAL_HEADER_BYTES = 30;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const UTF8_FLAG = 1 << 11;
const DATA_DESCRIPTOR_FLAG = 1 << 3;
const DEFAULT_ENTRY_LIMIT = 1024 ** 3;
const DEFAULT_TOTAL_LIMIT = 2 * DEFAULT_ENTRY_LIMIT;
// Windows 发布包约 80 个文件，限制中央目录和条目数，避免解析时占满主进程内存。
const MAX_CENTRAL_DIRECTORY_BYTES = 8 * 1024 ** 2;
const MAX_ENTRY_COUNT = 20_000;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const CP437_HIGH = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐'
  + '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i;

interface DirectoryLocation {
  offset: number;
  size: number;
  entries: number;
}

interface Entry {
  rawName: Buffer;
  name: string;
  target: string;
  directory: boolean;
  flags: number;
  method: number;
  crc: number;
  size: number;
  compressedSize: number;
  localOffset: number;
}

function corrupt(): ZipError {
  return new ZipError('corrupt', 'ZIP 结构或条目数据损坏');
}

function tooLarge(): ZipError {
  return new ZipError('too-large', 'ZIP 解压大小超过上限');
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ZipError('aborted', '已取消解压');
}

function safeZipNumber(value: bigint, uncompressedSize = false): number {
  if (value > Number.MAX_SAFE_INTEGER) throw uncompressedSize ? tooLarge() : corrupt();
  return Number(value);
}

async function readAt(archive: FileHandle, position: number, length: number, limit: number): Promise<Buffer> {
  if (position < 0 || length > limit - position) throw corrupt();
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await archive.read(buffer, filled, length - filled, position + filled).catch(() => {
      throw new ZipError('io', '无法读取 ZIP 文件');
    });
    if (bytesRead === 0) throw corrupt();
    filled += bytesRead;
  }
  return buffer;
}

async function readDirectory(archive: FileHandle, fileSize: number): Promise<DirectoryLocation> {
  const tailOffset = Math.max(0, fileSize - EOCD_BYTES - UINT16_MAX);
  const tail = await readAt(archive, tailOffset, fileSize - tailOffset, fileSize);
  let end = tail.length - EOCD_BYTES;
  while (end >= 0) {
    if (tail.readUInt32LE(end) === 0x06054b50 && end + EOCD_BYTES + tail.readUInt16LE(end + 20) === tail.length) break;
    end -= 1;
  }
  if (end < 0) throw corrupt();

  let boundary = tailOffset + end;
  const locatorOffset = boundary - ZIP64_LOCATOR_BYTES;
  const locator = locatorOffset >= 0 ? await readAt(archive, locatorOffset, ZIP64_LOCATOR_BYTES, boundary) : null;
  let directory: DirectoryLocation;
  if (locator?.readUInt32LE(0) === 0x07064b50) {
    if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) throw corrupt();
    boundary = safeZipNumber(locator.readBigUInt64LE(8));
    const record = await readAt(archive, boundary, 56, locatorOffset);
    if (record.readUInt32LE(0) !== 0x06064b50 || record.readBigUInt64LE(4) !== BigInt(locatorOffset - boundary - 12)
      || record.readUInt32LE(16) !== 0 || record.readUInt32LE(20) !== 0
      || record.readBigUInt64LE(24) !== record.readBigUInt64LE(32)) throw corrupt();
    directory = {
      offset: safeZipNumber(record.readBigUInt64LE(48)),
      size: safeZipNumber(record.readBigUInt64LE(40)),
      entries: safeZipNumber(record.readBigUInt64LE(32)),
    };
  } else {
    if (tail.readUInt16LE(end + 4) !== 0 || tail.readUInt16LE(end + 6) !== 0
      || tail.readUInt16LE(end + 8) !== tail.readUInt16LE(end + 10)) throw corrupt();
    directory = {
      offset: tail.readUInt32LE(end + 16),
      size: tail.readUInt32LE(end + 12),
      entries: tail.readUInt16LE(end + 10),
    };
  }

  if (directory.size > MAX_CENTRAL_DIRECTORY_BYTES || directory.entries > MAX_ENTRY_COUNT) {
    throw new ZipError('too-large', 'ZIP 中央目录大小或条目数超过上限');
  }
  if (directory.size > boundary - directory.offset || directory.entries > directory.size / CENTRAL_HEADER_BYTES) throw corrupt();
  return directory;
}

function findZip64Extra(extra: Buffer): Buffer {
  for (let offset = 0; offset + 4 <= extra.length;) {
    const id = extra.readUInt16LE(offset);
    const start = offset + 4;
    const end = start + extra.readUInt16LE(offset + 2);
    if (end > extra.length) throw corrupt();
    if (id === 0x0001) return extra.subarray(start, end);
    offset = end;
  }
  throw corrupt();
}

function entryFields(extra: Buffer, size: number, compressedSize: number, localOffset = 0, disk = 0) {
  let zip64: Buffer | undefined;
  let cursor = 0;
  // Zip64 只按顺序存放中央目录中用了占位值的字段。
  function expand(value: number, uncompressedSize = false): number {
    if (value !== UINT32_MAX) return value;
    zip64 ??= findZip64Extra(extra);
    if (cursor + 8 > zip64.length) throw corrupt();
    const expanded = safeZipNumber(zip64.readBigUInt64LE(cursor), uncompressedSize);
    cursor += 8;
    return expanded;
  }

  const fields = { size: expand(size, true), compressedSize: expand(compressedSize), localOffset: expand(localOffset) };
  if (disk === UINT16_MAX) {
    zip64 ??= findZip64Extra(extra);
    if (cursor + 4 > zip64.length) throw corrupt();
    disk = zip64.readUInt32LE(cursor);
  }
  if (disk !== 0) throw corrupt();
  return fields;
}

function entryName(raw: Buffer, flags: number): string {
  try {
    const decoded = flags & UTF8_FLAG ? utf8.decode(raw)
      : raw.toString('latin1').replace(/[\x80-\xff]/g, (char) => CP437_HIGH.charAt(char.charCodeAt(0) - 0x80));
    return decoded.replaceAll('\\', '/');
  } catch {
    throw corrupt();
  }
}

function entryTarget(root: string, name: string): string {
  const unsafe = () => new ZipError('unsafe-path', 'ZIP 条目路径不安全');
  if (!name || name.startsWith('/') || /[:\p{Cc}]/u.test(name)) throw unsafe();
  for (const segment of name.split('/')) {
    const [stem = ''] = segment.split('.', 1);
    if (segment.endsWith('.') || segment.endsWith(' ') || WINDOWS_DEVICE.test(stem.trimEnd())) throw unsafe();
  }

  const target = path.resolve(root, name);
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw unsafe();
  return target;
}

function checkEntrySupport(flags: number, method: number, externalAttr = 0): void {
  const symlink = ((externalAttr >>> 16) & 0o170000) === 0o120000;
  if ((flags & 1) || (method !== 0 && method !== 8) || symlink) {
    throw new ZipError('unsupported-entry', 'ZIP 含加密、符号链接或压缩方式不受支持的条目');
  }
}

async function readEntries(archive: FileHandle, directory: DirectoryLocation, root: string, options: ExtractOptions) {
  const maxEntry = options.maxEntryBytes ?? DEFAULT_ENTRY_LIMIT;
  const maxTotal = options.maxTotalBytes ?? DEFAULT_TOTAL_LIMIT;
  const entries: Entry[] = [];
  const files = new Set<string>();
  const end = directory.offset + directory.size;
  let position = directory.offset;
  let total = 0;
  for (let index = 0; index < directory.entries; index += 1) {
    checkAborted(options.signal);
    const header = await readAt(archive, position, CENTRAL_HEADER_BYTES, end);
    if (header.readUInt32LE(0) !== 0x02014b50) throw corrupt();
    const flags = header.readUInt16LE(8);
    const method = header.readUInt16LE(10);
    checkEntrySupport(flags, method, header.readUInt32LE(38));

    const nameLength = header.readUInt16LE(28);
    const extraLength = header.readUInt16LE(30);
    const metadata = await readAt(archive, position + CENTRAL_HEADER_BYTES, nameLength + extraLength, end);
    position += CENTRAL_HEADER_BYTES + nameLength + extraLength + header.readUInt16LE(32);
    if (position > end) throw corrupt();

    const rawName = Buffer.from(metadata.subarray(0, nameLength));
    const name = entryName(rawName, flags);
    const target = entryTarget(root, name);
    const isDirectory = name.endsWith('/');
    if (!isDirectory) {
      const key = process.platform === 'win32' ? target.toLowerCase() : target;
      if (files.has(key)) throw corrupt();
      files.add(key);
    }

    const fields = entryFields(metadata.subarray(nameLength), header.readUInt32LE(24), header.readUInt32LE(20),
      header.readUInt32LE(42), header.readUInt16LE(34));
    total += fields.size;
    if (!(fields.size <= maxEntry && total <= maxTotal) || !Number.isSafeInteger(total)) throw tooLarge();
    entries.push({ rawName, name, target, directory: isDirectory, flags, method, crc: header.readUInt32LE(16), ...fields });
  }
  if (position !== end) throw corrupt();
  return { entries, total };
}

async function locateData(archive: FileHandle, entry: Entry, boundary: number): Promise<number> {
  const header = await readAt(archive, entry.localOffset, LOCAL_HEADER_BYTES, boundary);
  if (header.readUInt32LE(0) !== 0x04034b50) throw corrupt();
  const flags = header.readUInt16LE(6);
  const method = header.readUInt16LE(8);
  checkEntrySupport(flags, method);
  if (flags !== entry.flags || method !== entry.method) throw corrupt();

  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const metadata = await readAt(archive, entry.localOffset + LOCAL_HEADER_BYTES, nameLength + extraLength, boundary);
  if (!metadata.subarray(0, nameLength).equals(entry.rawName)) throw corrupt();
  // 流式打包时本地头的大小和 CRC 可以是占位值，最终值从中央目录读取。
  if (!(flags & DATA_DESCRIPTOR_FLAG)) {
    const { size, compressedSize } = entryFields(metadata.subarray(nameLength), header.readUInt32LE(22), header.readUInt32LE(18));
    if (size !== entry.size || compressedSize !== entry.compressedSize || header.readUInt32LE(14) !== entry.crc) throw corrupt();
  }
  const offset = entry.localOffset + LOCAL_HEADER_BYTES + nameLength + extraLength;
  if (entry.compressedSize > boundary - offset) throw corrupt();
  return offset;
}

async function* readEntryData(archive: FileHandle, start: number, length: number, signal?: AbortSignal) {
  const end = start + length;
  for (let offset = start; offset < end;) {
    checkAborted(signal);
    const chunk = await readAt(archive, offset, Math.min(64 * 1024, end - offset), end);
    checkAborted(signal);
    offset += chunk.length;
    yield chunk;
  }
}

async function extractEntry(
  fs: ZipFs, archive: FileHandle, entry: Entry, boundary: number, report: (bytes: number) => void, signal?: AbortSignal,
) {
  const offset = await locateData(archive, entry, boundary);
  if (entry.directory && entry.size !== 0) throw corrupt();
  checkAborted(signal);

  try {
    await fs.mkdir(entry.directory ? entry.target : path.dirname(entry.target), { recursive: true });
    checkAborted(signal);
    const output = entry.directory ? undefined : await fs.open(entry.target, 'wx');
    try {
      async function consume(source: AsyncIterable<Buffer>): Promise<void> {
        let size = 0;
        let crc = 0;
        for await (const chunk of source) {
          checkAborted(signal);
          size += chunk.length;
          if (size > entry.size) throw corrupt();
          crc = crc32(chunk, crc);

          if (output) {
            let written = 0;
            while (written < chunk.length) {
              checkAborted(signal);
              const { bytesWritten } = await output.write(chunk, written, chunk.length - written, null);
              if (bytesWritten === 0) throw new ZipError('io', `无法写入 ZIP 条目 ${entry.name}`);
              written += bytesWritten;
              checkAborted(signal);
              report(bytesWritten);
            }
          }
        }
        checkAborted(signal);
        if (size !== entry.size || crc !== entry.crc) throw corrupt();
      }

      const input = readEntryData(archive, offset, entry.compressedSize, signal);
      if (entry.method === 8) {
        const inflate = createInflateRaw();
        await pipeline(input, inflate, consume, { signal });
        if (inflate.bytesWritten !== entry.compressedSize) throw corrupt();
      } else {
        await pipeline(input, consume, { signal });
      }
    } finally {
      await output?.close();
    }
  } catch (error) {
    checkAborted(signal);
    if (error instanceof ZipError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || code?.startsWith('Z_')) throw corrupt();
    throw new ZipError('io', `无法写入 ZIP 条目 ${entry.name}`);
  }
}

/**
 * 把 zipPath 解到 destDir（destDir 必须已存在且为空）。目录条目建目录，文件条目流式写出；
 * 文件名按 UTF-8（通用标志位第 11 位）或 CP437 解码；支持 Zip64 的大小和偏移。
 * 出错抛 ZipError。
 */
export async function extractZip(zipPath: string, destDir: string, options: ExtractOptions = {}): Promise<void> {
  const { signal, onProgress, fs = nodeFs } = options;
  try {
    checkAborted(signal);
    const archive = await fs.open(zipPath, 'r');
    try {
      const { size: fileSize } = await archive.stat();
      if (!Number.isSafeInteger(fileSize)) throw corrupt();
      const directory = await readDirectory(archive, fileSize);
      const { entries, total } = await readEntries(archive, directory, path.resolve(destDir), options);
      let done = 0;
      for (const entry of entries) {
        checkAborted(signal);
        await extractEntry(fs, archive, entry, directory.offset, (bytes) => {
          done += bytes;
          onProgress?.(done, total);
        }, signal);
      }
    } finally {
      await archive.close();
    }
    checkAborted(signal);
  } catch (error) {
    checkAborted(signal);
    if (error instanceof ZipError) throw error;
    throw new ZipError('io', '无法读取 ZIP 文件');
  }
}
