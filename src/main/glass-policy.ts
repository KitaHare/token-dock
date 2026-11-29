// 什么时候用磨砂、什么时候走退路（第 02 轮 PLAN.md 2.2、第 1 节第 11 行）。纯函数，用假的系统状态测试。
import type { GlassStatus } from '../shared/contracts';

export interface GlassEnv {
  /** 配置文件里的应急项 glassMode = fallback。 */
  forced: boolean;
  /** macOS 用原生 vibrancy，不检查 Windows 版本号。 */
  isDarwin?: boolean;
  /** Windows 版本号第三段（10.0.26200 → 26200）。 */
  windowsBuild: number;
  highContrast: boolean;
  /** 设置 → 个性化 → 颜色 →「透明效果」（macOS 对应辅助功能「降低透明度」的反向）。 */
  transparencyEnabled: boolean;
  /** 节能模式开着时 Windows 会关掉透明效果。 */
  energySaver: boolean;
}

/** Windows 10 1803（17134）起才有这种模糊。 */
export const MIN_BUILD = 17134;

export function decideGlass(env: GlassEnv): GlassStatus {
  if (env.forced) return { mode: 'fallback', reason: 'forced' };
  if (!env.isDarwin && !(env.windowsBuild >= MIN_BUILD)) return { mode: 'fallback', reason: 'unsupported' };
  if (env.highContrast) return { mode: 'fallback', reason: 'high-contrast' };
  if (!env.transparencyEnabled || env.energySaver) return { mode: 'fallback', reason: 'transparency-off' };
  return { mode: 'frosted' };
}

/** 想开磨砂、接口却返回失败：走退路。 */
export function afterApply(status: GlassStatus, apiOk: boolean): GlassStatus {
  return status.mode === 'frosted' && !apiOk ? { mode: 'fallback', reason: 'api-failed' } : status;
}

export function windowsBuildOf(release: string): number {
  const n = Number(release.split('.')[2]);
  return Number.isFinite(n) ? n : 0;
}

export function describeGlass(status: GlassStatus): string {
  return status.mode === 'frosted' ? '磨砂' : `退路（${status.reason}）`;
}
