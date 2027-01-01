// 仪表盘窗口（R-005、R-008、R-019；设计稿 design/draft-8）：磨砂玻璃、固定叠色，能拖边框改大小，没有最大化。
// 数据从主进程向数据核心要；开着时每分钟自动重查，价格变了也重查。
// 第 21 轮：三个页签（概览 / 趋势 / 百分比），三路分开取数，改筛选只重查自己那一路（PLAN.md 2.2）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleAlert, Minus, RefreshCw, RotateCcw, X } from 'lucide-react';
import {
  DEFAULT_DASHBOARD_PREFS,
  type DashboardPrefs, type DashboardTab, type ModelTier, type OverviewData, type OverviewGroupBy, type OverviewHeatMetric,
  type ResizeEdge, type ShareData, type TrendsData, type TrendsQuery,
} from '@shared/contracts';
import { clampRangeToToday } from '@shared/date-range';
import { formatTokens } from '@shared/format';
import { api } from '../state';
import { Overview } from './Overview';
import { Trends } from './Trends';
import { tierOf } from './grouping';
import { FeeHint } from './FeeHint';
import { Share, type ShareQuery } from './Share';
import type { ShowTip, Tip } from './shared';
import './dashboard.css';

type Tab = DashboardTab;
const TABS: Array<[Tab, string]> = [['overview', '概览'], ['trends', '趋势'], ['share', '百分比']];

function isDefaultPrefs(p: DashboardPrefs): boolean {
  const d = DEFAULT_DASHBOARD_PREFS;
  return p.tab === d.tab
    && p.overviewHeat === d.overviewHeat
    && p.overviewGroupBy === d.overviewGroupBy
    && p.trends.groupBy === d.trends.groupBy
    && p.trends.chart === d.trends.chart
    && p.trends.range === d.trends.range
    && p.share.groupBy === d.share.groupBy
    && p.share.metric === d.share.metric
    && p.share.range === d.share.range
    // 记住的自定义起止也算：还原会清掉它们，按钮状态要和还原的效果一致
    && p.trends.from === undefined && p.trends.to === undefined
    && p.share.from === undefined && p.share.to === undefined;
}
const NO_TIERS: Record<string, ModelTier> = {};
type Load = 'loading' | 'ready' | 'error';
const EDGES: ResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

/** 四边四角各约 6 像素的拖动区（透明窗口没有原生边框，用户 1B）。按下后抓住指针，移出窗口也能继续拖。 */
function Grips() {
  return (
    <>
      {EDGES.map((edge) => (
        <div
          key={edge}
          className={`grip grip-${edge}`}
          aria-hidden="true"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            api.dashboardResize(edge, 'start', e.screenX, e.screenY);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) api.dashboardResize(edge, 'move', e.screenX, e.screenY);
          }}
          onPointerUp={(e) => {
            e.currentTarget.releasePointerCapture(e.pointerId);
            api.dashboardResize(edge, 'end', e.screenX, e.screenY);
          }}
        />
      ))}
    </>
  );
}

/** 本机今天的日期 YYYY-MM-DD（和 getShare 的 from 同一写法）。 */
function localDay(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 打开仪表盘时按当天收紧记住的自定义区间（应用常驻期间换了时区、跨了天，结束日期不晚于今天）。 */
function freshRange<T extends { from?: string; to?: string }>(q: T): T {
  return q.from && q.to ? { ...q, ...clampRangeToToday({ from: q.from, to: q.to }, localDay()) } : { ...q };
}

export function Dashboard({ initialPrefs = DEFAULT_DASHBOARD_PREFS }: { initialPrefs?: DashboardPrefs }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<Tab>(initialPrefs.tab);
  const [overviewHeat, setOverviewHeat] = useState<OverviewHeatMetric>(initialPrefs.overviewHeat);
  const [overviewGroupBy, setOverviewGroupBy] = useState<OverviewGroupBy>(initialPrefs.overviewGroupBy);
  const [query, setQuery] = useState<TrendsQuery>(() => freshRange(initialPrefs.trends));
  // 还原默认时换 key 重建趋势页，连同图例筛选等页内状态一起清掉
  const [trendsKey, setTrendsKey] = useState(0);
  const [shareQuery, setShareQuery] = useState<ShareQuery>(() => freshRange(initialPrefs.share));
  /** 趋势页图例筛选手动改过（不写盘，只影响「还原默认」能不能点） */
  const [trendsFiltered, setTrendsFiltered] = useState(false);
  const [shareOpened, setShareOpened] = useState(initialPrefs.tab === 'share');
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [trends, setTrends] = useState<TrendsData | null>(null);
  const [trendsFailed, setTrendsFailed] = useState(false);
  const [share, setShare] = useState<ShareData | null>(null);
  const [shareState, setShareState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [shareAt, setShareAt] = useState<number | null>(null);
  /** 概览这次刷新没读到（手上留着上次的）：概览页标出来（审查第 2 轮第 1 条） */
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [load, setLoad] = useState<Load>('loading');
  const [showSpinner, setShowSpinner] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState<'idle' | 'busy' | 'done'>('idle');
  const [tip, setTip] = useState<Tip | null>(null);
  const [live, setLive] = useState('');
  const [now, setNow] = useState(Date.now());
  // 费用说明那一行放在滚动区外面（窗口矮、内容要滚时也看得见），各页把内容送进来
  const [footEl, setFootEl] = useState<HTMLDivElement | null>(null);

  // 三路各自只接收最后发出的那次结果；某一路失败不覆盖其他路、也不清掉自己已有的数据
  const seq = useRef({ overview: 0, trends: 0, share: 0 });
  const prefs: DashboardPrefs = { tab, overviewHeat, overviewGroupBy, trends: query, share: shareQuery };
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const persistPrefs = useCallback((next: DashboardPrefs) => {
    prefsRef.current = next;
    void api.updateSettings({ dashboardPrefs: next });
  }, []);
  const queryRef = useRef(query);
  queryRef.current = query;
  const shareFrom = shareQuery.range === 'custom' ? shareQuery.from : undefined;
  const shareTo = shareQuery.range === 'custom' ? shareQuery.to : undefined;
  const shareRef = useRef<{ opened: boolean; range: ShareQuery['range']; from?: string; to?: string }>({
    opened: shareOpened, range: shareQuery.range, from: shareFrom, to: shareTo,
  });
  shareRef.current = { opened: shareOpened, range: shareQuery.range, from: shareFrom, to: shareTo };
  const hasOverview = useRef(false);
  const fetchOverview = useCallback(async () => {
    const mine = ++seq.current.overview;
    try {
      const o = await api.getOverview();
      if (mine !== seq.current.overview) return true;
      hasOverview.current = true;
      setOverview(o);
      setOverviewFailed(false);
      setLoad('ready');
      setUpdatedAt(Date.now());
      return true;
    } catch {
      if (mine === seq.current.overview) {
        if (!hasOverview.current) setLoad('error');
        else setOverviewFailed(true);
      }
      return false;
    }
  }, []);
  const fetchTrends = useCallback(async (q: TrendsQuery) => {
    const mine = ++seq.current.trends;
    setTrendsFailed(false); // 上次（含静默刷新）失败过，这次请求返回前显示读取中，不闪出错（验收判卷第 3 节第 6 条）
    const req: TrendsQuery = q.range === 'custom' && q.from && q.to
      ? { groupBy: q.groupBy, chart: q.chart, range: 'custom', from: q.from, to: q.to }
      : { groupBy: q.groupBy, chart: q.chart, range: q.range };
    try {
      const tr = await api.getTrends(req);
      if (mine === seq.current.trends) { setTrends(tr); setTrendsFailed(false); }
      return true;
    } catch {
      if (mine === seq.current.trends) setTrendsFailed(true);
      return false;
    }
  }, []);
  const fetchShare = useCallback(async (range: ShareQuery['range'], from?: string, to?: string) => {
    const mine = ++seq.current.share;
    setShareState('loading');
    try {
      const sh = range === 'custom' && from && to
        ? await api.getShare('custom', { from, to })
        : await api.getShare(range);
      if (mine === seq.current.share) { setShare(sh); setShareAt(Date.now()); setShareState('ready'); }
      return true;
    } catch {
      if (mine === seq.current.share) {
        setShareState('error');
        // 跨过午夜后刷新失败：手上的「1 天」是昨天的，不能再写成「今天 00:00 至今」，丢掉改显示出错（审查第 1 轮第 1 条）
        setShare((old) => (old && old.range === '1d' && old.from !== localDay() ? null : old));
      }
      return false;
    }
  }, []);
  /** 手动刷新、每分钟、价格变了：三路都刷新（百分比页打开过才刷） */
  const fetchAll = useCallback(async () => {
    const results = await Promise.all([
      fetchOverview(),
      fetchTrends(queryRef.current),
      shareRef.current.opened ? fetchShare(shareRef.current.range, shareRef.current.from, shareRef.current.to) : Promise.resolve(true),
    ]);
    return results.every(Boolean);
  }, [fetchOverview, fetchTrends, fetchShare]);

  useEffect(() => {
    // 超过 200 毫秒还没回来才显示「正在读取」，免得一闪
    const t = setTimeout(() => setShowSpinner(true), 200);
    void fetchOverview().finally(() => { clearTimeout(t); setShowSpinner(false); });
    return () => clearTimeout(t);
  }, [fetchOverview]);
  useEffect(() => { void fetchTrends(query); }, [fetchTrends, query]);
  useEffect(() => { if (shareOpened) void fetchShare(shareQuery.range, shareFrom, shareTo); }, [fetchShare, shareOpened, shareQuery.range, shareFrom, shareTo]);
  // 开着时每分钟重查；价格表或手填单价变了也重查。最小化时没人看，先欠着，还原时补查一次
  useEffect(() => {
    let owed = false;
    const update = () => {
      owed = document.hidden;
      if (!owed) void fetchAll();
    };
    const onVisible = () => {
      if (document.hidden) return;
      setNow(Date.now());
      if (owed) update();
    };
    const every = setInterval(update, 60_000);
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    const off = api.onPricingChanged(update);
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(every); clearInterval(tick); off(); document.removeEventListener('visibilitychange', onVisible); };
  }, [fetchAll]);

  // 趋势、百分比里出现级别表没有的新模型：补发一次概览拿新的级别表；同一组缺的最多补一次，还缺就先用本家最浅色
  const tiers = overview?.modelTiers ?? NO_TIERS;
  // 补查过的模型记下来，同一个模型只补一次；这段时间 0 用量的不算缺（级别表本来就只收有用量的；审查第 1 轮第 4 条）
  const askedMissing = useRef(new Set<string>());
  useEffect(() => {
    if (!overview) return;
    const missing: string[] = [];
    const check = (id: string, tokens: number) => { if (tokens > 0 && !tierOf(tiers, id) && !askedMissing.current.has(id)) missing.push(id); };
    if (trends?.query.groupBy === 'model') for (const s of trends.series) check(s.id, s.tokens);
    if (share) for (const m of share.byModel) check(m.id, m.tokens);
    if (!missing.length) return;
    for (const id of missing) askedMissing.current.add(id);
    void fetchOverview();
  }, [overview, trends, share, tiers, fetchOverview]);

  async function refresh() {
    if (refreshing !== 'idle') return;
    setRefreshing('busy');
    await api.refreshNow();
    const ok = await fetchAll();
    setRefreshing('done');
    setLive(ok ? '仪表盘数据已刷新' : '仪表盘数据读取失败');
    rootRef.current?.querySelector<HTMLElement>('[data-act="refresh"]')?.focus();
    setTimeout(() => setRefreshing('idle'), 1000);
  }

  const onTip: ShowTip = (t, e) => {
    if (!t || !e) return setTip(null);
    const root = rootRef.current?.getBoundingClientRect();
    if (!root) return;
    const avoid = t.avoid && { ...t.avoid, x: t.avoid.x - root.left, y: t.avoid.y - root.top };
    setTip({ ...t, avoid, x: e.clientX - root.left, y: e.clientY - root.top });
  };
  // 气泡放不下时翻到鼠标另一边
  const tipRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = tipRef.current, root = rootRef.current;
    if (!el || !root || !tip) return;
    const rr = root.getBoundingClientRect(), tr = el.getBoundingClientRect();
    let x = tip.x + 14, y = tip.y + 14;
    // 百分比页指定了朝哪边放（朝圆环外侧）
    if (tip.out) {
      x = tip.out.x > 0 ? tip.x + 10 : tip.x - tr.width - 10;
      y = tip.out.y > 0 ? tip.y + 10 : tip.y - tr.height - 10;
    }
    if (x + tr.width > rr.width - 8) x = tip.x - tr.width - 14;
    if (y + tr.height > rr.height - 8) y = tip.y - tr.height - 14;
    x = Math.max(8, x);
    y = Math.max(8, y);
    // 左半圈靠窗口边，朝外放不下被夹回来时会压住圆环内孔：改放到圆环正下方（放不下就正上方）
    const a = tip.avoid;
    if (a) {
      const nx = Math.min(Math.max(a.x, x), x + tr.width), ny = Math.min(Math.max(a.y, y), y + tr.height);
      if (Math.hypot(nx - a.x, ny - a.y) < a.r) {
        const below = a.y + a.outer + 6;
        y = below + tr.height <= rr.height - 8 ? below : Math.max(8, a.y - a.outer - tr.height - 6);
        x = Math.min(Math.max(8, a.x - tr.width / 2), rr.width - tr.width - 8);
      }
    }
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  }, [tip]);

  // 切页签、切换筛选条件时记住到设置里，下次打开仪表盘保持上次视图；支持一键还原默认
  function openTab(next: Tab) {
    setTab(next);
    setTip(null);
    if (next === 'share') setShareOpened(true);
    persistPrefs({ ...prefsRef.current, tab: next });
  }
  function changeOverviewHeat(next: OverviewHeatMetric) {
    setOverviewHeat(next);
    persistPrefs({ ...prefsRef.current, overviewHeat: next });
  }
  function changeOverviewGroupBy(next: OverviewGroupBy) {
    setOverviewGroupBy(next);
    persistPrefs({ ...prefsRef.current, overviewGroupBy: next });
  }
  function changeTrendsQuery(next: TrendsQuery) {
    setQuery(next);
    persistPrefs({ ...prefsRef.current, trends: next });
  }
  function changeShareQuery(next: ShareQuery) {
    setShareQuery(next);
    persistPrefs({ ...prefsRef.current, share: next });
  }
  function resetPrefs() {
    const d: DashboardPrefs = {
      tab: DEFAULT_DASHBOARD_PREFS.tab,
      overviewHeat: DEFAULT_DASHBOARD_PREFS.overviewHeat,
      overviewGroupBy: DEFAULT_DASHBOARD_PREFS.overviewGroupBy,
      trends: { ...DEFAULT_DASHBOARD_PREFS.trends },
      share: { ...DEFAULT_DASHBOARD_PREFS.share },
    };
    setTab(d.tab);
    setOverviewHeat(d.overviewHeat);
    setOverviewGroupBy(d.overviewGroupBy);
    setQuery(d.trends);
    setTrendsKey((k) => k + 1);
    setShareQuery(d.share);
    setTip(null);
    persistPrefs(d);
    setLive('已还原仪表盘默认视图');
  }
  // 左右方向键在三个页签间循环
  function onTabKey(e: React.KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const i = TABS.findIndex(([t]) => t === tab);
    const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length]![0];
    openTab(next);
    requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus());
  }

  // 概览全部放下要多高（标题、页签、内容的完整高度、费用说明），报给主进程当窗口的最小高度：
  // 最小尺寸是为了让概览一屏放全，而热力图的格子随宽度变大，窗口越宽要得越高（用户 2026-12-05）
  const lastMin = useRef(0);
  const reportMinHeight = useCallback(() => {
    const root = rootRef.current;
    const body = root?.querySelector<HTMLElement>('.dbody.fit');
    const foot = root?.querySelector<HTMLElement>('.dfoot');
    if (!root || !body || !foot || !foot.childElementCount) return;
    const need = Math.ceil(foot.getBoundingClientRect().bottom - root.getBoundingClientRect().top + body.scrollHeight - body.clientHeight);
    if (need === lastMin.current) return;
    lastMin.current = need;
    api.dashboardMinHeight(need);
  }, []);
  // 每次渲染后（数据变了、换了页签）量一次；窗口大小变了（格子跟着变）也量
  useEffect(() => { reportMinHeight(); });
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const observer = new ResizeObserver(reportMinHeight);
    observer.observe(root);
    return () => observer.disconnect();
  }, [reportMinHeight]);

  // 概览上次读到的是空库、之后刷新失败，而趋势或百分比已经读到用量：不算全局空态（审查第 2 轮第 1 条）
  const othersUsed = (trends?.series.some((s) => s.tokens > 0) ?? false) || (share?.totalTokens ?? 0) > 0;
  const empty = load === 'ready' && overview !== null && overview.totalTokens === 0 && !overviewFailed && !othersUsed;
  // 概览第一次就没取到、但趋势或百分比取到了：照常显示页签，出错只放在概览页里（三路独立；审查第 1 轮第 3 条）
  const partial = load === 'error' && (trends !== null || share !== null);
  const bare = (load !== 'ready' && !partial) || empty;
  const gemini = overview?.gemini ?? { included: true, reason: null };
  const feeNote = (unpriced: string[], unknownTokens: number, extra = '') => footEl && createPortal(
    <>
      {extra && <span>{extra}</span>}
      <FeeHint text={`费用为估算${unpriced.length > 0 ? ` · ${unpriced.length} 个模型缺单价` : ''}`}>
        按公开 API 单价折算，不代表订阅实际支出。
        {unknownTokens > 0 && <>含 {formatTokens(unknownTokens)} token 未记录模型名称，已计入用量但未计入费用。</>}
        {unpriced.length > 0 && <>未计入 {unpriced.length} 个无单价模型（{unpriced.join('、')}）。<button className="linkbtn" onClick={() => api.openSettings('pricing')}>前往设置补充单价</button></>}
      </FeeHint>
    </>,
    footEl,
  );
  const updatedText = updatedAt === null ? '' : now - updatedAt < 60_000 ? '刚刚更新' : `${Math.floor((now - updatedAt) / 60_000)} 分钟前更新`;

  let body: React.ReactNode;
  if (load === 'loading') {
    body = showSpinner ? <div className="dempty" role="status"><RefreshCw className="icon spin" aria-hidden="true" /><span>正在读取统计数据…</span></div> : null;
  } else if (load === 'error' && !partial) {
    body = (
      <div className="dempty" role="alert">
        <CircleAlert className="icon" aria-hidden="true" />
        <b>无法获取统计数据</b>
        <span>后台统计服务无响应，请点击重新读取；若仍异常，可从托盘菜单退出 TokenDock 后重新启动。</span>
        <button className="btn" onClick={() => { setLoad('loading'); void fetchAll(); }}>重新读取</button>
      </div>
    );
  } else if (empty) {
    body = <div className="dempty"><b>暂无用量记录</b><span>使用 Claude Code、Codex、Antigravity、Zed、DSH 或 Grok Build 后将在此展示统计数据。</span></div>;
  } else {
    const banner = !gemini.included && (
      <div className="dnote"><CircleAlert className="icon" aria-hidden="true" /><span><b>暂未计入 Gemini 的 token</b>　{gemini.reason ?? 'Antigravity 记录格式尚未核实，暂不计入统计。'}Gemini 额度仍正常显示于悬浮栏。</span></div>
    );
    body = (
      <>
        {banner}
        {tab === 'overview' && overview && overviewFailed && (
          <div className="dnote" role="status"><CircleAlert className="icon" aria-hidden="true" />
            <span><b>概览刷新失败</b>　下面是上次读到的数据。<button className="linkbtn" onClick={() => void fetchOverview()}>重新读取</button></span>
          </div>
        )}
        {tab === 'overview' && overview && <Overview data={overview} heat={overviewHeat} onHeat={changeOverviewHeat} groupBy={overviewGroupBy} onGroupBy={changeOverviewGroupBy} onTip={onTip} feeNote={feeNote} />}
        {tab === 'overview' && !overview && (
          <div className="dempty" role="alert">
            <CircleAlert className="icon" aria-hidden="true" />
            <b>无法获取统计数据</b>
            <span>后台统计服务无响应，请点击重新读取；若仍异常，可从托盘菜单退出 TokenDock 后重新启动。</span>
            <button className="btn" onClick={() => void fetchOverview()}>重新读取</button>
          </div>
        )}
        {trends && <Trends key={trendsKey} onFiltered={setTrendsFiltered} active={tab === 'trends'} data={trends} tiers={tiers} query={query} onQuery={changeTrendsQuery} onTip={onTip} feeNote={feeNote}
          failed={trendsFailed} onRetry={() => void fetchTrends(query)} />}
        {tab === 'trends' && !trends && (trendsFailed
          ? <div className="dempty" role="alert"><b>无法获取统计数据</b><span>后台统计服务无响应，请点击重新读取；若仍异常，可从托盘菜单退出 TokenDock 后重新启动。</span><button className="btn" onClick={() => void fetchTrends(query)}>重新读取</button></div>
          : <div className="chart chart-wait" role="status"><RefreshCw className="icon spin" aria-hidden="true" /><span>正在读取…</span></div>)}
        {tab === 'share' && <Share data={share} dataAt={shareAt} state={shareState} query={shareQuery} onQuery={changeShareQuery} tiers={tiers} onTip={onTip} feeNote={feeNote}
          onRetry={() => void fetchShare(shareQuery.range, shareFrom, shareTo)} onOpenPricing={() => api.openSettings('pricing')} />}
      </>
    );
  }

  const atDefault = isDefaultPrefs(prefs) && !trendsFiltered;

  return (
    <div className="dash glass" ref={rootRef} aria-label="用量仪表盘">
      <header className="dhead">
        <h2>用量仪表盘</h2>
        <span className="dupd">{bare ? '' : updatedText}</span>
        {!bare && (
          <button
            className="dreset-btn"
            data-act="reset-prefs"
            aria-label="还原默认视图"
            title="还原默认视图（概览、30 天、按厂商）"
            disabled={atDefault}
            onClick={resetPrefs}
          >
            <RotateCcw className="icon" aria-hidden="true" />
            <span>还原默认</span>
          </button>
        )}
        <button className={`icon-btn${refreshing === 'busy' ? ' spinning' : ''}`} data-act="refresh" aria-label="刷新" title="刷新" disabled={refreshing !== 'idle'} onClick={() => void refresh()}>
          {refreshing === 'done' ? <Check className="icon" aria-hidden="true" /> : <RefreshCw className="icon" aria-hidden="true" />}
        </button>
        <button className="icon-btn" aria-label="最小化" title="最小化" onClick={() => api.dashboardAction('minimize')}><Minus className="icon" aria-hidden="true" /></button>
        <button className="icon-btn" aria-label="关闭仪表盘" title="关闭" onClick={() => api.dashboardAction('close')}><X className="icon" aria-hidden="true" /></button>
      </header>
      {!bare && (
        <div className="dtabs" role="tablist" aria-label="仪表盘页面" onKeyDown={onTabKey}>
          {TABS.map(([t, text]) => (
            <button key={t} role="tab" id={`dtab-${t}`} data-tab={t} aria-selected={tab === t} aria-controls="dpanel" tabIndex={tab === t ? 0 : -1} className={tab === t ? 'on' : ''} onClick={() => openTab(t)}>
              {text}
            </button>
          ))}
        </div>
      )}
      <div className={`dbody${!bare && tab === 'overview' ? ' fit' : ''}`} id="dpanel" role={bare ? undefined : 'tabpanel'} aria-labelledby={bare ? undefined : `dtab-${tab}`}>{body}</div>
      {!bare && <div className="dfoot" ref={setFootEl} />}
      {tip && (
        <div className="dtip" ref={tipRef} role="tooltip">
          <div className="t1">{tip.title}</div>
          {tip.sub && <div className="t2">{tip.sub}</div>}
          {tip.rows.map((r, i) => (
            <div className="tr" key={`${i}-${r.label}`}>{r.color && <i className="sw" style={{ background: r.color }} />}<span>{r.label}</span><b>{r.value}</b></div>
          ))}
        </div>
      )}
      <div className="sr-only" aria-live="polite">{live}</div>
      <Grips />
    </div>
  );
}
