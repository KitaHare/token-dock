// 模型名的两条特殊规则：内部别名并到基础模型上；日志里没写模型名时的占位名标成「模型不明」。

/**
 * Antigravity 给同一个模型起的内部名字：本地库里的模型编号和基础模型一样（neon-control 是 1535，argon-trial 是 1417），
 * 读进来时就记成基础模型，用量和费用都算在一起。
 */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  'gemini-4-neon-control': 'gemini-4-neon',
  'gemini-4-neon-b': 'gemini-4-neon',
  'gemini-4-neon-s': 'gemini-4-neon',
  'gemini-4-argon-trial': 'gemini-4-argon',
};

export function canonicalModel(model: string): string {
  return MODEL_ALIASES[model] ?? model;
}

/**
 * 日志里没写模型名时记下的占位名：Codex 记成 unknown，DSH 记成 dsh-unknown，Antigravity 配不上名字时记成 gemini-model-<编号>。
 * 这些 token 是真用了的，照常计入；只是不知道是哪个模型，算不出费用，也没法填单价。
 */
export function isUnknownModel(model: string): boolean {
  return model === 'unknown' || model === 'dsh-unknown' || /^gemini-model-\d+$/.test(model);
}

/** 仪表盘里这些占位名合成一行，id 是 unknown，界面写「模型不明」（不分厂商：unknown 不一定是哪一家的）。 */
export const UNKNOWN_MODEL = 'unknown';

export function breakdownModelId(model: string): string {
  return isUnknownModel(model) ? UNKNOWN_MODEL : model;
}
