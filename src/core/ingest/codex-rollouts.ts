// Codex 会话日志（rollout）在哪、怎么读：导入器和额度读取共用。
// 目录结构：<根>/YYYY/MM/DD/rollout-*.jsonl，归档目录（archived_sessions）是平铺在根下的。
// 新版 Codex 会把旧会话压成 rollout-*.jsonl.zst（zstd）。压缩文件不再变化，只能从头流式解压着读：
// 最大的一个解压后有几百 MB，不能整个读进内存。.jsonl.bak 不知道是什么，不读。
import { promises as fs, type Dirent } from 'node:fs';
import { basename, join } from 'node:path';
import { createZstdDecompress } from 'node:zlib';

export interface CodexRollout {
  path: string;
  /** 所在日期文件夹 YYYY/MM/DD；归档目录里平铺的文件是 null。 */
  dateFolder: string | null;
  compressed: boolean;
}

const ROLLOUT = /^rollout-.+\.jsonl(\.zst)?$/;

type FileHandle = Awaited<ReturnType<typeof fs.open>>;

async function readDirectory(path: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

function rolloutOf(entry: Dirent, folder: string, dateFolder: string | null): CodexRollout | null {
  const match = entry.isFile() ? ROLLOUT.exec(entry.name) : null;
  return match ? { path: join(folder, entry.name), dateFolder, compressed: match[1] !== undefined } : null;
}

/** 只列某一天的日期文件夹（<根>/YYYY/MM/DD），平时轮询用：新会话只会出现在当天的文件夹里。 */
export async function findCodexRolloutsOn(root: string, dateFolder: string): Promise<CodexRollout[]> {
  const folder = join(root, ...dateFolder.split('/'));
  const files: CodexRollout[] = [];
  for (const entry of await readDirectory(folder)) {
    const rollout = rolloutOf(entry, folder, dateFolder);
    if (rollout) files.push(rollout);
  }
  return files;
}

export async function findCodexRollouts(root: string): Promise<CodexRollout[]> {
  const files: CodexRollout[] = [];
  function add(entry: Dirent, folder: string, dateFolder: string | null): void {
    const rollout = rolloutOf(entry, folder, dateFolder);
    if (rollout) files.push(rollout);
  }

  for (const year of await readDirectory(root)) {
    add(year, root, null);
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearFolder = join(root, year.name);
    for (const month of await readDirectory(yearFolder)) {
      if (!month.isDirectory() || !/^(0[1-9]|1[0-2])$/.test(month.name)) continue;
      const monthFolder = join(yearFolder, month.name);
      for (const day of await readDirectory(monthFolder)) {
        if (!day.isDirectory() || !/^(0[1-9]|[12]\d|3[01])$/.test(day.name)) continue;
        const dayFolder = join(monthFolder, day.name);
        const date = `${year.name}/${month.name}/${day.name}`;
        for (const entry of await readDirectory(dayFolder)) add(entry, dayFolder, date);
      }
    }
  }
  return files;
}

/** 本机日期对应的文件夹名 YYYY/MM/DD。 */
export function localDateFolder(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}/${month}/${day}`;
}

/** 会话日志的名字：压缩前后算同一份（rollout-x.jsonl.zst → rollout-x.jsonl），已导入的用量不会因为被压缩而重复或丢失。 */
export function rolloutName(path: string): string {
  return basename(path).replace(/\.zst$/, '');
}

/** 把整个压缩文件流式解压出来，一块一块给出。读坏了（不是 zstd、被截断）会抛错。 */
export async function* decompressedChunks(file: FileHandle): AsyncGenerator<Buffer> {
  const input = file.createReadStream({ start: 0, autoClose: false, highWaterMark: 1024 * 1024 });
  const output = createZstdDecompress();
  input.on('error', (error) => output.destroy(error));
  input.pipe(output);
  try {
    for await (const chunk of output) yield chunk as Buffer;
  } finally {
    input.unpipe(output);
    input.destroy();
    output.destroy();
  }
}
