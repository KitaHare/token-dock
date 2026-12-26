// 仪表盘 · 概览（R-008）：8 项数字、最近 53 周的热力图（token / 费用）、按模型与多维（厂商 / 客户端 / 通道）占比。
import { useState } from 'react';
import type { BreakdownItem, HarnessId, OverviewData, OverviewHeatMetric } from '@shared/contracts';
import { formatTokens, formatUsd, formatUsdShort } from '@shared/format';
import { Seg } from './Seg';
import { HARNESS_NAMES, TOOL_NAMES, channelColor, channelLabel, costTitle, heatmapScale, localDay, md, modelLabel, weekday, type ShowTip } from './shared';
import { itemColor } from './palette';

function Stat({ value, label, note }: { value: React.ReactNode; label: string; note?: string }) {
  return (
    <div className="dstat" title={note}>
      <div className="v num">{value}</div>
      <div className="l">{label}</div>
      {note && <span className="sr-only">（{note}）</span>}
    </div>
  );
}

function costOf(items: BreakdownItem[]): { usd: number | null; unpriced: string[]; unknownTokens: number } {
  let usd = 0, any = false, used = false, unknownTokens = 0;
  const unpriced: string[] = [];
  for (const it of items) {
    if (it.tokens > 0) used = true;
    if (it.costUsd !== null) { usd += it.costUsd; any = true; }
    unpriced.push(...it.unpricedModels);
    unknownTokens += it.unknownTokens;
  }
  return { usd: any ? usd : used ? null : 0, unpriced: [...new Set(unpriced)], unknownTokens };
}

function Share({ title, right, items, label, colors }: {
  title: string;
  right?: React.ReactNode;
  items: BreakdownItem[];
  label: (it: BreakdownItem) => string;
  colors: Record<string, string>;
}) {
  const top = items.slice(0, 5);
  const rest = items.slice(5);
  const max = top[0]?.tokens || 1;
  const restCost = costOf(rest);
  return (
    <section className="dsec">
      <div className="dsec-h"><h3>{title}</h3>{right && <><span className="grow" />{right}</>}</div>
      {top.map((it) => (
        <div className="srow" key={it.id}>
          <span className="sname" title={label(it)}>{label(it)}</span>
          <span className="sbar"><i style={{ width: `${(it.tokens / max) * 100}%`, background: colors[it.id] }} /></span>
          <span className="stok num">{formatTokens(it.tokens)}</span>
          <span className="scost num" title={costTitle(it.costUsd, it.unpricedModels.length, it.unknownTokens)}>{formatUsdShort(it.costUsd)}</span>
          <span className="spct num">{it.sharePercent.toFixed(1)}%</span>
        </div>
      ))}
      {rest.length > 0 && (
        <div className="srow more">
          <span className="sname">其他 {rest.length} 个</span>
          <span className="sbar" />
          <span className="stok num">{formatTokens(rest.reduce((a, it) => a + it.tokens, 0))}</span>
          <span className="scost num" title={costTitle(restCost.usd, restCost.unpriced.length, restCost.unknownTokens)}>{formatUsdShort(restCost.usd)}</span>
          <span className="spct num">{rest.reduce((a, it) => a + it.sharePercent, 0).toFixed(1)}%</span>
        </div>
      )}
    </section>
  );
}

export function Overview({ data, heat, onHeat, onTip, feeNote }: {
  data: OverviewData;
  heat: OverviewHeatMetric;
  onHeat: (next: OverviewHeatMetric) => void;
  onTip: ShowTip;
  feeNote: (unpriced: string[], unknownTokens: number) => React.ReactNode;
}) {
  const [rightDim, setRightDim] = useState<'tool' | 'harness' | 'channel'>('tool');
  const mins = data.activeMinutes;
  // 热力图：GitHub 风格（Tukey 去极值后按数值等分 4 档），0 是最暗的底
  const level = heatmapScale(data.heatmap.map((c) => (heat === 'tokens' ? c.tokens : c.costUsd ?? 0)));
  // 补齐本周剩下的几天（空格），整张图是完整的 53 周
  const cells: Array<(typeof data.heatmap)[number] | null> = [...data.heatmap];
  while (cells.length % 7 !== 0) cells.push(null);
  const cols = cells.length / 7;
  // 月份标签：每月第一列标一次；开头不满 3 列的残月不标；第一个标签和每年 1 月带年份
  const starts: Array<{ c: number; m: number; y: number }> = [];
  for (let c = 0; c < cols; c++) {
    const d = localDay(cells[c * 7]!.date);
    if (!starts.length || starts[starts.length - 1]!.m !== d.getMonth()) starts.push({ c, m: d.getMonth(), y: d.getFullYear() });
  }
  const labels = starts.filter((s, i) => !(i === 0 && starts[1] && starts[1].c - s.c < 3));
  const today = data.heatmap[data.heatmap.length - 1]?.date;
  // 按模型用级别表的固定颜色（R-042，三个页签一致）；右侧可切换按厂商 / 按客户端 / 按通道
  const modelColorMap = Object.fromEntries(data.byModel.map((m) => [m.id, itemColor(m, 'model', data.modelTiers)]));
  const toolColorMap = Object.fromEntries(data.byTool.map((t) => [t.id, itemColor(t, 'tool', data.modelTiers)]));
  const harnessColorMap = Object.fromEntries((data.byHarness ?? []).map((h) => [h.id, itemColor(h, 'harness', data.modelTiers)]));
  const channelColorMap = Object.fromEntries((data.byChannel ?? []).map((c) => [c.id, channelColor(c.id)]));
  const rightItems = rightDim === 'tool' ? data.byTool : rightDim === 'harness' ? (data.byHarness ?? []) : (data.byChannel ?? []);
  const rightColors = rightDim === 'tool' ? toolColorMap : rightDim === 'harness' ? harnessColorMap : channelColorMap;
  const rightTitle = rightDim === 'tool' ? '按厂商' : rightDim === 'harness' ? '按客户端' : '按通道';
  const rightLabel = (it: BreakdownItem) => (
    rightDim === 'tool'
      ? TOOL_NAMES[it.tool]
      : rightDim === 'harness'
        ? (Object.hasOwn(HARNESS_NAMES, it.id) ? HARNESS_NAMES[it.id as HarnessId] : it.id)
        : channelLabel(it.id)
  );
  const summary = `最近 53 周里有 ${data.activeDays} 天有用量${data.peakDay ? `，最多的一天是 ${md(data.peakDay.date)}，${formatTokens(data.peakDay.tokens)} token` : ''}`;

  return (
    <>
      <div className="dstats">
        <Stat value={formatTokens(data.totalTokens)} label="总 token" note={`${data.totalTokens.toLocaleString('en-US')} token`} />
        <Stat value={formatUsdShort(data.totalCost.usd)} label="总费用（API 折算）" note={costTitle(data.totalCost.usd, data.totalCost.unpricedModels.length, data.totalCost.unknownTokens)} />
        <Stat value={data.activeDays} label="活跃天数" note="有用量的天数" />
        <Stat value={data.currentStreakDays} label="连续天数" note="今天还没有用量时，算到昨天" />
        <Stat value={<>{Math.floor(mins / 60).toLocaleString('en-US')}<small>小时</small>{mins % 60}<small>分</small></>} label="活跃时长" note="相邻两次回复间隔超过 5 分钟的部分不计入" />
        <Stat value={data.peakDay ? formatTokens(data.peakDay.tokens) : '—'} label={data.peakDay ? `峰值日 · ${md(data.peakDay.date)}` : '峰值日'} note={data.peakDay ? `${data.peakDay.tokens.toLocaleString('en-US')} token` : undefined} />
        <Stat value={<span className="model">{data.topModel ? modelLabel(data.topModel.model) : '—'}</span>} label="最常用模型" note={data.topModel ? `${formatTokens(data.topModel.tokens)} token` : undefined} />
        <Stat value={data.messages.toLocaleString('en-US')} label="消息数" note="模型回复的次数" />
      </div>
      <section className="dsec">
        <div className="dsec-h">
          <h3>每日用量</h3>
          <span className="grow" />
          <span className="hlegend" aria-hidden="true"><span>少</span><i className="l0" /><i className="l1" /><i className="l2" /><i className="l3" /><i className="l4" /><span>多</span></span>
          <Seg label="热力图显示" value={heat} options={[['tokens', 'token'], ['cost', '费用']]} onChange={onHeat} />
        </div>
        <div className="heat" style={{ '--cols': cols } as React.CSSProperties} role="img" aria-label={summary}>
          <div className="hgrid" onMouseLeave={() => onTip(null)}>
            {cells.map((c, i) => {
              if (!c) return <i key={i} className="future" />;
              const v = heat === 'tokens' ? c.tokens : c.costUsd ?? 0;
              return (
                <i
                  key={c.date}
                  className={`l${level(v)}${c.date === today ? ' today' : ''}`}
                  onMouseMove={(e) => onTip({ title: `${md(c.date)} ${weekday(c.date)}`, sub: c.tokens ? `${formatTokens(c.tokens)} token · 约 ${formatUsd(c.costUsd)}` : '无用量', rows: [] }, e)}
                />
              );
            })}
          </div>
          <div className="hmonths">
            {labels.map((s, i) => <span key={s.c} style={{ gridColumn: s.c + 1 }}>{(i === 0 || s.m === 0) && <span className="yr">{s.y}年</span>}{s.m + 1}月</span>)}
          </div>
        </div>
      </section>
      <div className="dshare">
        <Share title="按模型" items={data.byModel} label={(it) => modelLabel(it.id)} colors={modelColorMap} />
        <Share
          title={rightTitle}
          right={<Seg label="分布维度" value={rightDim} options={[['tool', '按厂商'], ['harness', '按客户端'], ['channel', '按通道']]} onChange={setRightDim} />}
          items={rightItems}
          label={rightLabel}
          colors={rightColors}
        />
      </div>
      {feeNote(data.totalCost.unpricedModels, data.totalCost.unknownTokens)}
    </>
  );
}
