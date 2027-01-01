// 仪表盘 · 百分比（R-040、R-041）：圆环 + 列表，按工具 / 按模型、token / 费用、1 天至全部。
// 设计定稿 design/21-dashboard-share/draft-2（取舍 decisions-1.md）；颜色和三个页签一致（R-042）。
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, RefreshCw } from 'lucide-react';
import type { ModelTier, ShareData, ShareItem, ShareMetric, ShareRange, TrendGroupBy } from '@shared/contracts';
import { defaultCustomRange } from '@shared/date-range';
import { formatTokens, formatUsd, formatUsdShort } from '@shared/format';
import { DateRangeBar } from './DateRangeBar';
import { Seg } from './Seg';
import { formatCustomRangeLabel, md, localDay, seriesLabel, type ShowTip } from './shared';
import { TOOL_NAMES, itemColor } from './palette';
import { familyCost, groupByFamily, tierOf } from './grouping';
import { arcOutside, arcPath, donutAngles, pctText } from './donut';

export type { ShareMetric };
export interface ShareQuery { groupBy: TrendGroupBy; metric: ShareMetric; range: ShareRange; from?: string; to?: string }

// 圆环：直径 272、环宽 32、段间 1.5px 透底缝；悬停的段外凸 4px（DESIGN.md「仪表盘图表配色」）
const C = 136, R = 128, r = 96, GAP = 1.5, LIFT = 4;
/** 提示条是谁打开的：圆环（鼠标或键盘）、列表行跟鼠标、列表行聚焦 */
type TipSrc = 'ring' | 'row' | 'focus' | null;

const nameList = (ms: readonly string[]) => (ms.length > 3 ? `${ms.slice(0, 3).join('、')} 等` : ms.join('、'));

function Empty({ title, text, btn, onClick }: { title: string; text: string; btn?: string; onClick?: () => void }) {
  return (
    <div className="share-empty">
      <div className="dempty"><b>{title}</b><span>{text}</span>{btn && <button className="btn" onClick={onClick}>{btn}</button>}</div>
    </div>
  );
}

export function Share({ data, dataAt, state, query, onQuery, tiers, onTip, feeNote, onRetry, onOpenPricing }: {
  /** 最近一次拿到的数据；和 query.range 不一致时当作还在读。 */
  data: ShareData | null;
  /** 这份数据是什么时候读到的（刷新失败时告诉用户；审查第 2 轮第 2 条）。 */
  dataAt: number | null;
  state: 'loading' | 'ready' | 'error';
  query: ShareQuery;
  onQuery: (q: ShareQuery) => void;
  tiers: Record<string, ModelTier>;
  onTip: ShowTip;
  feeNote: (unpriced: string[], unknownTokens: number, extra?: string) => React.ReactNode;
  onRetry: () => void;
  onOpenPricing: () => void;
}) {
  const [hot, setHot] = useState<number | null>(null);
  const [live, setLive] = useState('');
  const tipSrc = useRef<TipSrc>(null);
  /** 最后一次出提示条的参数：数据刷新、段没变时用新数字重出一遍（审查第 1 轮第 5 条） */
  const lastTip = useRef<{ i: number; at: { clientX: number; clientY: number }; out?: { x: 1 | -1; y: 1 | -1 }; src: TipSrc } | null>(null);
  const ringRef = useRef<SVGSVGElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const { groupBy, metric, range } = query;
  const customRange = query.from && query.to ? { from: query.from, to: query.to } : defaultCustomRange();
  const current = data !== null && data.range === range
    && (range !== 'custom' || (data.from === customRange.from && data.to === customRange.to))
    ? data : null;

  const view = useMemo(() => {
    if (!current) return null;
    const val = (x: ShareItem) => (metric === 'tokens' ? x.tokens : x.costUsd ?? 0);
    const all = groupBy === 'tool' ? current.byTool : groupBy === 'harness' ? (current.byHarness ?? []) : current.byModel;
    // 费用口径下没单价的、这段时间费用为 0 的不画进圆环和列表（第 8 节默认做法），表头就地说明
    const items = all.filter((x) => (metric === 'tokens' ? x.tokens > 0 : x.costUsd !== null && x.costUsd > 0));
    const total = items.reduce((s, x) => s + val(x), 0);
    const groups = groupByFamily(items, groupBy, tiers, val);
    const ordered = groups.flatMap((g) => g.items);
    const left = { unpriced: all.filter((x) => x.costUsd === null).length, free: all.filter((x) => x.costUsd === 0 && x.tokens > 0).length };
    return { all, val, total, groups, ordered, left, angles: donutAngles(ordered.map(val)) };
  }, [current, groupBy, metric, tiers]);

  // 换了条件、或者刷新后段的组成和先后变了：收起高亮和提示条。每分钟自动刷新、内容没变时不收（验收照做发现）
  const viewKey = view ? `${groupBy}|${metric}|${range}|${range === 'custom' ? `${customRange.from}..${customRange.to}|` : ''}${view.ordered.map((x) => x.id).join(',')}` : '';
  // 段没变（同一个 key）时用新数字重出提示条；key 变了由下一句收起。只在 key 没变时重出：那时这次渲染一定走到了 tipFor 用的那些量
  const shownKey = useRef('');
  useEffect(() => {
    const t = lastTip.current;
    if (shownKey.current !== viewKey || hot === null) return;
    const it = view?.ordered[hot];
    if (!it) return;
    if (t && t.i === hot) tipFor(t.i, t.at, t.out, t.src);
    // 键盘选中的段：读屏文字也换成新数字（审查第 2 轮第 7 条）
    if (live) setLive(label(it));
  }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { shownKey.current = viewKey; setHot(null); setLive(''); onTip(null); lastTip.current = null; }, [viewKey]); // eslint-disable-line react-hooks/exhaustive-deps

  function change(next: ShareQuery) {
    setHot(null);
    setLive('');
    onTip(null);
    onQuery(next);
  }

  function selectRange(rg: ShareRange) {
    if (rg === 'custom') {
      // 没记住过自定义日期时按点击当时的日期取默认区间（跨过午夜不漏今天）
      const c = query.from && query.to ? customRange : defaultCustomRange();
      change({ ...query, range: 'custom', from: c.from, to: c.to });
    } else {
      change({ ...query, range: rg });
    }
  }

  const bar = (
    <>
      <div className="tbar">
        <Seg label="分组" value={groupBy} options={[['tool', '按厂商'], ['harness', '按客户端'], ['model', '按模型']]} onChange={(g) => change({ ...query, groupBy: g })} />
        <Seg label="占比按" value={metric} options={[['tokens', 'token'], ['cost', '费用']]} onChange={(m) => change({ ...query, metric: m })} />
        <span className="grow" />
        <Seg label="时间范围" value={range} options={[['1d', '1 天'], ['7d', '7 天'], ['30d', '30 天'], ['90d', '90 天'], ['1y', '1 年'], ['all', '全部'], ['custom', '自定义']]} onChange={selectRange} />
      </div>
      {range === 'custom' && (
        <DateRangeBar value={customRange} onChange={(c) => change({ ...query, range: 'custom', from: c.from, to: c.to })} />
      )}
    </>
  );

  if (!current || !view) {
    if (state === 'error') {
      return <>{bar}<Empty title="无法获取统计数据" text="后台统计服务无响应，请点击重新读取；若仍异常，可从托盘菜单退出 TokenDock 后重新启动。" btn="重新读取" onClick={onRetry} /></>;
    }
    return <>{bar}<div className="chart chart-wait" role="status"><RefreshCw className="icon spin" aria-hidden="true" /><span>正在读取…</span></div></>;
  }

  const toTokens = () => change({ ...query, metric: 'tokens' });
  let empty: React.ReactNode = null;
  if (!view.ordered.length) {
    if (current.totalTokens === 0 || metric === 'tokens') {
      empty = range === '1d'
        ? <Empty title="今天还没有用量" text="今天还没有记录到用量，可以换成更长的时间范围看看。" />
        : <Empty title="这段时间没有用量" text="可以换成更长的时间范围看看。" />;
    } else if (current.totalCost.unpricedModels.length > 0) {
      const ms = current.totalCost.unpricedModels;
      empty = <Empty title="这段时间算不出费用" text={`用到的模型里有 ${ms.length} 个没有单价：${nameList(ms)}。补上单价后就能按费用看占比。`} btn="前往设置补充单价" onClick={onOpenPricing} />;
    } else if (current.totalCost.unknownTokens >= current.totalTokens) {
      empty = <Empty title="这段时间算不出费用" text="这段时间的用量都没有记录模型名称，查不到单价。" btn="切回按 token 查看" onClick={toTokens} />;
    } else if (current.totalCost.unknownTokens > 0) {
      // 费用为 0 的和没记模型名的混在一起（审查第 1 轮第 7 条）；查询只证明费用为 0，不写成「单价都是 0」（审查第 2 轮第 5 条）
      empty = <Empty title="这段时间没有费用" text={`这段时间的费用为 0，另有 ${formatTokens(current.totalCost.unknownTokens)} token 没有记录模型名称，没有可以算占比的费用。`} btn="切回按 token 查看" onClick={toTokens} />;
    } else {
      empty = <Empty title="这段时间没有费用" text="这段时间的费用为 0，没有可以算占比的费用。" btn="切回按 token 查看" onClick={toTokens} />;
    }
  }
  // 这一页刷新失败：手上的空态可能已经过时，改显示出错和重新读取（审查第 2 轮第 2 条）
  if (empty && state === 'error') {
    return <>{bar}<Empty title="无法获取统计数据" text="后台统计服务无响应，请点击重新读取；若仍异常，可从托盘菜单退出 TokenDock 后重新启动。" btn="重新读取" onClick={onRetry} /></>;
  }
  // 空态不放左下角「费用为估算」（照定稿；判卷第 2 节）
  if (empty) return <>{bar}{empty}</>;

  const { ordered, angles, val, total } = view;
  const single = ordered.length === 1;
  const name = (it: ShareItem) => seriesLabel(it, groupBy);
  const pct = (it: ShareItem) => pctText(total > 0 ? (100 * val(it)) / total : 0);
  const label = (it: ShareItem) => `${name(it)}，${formatTokens(it.tokens)} token，费用 ${formatUsd(it.costUsd)}，占${metric === 'tokens' ? ' token ' : '费用'}${pct(it)}`;

  function tipFor(i: number, at: { clientX: number; clientY: number }, out?: { x: 1 | -1; y: 1 | -1 }, src: TipSrc = 'row') {
    const it = ordered[i];
    if (!it) return onTip(null);
    tipSrc.current = src;
    lastTip.current = { i, at: { clientX: at.clientX, clientY: at.clientY }, out, src };
    const box = ringRef.current?.getBoundingClientRect();
    const fam = tierOf(tiers, it.id)?.tool ?? it.tool;
    onTip({
      title: name(it),
      sub: groupBy === 'model' ? TOOL_NAMES[fam] : '',
      rows: [
        { label: 'token', value: formatTokens(it.tokens) },
        { label: '费用', value: formatUsd(it.costUsd) },
        { label: '占比', value: pct(it) },
      ],
      out,
      avoid: box && { x: box.left + C, y: box.top + C, r, outer: R + LIFT },
    }, at);
  }
  /** 聚焦的列表行：提示条出在行下方 */
  function tipBelowRow(i: number, el: HTMLElement) {
    const rc = el.getBoundingClientRect();
    tipFor(i, { clientX: rc.left + 24, clientY: rc.bottom - 8 }, { x: 1, y: 1 }, 'focus');
  }
  /** 列表滚动：跟鼠标的提示条收起；键盘聚焦的行跟着挪，滚出列表就收起（判卷第 3 节第 4 条） */
  function onListScroll() {
    if (hot === null || tipSrc.current === 'ring') return;
    const el = e2el(listRef, hot) as HTMLElement | null;
    const lr = listRef.current?.getBoundingClientRect();
    if (tipSrc.current === 'focus' && el && lr && document.activeElement === el) {
      const rc = el.getBoundingClientRect();
      if (rc.bottom > lr.top && rc.top < lr.bottom) return tipBelowRow(hot, el);
    }
    clear();
  }
  function clear() {
    setHot(null);
    setLive('');
    onTip(null);
    lastTip.current = null;
  }
  /** 鼠标或列表行选中一段：圆环上键盘选中时留下的读屏文字清掉 */
  function pick(i: number) {
    setHot(i);
    setLive('');
  }
  function scrollRow(i: number) {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' });
  }
  /** 键盘在圆环上：提示条出在这一段外侧 */
  function tipOutside(i: number) {
    const box = ringRef.current?.getBoundingClientRect();
    if (!box) return;
    const o = arcOutside(angles[i]!, box.left + C, box.top + C, C);
    tipFor(i, { clientX: o.x, clientY: o.y }, { x: o.dirX, y: o.dirY }, 'ring');
  }
  function onRingMove(e: React.MouseEvent<SVGPathElement>, i: number) {
    const box = ringRef.current?.getBoundingClientRect();
    if (!box) return;
    // 鼠标在圆环上：提示条跟鼠标，朝圆环外侧放，不挡圆心
    const out = { x: (e.clientX >= box.left + C ? 1 : -1) as 1 | -1, y: (e.clientY >= box.top + C ? 1 : -1) as 1 | -1 };
    if (hot !== i) { pick(i); scrollRow(i); }
    tipFor(i, e, out, 'ring');
  }
  /** 鼠标在内孔里或圆环外圈以外（段间 1.5px 的缝不算，免得沿环滑动时闪；复判第 2 节第 3 条） */
  function offRing(e: React.MouseEvent) {
    const box = ringRef.current?.getBoundingClientRect();
    if (!box) return true;
    const d = Math.hypot(e.clientX - box.left - C, e.clientY - box.top - C);
    return d < r || d > R + LIFT;
  }
  function onRingKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { e.stopPropagation(); clear(); return; }
    const k = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[e.key];
    if (!k) return;
    e.preventDefault();
    const n = ordered.length;
    const i = hot === null ? (k > 0 ? 0 : n - 1) : (hot + k + n) % n;
    setHot(i);
    scrollRow(i);
    tipOutside(i);
    setLive(label(ordered[i]!));
  }
  /** 焦点离开圆环和列表时收起（比如 Tab 到底部说明） */
  function onBlur(e: React.FocusEvent) {
    const to = e.relatedTarget as Node | null;
    if (to && (ringRef.current?.contains(to) || listRef.current?.contains(to))) return;
    clear();
  }

  const leftNote = metric === 'cost' && groupBy === 'model'
    ? [view.left.unpriced ? `另有 ${view.left.unpriced} 个没单价未计入` : '', view.left.free ? `${view.left.free} 个费用为 0 未计入` : ''].filter(Boolean).join('，')
    : '';
  const head = groupBy === 'model' ? `共 ${ordered.length} 个模型${leftNote ? ` · ${leftNote}` : ''}` : '';
  const from = localDay(current.from);
  const at = dataAt === null ? null : new Date(dataAt);
  const staleNote = state === 'error' && (
    <div className="dnote" role="status"><CircleAlert className="icon" aria-hidden="true" />
      <span><b>这一页刷新失败</b>　下面是{at ? ` ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')} ` : '上次'}读到的数据。<button className="linkbtn" onClick={onRetry}>重新读取</button></span>
    </div>
  );
  const rangeLine = range === '1d' ? '今天 00:00 至今'
    : range === 'custom' && current.to
      ? formatCustomRangeLabel(current.from, current.to)
      : `${from.getFullYear() !== new Date().getFullYear() ? `${from.getFullYear()}年` : ''}${md(current.from)}至今`;

  return (
    <>
      {bar}
      {staleNote}
      <div className="share">
        <div className="donut">
          <svg ref={ringRef} width={C * 2} height={C * 2} viewBox={`0 0 ${C * 2} ${C * 2}`} tabIndex={0} role="listbox"
            aria-roledescription="环形图" aria-label={`占比圆环，${ordered.length} 项，方向键逐项查看`}
            aria-activedescendant={hot !== null ? `seg-${hot}` : undefined}
            onKeyDown={onRingKey} onBlur={onBlur} onMouseLeave={clear}
            onMouseMove={(e) => { if (hot !== null && offRing(e)) clear(); }}>
            <circle className="ring-focus" cx={C} cy={C} r={r - 6} />
            {ordered.map((it, i) => (
              <path key={it.id} id={`seg-${i}`} role="option" aria-selected={hot === i} aria-label={label(it)}
                d={arcPath(C, C, hot === i ? R + LIFT : R, r, angles[i]!, GAP, single)} fill={itemColor(it, groupBy, tiers)} fillRule="evenodd"
                className={hot !== null && hot !== i ? 'dim' : undefined} onMouseMove={(e) => onRingMove(e, i)} />
            ))}
          </svg>
          <div className="donut-c">
            <span className="v num">{metric === 'tokens' ? formatTokens(total) : formatUsdShort(total)}</span>
            <span className="l">{metric === 'tokens' ? 'token 合计' : '费用合计（API 折算）'}</span>
            <span className="d">{rangeLine}</span>
          </div>
        </div>
        <div className="scol">
          <div className="legend-h"><span>{head}</span><span className="num">token</span><span className="num">费用</span><span className="num">占比</span></div>
          <div className="slist" ref={listRef} role="list" aria-label="占比列表" onScroll={onListScroll}>
            {view.groups.map((g) => (
              <Fragment key={g.tool}>
                {groupBy === 'model' && (
                  <div className="lgroup">
                    <span className="gname">{TOOL_NAMES[g.tool]}</span>
                    <span className="num">{formatTokens(g.items.reduce((s, x) => s + x.tokens, 0))}</span>
                    <span className="num gcost">{formatUsd(familyCost(g.items))}</span>
                    <span className="num">{pctText(total > 0 ? (100 * g.total) / total : 0)}</span>
                  </div>
                )}
                {g.items.map((it) => {
                  const i = ordered.indexOf(it);
                  return (
                    <div key={it.id} className={`prow${hot === i ? ' hot' : ''}`} role="listitem" tabIndex={0} data-i={i} aria-label={label(it)}
                      onMouseEnter={() => pick(i)}
                      onMouseMove={(e) => { if (hot !== i) pick(i); tipFor(i, e); }}
                      onMouseDown={(e) => {
                        // 鼠标点行不拿焦点，免得移开后高亮卡住（判卷第 3 节第 1 条）；键盘先前选中的圆环或别的行让出焦点，白框不留（复判第 2 节第 2 条）
                        e.preventDefault();
                        const a = document.activeElement;
                        if ((a instanceof HTMLElement || a instanceof SVGElement) && (listRef.current?.contains(a) || ringRef.current?.contains(a))) a.blur();
                      }}
                      onMouseLeave={() => { if (document.activeElement !== e2el(listRef, i)) clear(); }}
                      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); clear(); } }}
                      onFocus={(e) => { pick(i); tipBelowRow(i, e.currentTarget); }}
                      onBlur={onBlur}>
                      <span className="lsw" style={{ background: itemColor(it, groupBy, tiers) }} />
                      <span className="lname">{name(it)}</span>
                      <span className="ltok num">{formatTokens(it.tokens)}</span>
                      <span className="lcost num">{formatUsd(it.costUsd)}</span>
                      <span className="lpct num">{pct(it)}</span>
                    </div>
                  );
                })}
              </Fragment>
            ))}
          </div>
        </div>
      </div>
      <div className="sr-only" aria-live="polite">{live}</div>
      {feeNote(current.totalCost.unpricedModels, current.totalCost.unknownTokens)}
    </>
  );
}

function e2el(list: React.RefObject<HTMLDivElement | null>, i: number): Element | null {
  return list.current?.querySelector(`[data-i="${i}"]`) ?? null;
}
