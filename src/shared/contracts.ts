// 界面（渲染进程）和主进程之间的数据结构。由主控 Claude 定死（第 01 轮 PLAN.md 2.3）。
// 第二期的字段先留着，值一律 null / 空数组。

export type ProviderId = 'claude' | 'codex' | 'gemini' | 'deepseek';
export type DockOrientation = 'right' | 'top';
export type DockLayerMode = 'topmost' | 'appbar' | 'autohide';

export interface QuotaWindow {
  /** 剩余百分比 0–100；不知道就是 null。过了重置时间、又没读到新数据时按 100。 */
  remainingPercent: number | null;
  resetsAt: string | null;
  /** 过了重置时间、按满额显示。 */
  isReset: boolean;
  /** 剩余低于 10%。 */
  isLow: boolean;
  seenAt: string | null;
}

export type CardStatus = 'live' | 'stale' | 'error' | 'never' | 'loading';

export interface ActiveSession {
  sessionId: string;
  title: string;
  modelsCount: number;
  primaryModel: string;
  subagents: number;
  lastActiveAt: string;
  isRunning: boolean;
  totalTokens: number;
  contextPercent: number | null;
}

export interface ProviderCard {
  id: ProviderId;
  displayName: string;
  /** 套餐名，绝不含账号、邮箱（C-001）。 */
  plan: string | null;
  fiveHour?: QuotaWindow;
  week?: QuotaWindow;
  /** 只有 DeepSeek。 */
  balance?: { amount: number; currency: string; isLow: boolean; granted: number | null; toppedUp: number | null };
  status: CardStatus;
  /** 出问题时给用户看的中文：标题一句、说明一句（设计稿 draft-2 的写法）。 */
  notice: { title: string; text: string } | null;
  updatedAt: string | null;
  /** 第一期 Gemini、DeepSeek 为 null（Gemini token 第二期接入）。 */
  today: { tokens: number | null; costUsd: number | null };
  month: { tokens: number | null; costUsd: number | null };
  activeSessions: number;
  /** 第二期（R-012）。第一期为空数组。 */
  sessions: ActiveSession[];
}

export interface DockSnapshot {
  generatedAt: string;
  /** 首次启动还没读完近两天的日志时为 null，界面显示「读取中」。 */
  todayTokens: number | null;
  todayCostUsd: number | null;
  runningSessions: number | null;
  tokensPerSecond: number | null;
  /** 后台补历史的进度；补完或没在补时为 null。 */
  backfill: { percent: number } | null;
  /** 按设置的顺序、只含要显示的。 */
  providers: ProviderCard[];
}

export interface Settings {
  orientation: DockOrientation;
  layer: DockLayerMode;
  order: ProviderId[];
  shown: Record<ProviderId, boolean>;
  deepseekIntervalMinutes: 5 | 15 | 30 | 60 | 360 | 720 | 1440;
  autostart: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  orientation: 'right',
  layer: 'topmost',
  order: ['claude', 'codex', 'gemini', 'deepseek'],
  shown: { claude: true, codex: true, gemini: true, deepseek: true },
  deepseekIntervalMinutes: 60,
  autostart: false,
};
