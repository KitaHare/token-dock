import { createHash } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FileCursor, UsageStore } from '../storage/usage-store';
import { createLogDecoder, parseLogLine, type LogTool } from './log-records';

export interface IngestRoots {
  claudeProjects: string;
  codexRoots: string[];
}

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

interface LogFile {
  path: string;
  tool: LogTool;
  dateFolder: string | null;
  parentSessionId?: string;
}

const chunkSize = 1024 * 1024;
const linesPerTransaction = 5000;
const defaultHotWindowMs = 30 * 60 * 1000;
/**
 * 冷文件多久查一次大小。轮询本身最慢 15 秒一次，45 + 15 ≤ 60，保证停过的会话接着写后 60 秒内导入（审查第 2 轮第 2 条）。
 */
export const COLD_CHECK_INTERVAL_MS = 45_000;

async function readDirectory(path: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function findClaudeFiles(root: string): Promise<LogFile[]> {
  const files: LogFile[] = [];
  for (const project of await readDirectory(root)) {
    if (!project.isDirectory()) continue;
    const folder = join(root, project.name);
    for (const entry of await readDirectory(folder)) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push({ path: join(folder, entry.name), tool: 'claude', dateFolder: null });
      } else if (entry.isDirectory()) {
        const subagents = join(folder, entry.name, 'subagents');
        for (const agent of await readDirectory(subagents)) {
          if (agent.isFile() && agent.name.endsWith('.jsonl')) {
            files.push({ path: join(subagents, agent.name), tool: 'claude', dateFolder: null, parentSessionId: entry.name });
          }
        }
      }
    }
  }
  return files;
}

async function findCodexFiles(root: string): Promise<LogFile[]> {
  const files: LogFile[] = [];
  function addFile(entry: Dirent, folder: string, dateFolder: string | null): void {
    if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
      files.push({ path: join(folder, entry.name), tool: 'codex', dateFolder });
    }
  }

  for (const year of await readDirectory(root)) {
    addFile(year, root, null);
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearFolder = join(root, year.name);
    for (const month of await readDirectory(yearFolder)) {
      if (!month.isDirectory() || !/^(0[1-9]|1[0-2])$/.test(month.name)) continue;
      const monthFolder = join(yearFolder, month.name);
      for (const day of await readDirectory(monthFolder)) {
        if (!day.isDirectory() || !/^(0[1-9]|[12]\d|3[01])$/.test(day.name)) continue;
        const dayFolder = join(monthFolder, day.name);
        const date = `${year.name}/${month.name}/${day.name}`;
        for (const entry of await readDirectory(dayFolder)) addFile(entry, dayFolder, date);
      }
    }
  }
  return files;
}

function localDateFolder(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}/${month}/${day}`;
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

export class IngestEngine {
  private fastPassFiles = new Set<string>();
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private coldCheckDueAt = -Infinity;

  constructor(private readonly options: IngestOptions) {}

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
      const { claudeProjects, codexRoots } = this.options.roots;
      const groups = await Promise.all([
        findClaudeFiles(resolve(claudeProjects)),
        ...codexRoots.map((root) => findCodexFiles(resolve(root))),
      ]);
      const files = new Map(groups.flat().map((file) => [file.path, file]));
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
        const now = (this.options.now ?? Date.now)();
        const today = new Date(now);
        const previousMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
        const recentSince = pass === 'fast' ? this.options.recentSince?.() ?? +previousMidnight : +previousMidnight;
        const yesterdayFolder = localDateFolder(new Date(recentSince));
        const todayFolder = localDateFolder(today);
        const hotSince = now - (this.options.hotWindowMs ?? defaultHotWindowMs);
        const cursors = new Map(this.options.store.listCursors().map((cursor) => [cursor.path, cursor]));
        const checkCold = pass === 'poll' && now >= this.coldCheckDueAt;
        if (checkCold) this.coldCheckDueAt = now + COLD_CHECK_INTERVAL_MS;

        for (const file of files.values()) {
          const cursor = cursors.get(file.path);
          const hot = cursor?.lastEventTs != null && cursor.lastEventTs >= hotSince;
          const todayFile = file.dateFolder === todayFolder;
          if (pass === 'poll') {
            // A new session may still be writing its first usage record or an unfinished line.
            if (!cursor || hot || todayFile || cursor.lastEventTs === null || cursor.offset < cursor.size) {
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
      () => {
        stats.badLines++;
        return false;
      },
    ).finally(() => {
      this.inFlight.delete(file.path);
    });
    this.inFlight.set(file.path, reading);
    return reading;
  }

  private async readFile(log: LogFile, stats: IngestStats, cold?: { size: number; mtimeMs: number }): Promise<void> {
    const { path, tool, parentSessionId } = log;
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
        stats.eventsInserted += inserted;
        savedOffset = offset;
        batchLines = 0;
      };

      const fragments: Buffer[] = [];
      for (let position = start; position < size;) {
        const chunk = Buffer.allocUnsafe(Math.min(chunkSize, size - position));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        if (position === start) stats.filesRead++;
        stats.bytesRead += bytesRead;

        const data = chunk.subarray(0, bytesRead);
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
          offset = position + lineStart;
          if (++batchLines === linesPerTransaction) {
            flush();
            await new Promise<void>((done) => setImmediate(done));
          }
        }

        if (lineStart < bytesRead) fragments.push(data.subarray(lineStart));
        position += bytesRead;
      }

      // Only checkpoint through a complete newline. The trailing fragments stay on disk.
      if (savedOffset !== offset) flush();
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
