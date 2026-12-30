// Grok 的订阅额度：运行 Grok Build 命令行自带的 `grok usage --json`，登录和联网都是它自己做的，这里不碰登录文件。
// 返回 { status, plan, period: "weekly", usedPercent, resetsAt }，只有一个周窗口（2026-12-28 用 1.0.116 实测）。
import type { QuotaReading } from '../types';
import { parseJson, parseTime, record } from './parse';
import { failed, type SourceResult } from './source-result';

/** 认识的套餐名，别的一律不显示。第一行是 Grok Build 1.0.116 自带的名单；Premium 是实测返回的，其余按 X 的档位补。 */
const PLANS = [
  'SuperGrok Lite', 'SuperGrok', 'SuperGrok Plus', 'SuperGrok Heavy', 'X Premium+',
  'Premium', 'Premium+', 'X Premium', 'X Basic', 'Basic', 'Free',
];

export interface GrokDeps {
  /** 运行命令并返回它的输出；没装命令行版时返回 null，失败、超时时抛错。 */
  readUsage: () => Promise<string | null>;
}

export async function readGrokQuota(deps: GrokDeps, now: () => number): Promise<SourceResult<QuotaReading>> {
  let text: string | null;
  try {
    text = await deps.readUsage();
  } catch {
    return failed('network');
  }
  if (text === null) return failed('no-data');

  const usage = record(parseJson(text));
  const used = usage?.usedPercent;
  if (usage?.status !== 'ok' || usage.period !== 'weekly' || typeof used !== 'number' || !Number.isFinite(used) || used < 0) return failed('bad-format');
  const name = typeof usage.plan === 'string' ? usage.plan.toLowerCase() : '';
  const plan = PLANS.find((known) => known.toLowerCase() === name) ?? null;
  return {
    reading: { provider: 'grok', fiveHour: null, week: { usedPercent: Math.min(100, used), resetsAt: parseTime(usage.resetsAt) }, plan, seenAt: now() },
    status: { ok: true },
  };
}
