// 把数据核心的读数拼成小条要的 DockSnapshot，顺带写好每家出问题时的中文提示（设计稿 draft-5 的文案）。
// 纯函数：不碰文件、不碰 Electron，方便测试。
import type { DockMetrics } from '../../core/analytics/dock-metrics';
import type { ProviderState } from '../../core/providers/quota-service';
import type { BalanceReading, QuotaProvider, QuotaReading, QuotaWindowReading, ResetCreditsReading, Tool } from '../../core/types';
import type { ActiveSession, CardStatus, DockSnapshot, ProviderCard, ProviderId, ProviderIssue, QuotaWindow, ResetCredits, RunningSession, Settings } from '../../shared/contracts';

/** 超过 30 分钟没更新就算旧数据（Claude Code / Codex 最近没在用）。 */
export const STALE_MS = 30 * 60_000;
const DAY = 24 * 60 * 60_000;
export const LOW_PERCENT = 10;
/** 余额低于 5 元变红（需求第 8 节）；只对人民币余额判断，别的币种没有可比的门槛（审查第 1 轮第 15 条）。 */
export const LOW_BALANCE = 5;
export function isLowBalance(amount: number, currency: string): boolean {
  return currency === 'CNY' && amount < LOW_BALANCE;
}

/** 各家悬停卡里最多列几个运行中的会话（R-012）。 */
const CARD_SESSIONS = 5;
/** 小条「会话」悬停卡的合并列表上限。 */
export const RUNNING_LIST_LIMIT = 8;
/** 会话来自哪个工具，就算在哪一家的头上。 */
const SESSION_PROVIDER: Record<Tool, ProviderId | null> = { claude: 'claude', codex: 'codex', antigravity: 'gemini', zed: null, dsh: null, grok: 'grok', kimi: 'kimi', glm: 'glm', minimax: 'minimax' };

/** 小条「会话」悬停卡：各客户端运行中的会话合起来，输出快的在前，一样快的最近活动的在前。 */
function runningSessions(input: SnapshotInput): DockSnapshot['running'] {
  if (!input.metrics) return null;
  const list: RunningSession[] = [];
  for (const [tool, sess] of Object.entries(input.sessions ?? {}) as [Tool, { list: ActiveSession[] } | undefined][]) {
    if (!sess) continue;
    const provider = SESSION_PROVIDER[tool];
    for (const session of sess.list) list.push({ ...session, harness: tool, provider });
  }
  list.sort((a, b) => b.tokensPerSecond - a.tokensPerSecond || b.lastActiveAt.localeCompare(a.lastActiveAt));
  return { total: input.metrics.activeSessions.total, list: list.slice(0, RUNNING_LIST_LIMIT) };
}

export const DISPLAY_NAMES: Record<ProviderId, string> = { claude: 'Claude', codex: 'GPT', gemini: 'Gemini', deepseek: 'DeepSeek', grok: 'Grok', kimi: 'Kimi', glm: 'GLM', minimax: 'MiniMax' };
/** 数据从哪个工具来（提示里说「下次用 X 时自动更新」）。 */
const SOURCE_TOOL: Record<QuotaProvider, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity', grok: 'Grok Build', kimi: 'Kimi Code', glm: 'ZCode', minimax: 'MiniMax Code' };

const BADGE = {
  idle: '近期未更新，悬停查看详情',
  never: '暂未获取，悬停查看详情',
  failed: '获取失败，悬停查看详情',
  notRunning: 'Antigravity 未运行，悬停查看详情',
  noKey: '未配置 API Key，悬停查看详情',
  deepseekFailed: '获取失败，悬停查看详情',
};

export interface SnapshotInput {
  now: number;
  settings: Pick<Settings, 'order' | 'shown'>;
  states: ProviderState[];
  /** 近两天的日志还没读完时为 null。 */
  metrics: DockMetrics | null;
  backfillPercent: number | null;
  /** 运行中的会话（R-012、R-022）。 */
  sessions?: Partial<Record<Tool, { total: number; list: ActiveSession[] }>>;
  /** 第二期：重置卡（R-021），没有来源或从没读到过的家是 null。 */
  resets?: Partial<Record<QuotaProvider, ResetCreditsReading | null>>;
  /** 第二期：Gemini 的 token 算没算进统计（Q-001 退路时 false）。 */
  geminiIncluded?: boolean;
  /** 第 06 轮（R-022）：会话数和 Gemini 卡片的列表算没算 Gemini。 */
  geminiSessionsIncluded?: boolean;
}

function resetCredits(r: ResetCreditsReading | null | undefined): ResetCredits | null {
  if (!r) return null;
  // 转不成时间的过期时间跳过（审查第 1 轮第 2 条：一个坏值会让每次出数都抛错）
  const times = r.expiresAt.filter((ms) => Number.isFinite(ms) && Math.abs(ms) <= 8.64e15);
  return { count: r.count, expiresAt: times.map((ms) => new Date(ms).toISOString()), seenAt: new Date(r.seenAt).toISOString() };
}

const iso = (ms: number | null | undefined): string | null => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export function quotaWindow(r: QuotaWindowReading | null, seenAt: number, now: number): QuotaWindow {
  if (!r) return { remainingPercent: null, resetsAt: null, isReset: false, isLow: false, seenAt: iso(seenAt) };
  const isReset = r.resetsAt !== null && r.resetsAt <= now;
  const remaining = isReset ? 100 : Math.min(100, Math.max(0, 100 - r.usedPercent));
  return { remainingPercent: remaining, resetsAt: iso(r.resetsAt), isReset, isLow: Math.round(remaining) < LOW_PERCENT, seenAt: iso(seenAt) };
}

type Notice = NonNullable<ProviderCard['notice']>;
interface Verdict { status: CardStatus; issue: ProviderIssue | null; notice: Notice | null }

function quotaVerdict(id: QuotaProvider, state: ProviderState | undefined, reading: QuotaReading | null, now: number): Verdict {
  const tool = SOURCE_TOOL[id];
  const name = DISPLAY_NAMES[id];
  const status = state?.status;
  const attempted = state?.lastAttemptAt != null;

  if (!reading) {
    if (!attempted) return { status: 'loading', issue: null, notice: null };
    const code = status && !status.ok ? status.code : 'no-data';
    if (id === 'gemini') {
      if (code === 'not-running' || code === 'no-data') {
        return { status: 'never', issue: 'not-running', notice: { title: '暂未获取 Gemini 额度', text: '打开 Antigravity 后自动读取。', badge: BADGE.never } };
      }
      return { status: 'never', issue: code === 'bad-format' ? 'bad-format' : 'network', notice: { title: '暂未获取 Gemini 额度', text: 'Antigravity 本机服务无响应，可能正在启动或刚升级，稍后自动重试。', badge: BADGE.never } };
    }
    if (id === 'grok' && code === 'no-data') {
      return { status: 'never', issue: 'no-data', notice: { title: '未找到 Grok Build 命令行版', text: '额度由它查询，请安装后在终端运行 grok 并登录。token、费用与会话统计不受影响。', badge: BADGE.never } };
    }
    if (id === 'grok' && code === 'network') {
      return { status: 'never', issue: 'network', notice: { title: '暂未获取 Grok 额度', text: 'Grok Build 没有返回额度，请确认已在终端运行 grok 并登录；也可能是网络超时，稍后自动重试。', badge: BADGE.never } };
    }
    if (code === 'bad-format') {
      return { status: 'never', issue: 'bad-format', notice: { title: `暂未获取 ${name} 额度`, text: `${tool} 数据格式不兼容，可能刚升级，稍后自动重试。`, badge: BADGE.never } };
    }
    if (id === 'claude') {
      // issue #1：Claude 的额度要靠 TokenDock 的 Claude 额度插件写出来，光用 Claude Code 不会有
      return { status: 'never', issue: 'no-data', notice: { title: '暂未获取 Claude 额度', text: '请先在设置中安装「Claude 额度插件」，并使用一次 Claude Code。token、费用与会话统计不受影响。', badge: BADGE.never } };
    }
    return { status: 'never', issue: 'no-data', notice: { title: `暂未获取 ${name} 额度`, text: `使用一次 ${tool} 后自动显示。`, badge: BADGE.never } };
  }

  // Grok 查额度偶尔超时，上次的数还新就照常显示
  const recent = id === 'grok' && now - reading.seenAt <= STALE_MS;
  if (status && !status.ok && status.code !== 'no-data' && status.code !== 'disabled' && !recent) {
    if (id === 'gemini' && status.code === 'not-running') {
      return { status: 'stale', issue: 'not-running', notice: { title: 'Antigravity 未运行', text: '当前显示上次记录，打开 Antigravity 后自动恢复。', badge: BADGE.notRunning } };
    }
    const issue: ProviderIssue = status.code === 'bad-format' ? 'bad-format' : 'network';
    const why = id === 'gemini' ? 'Antigravity 本机服务无响应' : id === 'grok' ? 'Grok Build 没有返回额度，可能是网络超时或登录已过期' : `未能读取 ${tool} 本地数据`;
    return { status: 'error', issue, notice: { title: `${name} 额度获取失败`, text: `当前显示上次记录；${why}，稍后自动重试。`, badge: BADGE.failed } };
  }

  const age = now - reading.seenAt;
  if (age > STALE_MS) {
    const days = Math.floor(age / DAY);
    const title = days >= 1 ? `${tool} 已闲置 ${days} 天` : `${tool} 近期未使用`;
    const windows = [reading.fiveHour, reading.week].filter((w) => w !== null);
    const allReset = windows.length > 0 && windows.every((w) => w.resetsAt !== null && w.resetsAt <= now);
    const period = windows.length === 2 ? '5 小时与一周额度均' : reading.fiveHour ? '5 小时额度' : '一周额度';
    const text = allReset
      ? `${period}已过重置时间，按满额显示，下次使用 ${tool} 时自动更新。`
      : id === 'gemini'
        ? '当前显示上次记录，稍后自动重试。'
        : `当前显示上次记录，下次使用 ${tool} 时自动更新。`;
    return { status: 'stale', issue: 'idle', notice: { title, text, badge: BADGE.idle } };
  }
  return { status: 'live', issue: null, notice: null };
}

function deepseekVerdict(state: ProviderState | undefined, reading: BalanceReading | null): Verdict {
  const status = state?.status;
  const attempted = state?.lastAttemptAt != null;
  if (!attempted) return reading ? { status: 'live', issue: null, notice: null } : { status: 'loading', issue: null, notice: null };
  if (!status || status.ok) return reading ? { status: 'live', issue: null, notice: null } : { status: 'loading', issue: null, notice: null };

  if (status.code === 'no-key') {
    const how = process.platform === 'darwin'
      ? '在 ~/.token-dock/deepseek.key 写入 Key 并执行 chmod 600 ~/.token-dock/deepseek.key，或设置环境变量 DEEPSEEK_API_KEY'
      : '在 Windows 用户环境变量中添加 DEEPSEEK_API_KEY';
    return {
      status: reading ? 'stale' : 'never',
      issue: 'no-key',
      notice: {
        title: '未配置 DeepSeek API Key',
        text: `${how}，保存后点击悬浮栏刷新按钮即可生效，无需重启。若不使用 DeepSeek，可在设置中隐藏。`,
        badge: BADGE.noKey,
      },
    };
  }
  const issue: ProviderIssue = status.code === 'http-error' ? 'http-error' : status.code === 'bad-format' ? 'bad-format' : 'network';
  const lead = reading ? '当前显示上次查询的余额。' : '';
  const keyWhere = process.platform === 'darwin'
    ? ' ~/.token-dock/deepseek.key 或环境变量 DEEPSEEK_API_KEY'
    : '环境变量 DEEPSEEK_API_KEY';
  const text =
    issue === 'http-error'
      ? `${lead}DeepSeek 拒绝了查询请求，请检查${keyWhere} 是否有效，更新后点击悬浮栏刷新按钮重试。`
      : issue === 'bad-format'
        ? `${lead}DeepSeek 返回的数据格式异常，稍后将自动重试。`
        : `${lead}请检查网络或代理设置后，点击悬浮栏刷新按钮重试。`;
  return { status: reading ? 'error' : 'never', issue, notice: { title: 'DeepSeek 余额获取失败', text, badge: BADGE.deepseekFailed } };
}

export function buildCard(id: ProviderId, input: SnapshotInput): ProviderCard {
  const { now, metrics } = input;
  const state = input.states.find((s) => s.provider === id);
  // 第二期：Gemini 的 token 从 Antigravity 导入（R-020）；Q-001 退路时不算
  const tool = id === 'gemini' ? (input.geminiIncluded !== false ? 'antigravity' : null) : id === 'deepseek' ? null : id;
  const sessionTool = tool === 'antigravity' && input.geminiSessionsIncluded !== true ? null : tool;
  const sess = sessionTool ? input.sessions?.[sessionTool] : undefined;
  const logSessionCount = tool && tool !== 'antigravity' ? metrics?.activeSessions.byTool[tool] : undefined;
  const base = {
    id,
    displayName: DISPLAY_NAMES[id],
    today: {
      tokens: tool && metrics ? metrics.todayByTool[tool] : null, costUsd: tool && metrics ? metrics.todayCostByTool[tool] : null,
      unpricedModels: tool && metrics ? metrics.todayUnpricedByTool[tool] : [],
    },
    month: {
      tokens: tool && metrics ? metrics.monthByTool[tool] : null, costUsd: tool && metrics ? metrics.monthCostByTool[tool] : null,
      unpricedModels: tool && metrics ? metrics.monthUnpricedByTool[tool] : [],
    },
    activeSessions: sess?.total ?? logSessionCount ?? 0,
    sessions: (sess?.list ?? []).slice(0, CARD_SESSIONS),
    resets: id === 'deepseek' ? null : resetCredits(input.resets?.[id]),
  };

  if (id === 'deepseek') {
    const reading = state?.reading && state.reading.provider === 'deepseek' ? state.reading : null;
    const v = deepseekVerdict(state, reading);
    return {
      ...base,
      plan: null,
      ...(reading
        ? { balance: { amount: reading.amount, currency: reading.currency, isLow: isLowBalance(reading.amount, reading.currency), granted: reading.granted, toppedUp: reading.toppedUp } }
        : {}),
      ...v,
      updatedAt: iso(reading?.seenAt),
    };
  }

  const reading = state?.reading && state.reading.provider !== 'deepseek' ? state.reading : null;
  const v = quotaVerdict(id, state, reading, now);
  return {
    ...base,
    plan: state?.plan ?? reading?.plan ?? null,
    ...(reading && (reading.fiveHour || id === 'claude' || id === 'gemini') ? { fiveHour: quotaWindow(reading.fiveHour, reading.seenAt, now) } : {}),
    ...(reading ? { week: quotaWindow(reading.week, reading.seenAt, now) } : {}),
    ...v,
    updatedAt: iso(reading?.seenAt),
  };
}

export function buildSnapshot(input: SnapshotInput): DockSnapshot {
  const { metrics, settings } = input;
  const ids = settings.order.filter((id) => settings.shown[id]);
  return {
    generatedAt: new Date(input.now).toISOString(),
    todayTokens: metrics ? metrics.todayTokens : null,
    todayCostUsd: metrics ? metrics.todayCost.usd : null,
    todayUnpricedModels: metrics ? metrics.todayCost.unpricedModels : [],
    geminiIncluded: input.geminiIncluded !== false,
    geminiSessionsIncluded: input.geminiIncluded !== false && input.geminiSessionsIncluded === true,
    runningSessions: metrics ? metrics.activeSessions.total : null,
    tokensPerSecond: metrics ? metrics.tokensPerSecond : null,
    running: runningSessions(input),
    backfill: input.backfillPercent === null ? null : { percent: Math.max(0, Math.min(100, Math.round(input.backfillPercent))) },
    providers: ids.map((id) => buildCard(id, input)),
  };
}
