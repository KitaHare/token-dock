// 自写的 zip 解压器（node:zlib，不调用 tar.exe、不加依赖；用户 2026-12-06 09:47「2B」）。
// 第 13 轮 13-self-update，plan/13-self-update/PLAN.md 2.2。接口由主控定死（第 0 步），实现见派活单 dispatch/13-1-fetch.md。

export type ZipErrorCode =
  /** 不是 zip、结构坏了、声明的大小和实际解出来的对不上、CRC 不对 */
  | 'corrupt'
  /** 有 `..`、绝对路径、盘符、设备名、越出目标目录的条目 */
  | 'unsafe-path'
  /** 符号链接、加密条目、不支持的压缩方式（只支持 Store 和 Deflate） */
  | 'unsupported-entry'
  /** 超过单个文件或总大小上限 */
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

export interface ExtractOptions {
  /** 取消：返回前关掉所有打开的文件句柄，抛 ZipError('aborted')；已写出的文件由调用方删整个目标目录。 */
  signal?: AbortSignal;
  /** 解压进度（已写出字节、总字节 = 中央目录里所有条目的解压后大小之和）。 */
  onProgress?: (doneBytes: number, totalBytes: number) => void;
  /** 解压后总大小上限，默认 2 GiB。 */
  maxTotalBytes?: number;
  /** 单个文件解压后大小上限，默认 1 GiB。 */
  maxEntryBytes?: number;
}

/**
 * 把 zipPath 解到 destDir（destDir 必须已存在且为空）。目录条目建目录，文件条目流式写出；
 * 文件名按 UTF-8（通用标志位第 11 位）或 CP437 解码；支持 Zip64 的大小和偏移。
 * 出错抛 ZipError。
 */
export async function extractZip(zipPath: string, destDir: string, options: ExtractOptions = {}): Promise<void> {
  void zipPath; void destDir; void options;
  throw new Error('未实现：dispatch/13-1-fetch.md');
}
