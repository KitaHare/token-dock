// 小部件：各家 Logo、双圈、功能图标。
import type { ProviderCard, ProviderId } from '@shared/contracts';
import { noFiveHour } from './text';
import claudeSvg from './assets/logos/claude.svg?raw';
import deepseekSvg from './assets/logos/deepseek.svg?raw';
import geminiSvg from './assets/logos/gemini.svg?raw';
import glmSvg from './assets/logos/glm.svg?raw';
import grokSvg from './assets/logos/grok.svg?raw';
import kimiSvg from './assets/logos/kimi.svg?raw';
import minimaxSvg from './assets/logos/minimax.svg?raw';
import openaiSvg from './assets/logos/openai.svg?raw';

// Lobe Icons 的单色版（MIT，见 assets/logos/LICENSE.md）。文件是拷进来、检查过的，没有脚本和外链。
const LOGOS: Record<ProviderId, string> = {
  claude: claudeSvg, codex: openaiSvg, gemini: geminiSvg, deepseek: deepseekSvg, grok: grokSvg,
  kimi: kimiSvg, glm: glmSvg, minimax: minimaxSvg,
};

export function Logo({ id }: { id: ProviderId }) {
  return <span className={`logo ${id}`} aria-hidden="true" dangerouslySetInnerHTML={{ __html: LOGOS[id] }} />;
}

export function barColor(id: ProviderId, low: boolean): string {
  return low ? 'var(--low)' : `var(--${id})`;
}

function Arc({ r, pct, color }: { r: number; pct: number | null; color: string }) {
  const c = 2 * Math.PI * r;
  const len = pct === null ? 0 : (c * Math.max(0, Math.min(100, pct))) / 100;
  return (
    <>
      <circle cx="24" cy="24" r={r} fill="none" stroke="var(--track)" strokeWidth="3.5" />
      {len > 0 && <circle cx="24" cy="24" r={r} fill="none" stroke={color} strokeWidth="3.5" strokeLinecap="round" strokeDasharray={`${len} ${c}`} />}
    </>
  );
}

/** 外圈周额度、内圈 5 小时额度，圈越满剩得越多；剩余低于 10% 变红（R-002）。套餐没有 5 小时限制时不画内圈（第 17 轮）。 */
export function Rings({ card }: { card: ProviderCard }) {
  const known = card.status !== 'loading' && card.status !== 'never';
  const week = known ? (card.week?.remainingPercent ?? null) : null;
  const five = known ? (card.fiveHour?.remainingPercent ?? null) : null;
  return (
    <svg className="rings" viewBox="0 0 48 48" aria-hidden="true">
      <Arc r={21} pct={week} color={barColor(card.id, Boolean(card.week?.isLow))} />
      {!noFiveHour(card) && <Arc r={15} pct={five} color={barColor(card.id, Boolean(card.fiveHour?.isLow))} />}
    </svg>
  );
}
