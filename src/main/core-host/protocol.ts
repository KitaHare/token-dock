// 主进程和数据核心进程（utilityProcess）之间的消息。
import type { DockSnapshot, Settings } from '../../shared/contracts';

export interface CorePaths {
  db: string;
  claudeProjects: string;
  codexRoots: string[];
  /** 旧 QuotaWidget 的 Claude Code mod 写的额度文件所在（C-005）。 */
  claudeQuotaDir: string;
  antigravityHubDir: string;
}

export type ToCore =
  | { type: 'init'; settings: Settings; paths: CorePaths }
  | { type: 'settings'; settings: Settings }
  | { type: 'refresh'; id: number }
  | { type: 'shutdown' };

export type FromCore =
  | { type: 'snapshot'; snapshot: DockSnapshot }
  | { type: 'refreshDone'; id: number; ok: boolean }
  | { type: 'log'; line: string };
