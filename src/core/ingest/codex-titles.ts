import { readFile, stat } from 'node:fs/promises';
import type { UsageStore } from '../storage/usage-store';
import { sanitizeTitle } from './title';

export class CodexTitles {
  private lastRead: { size: number; mtimeMs: number } | null = null;
  private inFlight: Promise<number> | null = null;

  constructor(private readonly opts: { store: UsageStore; file: string; log?: (line: string) => void }) {}

  /** 文件大小或修改时间变了才读；返回写了几个标题。 */
  sync(): Promise<number> {
    return this.inFlight ??= this.read().finally(() => { this.inFlight = null; });
  }

  private async read(): Promise<number> {
    const { store, file, log } = this.opts;
    let stamp: { size: number; mtimeMs: number };
    let content: string;
    try {
      const { size, mtimeMs } = await stat(file);
      if (this.lastRead?.size === size && this.lastRead.mtimeMs === mtimeMs) return 0;
      stamp = { size, mtimeMs };
      content = await readFile(file, 'utf8');
    } catch (error) {
      this.lastRead = null;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log?.('无法读取 Codex 会话标题索引');
      return 0;
    }

    const titles = new Map<string, string | null>();
    let badLines = 0;
    for (const line of content.split('\n')) {
      if (line.trim() === '') continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        badLines++;
        continue;
      }
      if (row === null || typeof row !== 'object') continue;
      const { id, thread_name: title } = row as { id?: unknown; thread_name?: unknown };
      if (typeof id === 'string' && id !== '' && typeof title === 'string') titles.set(id, sanitizeTitle(title));
    }

    if (titles.size > 0) {
      store.transaction(() => {
        for (const [id, title] of titles) store.writeSessionTitle('codex', id, title);
      });
    }
    this.lastRead = stamp;
    if (badLines > 0) log?.(`略过 ${badLines} 行无效的 Codex 会话标题索引`);
    return titles.size;
  }
}
