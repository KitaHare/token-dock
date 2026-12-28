// 界面上的文字（设计稿 draft-5 的写法）。纯函数，单元测试覆盖。
import type { ActiveSession, DeepSeekInterval, GlassFallbackReason, ProviderCard, ProviderId, QuotaWindow, ResetCredits } from '@shared/contracts';
import { formatMoney, formatPercent, formatRemaining, formatTokens, formatUsd } from '@shared/format';
import { agoText, resetText, updatedText } from '@shared/time-text';

export const NAMES: Record<ProviderId, string> = { claude: 'Claude', codex: 'GPT', gemini: 'Gemini', deepseek: 'DeepSeek', grok: 'Grok', kimi: 'Kimi', glm: 'GLM', minimax: 'MiniMax' };
export const SETTING_NAMES: Record<ProviderId, string> = {
  claude: 'Claude（Claude Code）',
  codex: 'GPT（Codex）',
  gemini: 'Gemini（Antigravity）',
  deepseek: 'DeepSeek（API 余额）',
  grok: 'Grok（Grok Build）',
  kimi: 'Kimi（Kimi Code）',
  glm: 'GLM（ZCode）',
  minimax: 'MiniMax（MiniMax Code）',
};
/** 数据从哪个工具来。 */
export const SOURCE_TOOL: Record<ProviderId, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity', deepseek: 'DeepSeek', grok: 'Grok Build', kimi: 'Kimi Code', glm: 'ZCode', minimax: 'MiniMax Code' };

export const LOADING_TEXT: Record<ProviderId, string> = {
  claude: '正在读取额度与今日用量。',
  codex: '正在读取额度与今日用量。',
  gemini: '正在连接本机 Antigravity 读取额度。',
  deepseek: '正在查询 API 余额。',
  grok: '正在通过 Grok Build 查询额度，约需 20 秒。',
  kimi: '正在读取额度与今日用量。',
  glm: '正在读取额度与今日用量。',
  minimax: '正在读取额度与今日用量。',
};

const IS_MAC_UI = typeof window !== 'undefined' && window.tokendock?.platform === 'darwin';

/** 磨砂用不了时的原因（第 02 轮 PLAN.md 2.3 的五种；文案定稿于 design/draft-5/app.js）。 */
export const FALLBACK_TEXT: Record<GlassFallbackReason, string> = IS_MAC_UI
  ? {
      'transparency-off': '系统已开启「降低透明度」，悬浮栏与详情卡片已降级为半透明深色背景。可在「系统设置 → 辅助功能 → 显示」中关闭后恢复。',
      'high-contrast': '系统已开启「提高对比度」，悬浮栏与详情卡片已降级为半透明深色背景，关闭后自动恢复。',
      unsupported: '当前系统不支持磨砂效果，悬浮栏与详情卡片已切换为半透明深色背景。',
      'api-failed': '当前系统不支持磨砂效果，悬浮栏与详情卡片已切换为半透明深色背景。',
      forced: '当前配置已固定为半透明深色背景，未启用磨砂效果。',
    }
  : {
      'transparency-off': 'Windows 透明效果已关闭或处于节能模式，悬浮栏与详情卡片已降级为半透明深色背景。可在「Windows 设置 → 个性化 → 颜色」中开启「透明效果」后恢复。',
      'high-contrast': 'Windows 当前启用了高对比度主题，悬浮栏与详情卡片已降级为半透明深色背景，关闭后自动恢复。',
      unsupported: '当前设备不支持 Windows 磨砂效果，悬浮栏与详情卡片已切换为半透明深色背景。',
      'api-failed': '当前设备不支持 Windows 磨砂效果，悬浮栏与详情卡片已切换为半透明深色背景。',
      forced: '当前配置已固定为半透明深色背景，未启用磨砂效果。',
    };

export const INTERVAL_LABEL: Record<DeepSeekInterval, string> = {
  5: '5 分钟', 15: '15 分钟', 30: '30 分钟', 60: '1 小时', 360: '6 小时', 720: '12 小时', 1440: '24 小时',
};

export function freqText(minutes: DeepSeekInterval): string {
  return `每 ${INTERVAL_LABEL[minutes]}刷新一次`;
}

/**
 * 这个套餐没有 5 小时限制（Codex 的 Pro、Pro Lite 等）：读到了额度、但没有 5 小时窗口（第 17 轮 BUGFIX.md）。
 * 读取中、从没读到时不算，那时两个窗口都还不知道。
 */
export function noFiveHour(card: ProviderCard): boolean {
  return card.status !== 'loading' && card.status !== 'never' && Boolean(card.week) && !card.fiveHour;
}

/** 进度条下面那一行：什么时候重置。 */
export function resetLine(card: ProviderCard, kind: 'fiveHour' | 'week', now: number): string {
  const w = card[kind];
  const other = card[kind === 'fiveHour' ? 'week' : 'fiveHour'];
  if (!w) return '';
  // 只有这一个窗口（Codex 没有 5 小时限制、Claude 只读到一个窗口）且好久没用时，顶部提示已经说了「…已过重置时间，按满额显示」，
  // 这里只写短句；刚用过、没有顶部提示时照旧写完整的一句（审查第 1 轮第 2 条）
  const single = !other || other.remainingPercent === null;
  if (w.isReset && (other?.isReset || (single && card.issue === 'idle'))) return '已过重置时间';
  if (w.isReset) return `已过重置时间，下次使用 ${SOURCE_TOOL[card.id]} 时更新`;
  if (w.remainingPercent !== null && w.remainingPercent >= 100) return kind === 'fiveHour' ? '5 小时内无用量' : '本周内无用量';
  return w.resetsAt ? resetText(Date.parse(w.resetsAt), now) : '';
}

export function updatedLine(card: ProviderCard, now: number): string {
  return card.updatedAt ? updatedText(Date.parse(card.updatedAt), now) : '';
}

function pct(w: QuotaWindow | undefined): string {
  return formatPercent(w?.remainingPercent);
}

/** 小条上 DeepSeek 下面那行。 */
export function deepseekDockLabel(card: ProviderCard): string {
  if (card.status === 'loading') return '读取中';
  if (!card.balance) return card.issue === 'no-key' ? '未配置 Key' : '获取失败';
  return formatMoney(card.balance.amount, card.balance.currency);
}

/** 读屏用的完整说明：悬停卡是单独的窗口，读屏读不到，所以把内容放进按钮的描述里（Gemini 审稿第 12 条）。 */
/**
 * 重置卡现在还剩几张、各自还剩多久过期（早的在前）。读数之后已经过期的卡从张数里减掉（审查第 1 轮第 6 条）；
 * 没有过期时间的卡照算。悬停卡和读屏说明共用。
 */
export function liveResets(r: ResetCredits, now: number): { count: number; left: number[] } {
  const all = r.expiresAt.map((e) => Date.parse(e) - now);
  const left = all.filter((ms) => ms > 0);
  return { count: Math.max(0, r.count - (all.length - left.length)), left };
}

/** 「未计入 N 个无单价模型（名字）」；全有单价时是空串（第 04 轮方案「没单价的模型」；审查第 2 轮第 5 条）。 */
export function unpricedNote(models: readonly string[] | undefined): string {
  const list = models ?? [];
  return list.length ? `未计入 ${list.length} 个无单价模型（${list.join('、')}）` : '';
}

/** 悬停卡、小条费用的提示：算不出（用到的模型都没单价）时写明原因；只算了一部分时写明不含哪些。 */
export function costTip(usd: number | null, unpriced?: readonly string[]): string {
  if (usd === null) return unpriced?.length ? '当前模型缺少单价，可在「设置 → 模型价格」中补充' : '部分记录缺少模型名称，无法估算费用';
  const note = unpricedNote(unpriced);
  return note ? `按 API 单价折算，${note}，可在「设置 → 模型价格」中补充` : '按 API 单价折算';
}

export function srText(card: ProviderCard, now: number, interval: DeepSeekInterval): string {
  if (card.status === 'loading') return LOADING_TEXT[card.id];
  const notice = card.notice ? `${card.notice.title}。${card.notice.text}` : '';
  const updated = updatedLine(card, now);
  if (card.id === 'deepseek') {
    const b = card.balance;
    if (!b) return notice;
    const money = (v: number | null) => (v === null ? '—' : formatMoney(v, b.currency));
    return `余额 ${money(b.amount)}${b.isLow ? '，余额低于 ¥5' : ''}；赠送 ${money(b.granted)}，充值 ${money(b.toppedUp)}；${freqText(interval)}；${updated}。${notice}`;
  }
  if (card.status === 'never') return notice;
  const plan = card.plan ? `${card.plan} 套餐；` : '';
  const five = noFiveHour(card) ? '没有 5 小时限制' : `5 小时剩 ${pct(card.fiveHour)}${card.fiveHour?.isReset ? '（已重置）' : ''}，${resetLine(card, 'fiveHour', now)}`;
  const week = `一周剩 ${pct(card.week)}${card.week?.isReset ? '（已重置）' : ''}，${resetLine(card, 'week', now)}`;
  const cost = (v: number | null, unpriced: readonly string[] | undefined) => {
    if (v === null) return '（当前模型缺少单价）';
    const note = unpricedNote(unpriced);
    return `（约 ${formatUsd(v)}${note ? `，${note}` : ''}）`;
  };
  const totals = card.today.tokens === null ? '' : `今日 ${formatTokens(card.today.tokens)} token${cost(card.today.costUsd, card.today.unpricedModels)}，本月 ${formatTokens(card.month.tokens ?? 0)} token${cost(card.month.costUsd, card.month.unpricedModels)}；`;
  const r = card.resets ? liveResets(card.resets, now) : null;
  const resets = r ? `重置卡 ${r.count}${r.left.length ? `（分别于 ${r.left.map(formatRemaining).join('、')} 后过期）` : ''}；` : '';
  const sess = card.sessions.length ? `活跃会话 ${card.activeSessions} 个；` : '';
  return `${plan}${five}；${week}；${totals}${resets}${sess}${updated}。${notice}`;
}

/** 会话标题；没有标题写「未命名会话（19:42 开始）」（设计稿 7 审稿第 10 条）。 */
export function sessionTitle(s: ActiveSession): string {
  if (s.title) return s.title;
  const d = new Date(s.startedAt);
  // 开始时间转不成时不写「NaN:NaN 开始」（第 06 轮审查第 2 轮第 2 条）
  if (Number.isNaN(d.getTime())) return '未命名会话';
  return `未命名会话（${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 开始）`;
}

/** 会话第二行：最后活动、子代理在前，模型名放最后（太长只截模型名）：「刚刚 · 3 子代理 · gpt-6.2-sol +1 模型」。 */
export function sessionMeta(s: ActiveSession, now: number): string {
  const sub = s.subagents ? ` · ${s.subagents} 子代理` : '';
  // 第 06 轮：Gemini 的对话有动静、还没回复时没有模型（modelsCount 为 0）
  const models = s.modelsCount === 0 ? '等待首条回复' : s.modelsCount > 1 ? `${s.primaryModel} +${s.modelsCount - 1} 模型` : s.primaryModel;
  return `${agoText(Date.parse(s.lastActiveAt), now)}${sub} · ${models}`;
}
