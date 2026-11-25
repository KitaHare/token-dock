// 主进程和数据核心进程（utilityProcess）之间的消息。
import type { DockSnapshot, Settings } from '../../shared/contracts';

export interface CorePaths {
  db: string;
  claudeProjects: string;
  codexRoots: string[];
  /** 旧 QuotaWidget 的 Claude Code mod 写的额度文件所在（C-005）。 */
  claudeQuotaDir: string;
  /** `~/.claude.json`，只从里面取套餐（第 03 轮 C-008）。 */
  claudeConfigFile: string;
  antigravityHubDir: string;
}

export type ToCore =
  | { type: 'init'; settings: Settings; paths: CorePaths; /** 主进程启动时判断的：环境里的 DeepSeek Key 是另外注入的。 */ deepseekKeyInjected: boolean }
  | { type: 'settings'; settings: Settings }
  | { type: 'refresh'; id: number }
  | { type: 'shutdown' };

export type FromCore =
  | { type: 'snapshot'; snapshot: DockSnapshot }
  | { type: 'refreshDone'; id: number; ok: boolean }
  | { type: 'log'; line: string };
