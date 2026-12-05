// 仪表盘 · 趋势（R-008）：按工具 / 按模型 × 柱状 / 波动 K 线 × 7 天 / 30 天 / 90 天 / 1 年 / 全部；图例可以只看某几项。
// 图直接用 SVG 画（设计稿 draft-8 的样子：整根柱子顶端圆角、K 线实心 / 空心、竖排气泡），不引入图表库。
import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { TrendRange, TrendsData, TrendsQuery } from '@shared/contracts';
import { formatTokens, formatUsd } from '@shared/format';
import { Seg } from './Seg';
import { TOOL_COLORS, md, mdShort, modelColors, seriesLabel, weekday, type ShowTip } from './shared';

const RANGE_NAMES: Record<TrendRange, string> = { '7d': '最近 7 天', '30d': '最近 30 天', '90d': '最近 90 天', '1y': '最近 1 年', all: '全部时间' };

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

function Chart({ data, query, colors, onTip }: { data: TrendsData; query: TrendsQuery; colors: Record<string, string>; onTip: ShowTip }) {
  const [ref, size] = useSize<HTMLDivElement>();
  const w = Math.max(300, size.w), h = Math.max(160, size.h);
  const padL = 56, padR = 8, padT = 10, padB = 26;
  const iw = w - padL - padR, ih = h - padT - padB;
  const weekly = data.granularity === 'week';
  const sel = query.include;
  const label = (id: string) => seriesLabel(data.series.find((s) => s.id === id) ?? { id, tool: 'claude', tokens: 0, sharePercent: 0, costUsd: null, unpricedModels: [], unknownTokens: 0 }, query.groupBy);
  const when = (start: string) => (weekly ? `${md(start)} 那一周` : `${md(start)} ${weekday(start)}`);
  const unit = weekly ? '当周' : '当天';
  const items = query.chart === 'bars' ? data.bars ?? [] : data.kline ?? [];
  const max = query.chart === 'bars'
    ? Math.max(0, ...(data.bars ?? []).map((b) => b.totalTokens))
    : Math.max(0, ...(data.kline ?? []).map((c) => c.high));
  const tk = ticks(max), top = tk[tk.length - 1] || 1;
  const y = (v: number) => padT + ih - (v / top) * ih;
  const slot = items.length ? iw / items.length : iw;
  const bw = Math.max(2, Math.min(28, slot * 0.62));
  const labelEvery = Math.max(1, Math.ceil(items.length / (w < 820 ? 7 : 9)));
  // K 线颜色：只看一项时用那一项的颜色，其余（全部或合并多项）用白色
  const kColor = sel && sel.length === 1 ? colors[sel[0]!] ?? '#fff' : '#fff';
  const aria = query.chart === 'bars'
    ? `${RANGE_NAMES[query.range]}${query.groupBy === 'tool' ? '按工具' : '按模型'}${weekly ? '每周' : '每天'}用量的堆叠柱状图`
    : `${RANGE_NAMES[query.range]}${weekly ? '每周（按天）' : '每天（按小时）'}用量波动的 K 线${sel ? `，只看选中的 ${sel.length} 项` : ''}`;

  return (
    <div className="chart" ref={ref} onMouseLeave={() => onTip(null)}>
      {size.w > 0 && (
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={aria}>
          {tk.map((v) => (
            <g key={v}>
              <line x1={padL} x2={w - padR} y1={y(v)} y2={y(v)} className="gl" />
              <text x={padL - 8} y={y(v) + 4} className="ax" textAnchor="end">{v === 0 ? '0' : formatTokens(v)}</text>
            </g>
          ))}
          {items.map((b, i) => {
            const cx = padL + slot * i + slot / 2;
            const x0 = cx - bw / 2;
            const axis = i % labelEvery === 0 ? <text x={cx} y={h - 6} className="ax" textAnchor="middle">{mdShort(b.start)}</text> : null;
            if (query.chart === 'bars') {
              const bar = b as NonNullable<TrendsData['bars']>[number];
              // 按图例顺序从下往上叠；整根柱子的顶端圆角（用户 2026-11-25 21:43），外面套一个顶端圆角的裁剪框
              const order = data.series.filter((s) => (bar.bySeries[s.id] ?? 0) > 0);
              let acc = 0;
              const segs = order.map((s) => { const v = bar.bySeries[s.id]!; const seg = { id: s.id, y0: y(acc), y1: y(acc + v) }; acc += v; return seg; });
              const topY = segs.length ? segs[segs.length - 1]!.y1 : 0, bottom = segs.length ? segs[0]!.y0 : 0;
              const r = Math.min(6, bw * 0.35, bottom - topY);
              const clipId = `bc${i}`;
              const rows = order.slice().sort((p, q2) => bar.bySeries[q2.id]! - bar.bySeries[p.id]!).map((s) => ({ label: label(s.id), value: formatTokens(bar.bySeries[s.id]!), color: colors[s.id] }));
              return (
                <g key={b.start} className="bar-g" onMouseMove={(e) => onTip({ title: when(b.start), sub: `${unit}合计 ${formatTokens(bar.totalTokens)} · 约 ${formatUsd(bar.costUsd)}`, rows }, e)}>
                  {axis}
                  <rect x={cx - slot / 2} y={padT} width={slot} height={ih} className="hit" />
                  {segs.length > 0 && (
                    <>
                      <clipPath id={clipId}><path d={`M${x0},${bottom} V${topY + r} A${r},${r} 0 0 1 ${x0 + r},${topY} H${x0 + bw - r} A${r},${r} 0 0 1 ${x0 + bw},${topY + r} V${bottom} Z`} /></clipPath>
                      <g clipPath={`url(#${clipId})`}>
                        {segs.map((g) => <rect key={g.id} x={x0} y={g.y1} width={bw} height={Math.max(0.5, g.y0 - g.y1)} fill={colors[g.id]} />)}
                      </g>
                    </>
                  )}
                </g>
              );
            }
            const c = b as NonNullable<TrendsData['kline']>[number];
            if (!c.activeSlots) return <g key={b.start}>{axis}</g>;
            const up = c.close >= c.open;
            const yo = y(c.open), yc = y(c.close), yt = Math.min(yo, yc), bh = Math.max(1.2, Math.abs(yc - yo));
            const rows = [
              { label: '开', value: formatTokens(c.open) }, { label: '高', value: formatTokens(c.high) },
              { label: '低', value: formatTokens(c.low) }, { label: '收', value: formatTokens(c.close) },
              { label: weekly ? '有用量的天' : '有用量的小时', value: `${c.activeSlots} 个` },
            ];
            // 空心 = 真的不填色；影线分上下两段，不穿过空心的框（设计稿 7 审稿第 1 条）
            return (
              <g key={b.start} className="bar-g" onMouseMove={(e) => onTip({ title: when(b.start), sub: `${unit}合计 ${formatTokens(c.totalTokens)} · 约 ${formatUsd(c.costUsd)}`, rows }, e)}>
                {axis}
                <rect x={cx - slot / 2} y={padT} width={slot} height={ih} className="hit" />
                <line x1={cx} x2={cx} y1={y(c.high)} y2={yt} stroke={kColor} strokeWidth={1.2} />
                <line x1={cx} x2={cx} y1={yt + bh} y2={y(c.low)} stroke={kColor} strokeWidth={1.2} />
                <rect x={x0 + 0.6} y={yt + 0.6} width={bw - 1.2} height={Math.max(0.6, bh - 1.2)} fill={up ? kColor : 'none'} stroke={kColor} strokeWidth={1.2} />
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}

/** 数据是不是按当前筛选查出来的（审查第 2 轮第 4 条：切了筛选、新数据回来前不能拿旧数据配新标签）。 */
function sameQuery(a: TrendsQuery, b: TrendsQuery): boolean {
  const inc = (q: TrendsQuery) => (q.include ? [...q.include].sort().join('|') : null);
  return a.groupBy === b.groupBy && a.chart === b.chart && a.range === b.range && inc(a) === inc(b);
}

export function Trends({ data, query, onQuery, onTip, feeNote }: {
  data: TrendsData;
  query: TrendsQuery;
  onQuery: (q: TrendsQuery) => void;
  onTip: ShowTip;
  feeNote: (unpriced: string[], unknownTokens: number, extra?: string) => React.ReactNode;
}) {
  const legendRef = useRef<HTMLDivElement | null>(null);
  // 点「看全部」后要把焦点放到图例第一行；新数据回来前图例是收起的，所以等图例按新筛选画出来再放（复审第 1 条）
  const focusLegend = useRef(false);
  const ready = sameQuery(data.query, query);
  useEffect(() => {
    if (!ready || !focusLegend.current) return;
    focusLegend.current = false;
    legendRef.current?.querySelector<HTMLElement>('.lrow')?.focus();
  });
  const colors = query.groupBy === 'tool'
    ? Object.fromEntries(data.series.map((s) => [s.id, TOOL_COLORS[s.tool]]))
    : modelColors(data.series);
  const sel = query.include;
  const weekly = data.granularity === 'week';
  const kHint = query.chart !== 'kline' ? null : weekly
    ? '按天看每周的用量波动（纵轴是单日 token）：每根代表一周，高 / 低 = 这周用得最多 / 最少的一天，开 / 收 = 第一个 / 最后一个有用量的日子。实心 = 收高于开，空心 = 收低于开。'
    : '按小时看每天的用量波动（纵轴是单个小时的 token）：每根代表一天，高 / 低 = 当天用得最多 / 最少的小时，开 / 收 = 第一个 / 最后一个有用量的小时，常为零星用量。实心 = 收高于开，空心 = 收低于开。';

  function toggle(id: string) {
    let include: string[] | null;
    if (!sel) include = [id];
    else if (sel.includes(id)) include = sel.filter((x) => x !== id).length ? sel.filter((x) => x !== id) : null;
    else include = [...sel, id];
    onQuery({ ...query, include });
  }
  function showAll() {
    onQuery({ ...query, include: null });
    // 「看全部」按钮没了，焦点放到图例第一行（设计稿 7 审稿第 7 条）
    focusLegend.current = true;
  }

  const head = !sel
    ? `${query.groupBy === 'model' ? `共 ${data.series.length} 个模型 · ` : ''}点击某项只看它，可继续加选其他项`
    : null;
  const unpriced = [...new Set(data.series.flatMap((s) => s.unpricedModels))];
  const unknownTokens = data.series.reduce((sum, s) => sum + s.unknownTokens, 0);
  const weeklyNote = weekly ? (query.chart === 'kline' ? 'K 线在 90 天及以上按周汇总，每周从周一开始。' : '1 年和全部按周汇总，每周从周一开始。') : '';

  return (
    <>
      <div className="tbar">
        <Seg label="分组" value={query.groupBy} options={[['tool', '按工具'], ['model', '按模型']]} onChange={(groupBy) => onQuery({ ...query, groupBy, include: null })} />
        <Seg label="图表类型" value={query.chart} options={[['bars', '柱状'], ['kline', 'K 线']]} onChange={(chart) => onQuery({ ...query, chart })} />
        <span className="grow" />
        <Seg label="时间范围" value={query.range} options={[['7d', '7 天'], ['30d', '30 天'], ['90d', '90 天'], ['1y', '1 年'], ['all', '全部']]} onChange={(range) => onQuery({ ...query, range })} />
      </div>
      {kHint && <div className="khint">{kHint}</div>}
      {!ready ? (
        <div className="chart chart-wait" role="status"><RefreshCw className="icon spin" aria-hidden="true" /><span>正在读取…</span></div>
      ) : (
        <>
      <Chart data={data} query={query} colors={colors} onTip={onTip} />
      <div className="legend-h">
        <span>{head ?? <>只看选中的 {sel!.length} 项（{query.chart === 'kline' && sel!.length > 1 ? 'K 线按合并后的用量绘制' : '点击其他项可加选'}） · <button className="linkbtn" onClick={showAll}>看全部</button></>}</span>
        <span className="num">token</span><span className="num">费用</span><span className="num">占比</span>
      </div>
      <div className="legend" ref={legendRef}>
        {data.series.map((s) => {
          const on = !sel || sel.includes(s.id);
          return (
            <button key={s.id} className={`lrow${on ? '' : ' off'}`} aria-pressed={on} onClick={() => toggle(s.id)}>
              <span className="lsw" style={{ background: colors[s.id] }} />
              <span className="lname">{seriesLabel(s, query.groupBy)}</span>
              <span className="ltok num">{formatTokens(s.tokens)}</span>
              <span className="lcost num">{formatUsd(s.costUsd)}</span>
              <span className="lpct num">{s.sharePercent.toFixed(1)}%</span>
            </button>
          );
        })}
      </div>
      {feeNote(unpriced, unknownTokens, weeklyNote)}
        </>
      )}
    </>
  );
}
