// 数据核心（src/core/）内部共用的类型和接口。由主控 Claude 定死，派活的 Codex 只能照着实现、不能改。
// 规则：src/core/ 里任何文件都不许 import 'electron'；网络、时间、文件位置都靠注入，方便测试。
// 第 01 轮方案：projects/token-dock/PLAN.md 2.2、2.3。

/** 会产生 token 用量记录的工具（claude、codex、antigravity、zed、dsh = DeepSeek Harness、grok = Grok Build；
 * kimi = Kimi Code、glm = ZCode、minimax = MiniMax Code 是预留的，还没有导入器）。 */
export const TOOLS = ['claude', 'codex', 'antigravity', 'zed', 'dsh', 'grok', 'kimi', 'glm', 'minimax'] as const;
export type Tool = (typeof TOOLS)[number];

/** 有订阅额度的几家（小条上画圈的）。 */
export type QuotaProvider = 'claude' | 'codex' | 'gemini' | 'grok' | 'kimi' | 'glm' | 'minimax';

/**
 * 一次模型回复的用量，入库前已经归一化（PLAN.md 2.2「口径」）：
 * - Claude：input_tokens 就是未缓存输入；cache_creation 拆 5 分钟 / 1 小时；cache_read 照抄；output_tokens 已含思考。
 * - Codex：input_tokens 含 cached_input_tokens，所以 uncachedInput = max(0, input − cached)；cacheRead = cached；
 *   output = output_tokens（已含推理）；reasoning = reasoning_output_tokens，只做展示，不再加进总数；
 *   cache_write_input_tokens 记进 cacheWrite5m（Codex 不分档）。
 * 总 token = uncachedInput + cacheWrite5m + cacheWrite1h + cacheRead + output。
 */
export interface UsageEvent {
  tool: Tool;
  /** 去重键，同一次回复无论在哪个文件、写了几行，都得到同一个键。规则见各导入器的说明。 */
  key: string;
  /** 根会话 id（子代理的记录归到父会话）。 */
  sessionId: string;
  /** UTC 毫秒。 */
  ts: number;
  model: string;
  uncachedInput: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
  reasoning: number;
  /** 可选计费/接入通道标识（如 DSH 的 commandcode、Zed 的 zed.dev / deepseek）；日志里没写通道时为 null/省略。 */
  channel?: string | null;
}

/** 会话的元数据（不含任何对话内容）。 */
export interface SessionInfo {
  tool: Tool;
  /** 这一条记录对应的会话 id。子代理自己也有一行，parentSessionId 指向父会话。 */
  sessionId: string;
  parentSessionId: string | null;
  /** 标题，最多 48 个字符；没有就是 null。绝不能放账号、邮箱、组织 id。 */
  title: string | null;
  firstTs: number;
  lastTs: number;
  lastModel: string | null;
  /** 最近一次回复的输入侧 token（未缓存 + 缓存写 + 缓存读），用来算上下文占用。 */
  contextTokens: number | null;
  /** 模型上下文上限（Codex 日志里有 model_context_window；Claude 没有就是 null）。 */
  contextLimit: number | null;
}

/** 一个额度窗口的读数。 */
export interface QuotaWindowReading {
  /** 已用百分比，0–100（原样保留小数）。 */
  usedPercent: number;
  /** 重置时间，UTC 毫秒；不知道就是 null。 */
  resetsAt: number | null;
  /** 这个窗口自己的读数时间（Claude 的两个窗口可能来自不同会话的文件）；没有就看整条读数的 seenAt。 */
  seenAt?: number;
}

/** 某一家额度的一次读数。 */
export interface QuotaReading {
  provider: QuotaProvider;
  fiveHour: QuotaWindowReading | null;
  week: QuotaWindowReading | null;
  /** 套餐名，例如 Plus；拿不到就是 null。绝不能是账号、邮箱。 */
  plan: string | null;
  /** 这份数据本身是什么时候产生的（日志事件时间 / mod 文件里的 seenAt / 查询成功的时间），UTC 毫秒。 */
  seenAt: number;
}

/** DeepSeek 余额的一次读数。 */
export interface BalanceReading {
  provider: 'deepseek';
  /** 总余额。 */
  amount: number;
  /** 币种，例如 CNY、USD。 */
  currency: string;
  granted: number | null;
  toppedUp: number | null;
  seenAt: number;
}

/** 读某一家失败的原因（界面上的中文由主控根据这个代码写）。 */
export type SourceErrorCode =
  | 'not-running' // Antigravity 没开
  | 'no-key' // 没设 DEEPSEEK_API_KEY
  | 'network' // 连不上（断网、代理、超时）
  | 'http-error' // 对方返回非 2xx
  | 'bad-format' // 数据格式不认识（对方可能升级了）
  | 'no-data' // 本机还没有这家的任何记录（比如从没用过 Claude Code）
  | 'disabled'; // 设置里不显示这一家，所以没去查

export type SourceStatus = { ok: true } | { ok: false; code: SourceErrorCode; detail?: string };

/**
 * 额度和余额的持久化接口：数据核心存储层（派活单 01）实现，额度采集（派活单 02）调用。
 * 同一 provider 只在数字变化时才新写一行（PLAN.md 2.2）；latest 返回最新一行。
 */
export interface QuotaStore {
  saveQuota(r: QuotaReading): void;
  latestQuota(provider: QuotaProvider): QuotaReading | null;
  saveBalance(r: BalanceReading): void;
  latestBalance(): BalanceReading | null;
}

// ---------------- 第二期（第 04、05 轮）----------------
// 方案：plan/04-dashboard/PLAN.md 2.2、2.3；plan/05-reset-count/PLAN.md 2.2、2.3。由主控定死，派活的 Codex 只能照着实现。

/** 一个模型某一档的单价，单位是「美元 / token」（LiteLLM 原始单位）。缺的项是 null，按 PLAN.md 2.2 的补法补。 */
export interface PriceRates {
  input: number;
  output: number;
  cacheRead: number | null;
  /** 5 分钟缓存写（Codex 不分档，也用这个）。 */
  cacheWrite: number | null;
  cacheWrite1h: number | null;
}

/** 一个模型的价格：基础单价 + 可选的长上下文阶梯（一次请求的输入侧超过 threshold token 时，整次用 rates）。 */
export interface ModelPrice {
  base: PriceRates;
  longContext: { threshold: number; rates: PriceRates } | null;
  /** LiteLLM 的 max_input_tokens，用来算 Claude 的上下文占用；没有就是 null。 */
  maxInputTokens: number | null;
}

export type PriceSource = 'override' | 'litellm' | 'bundled';

export interface ResolvedPrice {
  price: ModelPrice;
  source: PriceSource;
  /** 配到的价格表条目名（如 gemini/gemini-4-neon）；手填的是 null。 */
  matchedKey: string | null;
}

/** 五类计费 token（推理已含在输出里，不单独计费）。 */
export interface TokenCounts {
  uncachedInput: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

/** 一个模型用同一套单价的一段时间。 */
export interface PricePeriod {
  /** 到什么时候为止（UTC 毫秒，不含）；一直用到现在的是 null。 */
  until: number | null;
  /** 长上下文阶梯的门槛（token）；没有阶梯就是 null。 */
  threshold: number | null;
  /** 分不分高峰、低谷时段（见 core/pricing/off-peak.ts）。 */
  offPeak: boolean;
}

/** 一组用量按哪一档单价算：第几段时间、输入侧有没有超过门槛、是不是低谷时段。 */
export interface PriceTier {
  period: number;
  longContext: boolean;
  offPeak: boolean;
}

/**
 * 统计（派活单 06）只通过这个接口拿单价、算费用；价格（派活单 04）实现它。
 * 计价只看模型：用量来自哪个客户端、哪个通道都不影响单价。
 * 费用 = Σ 各类 token × 单价（补法见 PLAN.md 2.2），不在这里四舍五入。
 */
export interface PricingLookup {
  /** 现在的单价；配不上就是 null（这个模型没有单价）。 */
  resolve(model: string): ResolvedPrice | null;
  /** 从早到晚，至少一段，最后一段的 until 是 null。没有单价、没涨过价的模型都只有一段。 */
  periods(model: string): readonly PricePeriod[];
  /** 一组 token 的费用（美元），这组 token 必须都属于 tier 这一档。没有单价返回 null。 */
  cost(model: string, counts: TokenCounts, tier: PriceTier): number | null;
  /** 上下文上限（max_input_tokens）；查不到是 null。 */
  contextLimit(model: string): number | null;
}

/** 价格表里变过的单价：until 之前的用量仍按 price 算。 */
export interface PriceChange {
  model: string;
  until: number;
  price: ModelPrice;
}

/** 用户手填的单价（覆盖价格表），单位同 PriceRates。 */
export interface PriceOverride {
  model: string;
  rates: PriceRates;
  updatedAt: number;
}

/** 重置卡的一次读数（第 05 轮）。expiresAt 是可用的卡的过期时间，UTC 毫秒，早的在前。 */
export interface ResetCreditsReading {
  provider: QuotaProvider;
  count: number;
  expiresAt: number[];
  seenAt: number;
}
