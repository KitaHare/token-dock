// Claude Code、Codex 的会话日志在哪：完整列一遍，或者只看可能有新文件的地方。
// 完整列一遍要几十毫秒（Codex 按年/月/日分了几百个文件夹），平时轮询每 3 秒一次，不能每次都列。
import { promises as fs, type Dirent } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { findCodexRollouts, findCodexRolloutsOn, localDateFolder, type CodexRollout } from './codex-rollouts';
import type { LogTool } from './log-records';

export interface LogRoots {
  claudeProjects: string;
  codexRoots: string[];
}

export interface LogFile {
  path: string;
  tool: LogTool;
  dateFolder: string | null;
  parentSessionId?: string;
  /** Codex 压缩过的旧会话（.jsonl.zst）：不再变化，每次都从头解压着读完，读完才记位置。 */
  compressed?: boolean;
}

async function readDirectory(path: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function mtimeOf(path: string): Promise<number | null> {
  try {
    return (await fs.stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

/** 一个会话的子代理日志：<项目>/<会话 id>/subagents/*.jsonl。 */
async function findSubagentFiles(sessionFolder: string): Promise<LogFile[]> {
  const subagents = join(sessionFolder, 'subagents');
  const files: LogFile[] = [];
  for (const agent of await readDirectory(subagents)) {
    if (agent.isFile() && agent.name.endsWith('.jsonl')) {
      files.push({ path: join(subagents, agent.name), tool: 'claude', dateFolder: null, parentSessionId: basename(sessionFolder) });
    }
  }
  return files;
}

/** 一个 Claude 项目文件夹里的会话日志和子代理日志。 */
async function findProjectFiles(folder: string): Promise<LogFile[]> {
  const files: LogFile[] = [];
  for (const entry of await readDirectory(folder)) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push({ path: join(folder, entry.name), tool: 'claude', dateFolder: null });
    } else if (entry.isDirectory()) {
      files.push(...await findSubagentFiles(join(folder, entry.name)));
    }
  }
  return files;
}

async function findCodexFiles(root: string): Promise<LogFile[]> {
  return (await findCodexRollouts(root)).map(toLogFile);
}

function toLogFile({ path, dateFolder, compressed }: CodexRollout): LogFile {
  return { path, tool: 'codex', dateFolder, compressed };
}

/** 子代理日志所在的文件夹：会话日志 <项目>/<id>.jsonl → <项目>/<id>；子代理日志 → 它所属的会话文件夹。 */
export function sessionFolderOf(path: string): string {
  const parent = dirname(path);
  return basename(parent) === 'subagents' ? dirname(parent) : join(parent, basename(path, '.jsonl'));
}

/**
 * 记住上次列出的日志文件。平时只看可能有新文件的地方：
 * - Claude：根目录、项目文件夹的修改时间变了（里面新建或删了东西）才重新列这个文件夹；
 *   正在写的会话，它的 subagents 文件夹每次都列（新的子代理日志只改那个文件夹的修改时间）。
 * - Codex：只列当天和前一天的日期文件夹（新会话只会出现在当天）。
 * 完整列一遍（listAll）留给首次导入和冷检查，兜住漏掉的、删掉的、移到归档目录的。
 */
export class LogFileIndex {
  private files = new Map<string, LogFile>();
  /** Claude 根目录和各项目文件夹 → 列的时候的修改时间。 */
  private folderMtimes = new Map<string, number>();
  private listed = false;

  constructor(private readonly roots: LogRoots) {}

  get ready(): boolean {
    return this.listed;
  }

  async listAll(): Promise<LogFile[]> {
    const folderMtimes = new Map<string, number>();
    const groups = await Promise.all([
      this.listClaude(resolve(this.roots.claudeProjects), folderMtimes),
      ...this.roots.codexRoots.map((root) => findCodexFiles(resolve(root))),
    ]);
    this.files = new Map(groups.flat().map((file) => [file.path, file]));
    this.folderMtimes = folderMtimes;
    this.listed = true;
    return [...this.files.values()];
  }

  /** 只看可能有新文件的地方；activeSessionFolders 是正在写的 Claude 会话（见 sessionFolderOf）。 */
  async listChanged(now: Date, activeSessionFolders: Iterable<string>): Promise<LogFile[]> {
    if (!this.listed) return this.listAll();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const days = [localDateFolder(now), localDateFolder(yesterday)];
    await Promise.all([
      this.refreshClaude(resolve(this.roots.claudeProjects), activeSessionFolders),
      ...this.roots.codexRoots.flatMap((root) => days.map(async (day) => {
        // 这一天的文件夹按这次列到的为准：Codex 把旧会话压成 .zst 时原来的 .jsonl 会消失
        const folder = join(resolve(root), ...day.split('/')) + sep;
        const found = await findCodexRolloutsOn(resolve(root), day);
        for (const [path, file] of this.files) if (file.tool === 'codex' && path.startsWith(folder)) this.files.delete(path);
        for (const rollout of found) this.files.set(rollout.path, toLogFile(rollout));
      })),
    ]);
    return [...this.files.values()];
  }

  /** 文件已经不在了（被删、被压缩、被移走）：先从列表里去掉，下次完整列的时候再看它去了哪。 */
  forget(path: string): void {
    this.files.delete(path);
  }

  /** 上次列出的 Codex 会话日志（读额度用，省得再列一遍）。 */
  codexFiles(): LogFile[] {
    return [...this.files.values()].filter((file) => file.tool === 'codex');
  }

  private async listClaude(root: string, folderMtimes: Map<string, number>): Promise<LogFile[]> {
    // 先取修改时间再列：中间新建的文件这次列得到，下次修改时间对不上会再列一次，不会漏
    const rootMtime = await mtimeOf(root);
    if (rootMtime === null) return [];
    folderMtimes.set(root, rootMtime);
    const projects = (await readDirectory(root)).filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
    const groups = await Promise.all(projects.map(async (folder) => {
      const mtime = await mtimeOf(folder);
      if (mtime === null) return [];
      folderMtimes.set(folder, mtime);
      return findProjectFiles(folder);
    }));
    return groups.flat();
  }

  private async refreshClaude(root: string, activeSessionFolders: Iterable<string>): Promise<void> {
    const rootMtime = await mtimeOf(root);
    if (rootMtime !== this.folderMtimes.get(root)) {
      // 根目录变了：有项目文件夹新建或删掉，整个 Claude 部分重列
      const folderMtimes = new Map<string, number>();
      const files = await this.listClaude(root, folderMtimes);
      this.dropClaude(() => true);
      for (const file of files) this.files.set(file.path, file);
      this.folderMtimes = folderMtimes;
    } else {
      const projects = [...this.folderMtimes.keys()].filter((folder) => folder !== root);
      await Promise.all(projects.map(async (folder) => {
        const mtime = await mtimeOf(folder);
        if (mtime === this.folderMtimes.get(folder)) return;
        const files = mtime === null ? [] : await findProjectFiles(folder);
        this.dropClaude((path) => path.startsWith(folder + sep));
        for (const file of files) this.files.set(file.path, file);
        if (mtime === null) this.folderMtimes.delete(folder);
        else this.folderMtimes.set(folder, mtime);
      }));
    }
    await Promise.all([...new Set(activeSessionFolders)].map(async (folder) => {
      for (const file of await findSubagentFiles(folder)) if (!this.files.has(file.path)) this.files.set(file.path, file);
    }));
  }

  private dropClaude(match: (path: string) => boolean): void {
    for (const [path, file] of this.files) if (file.tool === 'claude' && match(path)) this.files.delete(path);
  }
}
