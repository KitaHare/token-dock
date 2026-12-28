import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { FileCursor, UsageStore } from '../storage/usage-store';
import { decompressedChunks, localDateFolder, type CodexRollout } from './codex-rollouts';
import { LogFileIndex, sessionFolderOf, type LogFile, type LogRoots } from './log-files';
import { createLogDecoder, parseLogLine, type LogTool } from './log-records';

export type IngestRoots = LogRoots;

export interface IngestStats {
  filesScanned: number;
  filesRead: number;
  bytesRead: number;
  eventsInserted: number;
  badLines: number;
}

export interface IngestOptions {
  store: UsageStore;
  roots: IngestRoots;
  now?: () => number;
  recentSince?: () => number;
  hotWindowMs?: number;
}

type Pass = 'fast' | 'backfill' | 'poll';
type Progress = (p: { done: number; total: number }) => void;
type FileHandle = Awaited<ReturnType<typeof fs.open>>;

const chunkSize = 1024 * 1024;
const linesPerTransaction = 5000;
const defaultHotWindowMs = 30 * 60 * 1000;
/**
 * 冷文件多久查一次大小。轮询本身最慢 15 秒一次，45 + 15 ≤ 60，保证停过的会话接着写后 60 秒内导入（审查第 2 轮第 2 条）。
 */
export const COLD_CHECK_INTERVAL_MS = 45_000;

/** 正在写的 Claude 会话（热窗口内有用量，或者最近改过还没有用量）：它们的子代理日志每次轮询都去找。 */
function activeSessionFolders(cursors: Iterable<FileCursor>, hotSince: number): string[] {
  const folders: string[] = [];
  for (const cursor of cursors) {
    if (cursor.tool !== 'claude') continue;
    const active = cursor.lastEventTs === null ? cursor.mtimeMs >= hotSince : cursor.lastEventTs >= hotSince;
    if (active) folders.push(sessionFolderOf(cursor.path));
  }
  return folders;
}

async function hashHead(file: FileHandle, size: number): Promise<string> {
  const head = Buffer.allocUnsafe(Math.min(size, 256));
  let offset = 0;
  while (offset < head.length) {
    const { bytesRead } = await file.read(head, offset, head.length - offset, offset);
    if (bytesRead === 0) throw new Error('Log file changed while reading its header');
    offset += bytesRead;
  }
  return createHash('sha256').update(head).digest('hex');
}

/** 普通日志从上次读到的位置往后读，一次最多 1 MB；读到文件变短就停。 */
async function* plainChunks(file: FileHandle, start: number, size: number): AsyncGenerator<Buffer> {
  for (let position = start; position < size;) {
    const chunk = Buffer.allocUnsafe(Math.min(chunkSize, size - position));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) return;
    yield chunk.subarray(0, bytesRead);
    position += bytesRead;
  }
}

export class IngestEngine {
  private fastPassFiles = new Set<string>();
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private coldCheckDueAt = -Infinity;
  private readonly index: LogFileIndex;
  private codexMtimes: Map<string, number> | null = null;
  /** 已经读到文件尾、最后一行还没写完的文件：记下当时的大小、修改时间和位置，没变就不再读。 */
  private readonly unfinished = new Map<string, string>();

  constructor(private readonly options: IngestOptions) {
    this.index = new LogFileIndex(options.roots);
  }

  /**
   * 上次列出的 Codex 会话日志，带上导入时记下的修改时间（还没导入过是 null）。
   * 读额度用：省得每 15 秒再列一遍目录、再逐个查几百个旧文件的修改时间。还没列过时返回 null。
   */
  codexRollouts(): Array<CodexRollout & { knownMtimeMs: number | null }> | null {
    if (!this.index.ready) return null;
    const mtimes = this.codexMtimes ?? new Map(this.options.store.listCursors('codex').map((cursor) => [cursor.path, cursor.mtimeMs]));
    this.codexMtimes = mtimes;
    return this.index.codexFiles().map(({ path, dateFolder, compressed = false }) => ({
      path, dateFolder, compressed, knownMtimeMs: mtimes.get(path) ?? null,
    }));
  }

  runFastPass(): Promise<IngestStats> {
    return this.run('fast');
  }

  runBackfill(onProgress?: Progress): Promise<IngestStats> {
    return this.run('backfill', onProgress);
  }

  pollActive(): Promise<IngestStats> {
    return this.run('poll');
  }

  /** 下一次冷文件检查什么时候到期（调度到点就轮询，不会被手动刷新推迟）。 */
  nextColdCheckAt(): number {
    return this.coldCheckDueAt;
  }

  private async run(pass: Pass, onProgress?: Progress): Promise<IngestStats> {
    const stats: IngestStats = { filesScanned: 0, filesRead: 0, bytesRead: 0, eventsInserted: 0, badLines: 0 };
    try {
      const now = (this.options.now ?? Date.now)();
      const hotSince = now - (this.options.hotWindowMs ?? defaultHotWindowMs);
      const logCursors = this.options.store.listCursors(['claude', 'codex']);
      const cursors = new Map(logCursors.map((cursor) => [cursor.path, cursor]));
      const codexMtimes = new Map<string, number>();
      for (const cursor of logCursors) if (cursor.tool === 'codex') codexMtimes.set(cursor.path, cursor.mtimeMs);
      this.codexMtimes = codexMtimes;
      const checkCold = pass === 'poll' && now >= this.coldCheckDueAt;
      if (checkCold) this.coldCheckDueAt = now + COLD_CHECK_INTERVAL_MS;
      // 平时轮询只看可能有新文件的地方，冷检查、首次导入、补历史时才完整列一遍
      const listed = pass === 'poll' && !checkCold
        ? await this.index.listChanged(new Date(now), activeSessionFolders(cursors.values(), hotSince))
        : await this.index.listAll();
      const files = new Map(listed.map((file) => [file.path, file]));
      stats.filesScanned = files.size;

      if (pass === 'backfill') {
        const remaining = [...files.values()].filter((file) => !this.fastPassFiles.has(file.path));
        for (const [index, file] of remaining.entries()) {
          await this.processFile(file, pass, stats);
          try {
            await onProgress?.({ done: index + 1, total: remaining.length });
          } catch {
            // Keep importing even if a progress listener fails.
          }
        }
      } else {
        const completed = new Set<string>();
        const today = new Date(now);
        const previousMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
        const recentSince = pass === 'fast' ? this.options.recentSince?.() ?? +previousMidnight : +previousMidnight;
        const yesterdayFolder = localDateFolder(new Date(recentSince));
        const todayFolder = localDateFolder(today);

        for (const file of files.values()) {
          const cursor = cursors.get(file.path);
          const hot = cursor?.lastEventTs != null && cursor.lastEventTs >= hotSince;
          const todayFile = file.dateFolder === todayFolder;
          if (pass === 'poll') {
            // 新会话可能还没写出第一笔用量，或者最后一行还没写完。
            // 一直没有用量的旧文件（上次读到时已经过了热窗口）不再每次都读，交给冷检查。
            const waitingForUsage = cursor?.lastEventTs === null && cursor.mtimeMs >= hotSince;
            if (!cursor || hot || todayFile || waitingForUsage || cursor.offset < cursor.size) {
              await this.processFile(file, pass, stats);
            } else if (checkCold) {
              await this.processFile(file, pass, stats, { size: cursor.size, mtimeMs: cursor.mtimeMs });
            }
          } else if (hot || todayFile || file.dateFolder === yesterdayFolder || await this.modifiedSince(file.path, recentSince)) {
            if (await this.processFile(file, pass, stats)) completed.add(file.path);
          }
        }
        if (pass === 'fast') this.fastPassFiles = completed;
      }
    } catch {
      stats.badLines++;
    }
    return stats;
  }

  private async modifiedSince(path: string, since: number): Promise<boolean> {
    try {
      return (await fs.stat(path)).mtimeMs >= since;
    } catch {
      return false;
    }
  }

  private async processFile(file: LogFile, pass: Pass, stats: IngestStats, cold?: { size: number; mtimeMs: number }): Promise<boolean> {
    // A background backfill may overlap a poll. A cursor has one writer at a time.
    for (let pending = this.inFlight.get(file.path); pending; pending = this.inFlight.get(file.path)) {
      if (pass === 'poll') return false;
      await pending;
    }
    const reading = this.readFile(file, stats, cold).then(
      () => true,
      (error: unknown) => {
        // 列表是之前列的，文件可能已经不在了：不算读坏，等下次完整列的时候再看
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') this.index.forget(file.path);
        else stats.badLines++;
        return false;
      },
    ).finally(() => {
      this.inFlight.delete(file.path);
    });
    this.inFlight.set(file.path, reading);
    return reading;
  }

  private async readFile(log: LogFile, stats: IngestStats, cold?: { size: number; mtimeMs: number }): Promise<void> {
    const { path, tool, parentSessionId, compressed = false } = log;
    const file = await fs.open(path, 'r');
    try {
      const { size, mtimeMs } = await file.stat();
      // 冷检查：大小和修改时间都没变才跳过；等长改写时修改时间会变，往下按开头哈希判断要不要从头读
      if (cold && size === cold.size && mtimeMs === cold.mtimeMs) return;

      const headHash = await hashHead(file, size);
      const { store } = this.options;
      let cursor = store.getCursor(path);
      if (cursor && (cursor.tool !== tool || cursor.offset < 0 || cursor.offset > size
        || size < cursor.size || cursor.headHash !== headHash)) {
        cursor = null;
      }
      if (compressed) {
        // 压缩文件只有读完一次（位置 = 文件大小）才算数，没读完的从头再读；同一条用量按键去重，重读不会多算
        if (cursor && cursor.offset === size && cursor.size === size && cursor.mtimeMs === mtimeMs) return;
        cursor = null;
      }

      let decoder;
      try {
        decoder = createLogDecoder(store, tool, path, cursor, parentSessionId);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        cursor = null;
        decoder = createLogDecoder(store, tool, path, cursor, parentSessionId);
      }
      const start = cursor?.offset ?? 0;
      if (cursor && start === size && cursor.size === size && cursor.mtimeMs === mtimeMs) return;
      // 会话被强行结束时最后一行可能永远写不完，不然每次轮询都要重读这半行、再写一次库
      if (cursor && this.unfinished.get(path) === `${size}:${mtimeMs}:${start}`) return;

      // 已读到的位置：普通文件是文件里的字节位置；压缩文件没读完时记 0，读完记文件大小
      let offset = start;
      let savedOffset: number | null = null;
      let batchLines = 0;
      const flush = () => {
        const inserted = store.transaction(() => {
          const added = decoder.flush();
          store.setCursor({
            path, tool, size, mtimeMs, headHash, offset,
            state: decoder.serialize(), lastEventTs: decoder.lastEventTs,
          });
          return added;
        });
        if (tool === 'codex') this.codexMtimes?.set(path, mtimeMs);
        stats.eventsInserted += inserted;
        savedOffset = offset;
        batchLines = 0;
      };

      const fragments: Buffer[] = [];
      let position = start;
      let first = true;
      for await (const data of compressed ? decompressedChunks(file) : plainChunks(file, start, size)) {
        if (first) stats.filesRead++;
        first = false;
        stats.bytesRead += data.length;

        let lineStart = 0;
        for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10, lineStart)) {
          let line = data.subarray(lineStart, newline);
          if (fragments.length > 0) {
            fragments.push(line);
            line = Buffer.concat(fragments);
            fragments.length = 0;
          }
          this.consumeLine(tool, line, decoder, stats);
          lineStart = newline + 1;
          if (!compressed) offset = position + lineStart;
          if (++batchLines === linesPerTransaction) {
            flush();
            await new Promise<void>((done) => setImmediate(done));
          }
        }

        if (lineStart < data.length) fragments.push(data.subarray(lineStart));
        position += data.length;
      }

      if (compressed) {
        // 压缩文件已经写完，最后一行没有换行也是完整的一行
        if (fragments.length > 0) this.consumeLine(tool, Buffer.concat(fragments), decoder, stats);
        offset = size;
      }
      // Only checkpoint through a complete newline. The trailing fragments stay on disk.
      if (savedOffset !== offset) flush();
      if (offset < size) this.unfinished.set(path, `${size}:${mtimeMs}:${offset}`);
      else this.unfinished.delete(path);
    } finally {
      await file.close();
    }
  }

  private consumeLine(
    tool: LogTool,
    line: Buffer,
    decoder: ReturnType<typeof createLogDecoder>,
    stats: IngestStats,
  ): void {
    let record;
    try {
      record = parseLogLine(tool, line);
    } catch {
      stats.badLines++;
      return;
    }
    if (record) decoder.consume(record);
  }
}
