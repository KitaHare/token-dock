// 玻璃透明度换算（第 02 轮 PLAN.md 2.2）。主进程和界面共用。

export const GLASS_MIN = 40;
export const GLASS_MAX = 100;
export const GLASS_STEP = 5;
export const GLASS_DEFAULT = 80;

/** 透明度夹到 40–100、取整到 5 的倍数；不是数字就用默认 80。 */
export function clampTransparency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return GLASS_DEFAULT;
  const stepped = Math.round(value / GLASS_STEP) * GLASS_STEP;
  return Math.min(GLASS_MAX, Math.max(GLASS_MIN, stepped));
}

/**
 * 叠在磨砂上的深色有多深（0–1）。
 * - 磨砂：(100 − 透明度) ÷ 100，默认 80% → 0.20，100% → 0（不叠）。
 * - 退路（没有模糊）：映射到 0.92 − (透明度 − 40) ÷ 60 × 0.27，40% → 0.92，80% → 0.74，100% → 0.65，每档都看得清。
 */
export function tintFor(transparency: number, fallback: boolean): number {
  const t = clampTransparency(transparency);
  const tint = fallback ? 0.92 - ((t - GLASS_MIN) / (GLASS_MAX - GLASS_MIN)) * 0.27 : (100 - t) / 100;
  return Math.round(tint * 1000) / 1000;
}
