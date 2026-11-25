// 界面（渲染进程）和主进程之间的数据结构。由主控 Claude 定死（第 01 轮 PLAN.md 2.3；第 02 轮 plan/02-frosted-glass/PLAN.md 2.3）。
// 第二期的字段先留着，值一律 null / 空数组。

export type ProviderId = 'claude' | 'codex' | 'gemini' | 'deepseek';
export type DockOrientation = 'right' | 'top';
export type DockLayerMode = 'topmost' | 'appbar' | 'autohide';

export const PROVIDER_IDS: readonly ProviderId[] = ['claude', 'codex', 'gemini', 'deepseek'];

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

/**
 * 这一家现在有什么问题（给界面挑短标签用，比如 DeepSeek 没设 Key 时小条上写「没设 Key」）。
 * idle = 数据超过 30 分钟没更新（Claude Code / Codex 最近没在用）。
 */
export type ProviderIssue = 'no-key' | 'not-running' | 'network' | 'http-error' | 'bad-format' | 'no-data' | 'idle';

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
  issue: ProviderIssue | null;
  /**
   * 出问题时给用户看的中文：标题一句、说明一句（设计稿 draft-5 的写法）；
   * badge 是小条角标的悬停提示（「最近没更新，悬停看详情」）。
   */
  notice: { title: string; text: string; badge: string } | null;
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

export type DeepSeekInterval = 5 | 15 | 30 | 60 | 360 | 720 | 1440;
export const DEEPSEEK_INTERVALS: readonly DeepSeekInterval[] = [5, 15, 30, 60, 360, 720, 1440];

export interface Settings {
  orientation: DockOrientation;
  layer: DockLayerMode;
  order: ProviderId[];
  shown: Record<ProviderId, boolean>;
  deepseekIntervalMinutes: DeepSeekInterval;
  autostart: boolean;
  /** 玻璃透明度 40–100，每档 5，默认 80（R-013）。叠色 = (100 − 透明度) ÷ 100。 */
  glassTransparency: number;
  /** 应急项，不出现在设置界面：fallback = 一直用半透明深色、不开磨砂（第 02 轮 PLAN.md 第 3 节 3）。 */
  glassMode: 'auto' | 'fallback';
}

export const DEFAULT_SETTINGS: Settings = {
  orientation: 'right',
  layer: 'topmost',
  order: ['claude', 'codex', 'gemini', 'deepseek'],
  shown: { claude: true, codex: true, gemini: true, deepseek: true },
  deepseekIntervalMinutes: 60,
  autostart: false,
  glassTransparency: 80,
  glassMode: 'auto',
};

export type GlassFallbackReason = 'transparency-off' | 'high-contrast' | 'unsupported' | 'api-failed' | 'forced';
export type GlassStatus = { mode: 'frosted' } | { mode: 'fallback'; reason: GlassFallbackReason };

/** 悬停卡现在显示哪一家；null = 没显示。 */
export type HoverState = { id: ProviderId; pinned: boolean } | null;

/** 小条上某一家按钮的位置（相对小条窗口左上角，逻辑像素）。 */
export interface AnchorRect { x: number; y: number; width: number; height: number }

export type ViewName = 'dock' | 'card' | 'settings' | 'edge';

export interface InitialState {
  snapshot: DockSnapshot | null;
  settings: Settings;
  glass: GlassStatus;
  hover: HoverState;
}

/** 预加载脚本暴露给界面的 window.tokendock。 */
export interface TokenDockApi {
  view: ViewName;
  getInitial(): Promise<InitialState>;
  onSnapshot(cb: (s: DockSnapshot) => void): () => void;
  onSettingsChanged(cb: (s: Settings) => void): () => void;
  onGlassStatus(cb: (s: GlassStatus) => void): () => void;
  onHover(cb: (h: HoverState) => void): () => void;
  /** 立即刷新；返回 ok=false 表示有的数据这次没读到。 */
  refreshNow(): Promise<{ ok: boolean }>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;
  /** 拖滑块时：主进程转给小条和悬停卡，不立刻写盘。 */
  previewSettings(patch: Partial<Settings>): void;
  /** 小条、悬停卡、设置窗口报告内容尺寸（逻辑像素）；key 用来分辨悬停卡换了哪一家。 */
  reportContentSize(size: { width: number; height: number; key?: string }): void;
  openSettings(): void;
  closeSettings(): void;
  hoverEnter(id: ProviderId, rect: AnchorRect): void;
  hoverLeave(): void;
  togglePin(id: ProviderId, rect: AnchorRect): void;
  unpin(): void;
  cardPointer(inside: boolean): void;
  /** 键盘焦点在不在小条里（自动隐藏时算「忙」，不收起；鼠标点出来的焦点不算）。 */
  reportKeyboardFocus(on: boolean): void;
  showContextMenu(): void;
}

export const IPC = {
  getInitial: 'app:getInitial',
  snapshot: 'dock:snapshot',
  settingsChanged: 'settings:changed',
  glassStatus: 'glass:status',
  hover: 'hover:state',
  refreshNow: 'dock:refreshNow',
  updateSettings: 'settings:update',
  previewSettings: 'settings:preview',
  reportContentSize: 'window:contentSize',
  openSettings: 'window:openSettings',
  closeSettings: 'window:closeSettings',
  hoverEnter: 'hover:enter',
  hoverLeave: 'hover:leave',
  togglePin: 'hover:togglePin',
  unpin: 'hover:unpin',
  cardPointer: 'hover:cardPointer',
  keyboardFocus: 'dock:keyboardFocus',
  contextMenu: 'dock:contextMenu',
} as const;
