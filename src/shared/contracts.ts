// 界面（渲染进程）和主进程之间的数据结构。由主控 Claude 定死（第 01 轮 PLAN.md 2.3；第 02 轮 plan/02-frosted-glass/PLAN.md 2.3）。
// 第二期的字段都已接上数据；某一家没有的，值为 null / 空数组。

import type { VendorId } from './vendors';

export type ProviderId = 'claude' | 'codex' | 'gemini' | 'deepseek' | 'grok' | 'kimi' | 'glm' | 'minimax';
/** 产生用量和活跃会话的 Agent 客户端 / Harness。 */
export type HarnessId = 'claude' | 'codex' | 'antigravity' | 'zed' | 'dsh' | 'grok' | 'kimi' | 'glm' | 'minimax';
export type DockOrientation = 'right' | 'top';
export type DockEdge = 'left' | 'right' | 'top' | 'bottom';
export type DockLayerMode = 'topmost' | 'appbar' | 'autohide';

/**
 * 已经接好、能在设置里选的。Kimi、GLM、MiniMax 只预留了名称、图标和接口，不在这里就哪都不显示、也不查。
 * 接一家要做三件事：在 core-host/index.ts 填上 harnesses（用量）和 harnessQuota（额度），把 id 加到这里，
 * 再加进 DEFAULT_SETTINGS 的 order 和 shown（默认 false）。
 */
export const PROVIDER_IDS: readonly ProviderId[] = ['claude', 'codex', 'gemini', 'deepseek', 'grok'];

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

/** 运行中的会话（R-012，第二期）：最近 2 分钟有新记录的根会话。 */
export interface ActiveSession {
  sessionId: string;
  /** 没有标题时是 null，界面写「未命名会话（HH:MM 开始）」。 */
  title: string | null;
  startedAt: string;
  /** 0 表示有动静、还没有回复（第 06 轮起 Gemini 会出现），界面写「等待首条回复」。 */
  modelsCount: number;
  /** 这个会话里 token 最多的模型（含子代理）。 */
  primaryModel: string;
  subagents: number;
  lastActiveAt: string;
  isRunning: boolean;
  /** 整个会话（含子代理）的 token。 */
  totalTokens: number;
  /** 最近一次请求的输入侧 ÷ 上下文上限 × 100；不知道上限时是 null。 */
  contextPercent: number | null;
  /** 最近 1 分钟平均每秒输出的 token（含子代理），算法和小条上的 tok/s 一样。 */
  tokensPerSecond: number;
}

/** 小条「会话」悬停卡里的一行：带上是哪个客户端（harness）以及对应的额度槽（若有）。 */
export type RunningSession = ActiveSession & { harness: HarnessId; provider: ProviderId | null };

/** 重置卡（R-021，第 05 轮）。expiresAt 是可用的卡的过期时间（ISO），早的在前。 */
export interface ResetCredits {
  count: number;
  expiresAt: string[];
  seenAt: string;
}

export interface ProviderCard {
  id: ProviderId;
  displayName: string;
  /** 套餐名，绝不含账号、邮箱（C-001）。 */
  plan: string | null;
  /** 读到了额度却没有这个字段 = 这个套餐没有 5 小时限制（Grok、Codex 的 Pro、Pro Lite 等，第 17 轮）：界面不画内圈。 */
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
  /** DeepSeek 的 tokens、costUsd 一律为 null、unpricedModels 为空数组（本机没有它的用量日志）；Gemini 从 Antigravity 导入（R-020），Q-001 退路时同样如此。 */
  // unpricedModels：有用量但没单价、没算进 costUsd 的模型（审查第 2 轮第 5 条，界面写「不含 N 个没单价的模型」）
  today: { tokens: number | null; costUsd: number | null; unpricedModels: string[] };
  month: { tokens: number | null; costUsd: number | null; unpricedModels: string[] };
  activeSessions: number;
  /** 运行中的会话，最近活动的在前，最多 5 个（R-012）；claude、codex 有，gemini 第 06 轮起有（R-022，开关关掉或 Q-001 退路时没有），grok 有，deepseek 没有。 */
  sessions: ActiveSession[];
  /** 重置卡（R-021）。每家都有这个字段，只有 codex 会有值；null 时不显示。 */
  resets: ResetCredits | null;
}

export interface DockSnapshot {
  generatedAt: string;
  /** 首次启动还没读完近两天的日志时为 null，界面显示「读取中」。 */
  todayTokens: number | null;
  todayCostUsd: number | null;
  /** 今日有用量但没单价、没算进 todayCostUsd 的模型。 */
  todayUnpricedModels: string[];
  runningSessions: number | null;
  tokensPerSecond: number | null;
  /** 各家运行中的会话合在一起，输出快的在前（小条「会话」的悬停卡）；合起来最多列 8 个（RUNNING_LIST_LIMIT），total 是全部的个数。只给小条和悬停卡，其余窗口拿到的 list 是空的。 */
  running: { total: number; list: RunningSession[] } | null;
  /** 今日 token 和费用里有没有算 Gemini（Q-001 退路时为 false）。第 06 轮起每秒 token 数也跟着它。 */
  geminiIncluded: boolean;
  /** 第 06 轮（R-022）：会话数和 Gemini 悬停卡的列表算没算 Gemini（开关关掉或 Q-001 退路时为 false）。 */
  geminiSessionsIncluded: boolean;
  /** 后台补历史的进度；补完或没在补时为 null。 */
  backfill: { percent: number } | null;
  /** 按设置的顺序、只含要显示的。 */
  providers: ProviderCard[];
}

export type DeepSeekInterval = 5 | 15 | 30 | 60 | 360 | 720 | 1440;
export const DEEPSEEK_INTERVALS: readonly DeepSeekInterval[] = [5, 15, 30, 60, 360, 720, 1440];

export type DashboardTab = 'overview' | 'trends' | 'share';
export type OverviewHeatMetric = 'tokens' | 'cost';
/** 概览右侧占比的分组。 */
export type OverviewGroupBy = 'tool' | 'harness' | 'channel';
export type ShareMetric = 'tokens' | 'cost';

export interface CustomDateRange {
  from: string;
  to: string;
}

export interface DashboardPrefs {
  tab: DashboardTab;
  overviewHeat: OverviewHeatMetric;
  overviewGroupBy: OverviewGroupBy;
  trends: {
    groupBy: TrendGroupBy;
    chart: TrendChartType;
    range: TrendRange;
    from?: string;
    to?: string;
  };
  share: {
    groupBy: TrendGroupBy;
    metric: ShareMetric;
    range: ShareRange;
    from?: string;
    to?: string;
  };
}

export const DEFAULT_DASHBOARD_PREFS: DashboardPrefs = {
  tab: 'overview',
  overviewHeat: 'tokens',
  overviewGroupBy: 'tool',
  trends: { groupBy: 'tool', chart: 'bars', range: '30d' },
  share: { groupBy: 'tool', metric: 'tokens', range: '30d' },
};

export interface Settings {
  orientation: DockOrientation;
  dockEdge: DockEdge | null;
  /** 小条左上角的屏幕逻辑坐标，null 时使用默认位置。 */
  dockPosition: { x: number; y: number } | null;
  /** 小条所在显示器的 ID，主进程自己记。null 表示居中跟随主屏；旧配置里有 dockPosition 但没有 ID 时按坐标找屏。 */
  dockDisplayId: number | null;
  layer: DockLayerMode;
  order: ProviderId[];
  shown: Partial<Record<ProviderId, boolean>>;
  deepseekIntervalMinutes: DeepSeekInterval;
  autostart: boolean;
  /** 玻璃透明度 40–100，每档 5，默认 80（R-013）。叠色 = (100 − 透明度) ÷ 100。 */
  glassTransparency: number;
  /** 应急项，不出现在设置界面：fallback = 一直用半透明深色、不开磨砂（第 02 轮 PLAN.md 第 3 节 3）。 */
  glassMode: 'auto' | 'fallback';
  /** 仪表盘上次的位置和大小（逻辑像素）；主进程自己记，界面改不了。 */
  dashboardBounds: { x: number; y: number; width: number; height: number } | null;
  /** 仪表盘记忆的页签、口径与时间范围筛选；关闭重开及重启后保留。 */
  dashboardPrefs: DashboardPrefs;
  /** 自动检查更新（第 24 轮 R-043）：启动后约 30 秒、程序开着每 24 小时查一次 GitHub 上的最新版本号，只查不下。默认开，升级上来的也开。 */
  autoCheckUpdates: boolean;
  /** 发现新版本时在悬浮栏旁弹提醒卡片（R-045）。默认开，升级上来的也开；autoCheckUpdates 关着时界面变灰、值保留。 */
  notifyOnUpdate: boolean;
  /** 用户点「跳过此版本」跳过的版本（R-046）：严格三段版本号、不带 v。只由主进程写（不进 EDITABLE，界面改不了）；本机版本 ≥ 它、或查到比它更高的新版本时清成 null。 */
  skippedUpdateVersion: string | null;
}

export const DEFAULT_SETTINGS: Settings = {
  orientation: 'right',
  dockEdge: 'right',
  dockPosition: null,
  dockDisplayId: null,
  layer: 'topmost',
  order: ['claude', 'codex', 'gemini', 'deepseek', 'grok'],
  // 后加的厂商默认不显示，要用的在设置里打开
  shown: { claude: true, codex: true, gemini: true, deepseek: true, grok: false },
  deepseekIntervalMinutes: 60,
  autostart: false,
  glassTransparency: 80,
  glassMode: 'auto',
  dashboardBounds: null,
  dashboardPrefs: DEFAULT_DASHBOARD_PREFS,
  autoCheckUpdates: true,
  notifyOnUpdate: true,
  skippedUpdateVersion: null,
};

export type GlassFallbackReason = 'transparency-off' | 'high-contrast' | 'unsupported' | 'api-failed' | 'forced';
export type GlassStatus = { mode: 'frosted' } | { mode: 'fallback'; reason: GlassFallbackReason };

/** 悬停卡显示哪一家，或者 sessions = 小条「会话」的运行中会话列表。 */
export type HoverId = ProviderId | 'sessions';
export const HOVER_IDS: readonly HoverId[] = [...PROVIDER_IDS, 'sessions'];

/** 悬停卡现在显示什么；null = 没显示。 */
export type HoverState = { id: HoverId; pinned: boolean } | null;

/** 小条上某一家按钮的位置（相对小条窗口左上角，逻辑像素）。 */
export interface AnchorRect { x: number; y: number; width: number; height: number }

/** notify = 新版本提醒卡片（第 24 轮 R-045）：无焦点的磨砂小窗，点完就销毁。 */
export type ViewName = 'dock' | 'card' | 'settings' | 'edge' | 'dashboard' | 'notify';
export type EdgeWindowMode = 'line' | 'preview';

export interface InitialState {
  snapshot: DockSnapshot | null;
  settings: Settings;
  glass: GlassStatus;
  hover: HoverState;
  /** 要显示标记的版本（第 24 轮 R-044，齿轮圆点和提醒卡片用；规则见 UpdateState.availableVersion）；没有为 null。 */
  updateAvailable: string | null;
  /** 本机版本（app.getVersion()，不带 v），提醒卡片的说明用。 */
  appVersion: string;
}

// ---------------- 第二期：仪表盘（R-008）和价格（R-010、R-011） ----------------
// 方案 plan/04-dashboard/PLAN.md 2.2、2.3。日期一律是本机时区的「YYYY-MM-DD」。

/** 仪表盘里「按厂商」的一组：模型厂商（名单见 shared/vendors.ts），认不出的是 other。 */
export type UsageToolId = VendorId | 'other';
export type TrendGroupBy = 'tool' | 'harness' | 'model';
export type TrendChartType = 'bars' | 'line';
export type TrendRange = '7d' | '30d' | '90d' | '1y' | 'all' | 'custom';

/** 合计费用：只加有单价的；范围里有用量但全部没单价时 usd 为 null；没有用量时为 0。 */
/** unknownTokens：日志里没写模型名的 token（照常计入用量，但算不出费用，也不算在「没单价的模型」里）。 */
export interface CostSummary { usd: number | null; unpricedModels: string[]; unknownTokens: number }

export interface HeatmapCell { date: string; tokens: number; costUsd: number | null }

/** 占比、图例的一行。id：按厂商是厂商编号，按客户端是客户端编号，按通道是通道名，按模型是模型名。 */
export interface BreakdownItem {
  id: string;
  tool: UsageToolId;
  tokens: number;
  /** 0–100。 */
  sharePercent: number;
  /** 这一行的费用；这一行全部没有单价时为 null。 */
  costUsd: number | null;
  unpricedModels: string[];
  /** 这一行里没写模型名的 token。 */
  unknownTokens: number;
}

export interface OverviewData {
  generatedAt: string;
  totalTokens: number;
  totalCost: CostSummary;
  activeDays: number;
  /** 今天还没用时，算到昨天为止。 */
  currentStreakDays: number;
  /** 把所有回复按时间排好，相邻两条隔 5 分钟以内的那段才算。 */
  activeMinutes: number;
  peakDay: { date: string; tokens: number } | null;
  topModel: { model: string; tool: UsageToolId; tokens: number } | null;
  /** 模型回复的次数（第 8 节 3A）。 */
  messages: number;
  /** 从「本周一往前 52 周的那个周一」到今天，每天一格，按日期升序；没用量的天 tokens = 0、costUsd = 0。 */
  heatmap: HeatmapCell[];
  /** 按 token 从多到少，全部列出（界面自己合「其他 N 个」）。 */
  byModel: BreakdownItem[];
  byTool: BreakdownItem[];
  /** 按 Agent 客户端（Harness）汇总的占比。 */
  byHarness: BreakdownItem[];
  /** 按接入/计费通道汇总的占比（外接通道如 commandcode、zed.dev，日志里没写通道的按客户端归为「默认」）。 */
  byChannel: BreakdownItem[];
  /** 全部历史用过的每个模型（键同 byModel 的 id，未知模型为 'unknown'）的级别（R-042）。 */
  modelTiers: Record<string, ModelTier>;
  /** Q-001 退路：Gemini 没计入时 included = false，reason 是给用户看的中文。 */
  gemini: { included: boolean; reason: string | null };
}

export interface TrendsQuery {
  groupBy: TrendGroupBy;
  chart: TrendChartType;
  range: TrendRange;
  /** range === 'custom' 时的起止日期（本机时区 YYYY-MM-DD，含首尾）。 */
  from?: string;
  to?: string;
}

/** 柱状和折线共用的用量桶：start 是本地日期或该周的周一。 */
export interface TrendBar {
  start: string;
  totalTokens: number;
  costUsd: number | null;
  bySeries: Record<string, number>;
  /** 仅记录桶内有用量的组。该组用量全部没有单价时，费用为 null。 */
  costBySeries: Record<string, number | null>;
}

export interface TrendsData {
  query: TrendsQuery;
  /** 7/30/90 天按天，1 年、全部按周；自定义区间不超过 90 天按天，超过按周。 */
  granularity: 'day' | 'week';
  /** 图例：整个范围里每一组的合计，按 token 从多到少。 */
  series: BreakdownItem[];
  bars: TrendBar[];
  gemini: { included: boolean; reason: string | null };
}

/** 百分比页时间范围：比趋势多「1 天」（本机今天 0 点至今）；趋势仍是 TrendRange（N-019）。 */
export type ShareRange = '1d' | TrendRange;

/**
 * 某模型在本家里的级别（R-042）：全部历史用过的模型 + 当前生效单价，不随时间范围变。
 * 前端按它上色：rank 决定先后，pos / steps 决定深浅（design/21-dashboard-share/draft-2/palette.js）。
 */
export interface ModelTier {
  tool: UsageToolId;
  /** 0 = 本家单价最高（最深），到 count - 1（最浅）。 */
  rank: number;
  /** 本家全部历史用过的模型数。 */
  count: number;
  /** 有没有生效单价（含手填）。 */
  priced: boolean;
  /** 0–1：本家色阶上的位置（0 最深）。按 rank 依次走：相邻两个同价位走 0.35 步，否则走 1 步；pos = 走到这一个的步数 ÷ steps；steps 为 0 时 pos = 0。 */
  pos: number;
  /** 本家从第一个走到最后一个的总步数；本家只有 1 个模型时为 0。 */
  steps: number;
}

export interface ShareItem extends BreakdownItem {
  /** 0–100：这一项费用占这段时间「有单价部分」费用合计的比例；这一项 costUsd 为 null、或合计为 0 时为 null。 */
  costSharePercent: number | null;
}

export interface ShareData {
  range: ShareRange;
  generatedAt: string;
  /** 时间段第一天（本地日期 YYYY-MM-DD）；1d 时就是今天。 */
  from: string;
  /** 仅自定义区间提供结束日期（本地日期 YYYY-MM-DD，含当日）。 */
  to?: string;
  totalTokens: number;
  totalCost: CostSummary;
  /** 这段时间有用量的项，按 token 从多到少（同 breakdownItems 排序）；显示顺序由前端定。 */
  byTool: ShareItem[];
  byHarness: ShareItem[];
  byChannel: ShareItem[];
  byModel: ShareItem[];
  gemini: { included: boolean; reason: string | null };
}

/** 设置「模型价格」页的一行。单价单位是「美元 / 百万 token」。 */
export interface ModelPriceRow {
  model: string;
  tool: UsageToolId;
  /** 这个模型用过的 token 总数。 */
  tokens: number;
  source: 'override' | 'litellm' | 'bundled' | 'missing';
  /** 配到的价格表条目；手填、没单价时为 null。 */
  matchedKey: string | null;
  per1M: { input: number; output: number; cacheRead: number | null; cacheWrite: number | null; cacheWrite1h: number | null } | null;
  /** 有长上下文阶梯时：门槛和阶梯单价（同样是每百万 token）。 */
  longContext: { threshold: number; per1M: { input: number; output: number; cacheRead: number | null } } | null;
  /** 手填过、而价格表里也有这个模型时为 true（编辑区显示「恢复 LiteLLM 的单价」，否则「删掉手填的单价」）。 */
  hasCatalogPrice: boolean;
  /** 分高峰、低谷计价时为 true：per1M 是高峰价，低谷减半。 */
  offPeak: boolean;
  /** 这个模型出现过的外接通道（如 commandcode、zed.dev），用于提示该模型走过第三方/外接 API。 */
  channels?: string[];
}

export interface PricingState {
  /** 正在用哪份价格表：下载的缓存，还是安装包里带的。 */
  source: 'litellm' | 'bundled';
  lastSyncedAt: string | null;
  /** 上一次更新失败的原因（中文）；成功后清空。 */
  lastError: string | null;
  syncing: boolean;
  catalogSize: number;
  /** 没单价的排前面，其余按用量从多到少。 */
  rows: ModelPriceRow[];
}

export type DashboardAction = 'minimize' | 'close';
/** 仪表盘四边四角的拖动区（透明窗口没有原生边框，改大小靠界面上的拖动区，用户 1B）。 */
export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export type SettingsTab = 'general' | 'pricing';

/**
 * Claude 额度插件（issue #1）。Claude 的 5 小时、周额度要靠 TokenDock 自带的 Claude Code 插件
 * `tokendock-quota` 写到 ~/.token-dock/claude-quota/。
 * claude：找到的是哪个 Claude Code——外装的命令行版，还是 Claude 桌面版内置的（两者共用 ~/.claude，装一次两边都生效）。
 */
export type ClaudeCodeKind = 'external' | 'desktop';
export type ClaudePluginState =
  /** 外装的、桌面版内置的 Claude Code 都没找到 */
  | { state: 'no-claude' }
  | { state: 'installed'; claude: ClaudeCodeKind }
  | { state: 'not-installed'; claude: ClaudeCodeKind }
  /** claude plugin list 没跑成；detail 是给用户看的一句话（已去掉用户目录、邮箱、令牌） */
  | { state: 'unknown'; claude: ClaudeCodeKind; detail: string };
export type ClaudePluginInstallResult =
  | { ok: true; claude: ClaudeCodeKind }
  /** detail 是给用户看的一句话（已去掉用户目录、邮箱、令牌，最多 200 个字） */
  | { ok: false; reason: 'no-claude' | 'failed' | 'timeout'; detail: string };

/** 预加载脚本暴露给界面的 window.tokendock。 */
// ---------- 检查更新（第 13 轮 13-self-update，plan/13-self-update/PLAN.md 2.3） ----------
/**
 * 检查更新走到哪一步。用户点「检查更新」「立即更新」「重试」才进 checking 往后走（C-014、N-016）；
 * 第 24 轮起自动检查（静默，不进 checking）查到没跳过的新版本时，idle / up-to-date / cancelled / error 改成 available。
 */
export type UpdatePhase = 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'verifying' | 'extracting' | 'applying' | 'cancelled' | 'error';
export type UpdateErrorCode =
  | 'unsupported' | 'dev-mode' | 'network' | 'stalled' | 'rate-limited' | 'http-error' | 'bad-release' | 'no-asset'
  | 'redirect-blocked' | 'checksum-mismatch' | 'not-writable' | 'unsafe-dir' | 'disk-full' | 'extract-failed' | 'bad-package'
  | 'antivirus-blocked' | 'swap-failed' | 'launch-failed' | 'rollback-failed';
export interface UpdateState {
  /** 这个平台支不支持：Windows 为 true（开发模式也是 true，只在预检时报 dev-mode）；macOS 只有 Apple 芯片为 true，Intel Mac 为 false，界面整行不显示。 */
  supported: boolean;
  /** 本机版本（app.getVersion()，不带 v）。 */
  currentVersion: string;
  phase: UpdatePhase;
  /** 查到的新版本（不带 v）；没查到或已是最新时为 null。 */
  targetVersion: string | null;
  /** 已是最新时 GitHub 上的正式版版本号（没有正式版为 null），界面据此区分「版本相同 / 本机更新 / 还没有正式版」。 */
  remoteVersion: string | null;
  /** 下载 zip、解压时的进度；totalBytes 下载时取 Release JSON 里 zip 的 size，解压时是解压总字节数。其余阶段为 null。 */
  progress: { receivedBytes: number; totalBytes: number } | null;
  /** phase 为 error 时的错误码。 */
  errorCode: UpdateErrorCode | null;
  /** 给用户看的中文说明（已脱敏，不含用户名、跳转地址参数）；文案见 design/13-self-update/draft-2。 */
  message: string | null;
  /** 是否显示「打开下载页面」（error、cancelled 时为 true，R-037）。 */
  showDownloadPage: boolean;
  /** 「重试」在这次运行里有没有用（unsafe-dir、not-writable、redirect-blocked、dev-mode 为 false，只给下载页按钮）。 */
  canRetry: boolean;
  /** 取消是在下载开始之前（检查阶段）还是之后，用来选「已取消。」还是「已取消，下了一半的文件已删掉。」。 */
  cancelledAfterDownload: boolean;
  /** 上次更新的结果，读一次后由主进程清掉；成功时界面显示「已从 x 更新到 y」，失败时 phase 已是 error。 */
  lastResult: { from: string; to: string; ok: boolean; code: UpdateErrorCode | null } | null;
  /** 这次设置窗口是不是因为更新失败自动打开的（界面据此滚到这一行、把焦点放上去、念出原因）。 */
  openedForFailure: boolean;
  /**
   * 要显示标记的版本（第 24 轮 R-044）：自动检查开着、记下的新版本比本机新、不等于跳过的版本、
   * 一键更新不在进行中（checking 到 applying）时是那个版本号，否则 null。
   * 和 InitialState.updateAvailable、onUpdateAvailable 广播的是同一个值。phase 为 available 时 targetVersion 等于它；
   * 设置在 cancelled、error 布局里据此多给一个「跳过 x.y.z」。
   */
  availableVersion: string | null;
  /** 跳过的版本（同 Settings.skippedUpdateVersion）；设置据此显示「已跳过 x.y.z」和「恢复提醒」。 */
  skippedVersion: string | null;
}

/**
 * 打开设置时「更新」一节怎么处理（第 24 轮 design/24-update-notify/decisions-1.md 第 3、4、6.3 条），一次性：
 * scroll = 点带圆点的齿轮：滚进来，不移焦点；
 * focus = 菜单项「发现新版本 x.y.z…」：滚进来，焦点放这一节第一个能点的按钮；
 * accepted = 提醒卡片「立即更新」：已经开始一键更新，滚进来，焦点放「取消」，念「开始下载 x.y.z，完成后将自动重启」。
 * 都会切到「常规」页。新开的设置窗口从地址参数 reveal=<值> 拿，已开着的收 onUpdateReveal。
 */
export type UpdateReveal = 'scroll' | 'focus' | 'accepted';

/** 立即刷新的结果。ok=false：有的数据这次没读到；pending：Grok 的额度还在查，查完自己出数。 */
export interface RefreshResult {
  ok: boolean;
  pending: boolean;
}

export interface TokenDockApi {
  view: ViewName;
  platform?: string;
  getInitial(): Promise<InitialState>;
  onSnapshot(cb: (s: DockSnapshot) => void): () => void;
  onSettingsChanged(cb: (s: Settings) => void): () => void;
  onGlassStatus(cb: (s: GlassStatus) => void): () => void;
  onHover(cb: (h: HoverState) => void): () => void;
  onEdgeMode(cb: (mode: EdgeWindowMode) => void): () => void;
  refreshNow(): Promise<RefreshResult>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;
  /** 拖滑块时：主进程转给小条和悬停卡，不立刻写盘。 */
  previewSettings(patch: Partial<Settings>): void;
  /** 小条、悬停卡、设置窗口报告内容尺寸（逻辑像素）；key 用来分辨悬停卡换了哪一家。 */
  reportContentSize(size: { width: number; height: number; key?: string }): void;
  /** 拖动小条时报告屏幕上的逻辑坐标。 */
  dockDrag(phase: 'start' | 'move' | 'end', screenX: number, screenY: number): void;
  openSettings(tab?: SettingsTab): void;
  closeSettings(): void;
  /** 打开或还原仪表盘（已开着就提到前面、给焦点）。 */
  openDashboard(): void;
  dashboardAction(action: DashboardAction): void;
  /** 拖边框改大小：按下时 start，移动时 move，松开时 end；坐标是屏幕上的逻辑像素。 */
  dashboardResize(edge: ResizeEdge, phase: 'start' | 'move' | 'end', screenX: number, screenY: number): void;
  /** 概览全部放下需要的窗口高度（热力图格子随宽度变大，窗口越宽要得越高）；主进程拿它当最小高度。 */
  dashboardMinHeight(height: number): void;
  getOverview(): Promise<OverviewData>;
  getTrends(query: TrendsQuery): Promise<TrendsData>;
  getShare(range: ShareRange, custom?: CustomDateRange): Promise<ShareData>;
  getPricing(): Promise<PricingState>;
  syncPricing(): Promise<PricingState>;
  /** per1M 为 null 时删掉手填的单价。 */
  setPriceOverride(model: string, per1M: ModelPriceRow['per1M']): Promise<PricingState>;
  /** 价格表更新或手填单价变了以后通知（仪表盘、设置据此重查）。 */
  onPricingChanged(cb: () => void): () => void;
  /** 设置窗口里要打开哪一页（从仪表盘的「去设置里填单价」来）。 */
  onSettingsTab(cb: (tab: SettingsTab) => void): () => void;
  /** 只给设置窗口用：查 Claude 额度插件装没装（会运行一次 `claude plugin list`，可能要几秒）。 */
  getClaudePlugin(): Promise<ClaudePluginState>;
  /** 只给设置窗口用：用找到的 Claude Code 安装 tokendock-quota（由 Claude Code 自己去 GitHub 下载，可能要一两分钟）。 */
  installClaudePlugin(): Promise<ClaudePluginInstallResult>;
  /** 只给设置窗口用：检查更新的当前状态（不支持的平台也照常返回 supported: false）。 */
  getUpdateState(): Promise<UpdateState>;
  /** 只给设置窗口用：点「检查更新」或「重试」，一键到底；已经在进行中就原样返回当前状态。不支持的平台（Mac Intel 等）拒收。 */
  startUpdate(): Promise<UpdateState>;
  /** 只给设置窗口用：checking / downloading / verifying / extracting 时取消。不支持的平台拒收。 */
  cancelUpdate(): Promise<UpdateState>;
  /** 只给设置窗口用：用浏览器打开本仓库最新 Release 页（主进程里写死地址，不接收参数）。 */
  openReleasePage(): Promise<{ ok: boolean }>;
  /** 检查更新的状态变了（阶段切换、下载进度节流推送）。 */
  onUpdateState(cb: (s: UpdateState) => void): () => void;
  // ---------- 新版本提醒（第 24 轮 plan/24-update-notify/PLAN.md 2.3） ----------
  /** 悬浮栏、提醒卡片：要显示标记的版本变了（null = 不显示）。 */
  onUpdateAvailable(cb: (version: string | null) => void): () => void;
  /** 只给设置窗口用：已开着的设置窗口收到「更新」一节的处理方式（见 UpdateReveal）。 */
  onUpdateReveal(cb: (reveal: UpdateReveal) => void): () => void;
  /** 只给悬浮栏用：报告齿轮按钮的位置（相对悬浮栏窗口左上角，逻辑像素）；提醒卡片对着它摆。挂上时和布局变了时报。 */
  reportGearRect(rect: AnchorRect): void;
  /** 设置、提醒卡片：跳过这个版本。version 必须等于当前 availableVersion，否则原样返回当前状态。Mac Intel 等不支持的平台拒收。 */
  skipUpdateVersion(version: string): Promise<UpdateState>;
  /** 只给设置窗口用：恢复提醒（清掉跳过的版本；不联网、不弹卡片）。不支持的平台拒收。 */
  unskipUpdateVersion(): Promise<UpdateState>;
  /** 只给提醒卡片用：「立即更新」。主进程关卡片、开始一键更新、打开设置（reveal = accepted）。 */
  acceptUpdateNotify(): void;
  /** 只给提醒卡片用：「稍后」和 ×。只关卡片，标记保留。 */
  dismissUpdateNotify(): void;
  hoverEnter(id: HoverId, rect: AnchorRect): void;
  hoverLeave(): void;
  togglePin(id: HoverId, rect: AnchorRect): void;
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
  edgeMode: 'edge:mode',
  refreshNow: 'dock:refreshNow',
  updateSettings: 'settings:update',
  previewSettings: 'settings:preview',
  reportContentSize: 'window:contentSize',
  dockDrag: 'dock:drag',
  openSettings: 'window:openSettings',
  closeSettings: 'window:closeSettings',
  hoverEnter: 'hover:enter',
  hoverLeave: 'hover:leave',
  togglePin: 'hover:togglePin',
  unpin: 'hover:unpin',
  cardPointer: 'hover:cardPointer',
  keyboardFocus: 'dock:keyboardFocus',
  contextMenu: 'dock:contextMenu',
  openDashboard: 'window:openDashboard',
  dashboardAction: 'window:dashboardAction',
  dashboardResize: 'window:dashboardResize',
  dashboardMinHeight: 'window:dashboardMinHeight',
  getOverview: 'dashboard:getOverview',
  getTrends: 'dashboard:getTrends',
  getShare: 'dashboard:getShare',
  getPricing: 'pricing:get',
  syncPricing: 'pricing:sync',
  setPriceOverride: 'pricing:setOverride',
  pricingChanged: 'pricing:changed',
  settingsTab: 'settings:tab',
  getClaudePlugin: 'claudePlugin:get',
  installClaudePlugin: 'claudePlugin:install',
  getUpdateState: 'update:getState',
  startUpdate: 'update:start',
  cancelUpdate: 'update:cancel',
  openReleasePage: 'update:openReleasePage',
  updateState: 'update:state',
  updateAvailable: 'update:available',
  updateReveal: 'update:reveal',
  gearRect: 'dock:gearRect',
  skipUpdateVersion: 'update:skipVersion',
  unskipUpdateVersion: 'update:unskipVersion',
  acceptUpdateNotify: 'update:acceptNotify',
  dismissUpdateNotify: 'update:dismissNotify',
} as const;
