// 主进程和数据核心进程（utilityProcess）之间的消息。
import type { CustomDateRange, DockSnapshot, ModelPriceRow, OverviewData, PricingState, RefreshResult, Settings, ShareData, ShareRange, TrendsData, TrendsQuery } from '../../shared/contracts';

export interface CorePaths {
  db: string;
  claudeProjects: string;
  codexRoots: string[];
  /** TokenDock 的 Claude Code 插件写入额度文件的目录。 */
  claudeQuotaDir: string;
  /** `~/.claude.json`，只从里面取套餐（第 03 轮 C-008）。 */
  claudeConfigFile: string;
  antigravityHubDir: string;
  /** 第二期：Antigravity 的对话库目录（~/.gemini/antigravity/conversations）。 */
  antigravityConversations: string;
  /** Zed 等编辑器经 ACP 调 Antigravity 时的对话库目录（~/.gemini/antigravity-acp/conversations），格式同上。 */
  antigravityAcpConversations: string;
  /** Antigravity CLI 的对话库目录（~/.gemini/antigravity-cli/conversations），格式同上。 */
  antigravityCliConversations: string;
  antigravitySummaries: string;
  /** Zed 自带 Agent 的对话库（Windows：%LOCALAPPDATA%\Zed\threads\threads.db）。 */
  zedThreads: string;
  /** DeepSeek Harness（DSH）的会话日志目录（默认 ~/.dsh/sessions，支持 DSH_HOME 覆盖）。 */
  dshSessions: string;
  /** Grok Build 的数据目录（默认 ~/.grok，支持 GROK_HOME 覆盖）。 */
  grokHome: string;
  /** 第二期：价格表缓存（~/.token-dock/pricing-cache.json）。 */
  pricingCache: string;
  /** 第二期：Codex 的会话标题（~/.codex/session_index.jsonl）。 */
  codexSessionIndex: string;
}

/** 仪表盘和价格页的查询（第二期）：主进程带序号发过去，数据核心算好回 queryDone。 */
export type CoreQuery =
  | { kind: 'overview' }
  | { kind: 'trends'; query: TrendsQuery }
  | { kind: 'share'; range: ShareRange; custom?: CustomDateRange }
  | { kind: 'pricing' }
  | { kind: 'syncPricing' }
  | { kind: 'setOverride'; model: string; per1M: ModelPriceRow['per1M'] };

export type CoreQueryResult = OverviewData | TrendsData | ShareData | PricingState;

export type ToCore =
  | {
      type: 'init';
      settings: Settings;
      paths: CorePaths;
      /** 主进程启动时判断的：环境里的 DeepSeek Key 是另外注入的。 */
      deepseekKeyInjected: boolean;
      /** 主进程 app.getVersion() 取得的版本号，给 codex app-server 的 clientInfo.version 用。 */
      appVersion: string;
    }
  | { type: 'settings'; settings: Settings }
  | { type: 'refresh'; id: number }
  | { type: 'query'; id: number; query: CoreQuery }
  /** 锁屏、睡眠时 false：定时器全停；解锁、唤醒后 true：马上刷新一次再接着走。 */
  | { type: 'power'; active: boolean }
  | { type: 'shutdown' };

export type FromCore =
  | { type: 'snapshot'; snapshot: DockSnapshot }
  | ({ type: 'refreshDone'; id: number } & RefreshResult)
  | { type: 'queryDone'; id: number; ok: boolean; result?: CoreQueryResult }
  /** 价格表更新了、或手填单价变了（仪表盘、设置要重查）。 */
  | { type: 'pricingChanged' }
  | { type: 'log'; line: string };
