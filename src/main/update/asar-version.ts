import type { rawFs } from './raw-fs';

const MAX_ASAR_JSON_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

/**
 * 不经 Electron 的 asar 虚拟层，直接从磁盘读取 app.asar 内 package.json 的版本号。
 * 避免 Electron 缓存 asar 文件句柄导致暂存目录在替换/清理时无法删除。
 */
export async function readPackedAsarVersion(asar: string, openFile: typeof rawFs.open): Promise<string | null> {
  const handle = await openFile(asar, 'r');
  try {
    const prefixSize = 16;
    const { size: fileSize } = await handle.stat();
    if (!Number.isSafeInteger(fileSize) || fileSize < prefixSize) return null;

    const readBytes = async (size: number, position: number): Promise<Buffer> => {
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await handle.read(bytes, 0, size, position);
      if (bytesRead !== size) throw new Error('asar 文件读取不完整');
      return bytes;
    };

    const prefix = await readBytes(prefixSize, 0);
    const headerPickleSize = prefix.readUInt32LE(4);
    const payloadSize = prefix.readUInt32LE(8);
    const jsonSize = prefix.readUInt32LE(12);
    const dataStart = 8 + headerPickleSize;
    // 两个 Pickle 分别存放头部长度，以及四字节对齐的 JSON 头。
    if (prefix.readUInt32LE(0) !== 4 || headerPickleSize % 4 !== 0 || payloadSize !== headerPickleSize - 4 ||
        dataStart > fileSize || jsonSize === 0 || jsonSize > MAX_ASAR_JSON_BYTES || jsonSize + 4 > payloadSize) return null;

    const header = JSON.parse((await readBytes(jsonSize, prefixSize)).toString('utf8')) as {
      files?: Record<string, { size?: unknown; offset?: unknown; unpacked?: unknown }>;
    } | null;
    const entry = header?.files?.['package.json'];
    if (!entry || entry.unpacked === true) return null;
    const { size, offset: offsetText } = entry;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > MAX_PACKAGE_JSON_BYTES ||
        typeof offsetText !== 'string' || !/^\d+$/.test(offsetText)) return null;
    const offset = Number(offsetText);
    if (!Number.isSafeInteger(offset) || offset > fileSize - dataStart - size) return null;

    const metadata = JSON.parse((await readBytes(size, dataStart + offset)).toString('utf8')) as { version?: unknown } | null;
    return typeof metadata?.version === 'string' ? metadata.version : null;
  } finally {
    await handle.close();
  }
}
