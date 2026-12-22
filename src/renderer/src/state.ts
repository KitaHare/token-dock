// 界面共用的状态：小条数据、设置、玻璃状态、悬停卡显示哪一家、要标出的新版本（第 24 轮）。都从主进程推过来。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DockSnapshot, GlassStatus, HoverState, Settings } from '@shared/contracts';
import { DEFAULT_SETTINGS } from '@shared/contracts';
import { tintFor } from '@shared/glass';

export const api = window.tokendock;

export interface AppState {
  snapshot: DockSnapshot | null;
  settings: Settings;
  glass: GlassStatus;
  hover: HoverState;
  /** 要显示标记的版本（齿轮圆点、提醒卡片）；null = 不显示 */
  updateAvailable: string | null;
  appVersion: string;
  ready: boolean;
}

export function useAppState(): AppState {
  const [state, setState] = useState<AppState>({
    snapshot: null, settings: DEFAULT_SETTINGS, glass: { mode: 'frosted' }, hover: null, updateAvailable: null, appVersion: '', ready: false,
  });
  useEffect(() => {
    let alive = true;
    void api.getInitial().then((init) => {
      if (alive) setState({ ...init, ready: true });
    });
    const offs = [
      api.onSnapshot((snapshot) => setState((s) => ({ ...s, snapshot }))),
      api.onSettingsChanged((settings) => setState((s) => ({ ...s, settings }))),
      api.onGlassStatus((glass) => setState((s) => ({ ...s, glass }))),
      api.onHover((hover) => setState((s) => ({ ...s, hover }))),
      api.onUpdateAvailable((updateAvailable) => setState((s) => ({ ...s, updateAvailable }))),
    ];
    return () => {
      alive = false;
      offs.forEach((off) => off());
    };
  }, []);
  return state;
}

/** 摆法、退路、叠色写到 body / :root 上（拖滑块时只改 CSS 变量，不重画整棵树）。 */
export function useBodyClasses(view: string, settings: Settings, glass: GlassStatus): void {
  useLayoutEffect(() => {
    const fallback = glass.mode === 'fallback';
    document.body.className = `view-${view} orient-${settings.orientation} layer-${settings.layer} edge-${settings.dockEdge ?? 'float'}${fallback ? ' glass-fallback' : ''}`;
    document.documentElement.style.setProperty('--tint', String(tintFor(settings.glassTransparency, fallback)));
  }, [view, settings.orientation, settings.layer, settings.dockEdge, settings.glassTransparency, glass]);
}

/** 每隔一段时间刷新一次「几分钟前」这类文字。 */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/**
 * 每次画完都量一下内容尺寸报给主进程（窗口要正好包住内容）。
 * 窗口隐藏时浏览器不出帧、ResizeObserver 不触发，所以在 layout effect 里同步量；ResizeObserver 兜底字体晚到这类变化。
 */
export function useReportSize<T extends HTMLElement>(key: string, deps: unknown[]): React.RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const last = useRef('');
  const report = (force: boolean) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // 窗口比内容矮时（主进程按工作区限高），元素被 max-height 截住、里面滚动；报的是内容本来要多高，不是截住后的高度。
    const height = el.scrollHeight > el.clientHeight ? r.height + (el.scrollHeight - el.clientHeight) : r.height;
    const sig = `${key}:${r.width}x${height}`;
    if (!force && sig === last.current) return;
    last.current = sig;
    api.reportContentSize({ width: r.width, height, key });
  };
  useLayoutEffect(() => report(true), [key, ...deps]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => report(false));
    ro.observe(el);
    return () => ro.disconnect();
  }, [key]);
  return ref;
}
