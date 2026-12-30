// 小条（R-001、R-002、R-009）：今日 token 和费用（R-010）、各家双圈、会话数、每秒 token、仪表盘（R-005）、刷新和设置。
// 第 24 轮（R-044、R-045）：有没跳过的新版本时齿轮加小圆点、提示改成「打开设置（发现新版本 x.y.z）」；
// 齿轮的位置报给主进程（提醒卡片对着它摆）；新版本出现时读屏念一次。
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChartColumn, Check, RefreshCw, Settings as SettingsIcon } from 'lucide-react';
import type { AnchorRect, DockSnapshot, HoverId, ProviderCard, Settings } from '@shared/contracts';
import { formatPercent, formatTokens, formatUsd } from '@shared/format';
import { dockLayoutKey } from '@shared/layout';
import { Logo, Rings } from './components';
import { api, useNow } from './state';
import { NAMES, deepseekDockLabel, noFiveHour, srText, unpricedNote } from './text';

function anchorOf(el: HTMLElement): AnchorRect {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function ProviderButton({ card, active, now, interval }: { card: ProviderCard; active: boolean; now: number; interval: Settings['deepseekIntervalMinutes'] }) {
  const id = card.id;
  const dot = card.notice ? <span className="stale-dot" title={card.notice.badge} /> : null;
  const stale = card.status === 'stale' || card.status === 'error';
  let vals;
  if (id === 'deepseek') {
    const label = deepseekDockLabel(card);
    vals = card.balance && card.status !== 'loading'
      ? <span className={`vals num${stale ? ' stale' : ''}`}><span className={card.balance.isLow ? 'low' : ''}>{label}</span></span>
      : <span className="vals muted">{label}</span>;
  } else if (card.status === 'loading' || card.status === 'never') {
    vals = <span className="vals muted num">—<span className="sep">/</span>—</span>;
  } else if (noFiveHour(card)) {
    // 套餐没有 5 小时限制：只写周额度（第 17 轮）
    vals = <span className={`vals num${stale ? ' stale' : ''}`}><span className={card.week?.isLow ? 'low' : ''}>{formatPercent(card.week?.remainingPercent)}</span></span>;
  } else {
    vals = (
      <span className={`vals num${stale ? ' stale' : ''}`}>
        <span className={card.fiveHour?.isLow ? 'low' : ''}>{formatPercent(card.fiveHour?.remainingPercent)}</span>
        <span className="sep">/</span>
        <span className={card.week?.isLow ? 'low' : ''}>{formatPercent(card.week?.remainingPercent)}</span>
      </span>
    );
  }
  const descId = `desc-${id}`;
  return (
    <button
      className={`provider${active ? ' active' : ''}`}
      data-p={id}
      aria-label={NAMES[id]}
      aria-describedby={descId}
      onMouseEnter={(e) => api.hoverEnter(id, anchorOf(e.currentTarget))}
      onMouseLeave={() => api.hoverLeave()}
      onFocus={(e) => api.hoverEnter(id, anchorOf(e.currentTarget))}
      onBlur={() => api.hoverLeave()}
      onClick={(e) => {
        e.stopPropagation();
        api.togglePin(id, anchorOf(e.currentTarget));
      }}
    >
      {id === 'deepseek' ? (
        <div className="ring-box plain"><Logo id={id} />{dot}</div>
      ) : (
        <div className="ring-box"><Rings card={card} /><Logo id={id} />{dot}</div>
      )}
      {vals}
      <span className="sr-only" id={descId}>{srText(card, now, interval)}</span>
    </button>
  );
}

/** 量小条换成另一种朝向后的尺寸。类名在同一段同步代码里换过去又换回来，屏幕上不会画出中间状态。 */
function measureTurned(el: HTMLElement, orientation: Settings['orientation']): { width: number; height: number; key: string } {
  const other = orientation === 'right' ? 'top' : 'right';
  const { classList } = document.body;
  classList.replace(`orient-${orientation}`, `orient-${other}`);
  const { width, height } = el.getBoundingClientRect();
  classList.replace(`orient-${other}`, `orient-${orientation}`);
  return { width, height, key: `${other}/float` };
}

type RefreshState = 'idle' | 'busy' | 'done';

/** 新版本出现时悬浮栏读屏念的话（decisions-1.md 第 6.2 条） */
export const updateAnnounce = (version: string, platform: string | undefined): string =>
  `TokenDock 发现新版本 ${version}，可在设置或${platform === 'darwin' ? '菜单栏菜单' : '托盘菜单'}中更新`;

export function Dock({ snapshot, settings, hoverId, updateAvailable }: {
  snapshot: DockSnapshot | null; settings: Settings; hoverId: HoverId | null; updateAvailable: string | null;
}) {
  const now = useNow();
  const innerRef = useRef<HTMLElement | null>(null);
  const finishDrag = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const suppressClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragging, setDragging] = useState(false);
  const [entering, setEntering] = useState(false);
  const [refresh, setRefresh] = useState<RefreshState>('idle');
  const [live, setLive] = useState('');
  const [updateLive, setUpdateLive] = useState('');
  const gearRef = useRef<HTMLButtonElement | null>(null);
  const prevUpdate = useRef<string | null | undefined>(undefined);
  const prevShape = useRef<string | null>(null);
  const enterRaf = useRef<number | null>(null);
  const enterTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appbar = settings.layer === 'appbar';
  const key = dockLayoutKey(settings.orientation, settings.layer);
  const providers = snapshot?.providers ?? [];

  // 形态切换（横竖/贴边变化）或从隐藏重新显示时触发轻微滑入淡入过渡
  const triggerEnter = () => {
    if (enterRaf.current !== null) cancelAnimationFrame(enterRaf.current);
    if (enterTimer.current) clearTimeout(enterTimer.current);
    setEntering(false);
    enterRaf.current = requestAnimationFrame(() => {
      enterRaf.current = null;
      setEntering(true);
      enterTimer.current = setTimeout(() => {
        enterTimer.current = null;
        setEntering(false);
      }, 220);
    });
  };

  useEffect(() => {
    const shape = `${settings.orientation}:${settings.dockEdge ?? 'float'}:${settings.layer}`;
    const prev = prevShape.current;
    prevShape.current = shape;
    if (prev !== null && prev !== shape && !dragging) triggerEnter();
  }, [settings.orientation, settings.dockEdge, settings.layer]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') triggerEnter();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (enterRaf.current !== null) cancelAnimationFrame(enterRaf.current);
      if (enterTimer.current) clearTimeout(enterTimer.current);
    };
  }, []);

  // 量内容尺寸报给主进程（窗口正好包住小条）
  const lastSig = useRef('');
  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const send = () => {
      const r = el.getBoundingClientRect();
      const sig = `${key}:${r.width}x${r.height}`;
      if (sig === lastSig.current) return;
      lastSig.current = sig;
      api.reportContentSize({ width: r.width, height: r.height, key });
    };
    send();
    const ro = new ResizeObserver(send);
    ro.observe(el);
    return () => ro.disconnect();
  });

  // 齿轮按钮的位置（相对窗口左上角）报给主进程，提醒卡片对着它摆；布局变了、窗口改大小了再报
  const lastGear = useRef('');
  useEffect(() => {
    const el = innerRef.current;
    const gear = gearRef.current;
    if (!el || !gear) return;
    lastGear.current = ''; // 换了摆法主进程会清掉旧位置，这里一定重报
    const send = () => {
      const r = anchorOf(gear);
      if (r.width <= 0 || r.height <= 0) return;
      const sig = `${r.x},${r.y},${r.width},${r.height}`;
      if (sig === lastGear.current) return;
      lastGear.current = sig;
      api.reportGearRect(r);
    };
    send();
    // 停靠顶部时 dock-inner 占满宽、内容居中，里面变宽变窄它自己不变：连里面各块一起盯
    const ro = new ResizeObserver(send);
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    window.addEventListener('resize', send);
    return () => { ro.disconnect(); window.removeEventListener('resize', send); };
  }, [key]);

  // 新版本出现（或换成更高版本）时念一次；刚挂上时已经有的不念（主进程弹卡片只发生在自动检查查到的那一刻）
  useEffect(() => {
    const prev = prevUpdate.current;
    prevUpdate.current = updateAvailable;
    // 标记消失（跳过、关掉自动检查、已是最新）：清掉读屏区，别留着过期的「发现新版本」（审查第 1 轮第 6 条）
    if (!updateAvailable) { setUpdateLive(''); return; }
    if (prev === undefined || !updateAvailable || prev === updateAvailable) return;
    setUpdateLive(updateAnnounce(updateAvailable, api.platform));
  }, [updateAvailable]);

  // 键盘焦点在小条里时，自动隐藏不收起（鼠标点出来的焦点不算）
  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const update = () => setTimeout(() => api.reportKeyboardFocus(el.querySelector(':focus-visible') !== null), 0);
    el.addEventListener('focusin', update);
    el.addEventListener('focusout', update);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') api.unpin();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('focusin', update);
      el.removeEventListener('focusout', update);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  useEffect(() => () => {
    finishDrag.current?.();
    if (suppressClickTimer.current) {
      clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
    }
  }, [appbar]);

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || finishDrag.current || appbar) return;
    if (suppressClickTimer.current) {
      clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
    }
    suppressClick.current = false;

    const dock = e.currentTarget;
    const { pointerId, screenX: startX, screenY: startY } = e;
    const listeners = new AbortController();
    let x = startX;
    let y = startY;
    let started = false;
    let moveRaf: number | null = null;

    function finish() {
      if (moveRaf !== null) {
        cancelAnimationFrame(moveRaf);
        moveRaf = null;
      }
      listeners.abort();
      finishDrag.current = null;
      if (dock.hasPointerCapture(pointerId)) dock.releasePointerCapture(pointerId);
      if (started) {
        api.dockDrag('end', x, y);
        setDragging(false);
        // 同步吞掉紧随 pointerup 触发的按钮 click，下一轮事件循环即清零，避免误吞后续真实点击。
        suppressClickTimer.current = setTimeout(() => {
          suppressClickTimer.current = null;
          suppressClick.current = false;
        }, 0);
      }
    }

    function move(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      x = event.screenX;
      y = event.screenY;
      if (!started) {
        if (Math.hypot(x - startX, y - startY) < 5) return;
        started = true;
        suppressClick.current = true;
        setDragging(true);
        // 真正起拖时再捕获指针并取消按钮焦点：轻点按钮仍走原生点击，按住移动 >= 5px 可从整条任意位置拖动且不误触按钮。
        try { dock.setPointerCapture(pointerId); } catch { /* ignore */ }
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        api.dockDrag('start', startX, startY);
        // 拖到另一方向的边时，预览框要用换向后的真实尺寸
        if (innerRef.current) api.reportContentSize(measureTurned(innerRef.current, settings.orientation));
        api.dockDrag('move', x, y);
        return;
      }
      if (moveRaf === null) {
        moveRaf = requestAnimationFrame(() => {
          moveRaf = null;
          api.dockDrag('move', x, y);
        });
      }
    }

    function end(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      x = event.screenX;
      y = event.screenY;
      finish();
    }

    finishDrag.current = finish;
    const { signal } = listeners;
    window.addEventListener('pointermove', move, { signal });
    window.addEventListener('pointerup', end, { signal });
    window.addEventListener('pointercancel', end, { signal });
    window.addEventListener('blur', finish, { signal });
    dock.addEventListener('lostpointercapture', (event) => {
      if (event instanceof PointerEvent && event.pointerId === pointerId && event.target === dock) finish();
    }, { signal });
  }

  const loading = snapshot === null || (snapshot.todayTokens === null && providers.every((p) => p.status === 'loading'));

  async function onRefresh() {
    if (refresh !== 'idle' || loading) return;
    setRefresh('busy');
    const { ok, pending } = await api.refreshNow();
    setLive(`已刷新${ok ? '' : '，部分数据获取失败，悬停可查看详情'}${pending ? '，Grok 额度还在查' : ''}`);
    setRefresh('done');
    setTimeout(() => setRefresh('idle'), 1000);
  }

  const today = snapshot?.todayTokens ?? null;
  const backfill = snapshot?.backfill ?? null;
  const cost = snapshot?.todayCostUsd ?? null;
  // 各家客户端都算在内（含 DSH、Zed），不逐个列名字
  const without = snapshot?.geminiIncluded === false ? '（不含 Gemini）' : '';
  const todayTitle = today === null
    ? '正在读取今日用量'
    : `今日合计 ${formatTokens(today)} token${without}${cost !== null ? `，按 API 单价折算约 ${formatUsd(cost)}${unpricedNote(snapshot?.todayUnpricedModels) ? `，${unpricedNote(snapshot?.todayUnpricedModels)}` : ''}` : '，当前模型缺少单价，无法估算费用'}`
      + (backfill ? `；历史记录导入中 ${backfill.percent}%` : '');
  const sessions = snapshot?.runningSessions ?? null;
  const tps = snapshot?.tokensPerSecond ?? null;
  // 第 06 轮起会话数、每秒 token 数也算 Gemini（R-022、R-023）；开关关掉或 Q-001 退路时照旧写明「不含 Gemini」
  const sOnly = snapshot?.geminiSessionsIncluded ? '' : '（不含 Gemini）';
  const pOnly = snapshot?.geminiIncluded === false ? '（不含 Gemini）' : '';
  const sTitle = sessions === null ? '正在读取' : `最近 2 分钟内活跃会话：${sessions} 个${sOnly}`;
  const pTitle = tps === null ? '正在读取' : `最近 1 分钟平均输出速率：${tps} tok/s${pOnly}`;
  const refreshTitle = refresh === 'done' ? live : '立即刷新';
  const gearLabel = updateAvailable ? `打开设置（发现新版本 ${updateAvailable}）` : '打开设置';

  return (
    <div
      className={`dock glass${dragging ? ' dragging' : ''}${entering ? ' dock-enter' : ''}`}
      onAnimationEnd={() => {
        if (enterTimer.current) clearTimeout(enterTimer.current);
        enterTimer.current = null;
        setEntering(false);
      }}
      onPointerDown={onPointerDown}
      onClickCapture={(e) => {
        if (!suppressClick.current || e.detail === 0) return;
        suppressClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={() => api.unpin()}
      onContextMenu={(e) => { e.preventDefault(); api.showContextMenu(); }}
    >
      <nav className="dock-inner" ref={innerRef} aria-label="TokenDock 悬浮栏">
        <div className="stat" title={todayTitle}>
          <div className="label" aria-hidden="true">今日</div>
          <div className="value num" aria-hidden="true">{today === null ? <span className="muted">读取中</span> : formatTokens(today)}</div>
          {/* 有用量但模型全没单价时写「—」（第 04 轮方案；审查第 1 轮第 13 条） */}
          {today !== null && <div className="cost num" aria-hidden="true">{formatUsd(cost)}</div>}
          {backfill && <div className="progress" aria-hidden="true"><i style={{ width: `${backfill.percent}%` }} /></div>}
          <span className="sr-only">{todayTitle}</span>
        </div>
        <div className="providers">
          {providers.map((card) => (
            <ProviderButton key={card.id} card={card} active={hoverId === card.id} now={now} interval={settings.deepseekIntervalMinutes} />
          ))}
        </div>
        <div className="spacer" />
        {/* 会话数和 tok/s 合成一个按钮：悬停或点一下，弹出各家运行中的会话和各自的速率 */}
        <button
          className={`stat-group${hoverId === 'sessions' ? ' active' : ''}`}
          aria-label="活跃会话"
          aria-describedby="desc-sessions"
          onMouseEnter={(e) => api.hoverEnter('sessions', anchorOf(e.currentTarget))}
          onMouseLeave={() => api.hoverLeave()}
          onFocus={(e) => api.hoverEnter('sessions', anchorOf(e.currentTarget))}
          onBlur={() => api.hoverLeave()}
          onClick={(e) => {
            e.stopPropagation();
            api.togglePin('sessions', anchorOf(e.currentTarget));
          }}
        >
          <div className="stat">
            <div className="label" aria-hidden="true">会话</div>
            <div className="value small num" aria-hidden="true">{sessions ?? '—'}</div>
          </div>
          <div className="stat">
            <div className="label" aria-hidden="true">tok/s</div>
            <div className="value small num" aria-hidden="true">{tps ?? '—'}</div>
          </div>
          <span className="sr-only" id="desc-sessions">{sTitle}；{pTitle}</span>
        </button>
        <div className="tools">
          <button className="icon-btn" aria-label="打开仪表盘" title="打开仪表盘" onClick={(e) => { e.stopPropagation(); api.openDashboard(); }}>
            <ChartColumn className="icon" aria-hidden="true" />
          </button>
          <button
            className={`icon-btn${refresh === 'busy' ? ' spinning' : ''}`}
            aria-label="立即刷新"
            title={refreshTitle}
            aria-busy={refresh === 'busy' || undefined}
            disabled={loading || refresh !== 'idle'}
            onClick={(e) => { e.stopPropagation(); void onRefresh(); }}
          >
            {refresh === 'done' ? <Check className="icon" aria-hidden="true" /> : <RefreshCw className="icon" aria-hidden="true" />}
          </button>
          <button
            ref={gearRef}
            className={`icon-btn${updateAvailable ? ' has-dot' : ''}`}
            aria-label={gearLabel}
            title={gearLabel}
            onClick={(e) => { e.stopPropagation(); api.openSettings(); }}
          >
            <SettingsIcon className="icon" aria-hidden="true" />
            {updateAvailable && <span className="update-dot" aria-hidden="true" />}
          </button>
        </div>
      </nav>
      <div className="sr-only" aria-live="polite">{live}</div>
      <div className="sr-only" aria-live="polite">{updateLive}</div>
    </div>
  );
}
