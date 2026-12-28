// 仪表盘 · 趋势（R-008）：共用用量桶的 SVG 堆叠柱状图和分色折线图。
// 按模型时同一家挨在一起、家里按级别由深到浅（R-039、R-042；设计定稿 design/21-dashboard-share/draft-2）。
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { BreakdownItem, ModelTier, TrendBar, TrendRange, TrendsData, TrendsQuery } from '@shared/contracts';
import { defaultCustomRange } from '@shared/date-range';
import { formatTokens, formatUsd } from '@shared/format';
import { DateRangeBar } from './DateRangeBar';
import { Seg } from './Seg';
import { formatCustomRangeLabel, md, mdShort, seriesLabel, weekday, type ShowTip } from './shared';
import { TOOL_NAMES, itemColor } from './palette';
import { familyCost, groupByFamily, rangeCostOf, topByTokens } from './grouping';
import { pctText } from './donut';

const RANGE_NAMES: Record<Exclude<TrendRange, 'custom'>, string> = { '7d': '最近 7 天', '30d': '最近 30 天', '90d': '最近 90 天', '1y': '最近 1 年', all: '全部时间' };
function rangeTitle(query: TrendsQuery): string {
  if (query.range === 'custom' && query.from && query.to) return formatCustomRangeLabel(query.from, query.to);
  return query.range === 'custom' ? '自定义时间' : RANGE_NAMES[query.range];
}
const DEFAULT_MODEL_LINES = 6;
const DOUBLE_CLICK_MS = 250;

/** 纵轴刻度：取整到 1 / 2 / 2.5 / 5 × 10^n。 */
function ticks(max: number): number[] {
  if (max <= 0) return [0];
  const raw = max / 4, p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 0.01; v += step) out.push(v);
  if (out[out.length - 1]! < max) out.push(out[out.length - 1]! + step);
  return out;
}

function useSize<T extends HTMLElement>(): [React.RefObject<T | null>, { w: number; h: number }] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSize({ w: Math.floor(r.width), h: Math.floor(r.height) });
    };
    measure();
    // 改窗口大小时防抖 120 毫秒再重画（PLAN.md 2.2）
    const ro = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(measure, 120); });
    ro.observe(el);
    return () => { ro.disconnect(); clearTimeout(t); };
  }, []);
  return [ref, size];
}

function tokensFor(bar: TrendBar, id: string): number {
  return bar.bySeries && Object.hasOwn(bar.bySeries, id) ? bar.bySeries[id] ?? 0 : 0;
}

function visibleTotals(bar: TrendBar, series: BreakdownItem[]) {
  let tokens = 0;
  let cost: number | null = null;
  for (const { id } of series) {
    const used = tokensFor(bar, id);
    if (used === 0) continue;
    tokens += used;
    const usd = bar.costBySeries?.[id];
    if (typeof usd === 'number') cost = (cost ?? 0) + usd;
  }
  return { tokens, cost: tokens === 0 ? 0 : cost };
}

function Chart({ data, query, series, useFullTotals, colors, onTip }: {
  data: TrendsData;
  query: TrendsQuery;
  series: BreakdownItem[];
  useFullTotals: boolean;
  colors: Record<string, string>;
  onTip: ShowTip;
}) {
  const [ref, size] = useSize<HTMLDivElement>();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const w = Math.max(300, size.w), h = Math.max(160, size.h);
  const padL = 56, padR = 8, padT = 10, padB = 26;
  const iw = w - padL - padR, ih = h - padT - padB;
  const weekly = data.granularity === 'week';
  const isLine = query.chart === 'line';
  const when = (start: string) => (weekly ? `${md(start)} 当周` : `${md(start)} ${weekday(start)}`);
  const unit = weekly ? '当周' : '当天';
  const items = data.bars;
  const bucketTotals = useMemo(() => items.map((b) => useFullTotals
    ? { tokens: b.totalTokens, cost: b.costUsd }
    : visibleTotals(b, series)), [items, series, useFullTotals]);
  const max = isLine
    ? series.reduce((peak, { id }) => items.reduce((m, b) => Math.max(m, tokensFor(b, id)), peak), 0)
    : bucketTotals.reduce((peak, b) => Math.max(peak, b.tokens), 0);
  const tk = ticks(max), top = tk[tk.length - 1] || 1;
  const y = (v: number) => padT + ih - (v / top) * ih;
  const slot = items.length ? iw / items.length : iw;
  const cx = (i: number) => padL + slot * (i + 0.5);
  const bw = Math.max(2, Math.min(28, slot * 0.62));
  const labelEvery = Math.max(1, Math.ceil(items.length / (w < 820 ? 7 : 9)));
  const groupName = query.groupBy === 'tool' ? '按厂商' : query.groupBy === 'harness' ? '按客户端' : '按模型';
  const aria = `${rangeTitle(query)}${groupName}${weekly ? '每周' : '每天'}用量的${isLine ? '折线图' : '堆叠柱状图'}`;
  const hovered = isLine && hoverIdx !== null ? items[hoverIdx] : undefined;

  /** 鼠标停在哪一桶：数据刷新、重新定价后用新数字和新颜色重出提示条（审查第 2 轮第 3 条） */
  const lastTip = useRef<{ start: string; at: { clientX: number; clientY: number } } | null>(null);
  useEffect(() => {
    const t = lastTip.current;
    if (!t) return;
    const i = items.findIndex((b) => b.start === t.start);
    if (i < 0) clearHover();
    else showBucketTip(items[i]!, i, t.at);
  }, [items, series, colors, bucketTotals]); // eslint-disable-line react-hooks/exhaustive-deps

  function clearHover() {
    lastTip.current = null;
    setHoverIdx(null);
    onTip(null);
  }

  function showBucketTip(b: TrendBar, i: number, e: { clientX: number; clientY: number }) {
    lastTip.current = { start: b.start, at: { clientX: e.clientX, clientY: e.clientY } };
    if (isLine) setHoverIdx(i);
    const { tokens, cost } = bucketTotals[i]!;
    const rows = series.map((s) => ({ s, tokens: tokensFor(b, s.id) }))
      .filter(({ tokens }) => tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .map(({ s, tokens }) => ({ label: seriesLabel(s, query.groupBy), value: formatTokens(tokens), color: colors[s.id] }));
    onTip({
      title: when(b.start),
      sub: `${unit}合计 ${formatTokens(tokens)} token · 约 ${formatUsd(cost)}`,
      rows,
    }, e);
  }

  return (
    <div className="chart" ref={ref} onMouseLeave={clearHover}>
      {size.w > 0 && (
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={aria}>
          {tk.map((v) => (
            <g key={v}>
              <line x1={padL} x2={w - padR} y1={y(v)} y2={y(v)} className="gl" />
              <text x={padL - 8} y={y(v) + 4} className="ax" textAnchor="end">{v === 0 ? '0' : formatTokens(v)}</text>
            </g>
          ))}
          {items.map((b, i) => i % labelEvery === 0 && (
            <text key={b.start} x={cx(i)} y={h - 6} className="ax" textAnchor="middle">{mdShort(b.start)}</text>
          ))}
          {!isLine && items.map((b, i) => {
            // 按图例顺序从下往上叠，用同一个裁剪框给整根柱子做顶端圆角。
            let acc = 0;
            const segs = [];
            for (const { id } of series) {
              const tokens = tokensFor(b, id);
              if (tokens <= 0) continue;
              segs.push({ id, y0: y(acc), y1: y(acc + tokens) });
              acc += tokens;
            }
            if (segs.length === 0) return null;
            const x0 = cx(i) - bw / 2;
            const topY = y(acc), bottom = y(0);
            const r = Math.min(6, bw * 0.35, bottom - topY);
            const clipId = `bc${i}`;
            return (
              <g key={b.start}>
                <clipPath id={clipId}><path d={`M${x0},${bottom} V${topY + r} A${r},${r} 0 0 1 ${x0 + r},${topY} H${x0 + bw - r} A${r},${r} 0 0 1 ${x0 + bw},${topY + r} V${bottom} Z`} /></clipPath>
                <g clipPath={`url(#${clipId})`}>
                  {segs.map((g) => <rect key={g.id} x={x0} y={g.y1} width={bw} height={Math.max(0.5, g.y0 - g.y1)} fill={colors[g.id]} />)}
                </g>
              </g>
            );
          })}
          {isLine && items.length > 0 && series.map(({ id }) => items.length === 1 ? (
            <circle key={id} cx={cx(0)} cy={y(tokensFor(items[0]!, id))} r={3.5} fill={colors[id]} />
          ) : (
            <polyline key={id} points={items.map((b, i) => `${cx(i)},${y(tokensFor(b, id))}`).join(' ')}
              fill="none" stroke={colors[id]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          ))}
          {hovered && hoverIdx !== null && (
            <g>
              <line x1={cx(hoverIdx)} x2={cx(hoverIdx)} y1={padT} y2={y(0)} className="hover-guide" />
              {series.map(({ id }) => (
                <circle key={id} cx={cx(hoverIdx)} cy={y(tokensFor(hovered, id))} r={3.5} fill={colors[id]} className="hover-dot" />
              ))}
            </g>
          )}
          <g className="hits" onMouseLeave={clearHover}>
            {items.map((b, i) => (
              <rect key={b.start} x={cx(i) - slot / 2} y={padT} width={slot} height={ih}
                className={isLine ? 'hit' : 'hit bar-hit'} onMouseMove={(e) => showBucketTip(b, i, e)} />
            ))}
          </g>
        </svg>
      )}
    </div>
  );
}

function sameTrendView(a: TrendsQuery, b: TrendsQuery): boolean {
  if (a.groupBy !== b.groupBy || a.chart !== b.chart || a.range !== b.range) return false;
  return a.range !== 'custom' || (a.from === b.from && a.to === b.to);
}

export function Trends({ active, data, tiers, query, onQuery, onTip, feeNote, failed = false, onRetry, onFiltered }: {
  active: boolean;
  data: TrendsData;
  /** 概览给的级别表：按模型时决定先后和颜色。 */
  tiers: Record<string, ModelTier>;
  query: TrendsQuery;
  onQuery: (q: TrendsQuery) => void;
  onTip: ShowTip;
  feeNote: (unpriced: string[], unknownTokens: number, extra?: string) => React.ReactNode;
  /** 换了筛选后这一路没读到（三路分开取数，不影响概览和百分比）。 */
  failed?: boolean;
  onRetry?: () => void;
  /** 图例筛选有没有手动改过：计入「还原默认」能不能点（不写盘）。 */
  onFiltered?: (filtered: boolean) => void;
}) {
  const [selected, setSelected] = useState<string[] | null>(null);
  useEffect(() => {
    onFiltered?.(selected !== null);
    return () => onFiltered?.(false);
  }, [selected, onFiltered]);
  const legendRef = useRef<HTMLDivElement | null>(null);
  const lastClick = useRef<{ id: string; at: number } | null>(null);
  // 清除筛选后，将焦点移到图例第一行。
  const focusLegend = useRef(false);
  const ready = sameTrendView(data.query, query);
  useEffect(() => {
    if (!active || !ready || !focusLegend.current) return;
    focusLegend.current = false;
    legendRef.current?.querySelector<HTMLElement>('.lrow')?.focus();
  });
  const limitModels = query.chart === 'line' && query.groupBy === 'model' && data.series.length > DEFAULT_MODEL_LINES;
  // 显示顺序：家按这段时间合计从多到少（柱子最底下），家里按级别（R-039）；图例同序
  const groups = useMemo(() => groupByFamily(data.series, data.query.groupBy, tiers, (s) => s.tokens), [data.series, data.query.groupBy, tiers]);
  const ordered = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  // 折线按模型默认只显示用量前 6 个（显式按用量选，和显示顺序无关）
  const defaultSeries = useMemo(() => {
    if (!limitModels) return ordered;
    const top = topByTokens(data.series, DEFAULT_MODEL_LINES);
    return ordered.filter((s) => top.has(s.id));
  }, [data.series, ordered, limitModels]);
  const visibleSeries = useMemo(() => {
    if (selected === null) return defaultSeries;
    const ids = new Set(selected);
    return ordered.filter((s) => ids.has(s.id));
  }, [ordered, defaultSeries, selected]);

  // 颜色固定：只看级别表，筛选、换时间范围都不变（R-042）。记住结果：图表据它判断要不要重出提示条
  const colors = useMemo(() => Object.fromEntries(data.series.map((s) => [s.id, itemColor(s, data.query.groupBy, tiers)])), [data.series, data.query.groupBy, tiers]);

  if (!active) return null;

  const rangeTokens = data.series.reduce((sum, s) => sum + s.tokens, 0);
  const rangeCost = rangeTokens === 0 ? 0 : rangeCostOf(data.series);
  const visibleIds = new Set(visibleSeries.map((s) => s.id));

  function toggle(id: string) {
    const defaults = defaultSeries.map((s) => s.id);
    const available = new Set(data.series.map((s) => s.id));
    setSelected((previous) => {
      const base = previous?.filter((x) => available.has(x)) ?? defaults;
      const toggled = base.includes(id) ? base.filter((x) => x !== id) : [...base, id];
      return toggled.length ? toggled : null;
    });
    onTip(null);
  }

  function solo(id: string) {
    setSelected([id]);
    onTip(null);
  }

  function handleLegendClick(id: string, detail: number) {
    if (detail === 0) {
      lastClick.current = null;
      toggle(id);
      return;
    }
    const now = Date.now();
    if (lastClick.current?.id === id && now - lastClick.current.at <= DOUBLE_CLICK_MS) {
      lastClick.current = null;
      solo(id);
      return;
    }
    lastClick.current = { id, at: now };
    toggle(id);
  }

  function changeQuery(next: TrendsQuery) {
    if (next.groupBy !== query.groupBy) setSelected(null);
    onTip(null);
    onQuery(next);
  }

  function resetSelection() {
    focusLegend.current = true;
    setSelected(null);
    onTip(null);
  }

  const legendHint = '单击切换显示，双击单独查看';
  const head = selected !== null
    ? `已筛选 ${visibleSeries.length} 项（${legendHint}）`
    : `${query.groupBy === 'model' ? `共 ${data.series.length} 个模型 · ` : ''}${legendHint}`;
  const unpriced = [...new Set(data.series.flatMap((s) => s.unpricedModels))];
  const unknownTokens = data.series.reduce((sum, s) => sum + s.unknownTokens, 0);
  const weeklyNote = data.granularity === 'week'
    ? (query.range === 'custom' ? '自定义区间超过 90 天时按周汇总，每周从周一开始。' : '「1 年」与「全部」按周汇总，每周从周一开始。')
    : '';
  const customRange = query.from && query.to ? { from: query.from, to: query.to } : defaultCustomRange();

  function selectRange(range: TrendRange) {
    if (range === 'custom') {
      // 没记住过自定义日期时按点击当时的日期取默认区间（跨过午夜不漏今天）
      const c = query.from && query.to ? customRange : defaultCustomRange();
      changeQuery({ ...query, range: 'custom', from: c.from, to: c.to });
    } else {
      changeQuery({ ...query, range });
    }
  }

  return (
    <>
      <div className="tbar">
        <Seg label="分组" value={query.groupBy} options={[['tool', '按厂商'], ['harness', '按客户端'], ['model', '按模型']]} onChange={(groupBy) => changeQuery({ ...query, groupBy })} />
        <Seg label="图表类型" value={query.chart} options={[['bars', '柱状'], ['line', '折线']]} onChange={(chart) => changeQuery({ ...query, chart })} />
        <span className="grow" />
        <Seg label="时间范围" value={query.range} options={[['7d', '7 天'], ['30d', '30 天'], ['90d', '90 天'], ['1y', '1 年'], ['all', '全部'], ['custom', '自定义']]} onChange={selectRange} />
      </div>
      {query.range === 'custom' && (
        <DateRangeBar value={customRange} onChange={(c) => changeQuery({ ...query, range: 'custom', from: c.from, to: c.to })} />
      )}
      {ready && (
        <div className="tsum">
          <span className="tsum-range">{rangeTitle(query)}</span>
          <span className="tsum-sep" aria-hidden="true">·</span>
          <span>合计 <b className="num">{formatTokens(rangeTokens)}</b> token</span>
          <span className="tsum-sep" aria-hidden="true">·</span>
          <span>约 <b className="num">{formatUsd(rangeCost)}</b></span>
        </div>
      )}
      {ready && limitModels && <div className="chart-hint">折线图默认展示用量前 {DEFAULT_MODEL_LINES} 个模型，点击下方图例可切换或对比其他模型。</div>}
      {ready ? (
        <Chart data={data} query={query} series={visibleSeries}
          useFullTotals={selected === null && !limitModels} colors={colors} onTip={onTip} />
      ) : failed ? (
        <div className="dempty" role="alert"><b>无法获取统计数据</b><span>后台统计服务无响应，请点击重新读取；若仍异常，可从托盘菜单退出 TokenDock 后重新启动。</span><button className="btn" onClick={onRetry}>重新读取</button></div>
      ) : (
        <div className="chart chart-wait" role="status"><RefreshCw className="icon spin" aria-hidden="true" /><span>正在读取…</span></div>
      )}
      {ready && (
        <>
          <div className="legend-h">
            <span>{head}{selected !== null && <> · <button className="linkbtn" onClick={resetSelection}>{limitModels ? '恢复默认' : '显示全部'}</button></>}</span>
            <span className="num">token</span><span className="num">费用</span><span className="num">占比</span>
          </div>
          <div className="legend" ref={legendRef}>
            {groups.map((g) => (
              <Fragment key={g.tool}>
                {/* 按模型时每家一行小标题：家名和这家的合计（不能点，R-039） */}
                {query.groupBy === 'model' && (
                  <div className="lgroup">
                    <span className="gname">{TOOL_NAMES[g.tool]}</span>
                    <span className="num">{formatTokens(g.total)}</span>
                    <span className="num gcost">{formatUsd(familyCost(g.items))}</span>
                    <span className="num">{pctText(rangeTokens ? (100 * g.total) / rangeTokens : 0)}</span>
                  </div>
                )}
                {g.items.map((s) => {
                  const on = visibleIds.has(s.id);
                  return (
                    <button key={s.id} className={`lrow${on ? '' : ' off'}`} aria-pressed={on}
                      onClick={(e) => handleLegendClick(s.id, e.detail)}>
                      <span className="lsw" style={{ background: colors[s.id] }} />
                      <span className="lname">{seriesLabel(s, query.groupBy)}</span>
                      <span className="ltok num">{formatTokens(s.tokens)}</span>
                      <span className="lcost num">{formatUsd(s.costUsd)}</span>
                      <span className="lpct num">{pctText(s.sharePercent)}</span>
                    </button>
                  );
                })}
              </Fragment>
            ))}
          </div>
          {feeNote(unpriced, unknownTokens, weeklyNote)}
        </>
      )}
    </>
  );
}
