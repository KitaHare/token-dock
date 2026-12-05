// 仪表盘窗口（R-005、R-008、R-019；设计稿 design/draft-8）：磨砂玻璃、固定叠色，能拖边框改大小，没有最大化。
// 数据从主进程向数据核心要；开着时每分钟自动重查，价格变了也重查。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleAlert, Info, Minus, RefreshCw, X } from 'lucide-react';
import type { OverviewData, ResizeEdge, TrendsData, TrendsQuery } from '@shared/contracts';
import { formatTokens } from '@shared/format';
import { api } from '../state';
import { Overview } from './Overview';
import { Trends } from './Trends';
import type { ShowTip, Tip } from './shared';
import './dashboard.css';

type Tab = 'overview' | 'trends';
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

export function Dashboard() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const [query, setQuery] = useState<TrendsQuery>({ groupBy: 'tool', chart: 'bars', range: '30d', include: null });
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [trends, setTrends] = useState<TrendsData | null>(null);
  const [load, setLoad] = useState<Load>('loading');
  const [showSpinner, setShowSpinner] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState<'idle' | 'busy' | 'done'>('idle');
  const [tip, setTip] = useState<Tip | null>(null);
  const [live, setLive] = useState('');
  const [now, setNow] = useState(Date.now());
  // 费用说明那一行放在滚动区外面（窗口矮、内容要滚时也看得见），概览和趋势把内容送进来
  const [footEl, setFootEl] = useState<HTMLDivElement | null>(null);

  // 查询带序号，只认最后发出的那次（审查第 1 轮第 8 条：刷新途中切了筛选，旧结果不能回来盖掉新图）；
  // 不传筛选时用当前的筛选（刷新、定时重查、价格变了）
  const seq = useRef(0);
  const queryRef = useRef(query);
  queryRef.current = query;
  const fetchAll = useCallback(async (q?: TrendsQuery) => {
    const mine = ++seq.current;
    // 超过 200 毫秒还没回来才显示「正在读取」，免得一闪
    const t = setTimeout(() => { if (mine === seq.current) setShowSpinner(true); }, 200);
    try {
      const [o, tr] = await Promise.all([api.getOverview(), api.getTrends(q ?? queryRef.current)]);
      if (mine !== seq.current) return true;
      setOverview(o);
      setTrends(tr);
      setLoad('ready');
      setUpdatedAt(Date.now());
      return true;
    } catch {
      if (mine === seq.current) setLoad('error');
      return false;
    } finally {
      clearTimeout(t);
      if (mine === seq.current) setShowSpinner(false);
    }
  }, []);

  useEffect(() => { void fetchAll(query); }, [fetchAll, query]);
  // 开着时每分钟重查；价格表或手填单价变了也重查
  useEffect(() => {
    const every = setInterval(() => void fetchAll(), 60_000);
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    const off = api.onPricingChanged(() => void fetchAll());
    return () => { clearInterval(every); clearInterval(tick); off(); };
  }, [fetchAll]);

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
    setTip({ ...t, x: e.clientX - root.left, y: e.clientY - root.top });
  };
  // 气泡放不下时翻到鼠标另一边
  const tipRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = tipRef.current, root = rootRef.current;
    if (!el || !root || !tip) return;
    const rr = root.getBoundingClientRect(), tr = el.getBoundingClientRect();
    let x = tip.x + 14, y = tip.y + 14;
    if (x + tr.width > rr.width - 8) x = tip.x - tr.width - 14;
    if (y + tr.height > rr.height - 8) y = tip.y - tr.height - 14;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  }, [tip]);

  // Esc 关掉气泡；左右方向键切页签
  function onTabKey(e: React.KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next: Tab = tab === 'overview' ? 'trends' : 'overview';
    setTab(next);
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

  const empty = load === 'ready' && overview !== null && overview.totalTokens === 0;
  const bare = load !== 'ready' || empty;
  const gemini = overview?.gemini ?? { included: true, reason: null };
  const feeNote = (unpriced: string[], unknownTokens: number, extra = '') => footEl && createPortal(
    // 费用说明平时收成一个小提示，鼠标移上去（或键盘聚焦）才展开全文和「去设置填写单价」
    <>
      {extra && <span>{extra}</span>}
      <span className="feehint" tabIndex={0} aria-describedby="fee-pop">
        <Info className="icon" aria-hidden="true" />
        <span>费用为估算{unpriced.length > 0 ? ` · ${unpriced.length} 个模型缺单价` : ''}</span>
        <span className="feepop" id="fee-pop" role="tooltip">
          按 LiteLLM 公开的 API 单价折算（美元），不代表订阅的实际支出。
          {unknownTokens > 0 && <>另有 {formatTokens(unknownTokens)} token 的记录没写模型名，无法计费，已计入用量。</>}
          {unpriced.length > 0 && <>未计入 {unpriced.length} 个缺少单价的模型（{unpriced.join('、')}）。<button className="linkbtn" onClick={() => api.openSettings('pricing')}>去设置填写单价</button></>}
        </span>
      </span>
    </>,
    footEl,
  );
  const updatedText = updatedAt === null ? '' : now - updatedAt < 60_000 ? '刚刚更新' : `${Math.floor((now - updatedAt) / 60_000)} 分钟前更新`;

  let body: React.ReactNode;
  if (load === 'loading') {
    body = showSpinner ? <div className="dempty" role="status"><RefreshCw className="icon spin" aria-hidden="true" /><span>正在读取统计数据…</span></div> : null;
  } else if (load === 'error') {
    body = (
      <div className="dempty" role="alert">
        <CircleAlert className="icon" aria-hidden="true" />
        <b>暂时读不到统计数据</b>
        <span>后台统计服务没有响应。请点下方按钮重试；如果仍然不行，可从托盘图标的右键菜单退出 TokenDock 后重新打开。</span>
        <button className="btn" onClick={() => { setLoad('loading'); void fetchAll(query); }}>重新读取</button>
      </div>
    );
  } else if (empty) {
    body = <div className="dempty"><b>还没有用量记录</b><span>使用 Claude Code、Codex 或 Antigravity 后，这里会显示统计。小条上的额度不受影响。</span></div>;
  } else {
    const banner = !gemini.included && (
      <div className="dnote"><CircleAlert className="icon" aria-hidden="true" /><span><b>Gemini 的 token 暂未计入</b>　{gemini.reason ?? 'Antigravity 的记录格式尚未核实，计入后可能不准确。'}Gemini 的额度照常显示在小条上。</span></div>
    );
    body = (
      <>
        {banner}
        {tab === 'overview' && overview && <Overview data={overview} onTip={onTip} feeNote={feeNote} />}
        {tab === 'trends' && trends && <Trends data={trends} query={query} onQuery={setQuery} onTip={onTip} feeNote={feeNote} />}
      </>
    );
  }

  return (
    <div className="dash glass" ref={rootRef} aria-label="用量仪表盘">
      <header className="dhead">
        <h2>用量仪表盘</h2>
        <span className="dupd">{bare ? '' : updatedText}</span>
        <button className={`icon-btn${refreshing === 'busy' ? ' spinning' : ''}`} data-act="refresh" aria-label="刷新" title="刷新" disabled={refreshing !== 'idle'} onClick={() => void refresh()}>
          {refreshing === 'done' ? <Check className="icon" aria-hidden="true" /> : <RefreshCw className="icon" aria-hidden="true" />}
        </button>
        <button className="icon-btn" aria-label="最小化" title="最小化" onClick={() => api.dashboardAction('minimize')}><Minus className="icon" aria-hidden="true" /></button>
        <button className="icon-btn" aria-label="关闭仪表盘" title="关闭" onClick={() => api.dashboardAction('close')}><X className="icon" aria-hidden="true" /></button>
      </header>
      {!bare && (
        <div className="dtabs" role="tablist" aria-label="仪表盘页面" onKeyDown={onTabKey}>
          {(['overview', 'trends'] as const).map((t) => (
            <button key={t} role="tab" id={`dtab-${t}`} data-tab={t} aria-selected={tab === t} aria-controls="dpanel" tabIndex={tab === t ? 0 : -1} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t === 'overview' ? '概览' : '趋势'}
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
          {tip.rows.map((r) => (
            <div className="tr" key={r.label}>{r.color && <i className="sw" style={{ background: r.color }} />}<span>{r.label}</span><b>{r.value}</b></div>
          ))}
        </div>
      )}
      <div className="sr-only" aria-live="polite">{live}</div>
      <Grips />
    </div>
  );
}
