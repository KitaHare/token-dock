// 小条、悬停卡、新版本提醒、细线（自动隐藏收起时）、设置、仪表盘。摆放、磨砂、圆角、自动隐藏都在这里。
// 第 01 轮 PLAN.md 2.2；第 02 轮 plan/02-frosted-glass/PLAN.md 2.2；第 04 轮 plan/04-dashboard/PLAN.md 2.2；设计稿 design/draft-5、draft-8。
import { release } from 'node:os';
import { BrowserWindow, Menu, nativeTheme, powerMonitor, screen, systemPreferences, type MenuItemConstructorOptions, type WebContents } from 'electron';
import type { AnchorRect, DashboardAction, DockEdge, DockOrientation, DockSnapshot, EdgeWindowMode, GlassStatus, HoverId, HoverState, RefreshResult, ResizeEdge, Settings, SettingsTab, UpdateReveal, ViewName } from '../shared/contracts';
import { AUTOHIDE_HIDE_DELAY, AUTOHIDE_SHOW_DELAY, CARD_WIDTH, DOCK_HEIGHT, DOCK_WIDTH, HOVER_HIDE_DELAY, SETTINGS_WIDTH, dockLayoutKey } from '../shared/layout';
import { cardRect, clampDockRect, edgeHasSystemInset, edgeWindowRect, effectiveDockWorkArea, floatingDockRect, inHotZone, inSafeZone, inside, notifyCardRect, resizeDash, snapDockToEdge, snapPreviewRect, toPx, toPxAtOrigin, type Rect } from './geometry';
import { queryMacChromeVisibility, type MacChromeVisibility } from './darwin/processes';
import { afterApply, decideGlass, describeGlass, windowsBuildOf } from './glass-policy';
import type { SettingsStore } from './settings-store';
import { RestartBackoff } from './restart-backoff';
import { trayIcon } from './tray-icon';
import { ABE_RIGHT, ABE_TOP, ABN_FULLSCREENAPP, ABN_POSCHANGED, APPBAR_CALLBACK, AppBar } from './win32/appbar';
import { hwndOf, isSessionLocked } from './win32/ffi';
import { disableFrosted, enableFrosted, isEnergySaverOn, setCorners } from './win32/glass';
import { isTransparencyEnabled } from './win32/registry';
import { setWindowRectPx } from './win32/window-pos';
import { IPC } from '../shared/contracts';
import { clampTransparency } from '../shared/glass';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const WM_SETTINGCHANGE = 0x001a;
const WM_DWMCOMPOSITIONCHANGED = 0x031e;
const WM_POWERBROADCAST = 0x0218;
const GLASS_DEBOUNCE_MS = 150;
const NOTIFY_GEAR_WAIT_MS = 1_000;
export const POWER_RECHECK_MS = 5_000;
export const POWER_RECHECK_IDLE_SECONDS = 5;
export const AUTOHIDE_POLL_MS = 50;
/** 收起且鼠标不在热区时的轮询间隔（放慢以降低常驻 CPU；进入热区或展开时立即切回 50 ms）。 */
export const AUTOHIDE_COLLAPSED_POLL_MS = 150;
/** 悬停卡隐藏超过该时间后销毁窗口，释放常驻渲染进程内存；3 分钟内再次悬停仍保持零延迟复用。 */
export const CARD_IDLE_DESTROY_MS = 3 * 60_000;
/** 仪表盘：默认 1080×720，最小 920×620，没有最大化（用户 1B）。 */
const DASH_DEFAULT = { width: 1080, height: 720 };
const DASH_MIN = { width: 920, height: 620 };
/** 设置窗口报告内容高度之前先用的高度。 */
const SETTINGS_HEIGHT = 560;
/** 收起且鼠标远离热区边缘静止超过 2 秒时的退避轮询间隔，减少主进程 CPU 唤醒；一动即回 150 ms。 */
export const AUTOHIDE_IDLE_POLL_MS = 450;
export const AUTOHIDE_NEAR_EDGE_PX = 160;
export const AUTOHIDE_STILL_AFTER_MS = 2_000;
export const DOCK_SNAP_ANIM_MS = 160;
export const DOCK_SNAP_ANIM_FRAME_MS = 16;
export const MAC_CHROME_WATCH_MS = 50;
export const MAC_CHROME_TOP_FAST_MS = 25;
export const MAC_CHROME_IDLE_WATCH_MS = 150;
export const MAC_CHROME_QUERY_INTERVAL_MS = 200;
export const MAC_CHROME_HOT_MS = 2_500;
export const MAC_CHROME_PREEMPT_DELAY_MS = 50;
export const MAC_CHROME_PREEMPT_TOP_DELAY_MS = 50;
export const MAC_CHROME_PREEMPT_EXPAND_DELAY_MS = 180;
export const MAC_CHROME_PREEMPT_HOLD_MS = 450;
const MAC_CHROME_FOLLOWUP_MS = 500;
const DEFAULT_MAC_CHROME: MacChromeVisibility = { dockVisible: true, menuBarVisible: true, safeAreaTop: 0 };

export interface WindowManagerDeps {
  preload: string;
  load(win: BrowserWindow, view: ViewName, query?: Record<string, string>): void;
  store: SettingsStore;
  /** 设置改了以后通知数据核心、开机自启等。 */
  onSettingsChanged(next: Settings, prev: Settings): void;
  onPowerRecovered?: () => void;
  refreshNow(): Promise<RefreshResult>;
  quit(): void;
  log(line: string): void;
  /** 托盘菜单要跟着设置变（勾选项）。 */
  onMenuChanged(): void;
  /** macOS 查询系统程序坞与菜单栏可见状态（测试可注入）。 */
  queryMacChrome?(bounds: Rect): Promise<MacChromeVisibility | null>;
}

type Size = { width: number; height: number; key: string };

function readWord(b: Buffer): number {
  return b.length >= 8 ? Number(b.readBigUInt64LE(0)) : b.readUInt32LE(0);
}

function isWindowSender(win: BrowserWindow | null | undefined, sender: WebContents): boolean {
  return !!win && !win.isDestroyed() && win.webContents === sender;
}

export class WindowManager {
  private dock!: BrowserWindow;
  private dockSnapshotDirty = false;
  private card: BrowserWindow | null = null;
  private cardIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private cardSnapshotDirty = false;
  private updateAvailable: string | null = null;
  private notifyVersion: string | null = null;
  private notify: BrowserWindow | null = null;
  private notifyHeight: number | null = null;
  private notifyShownRect: Rect | null = null;
  private gear: AnchorRect | null = null;
  private notifyGearTimer: ReturnType<typeof setTimeout> | null = null;
  private appbarFullscreen = false;
  private edge: BrowserWindow | null = null;
  private settingsWin: BrowserWindow | null = null;
  private settingsReady = false;
  private settingsShown = false;
  private dashWin: BrowserWindow | null = null;
  private dashReady = false;
  private dashResize: { edge: ResizeEdge; x: number; y: number; bounds: Electron.Rectangle; area: Electron.Rectangle } | null = null;
  private dashSaveTimer: ReturnType<typeof setTimeout> | null = null;
  /** 仪表盘的最小高度：不低于 DASH_MIN.height，概览报上来的「全部放下要多高」更高时用它（不超过工作区）。 */
  private dashMinHeight = DASH_MIN.height;

  private snapshot: DockSnapshot | null = null;
  private glass: GlassStatus = { mode: 'frosted' };
  private hover: HoverState = null;
  private anchor: AnchorRect | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private cardPointerInside = false;

  private dockReport: Size | null = null;
  private dockSizes: Partial<Record<DockOrientation, { width: number; height: number }>> = {};
  private lastLayoutSkip: string | null = null;
  private cardReport: Size | null = null;
  private dockRect: Rect | null = null;
  /** 起拖时的指针位置，以及小条左上角和没被工作区裁短的尺寸。 */
  private dockDragging: { x: number; y: number; rect: Rect } | null = null;
  private dockAnimTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSnapFrom: Rect | null = null;
  private snapPreviewEdge: DockEdge | null = null;
  private previewOwnsEdge = false;
  private cardShownRect: Rect | null = null;
  private macChrome: MacChromeVisibility = { ...DEFAULT_MAC_CHROME };
  private macChromeWatchedEdge: DockEdge | null = null;
  private macChromeInFlight = false;
  private macChromePending = false;
  private macChromeTimer: ReturnType<typeof setTimeout> | null = null;
  private macChromeFollowupTimer: ReturnType<typeof setTimeout> | null = null;
  private macChromeHotUntil = 0;
  private lastMacChromeQueryAt = 0;
  private macChromePreemptEdge: DockEdge | null = null;
  private macChromePreemptUntil = 0;
  private macChromeEdgePushSince: number | null = null;
  private macChromeLeftEdge = true;
  private spaceSubId: number | null = null;

  private appbar: AppBar | null = null;
  private collapsed = false;
  private autohideTimer: ReturnType<typeof setTimeout> | null = null;
  private autohideDelayMs = 0;
  private lastAutohideTickAt: number | null = null;
  private hotSince: number | null = null;
  private leaveSince: number | null = null;
  private lastCursor: { x: number; y: number } | null = null;
  private cursorStillSince: number | null = null;
  private autohideIdle = false;
  private suspended = false;
  private screenLocked = false;
  private powerRecheckTimer: ReturnType<typeof setInterval> | null = null;
  private loggedSessionFallback = false;
  private cachedDisplay: Electron.Display | null = null;
  private keyboardFocus = false;
  private menuOpen = false;
  private previewTransparency: number | null = null;
  private glassTimer: ReturnType<typeof setTimeout> | null = null;
  private ready = { dock: false, card: false, notify: false };
  private readonly dockBackoff = new RestartBackoff([1_000, 2_000, 5_000, 10_000, 30_000]);
  private dockReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly edgeBackoff = new RestartBackoff([1_000, 2_000, 5_000, 10_000, 30_000]);
  private edgeRebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly deps: WindowManagerDeps) {}

  // ---------- 创建 ----------

  create(): void {
    this.fillDisplayId();
    this.dock = this.makeGlassWindow('dock', true);

    this.dock.once('ready-to-show', () => {
      this.ready.dock = true;
      this.refreshGlass('创建窗口');
      this.layout();
    });

    // 点到别处（小条失去焦点）就收起固定住的悬停卡
    this.dock.on('blur', () => {
      if (this.hover?.pinned) this.unpin();
    });
    this.dock.on('session-end', () => {
      if (IS_WIN || IS_MAC) this.deps.log('收到系统会话结束通知 session-end');
      this.dispose();
    });
    this.dock.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
      if (IS_WIN || IS_MAC) this.deps.log(`小条渲染进程退出 render-process-gone reason=${reason} exitCode=${exitCode}`);
      this.reloadDockLater();
      if (!this.dockDragging) return;
      this.dockDragging = null;
      this.layout();
    });

    if (IS_WIN) {
      // 系统设置变了（透明效果、主题、高对比度、节能）：重新判断磨砂
      for (const msg of [WM_SETTINGCHANGE, WM_DWMCOMPOSITIONCHANGED, WM_POWERBROADCAST]) {
        this.dock.hookWindowMessage(msg, () => this.scheduleGlass('系统设置变化'));
      }
      this.dock.hookWindowMessage(APPBAR_CALLBACK, (wParam, lParam) => {
        const code = readWord(wParam);
        if (code === ABN_POSCHANGED) this.layout();
        if (code === ABN_FULLSCREENAPP) {
          // 有程序全屏（看视频、演示）时停靠栏让到下面，退出全屏再回到最上面
          const fullscreen = readWord(lParam) !== 0;
          this.appbarFullscreen = fullscreen;
          this.dock.setAlwaysOnTop(!fullscreen);
          this.positionNotify();
        }
      });
    } else if (IS_MAC) {
      // 小条和悬停卡用 modal-panel，不用 floating：可获得焦点的窗口在 floating 层级时，
      // 在别的应用的全屏空间里隐藏后再 showInactive 不会显示，全屏下自动隐藏就呼不出小条（2026-11-30 本机实测）。
      // modal-panel 只比 floating 高一级，仍在菜单栏和弹出菜单下面。
      this.configureMacOverlay(this.dock, 'modal-panel');
      if (typeof systemPreferences?.subscribeWorkspaceNotification === 'function') {
        this.spaceSubId = systemPreferences.subscribeWorkspaceNotification(
          'NSWorkspaceActiveSpaceDidChangeNotification',
          () => this.onMacSpaceChanged(),
        );
      }
    }

    screen.on('display-metrics-changed', () => {
      this.cachedDisplay = null;
      if (this.dockDragging) {
        this.dockDragging = null;
        this.clearSnapPreview(true);
      }
      this.scheduleGlass('显示器缩放变化');
      this.layout();
      if (IS_MAC && this.macChromeWatchedEdge) void this.refreshMacChrome(false);
    });
    screen.on('display-added', () => {
      this.cachedDisplay = null;
      if (this.dockDragging) {
        this.dockDragging = null;
        this.clearSnapPreview(true);
      }
      this.layout();
    });
    screen.on('display-removed', () => {
      this.cachedDisplay = null;
      if (this.dockDragging) {
        this.dockDragging = null;
        this.clearSnapPreview(true);
      }
      this.layout();
    });
    powerMonitor.on('suspend', () => {
      this.suspended = true;
      this.dockDragging = null;
      this.pauseAutohide();
      this.powerChanged('suspend');
    });
    powerMonitor.on('resume', () => {
      this.suspended = false;
      this.powerChanged('resume');
      this.cachedDisplay = null;
      this.scheduleGlass('睡眠唤醒');
      if (!this.screenLocked) {
        this.layout();
        if (IS_MAC && this.macChromeWatchedEdge) void this.refreshMacChrome(false);
      }
    });
    powerMonitor.on('lock-screen', () => {
      this.screenLocked = true;
      this.dockDragging = null;
      this.pauseAutohide();
      this.powerChanged('lock-screen');
    });
    powerMonitor.on('unlock-screen', () => {
      this.screenLocked = false;
      this.powerChanged('unlock-screen');
      this.cachedDisplay = null;
      if (!this.suspended) {
        this.layout();
        if (IS_MAC && this.macChromeWatchedEdge) void this.refreshMacChrome(false);
      }
    });
    nativeTheme.on('updated', () => this.scheduleGlass('系统主题变化'));
  }

  /** 小条的界面进程没了，窗口还在但什么都不画：隔一会儿重新加载，界面挂上后会自己来要最新数据。 */
  private reloadDockLater(): void {
    this.keyboardFocus = false;
    if (this.disposed || this.dockReloadTimer) return;
    this.dockReloadTimer = setTimeout(() => {
      this.dockReloadTimer = null;
      if (this.disposed || this.dock.isDestroyed()) return;
      this.dockBackoff.started();
      this.deps.load(this.dock, 'dock');
    }, this.dockBackoff.nextDelay());
  }

  /** 其他窗口的界面进程没了：关掉，下次要用时重新建（无边框窗口留着关不掉）。 */
  private closeOnCrash(win: BrowserWindow, view: ViewName): void {
    win.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
      this.deps.log(`${view} 窗口的渲染进程退出 reason=${reason} exitCode=${exitCode}`);
      if (this.disposed) return;
      // 等这个事件处理完再销毁窗口
      setTimeout(() => {
        if (win.isDestroyed()) return;
        win.destroy();
        if (view === 'edge') this.rebuildEdgeLater();
      }, 0);
    });
  }

  /** 收起时全靠细线提示位置，要主动补上；一启动就崩时越等越久，不能不停重建。 */
  private rebuildEdgeLater(): void {
    if (this.disposed || this.edgeRebuildTimer) return;
    this.edgeRebuildTimer = setTimeout(() => {
      this.edgeRebuildTimer = null;
      if (this.disposed) return;
      this.edgeBackoff.started();
      this.layout();
    }, this.edgeBackoff.nextDelay());
  }

  private setCardWindow(win: BrowserWindow | null): void {
    this.card = win;
    this.ready.card = false;
    this.cardReport = null;
    this.cardShownRect = null;
    this.cardSnapshotDirty = false;
    this.cardPointerInside = false;
  }

  private ensureCard(): BrowserWindow {
    this.clearCardIdleTimer();
    if (this.card && !this.card.isDestroyed()) return this.card;
    const win = this.makeGlassWindow('card', false);
    this.setCardWindow(win);
    win.once('ready-to-show', () => {
      if (this.card !== win || win.isDestroyed()) return;
      this.ready.card = true;
      this.refreshGlass('创建窗口');
      this.positionCard();
    });
    if (IS_MAC) this.configureMacOverlay(win, 'modal-panel');
    win.on('closed', () => {
      // 回收和退出会先清掉引用，旧窗口迟到的 closed 也不能收起新卡。
      if (this.card !== win || this.disposed) return;
      this.clearCardIdleTimer();
      this.setCardWindow(null);
      this.hideHover();
      if (this.autohideTimer) this.autohideTick();
    });
    return win;
  }

  private scheduleCardDestroy(): void {
    this.clearCardIdleTimer();
    if (!this.card || this.card.isDestroyed()) return;
    this.cardIdleTimer = setTimeout(() => {
      this.cardIdleTimer = null;
      if (this.hover !== null) return;
      this.destroyCard();
    }, CARD_IDLE_DESTROY_MS);
  }

  private clearCardIdleTimer(): void {
    if (this.cardIdleTimer) clearTimeout(this.cardIdleTimer);
    this.cardIdleTimer = null;
  }

  private destroyCard(): void {
    this.clearCardIdleTimer();
    const win = this.card;
    this.setCardWindow(null);
    if (win && !win.isDestroyed()) win.destroy?.();
  }

  private ensureEdge(initialMode: EdgeWindowMode = 'line'): BrowserWindow {
    if (this.edge && !this.edge.isDestroyed()) return this.edge;
    const win = this.makeGlassWindow('edge', false, initialMode === 'preview' ? { mode: 'preview' } : undefined);
    win.setIgnoreMouseEvents(true);
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      const isPreview = this.snapPreviewEdge !== null;
      if (IS_WIN) setCorners(hwndOf(win), isPreview);
      win.webContents.send(IPC.edgeMode, isPreview ? 'preview' : 'line');
    });
    if (IS_MAC) {
      // 细线窗口需要能贴到物理顶边 bounds.y（不被 macOS 菜单栏强制下推），且已开启鼠标穿透
      this.configureMacOverlay(win, 'screen-saver');
    }
    win.on('closed', () => {
      if (this.edge === win) {
        this.edge = null;
        this.previewOwnsEdge = false;
      }
    });
    this.edge = win;
    return win;
  }

  private destroyEdge(): void {
    const win = this.edge;
    this.edge = null;
    this.previewOwnsEdge = false;
    this.snapPreviewEdge = null;
    if (win && !win.isDestroyed()) win.destroy?.();
  }

  private configureMacOverlay(win: BrowserWindow, level: 'modal-panel' | 'screen-saver'): void {
    win.setAlwaysOnTop?.(true, level);
    win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
  }

  private toDisplayPx(rect: Rect, display: Electron.Display): Rect {
    const monPx = typeof screen.dipToScreenRect === 'function'
      ? screen.dipToScreenRect(null, display.bounds)
      : toPx(display.bounds, display.scaleFactor);
    return toPxAtOrigin(rect, display.bounds, monPx, display.scaleFactor);
  }

  private setWindowBounds(win: BrowserWindow, rect: Rect, display: Electron.Display): void {
    if (IS_WIN) {
      setWindowRectPx(hwndOf(win), this.toDisplayPx(rect, display));
      return;
    }
    win.setBounds?.({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.ceil(rect.width),
      height: Math.ceil(rect.height),
    });
  }

  private makeGlassWindow(view: ViewName, focusable: boolean, query?: Record<string, string>): BrowserWindow {
    const macGlass = IS_MAC && view !== 'edge';
    const win = new BrowserWindow({
      width: view === 'dock' ? DOCK_WIDTH : view === 'notify' ? CARD_WIDTH : 10,
      height: 10,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      // 必须是 true：resizable:false 时 Electron 会把窗口尺寸锁死，SetWindowPos 改不了大小（.cache 里实测）。
      // 没有 thickFrame，用户拖不动边框，只有程序能改。
      resizable: true,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: IS_MAC && (view === 'card' || view === 'notify'),
      thickFrame: false,
      alwaysOnTop: true,
      focusable,
      ...(IS_MAC ? { enableLargerThanScreen: true } : {}),
      ...(macGlass ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const, roundedCorners: true } : IS_MAC ? { roundedCorners: false } : {}),
      title: 'TokenDock',
      webPreferences: this.webPreferences(),
    });
    this.guard(win.webContents);
    if (view !== 'dock') this.closeOnCrash(win, view);
    this.deps.load(win, view, query);
    return win;
  }

  private webPreferences() {
    return {
      preload: this.deps.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: true,
    };
  }

  /** 界面不许开新窗口、不许跳到别的页面。 */
  private guard(wc: WebContents): void {
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
  }

  /** 只认自己的窗口发来的消息。 */
  isOwnSender(wc: WebContents): boolean {
    return [this.dock, this.card, this.notify, this.edge, this.settingsWin, this.dashWin].some((win) => isWindowSender(win, wc));
  }

  isNotifySender(wc: WebContents): boolean {
    return isWindowSender(this.notify, wc);
  }

  isSettingsSender(wc: WebContents): boolean {
    return isWindowSender(this.settingsWin, wc);
  }

  isDockSender(wc: WebContents): boolean {
    return isWindowSender(this.dock, wc);
  }

  // ---------- 设置 ----------

  /** 给界面用的设置：拖滑块时带上还没写盘的透明度；非 Windows 平台没有 AppBar，自动按 topmost 处理。 */
  effectiveSettings(): Settings {
    const raw = this.deps.store.get();
    const s = !IS_WIN && raw.layer === 'appbar' ? { ...raw, layer: 'topmost' as const } : raw;
    return this.previewTransparency === null ? s : { ...s, glassTransparency: this.previewTransparency };
  }

  getGlass(): GlassStatus {
    return this.glass;
  }

  getHover(): HoverState {
    return this.hover;
  }

  getSnapshot(): DockSnapshot | null {
    return this.snapshot;
  }

  /** 提醒卡不收用量快照。只给小条和悬停卡会话明细，其余窗口只需要会话个数。 */
  getInitialSnapshot(sender: WebContents): DockSnapshot | null {
    if (this.isNotifySender(sender)) return null;
    const snapshot = this.snapshot;
    if (!snapshot || isWindowSender(this.dock, sender) || isWindowSender(this.card, sender)) return snapshot;
    return {
      ...snapshot,
      providers: snapshot.providers.map((provider) => ({ ...provider, sessions: [] })),
      running: snapshot.running ? { ...snapshot.running, list: [] } : null,
    };
  }

  previewSettings(patch: Partial<Settings>): void {
    if (typeof patch.glassTransparency !== 'number') return;
    // 经过和写盘时同样的整理（夹到 40–100、取整到 5）
    this.previewTransparency = clampTransparency(patch.glassTransparency);
    this.broadcast(IPC.settingsChanged, this.effectiveSettings(), ['dock', 'card', 'notify']);
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const prev = this.deps.store.get();
    const { orientation } = patch;
    if ((orientation === 'right' || orientation === 'top') && orientation !== prev.orientation &&
        !('dockEdge' in patch) && !('dockPosition' in patch)) {
      patch = { ...patch, dockEdge: orientation, dockPosition: null };
    }
    // 点「居中对齐 / 切边」会清空 dockPosition：记下小条此刻实际所在的屏，旧配置没有 ID 或 ID 已失效时也留在原屏。
    if ('dockPosition' in patch && patch.dockPosition === null && !('dockDisplayId' in patch)) {
      patch = { ...patch, dockDisplayId: this.centeredDisplayId(this.display()) };
    }
    const next = this.deps.store.update(patch);
    if (dockLayoutKey(prev.orientation, prev.layer) !== dockLayoutKey(next.orientation, next.layer)) this.resetGearForLayout();
    if ('glassTransparency' in patch) this.previewTransparency = null;
    const modeChanged = prev.layer !== next.layer || prev.orientation !== next.orientation;
    const placeChanged = modeChanged || prev.dockEdge !== next.dockEdge || 'dockPosition' in patch || prev.dockDisplayId !== next.dockDisplayId;
    if (placeChanged) {
      this.dockDragging = null;
      this.stopAutohide();
      this.hideHover(false);
      this.flushDockSnapshot();
      this.layout();
    }
    if (modeChanged) this.refreshGlass('换显示方式');
    else if (prev.glassMode !== next.glassMode) {
      this.refreshGlass('应急项变化');
    }
    this.deps.onSettingsChanged(next, prev);
    if (!next.autoCheckUpdates || !next.notifyOnUpdate) this.hideUpdateNotify();
    this.broadcast(IPC.settingsChanged, this.effectiveSettings());
    this.deps.onMenuChanged();
    return next;
  }

  // ---------- 数据 ----------

  applySnapshot(s: DockSnapshot): void {
    this.snapshot = s;
    const targets: ViewName[] = [];
    if (this.collapsed) this.dockSnapshotDirty = true;
    else targets.push('dock');
    if (this.card && !this.card.isDestroyed()) {
      if (this.hover !== null) targets.push('card');
      else this.cardSnapshotDirty = true;
    }
    this.broadcast(IPC.snapshot, s, targets);
    if (this.hover && this.hover.id !== 'sessions' && !s.providers.some((p) => p.id === this.hover?.id)) this.hideHover();
  }

  private flushDockSnapshot(): void {
    if (!this.dockSnapshotDirty || !this.snapshot || !this.dock || this.dock.isDestroyed()) return;
    this.dockSnapshotDirty = false;
    this.dock.webContents.send(IPC.snapshot, this.snapshot);
  }

  // ---------- 摆放 ----------

  private displayForPoint(point: { x: number; y: number }): Electron.Display {
    if (typeof screen.getAllDisplays === 'function') {
      const hit = screen.getAllDisplays().find((d) => inside(point, d.bounds));
      if (hit) return hit;
    }
    // 向下取整：四舍五入会把屏幕边上的 959.5 算到隔壁那块屏
    const p = { x: Math.floor(point.x), y: Math.floor(point.y) };
    if (typeof screen.getDisplayNearestPoint === 'function') {
      return screen.getDisplayNearestPoint(p);
    }
    return screen.getDisplayMatching({ x: p.x, y: p.y, width: 1, height: 1 });
  }

  private displayById(id: number): Electron.Display | null {
    if (typeof screen.getAllDisplays !== 'function') return null;
    return screen.getAllDisplays().find((d) => d.id === id) ?? null;
  }

  /** 旧配置只记了坐标：启动时按坐标补上显示器 ID，以后改分辨率就不会跳屏。坐标不在任何屏上（副屏没接）时先不补。 */
  private fillDisplayId(): void {
    const { dockPosition, dockDisplayId } = this.deps.store.get();
    if (dockPosition === null || dockDisplayId !== null) return;
    const d = this.displayForDockPosition(dockPosition);
    if (typeof d?.id === 'number') this.deps.store.update({ dockDisplayId: d.id });
  }

  /** 居中时写进 dockDisplayId 的值：主屏记 null，换了主屏时跟着走。 */
  private centeredDisplayId(d: Electron.Display): number | null {
    return typeof d.id === 'number' && d.id !== screen.getPrimaryDisplay().id ? d.id : null;
  }

  private displayForDockPosition(pos: { x: number; y: number }): Electron.Display | null {
    const p = { x: Math.round(pos.x), y: Math.round(pos.y) };
    const s = this.deps.store.get();
    const orientKey = dockLayoutKey(s.orientation, s.layer);
    const size = (this.dockReport?.key === orientKey ? this.dockReport : null) ?? this.dockSizes[s.orientation] ?? {
      width: s.orientation === 'right' ? DOCK_WIDTH : 1,
      height: s.orientation === 'right' ? 1 : DOCK_HEIGHT,
    };
    const rect = {
      x: p.x,
      y: p.y,
      width: Math.max(1, Math.round(size.width)),
      height: Math.max(1, Math.round(size.height)),
    };
    if (typeof screen.getAllDisplays === 'function') {
      const displays = screen.getAllDisplays();
      const hit = displays.find((d) => inside(p, d.bounds));
      if (hit) return hit;
      let best: Electron.Display | null = null;
      let bestArea = 0;
      for (const d of displays) {
        const left = Math.max(rect.x, d.bounds.x);
        const top = Math.max(rect.y, d.bounds.y);
        const right = Math.min(rect.x + rect.width, d.bounds.x + d.bounds.width);
        const bottom = Math.min(rect.y + rect.height, d.bounds.y + d.bounds.height);
        const area = Math.max(0, right - left) * Math.max(0, bottom - top);
        if (area > bestArea) {
          bestArea = area;
          best = d;
        }
      }
      return best;
    }
    return screen.getDisplayMatching(rect);
  }

  private display(): Electron.Display {
    const { dockPosition, dockDisplayId } = this.deps.store.get();
    // 先认显示器 ID：改分辨率、缩放或排列后，旧坐标可能落到别的屏上。
    const byId = dockDisplayId !== null ? this.displayById(dockDisplayId) : null;
    // 没有 ID 或那块屏已断开时按坐标找，坐标也不在任何屏上就回落到主屏。
    const byPos = !byId && dockPosition ? this.displayForDockPosition(dockPosition) : null;
    const d = byId ?? byPos ?? screen.getPrimaryDisplay();
    this.cachedDisplay = d;
    return d;
  }

  private effectiveMacChrome(): MacChromeVisibility {
    if (this.macChromePreemptEdge === null) return this.macChrome;
    const preemptTop = this.macChromePreemptEdge === 'top';
    return {
      dockVisible: this.macChrome.dockVisible || !preemptTop,
      menuBarVisible: this.macChrome.menuBarVisible || preemptTop,
      safeAreaTop: this.macChrome.safeAreaTop,
    };
  }

  private dockWorkArea(d: Electron.Display): Rect {
    return IS_MAC ? effectiveDockWorkArea(d.bounds, d.workArea, this.effectiveMacChrome()) : d.workArea;
  }

  private needsMacChromeWatch(d: Electron.Display, edge: DockEdge | null): boolean {
    return IS_MAC && edgeHasSystemInset(d.bounds, d.workArea, edge);
  }

  private isAtPhysicalEdge(p: { x: number; y: number }, bounds: Rect, edge: DockEdge): boolean {
    // 只有光标真正抵到屏幕最外侧 1px 时才视为要呼出系统程序坞/菜单栏，避免没抵到底/顶就误让位悬空。
    switch (edge) {
      case 'bottom': return p.y >= bounds.y + bounds.height - 1;
      case 'top': return p.y <= bounds.y;
      case 'left': return p.x <= bounds.x;
      case 'right': return p.x >= bounds.x + bounds.width - 1;
    }
  }

  private isNearEdgeForFastPoll(p: { x: number; y: number }, d: Electron.Display, edge: DockEdge): boolean {
    switch (edge) {
      case 'bottom': return p.y >= d.workArea.y + d.workArea.height - DOCK_HEIGHT - 32;
      case 'top': return p.y <= d.workArea.y + DOCK_HEIGHT + 32;
      case 'left': return p.x <= d.workArea.x + DOCK_WIDTH + 32;
      case 'right': return p.x >= d.workArea.x + d.workArea.width - DOCK_WIDTH - 32;
    }
  }

  private isCursorNearInsetEdge(p: { x: number; y: number }, d: Electron.Display, edge: DockEdge): boolean {
    const visible = edge === 'top' ? this.macChrome.menuBarVisible : this.macChrome.dockVisible;
    if (visible || this.macChromePreemptEdge === edge) {
      // 系统栏当前可见（或已预判让位）时，只在光标进入系统栏自身区域时关注变化；
      // 在普通桌面工作区内操作不会触发任何外部查询。
      switch (edge) {
        case 'bottom': return p.y >= d.workArea.y + d.workArea.height;
        case 'top': return p.y <= d.workArea.y;
        case 'left': return p.x <= d.workArea.x;
        case 'right': return p.x >= d.workArea.x + d.workArea.width;
      }
    }
    // 系统栏当前隐藏时，只有光标贴近物理屏边（可能呼出系统程序坞或菜单栏）才开始检查。
    const edgeBand = 12;
    switch (edge) {
      case 'bottom': return p.y >= d.bounds.y + d.bounds.height - edgeBand;
      case 'top': return p.y <= d.bounds.y + edgeBand;
      case 'left': return p.x <= d.bounds.x + edgeBand;
      case 'right': return p.x >= d.bounds.x + d.bounds.width - edgeBand;
    }
  }

  private clearMacChromePreempt(): void {
    this.macChromePreemptEdge = null;
    this.macChromePreemptUntil = 0;
    this.macChromeEdgePushSince = null;
  }

  private onMacSpaceChanged(): void {
    if (!IS_MAC || this.disposed || this.isPowerPaused()) return;
    const s = this.effectiveSettings();
    const d = this.display();
    if (s.layer === 'appbar' || !this.needsMacChromeWatch(d, s.dockEdge)) return;
    this.macChromeHotUntil = Date.now() + MAC_CHROME_HOT_MS;
    void this.refreshMacChrome(true);
    if (this.macChromeFollowupTimer) clearTimeout(this.macChromeFollowupTimer);
    this.macChromeFollowupTimer = setTimeout(() => {
      this.macChromeFollowupTimer = null;
      void this.refreshMacChrome(true);
    }, MAC_CHROME_FOLLOWUP_MS);
  }

  private async refreshMacChrome(animate: boolean): Promise<void> {
    if (!IS_MAC || this.disposed || this.isPowerPaused()) return;
    const s = this.effectiveSettings();
    const d = this.cachedDisplay ?? this.display();
    if (s.layer === 'appbar' || !this.needsMacChromeWatch(d, s.dockEdge)) return;
    if (this.macChromeInFlight) {
      this.macChromePending = true;
      return;
    }
    this.macChromeInFlight = true;
    this.lastMacChromeQueryAt = Date.now();
    let next: MacChromeVisibility | null = null;
    try {
      const query = this.deps.queryMacChrome ?? queryMacChromeVisibility;
      next = await query(d.bounds);
    } finally {
      this.macChromeInFlight = false;
    }
    if (this.disposed) return;
    if (next !== null) {
      const prevEff = this.effectiveMacChrome();
      const rawChanged = next.dockVisible !== this.macChrome.dockVisible
        || next.menuBarVisible !== this.macChrome.menuBarVisible
        || (next.safeAreaTop ?? 0) !== (this.macChrome.safeAreaTop ?? 0);
      this.macChrome = next;
      // 真实状态已确认系统栏呼出，平滑接管预判态（不产生二次跳动）。
      if (this.macChromePreemptEdge !== null) {
        const confirmed = this.macChromePreemptEdge === 'top' ? next.menuBarVisible : next.dockVisible;
        if (confirmed) this.clearMacChromePreempt();
      }
      if (rawChanged) {
        this.deps.log(`macOS 系统栏状态变化 dock=${next.dockVisible} menuBar=${next.menuBarVisible}`);
      }
      const nextEff = this.effectiveMacChrome();
      const effChanged = nextEff.dockVisible !== prevEff.dockVisible
        || nextEff.menuBarVisible !== prevEff.menuBarVisible
        || (nextEff.safeAreaTop ?? 0) !== (prevEff.safeAreaTop ?? 0);
      if (effChanged) {
        if (animate && !this.collapsed && !this.dockDragging && this.dock && !this.dock.isDestroyed() && this.dock.isVisible() && this.dockRect) {
          this.pendingSnapFrom = this.dockRect;
        }
        this.layout();
      }
    }
    if (this.macChromePending) {
      this.macChromePending = false;
      void this.refreshMacChrome(animate);
    }
  }

  private stopMacChromeWatch(): void {
    if (this.macChromeTimer) clearTimeout(this.macChromeTimer);
    this.macChromeTimer = null;
    if (this.macChromeFollowupTimer) clearTimeout(this.macChromeFollowupTimer);
    this.macChromeFollowupTimer = null;
    this.clearMacChromePreempt();
  }

  private syncMacChromeWatch(): void {
    if (!IS_MAC || this.disposed || this.isPowerPaused() || this.collapsed || !this.macChromeWatchedEdge) {
      if (this.macChromeTimer) clearTimeout(this.macChromeTimer);
      this.macChromeTimer = null;
      return;
    }
    if (this.macChromeTimer) return;
    const schedule = (ms: number) => {
      this.macChromeTimer = setTimeout(tick, ms);
    };
    const tick = () => {
      this.macChromeTimer = null;
      if (this.disposed || this.isPowerPaused() || this.collapsed) return;
      const s = this.effectiveSettings();
      const d = this.cachedDisplay ?? this.display();
      if (s.layer === 'appbar' || !s.dockEdge || !this.needsMacChromeWatch(d, s.dockEdge)) return;
      const edge = s.dockEdge;
      const now = Date.now();
      const p = screen.getCursorScreenPoint();
      const realVisible = edge === 'top' ? this.macChrome.menuBarVisible : this.macChrome.dockVisible;
      const atEdge = this.isAtPhysicalEdge(p, d.bounds, edge);

      if (!realVisible) {
        if (atEdge) {
          this.macChromeEdgePushSince ??= now;
          const dwellMs = edge === 'top'
            ? MAC_CHROME_PREEMPT_TOP_DELAY_MS
            : (this.macChromeLeftEdge ? MAC_CHROME_PREEMPT_DELAY_MS : MAC_CHROME_PREEMPT_EXPAND_DELAY_MS);
          if (now - this.macChromeEdgePushSince >= dwellMs) {
            const wasPreempt = this.macChromePreemptEdge === edge;
            this.macChromePreemptEdge = edge;
            this.macChromePreemptUntil = now + MAC_CHROME_PREEMPT_HOLD_MS;
            this.macChromeHotUntil = now + MAC_CHROME_HOT_MS;
            if (!wasPreempt) {
              if (!this.dockDragging && this.dock && !this.dock.isDestroyed() && this.dock.isVisible() && this.dockRect) {
                this.pendingSnapFrom = this.dockRect;
              }
              this.layout();
              void this.refreshMacChrome(true);
            }
          }
        } else {
          this.macChromeLeftEdge = true;
          this.macChromeEdgePushSince = null;
          if (this.macChromePreemptEdge === edge && now >= this.macChromePreemptUntil) {
            this.clearMacChromePreempt();
            if (!this.dockDragging && this.dock && !this.dock.isDestroyed() && this.dock.isVisible() && this.dockRect) {
              this.pendingSnapFrom = this.dockRect;
            }
            this.layout();
          }
        }
      } else {
        this.macChromeEdgePushSince = null;
        if (this.macChromePreemptEdge === edge) this.clearMacChromePreempt();
      }

      if (this.isCursorNearInsetEdge(p, d, edge)) {
        this.macChromeHotUntil = now + MAC_CHROME_HOT_MS;
      }
      if (now <= this.macChromeHotUntil && now - this.lastMacChromeQueryAt >= MAC_CHROME_QUERY_INTERVAL_MS) {
        void this.refreshMacChrome(true);
      }
      const nearTop = edge === 'top' && !realVisible && p.y <= d.bounds.y + 20;
      const fast = this.macChromePreemptEdge !== null || this.isNearEdgeForFastPoll(p, d, edge);
      schedule(nearTop ? MAC_CHROME_TOP_FAST_MS : fast ? MAC_CHROME_WATCH_MS : MAC_CHROME_IDLE_WATCH_MS);
    };
    schedule(MAC_CHROME_WATCH_MS);
  }

  /** 移动时按指针实时定位目标显示器，支持跨屏拖动；松开后再保存贴边状态和位置。 */
  dockDrag(phase: 'start' | 'move' | 'end', x: number, y: number): void {
    const dock = this.dock;
    const rect = this.dockRect;
    if (this.disposed || this.isPowerPaused() || !dock || dock.isDestroyed() || !rect || !dock.isVisible() ||
        this.effectiveSettings().layer === 'appbar') return;

    if (phase === 'start') {
      this.cancelDockAnim();
      this.pendingSnapFrom = null;
      // 矮屏上 rect 已经裁短；拖动时用内容的自然尺寸，到了高屏预览和吸附才和松手后一致
      const { orientation, layer } = this.effectiveSettings();
      const natural = this.dockReport?.key === dockLayoutKey(orientation, layer) ? this.dockReport : rect;
      this.dockDragging = { x, y, rect: { x: rect.x, y: rect.y, width: natural.width, height: natural.height } };
      this.leaveSince = null;
      this.hideHover();
      this.pauseNotify();
      return;
    }

    const drag = this.dockDragging;
    if (!drag) return;
    const targetDisplay = this.displayForPoint({ x, y });
    const workArea = this.dockWorkArea(targetDisplay);
    const next = clampDockRect({
      ...drag.rect,
      x: drag.rect.x + (x - drag.x),
      y: drag.rect.y + (y - drag.y),
    }, workArea);
    if (phase === 'move') {
      this.dockRect = next;
      this.cachedDisplay = targetDisplay;
      this.setWindowBounds(dock, next, targetDisplay);
      this.updateSnapPreview(next, workArea, targetDisplay);
      return;
    }

    this.dockDragging = null;
    this.clearSnapPreview(true);
    this.cachedDisplay = targetDisplay;
    // 拖到哪块屏就记哪块，主屏也记：只靠坐标的话，主屏变窄后坐标可能落到副屏上
    const dockDisplayId = typeof targetDisplay.id === 'number' ? targetDisplay.id : null;
    const currentOrient = this.deps.store.get().orientation;
    const snap = snapDockToEdge(next, workArea, undefined, currentOrient);
    if (snap.edge === null) {
      this.pendingSnapFrom = null;
      this.updateSettings({ dockEdge: null, dockPosition: snap.dockPosition, dockDisplayId });
    } else {
      const preview = snapPreviewRect(next, currentOrient, workArea, this.dockSizes);
      const dockPosition = preview
        ? { x: Math.round(preview.rect.x), y: Math.round(preview.rect.y) }
        : snap.dockPosition;
      const sameOrient = snap.orientation === currentOrient;
      this.pendingSnapFrom = sameOrient ? next : null;
      this.updateSettings({ dockEdge: snap.edge, orientation: snap.orientation, dockPosition, dockDisplayId });
    }
  }

  private updateSnapPreview(moving: Rect, workArea: Rect, display: Electron.Display): void {
    const s = this.effectiveSettings();
    const preview = snapPreviewRect(moving, s.orientation, workArea, this.dockSizes);
    if (!preview) {
      this.clearSnapPreview(false);
      return;
    }
    const hadEdge = this.edge !== null && !this.edge.isDestroyed();
    const edge = this.ensureEdge('preview');
    if (!hadEdge) this.previewOwnsEdge = !(s.layer === 'autohide' && s.dockEdge !== null);
    if (IS_WIN) setCorners(hwndOf(edge), true);
    this.setWindowBounds(edge, preview.rect, display);
    if (this.snapPreviewEdge !== preview.edge || !edge.isVisible()) {
      edge.webContents.send(IPC.edgeMode, 'preview');
      edge.showInactive();
      if (IS_WIN) this.dock.setAlwaysOnTop(true);
      this.dock.moveTop();
    }
    this.snapPreviewEdge = preview.edge;
  }

  private clearSnapPreview(releaseTempEdge: boolean): void {
    const wasPreview = this.snapPreviewEdge !== null;
    this.snapPreviewEdge = null;
    if (releaseTempEdge && this.previewOwnsEdge) {
      this.destroyEdge();
      return;
    }
    if (!wasPreview || !this.edge || this.edge.isDestroyed()) return;
    this.edge.hide();
    this.edge.webContents.send(IPC.edgeMode, 'line');
    if (IS_WIN) setCorners(hwndOf(this.edge), false);
  }

  private cancelDockAnim(): void {
    if (this.dockAnimTimer) clearTimeout(this.dockAnimTimer);
    this.dockAnimTimer = null;
  }

  private animateDockBounds(from: Rect, to: Rect, display: Electron.Display): void {
    this.cancelDockAnim();
    const startAt = Date.now();
    const step = () => {
      this.dockAnimTimer = null;
      if (this.disposed || this.dockDragging || this.collapsed || !this.dock || this.dock.isDestroyed()) return;
      const t = Math.min(1, (Date.now() - startAt) / DOCK_SNAP_ANIM_MS);
      const eased = 1 - (1 - t) ** 3;
      const cur: Rect = t >= 1
        ? to
        : {
          x: from.x + (to.x - from.x) * eased,
          y: from.y + (to.y - from.y) * eased,
          width: to.width,
          height: to.height,
        };
      this.setWindowBounds(this.dock, cur, display);
      if (t < 1) this.dockAnimTimer = setTimeout(step, DOCK_SNAP_ANIM_FRAME_MS);
      else this.positionNotify();
    };
    this.dockAnimTimer = setTimeout(step, DOCK_SNAP_ANIM_FRAME_MS);
  }

  reportContentSize(wc: WebContents, size: Size): void {
    if (this.dock && wc === this.dock.webContents) {
      if (size.key === 'right/float' && size.height > size.width) this.dockSizes.right = { width: size.width, height: size.height };
      else if (size.key === 'top/float' && size.width > size.height) this.dockSizes.top = { width: size.width, height: size.height };
      // 起拖时会报来另一种朝向的尺寸，只给吸附预览用，不当成小条现在的尺寸
      const { orientation, layer } = this.effectiveSettings();
      if (this.dockDragging && size.key !== dockLayoutKey(orientation, layer)) return;
      this.dockReport = size;
      this.layout();
    } else if (this.card && !this.card.isDestroyed() && wc === this.card.webContents) {
      this.cardReport = size;
      this.positionCard();
    } else if (this.isNotifySender(wc) && size.key === 'notify') {
      this.notifyHeight = size.height;
      this.positionNotify();
    } else if (this.settingsWin && !this.settingsWin.isDestroyed() && wc === this.settingsWin.webContents) {
      this.sizeSettings(size.height);
    }
  }

  private reportKeyForLog(): string {
    // 报告来自界面，日志只接受已知的摆法，不写入任意文本。
    if (!this.dockReport) return '无';
    const { key } = this.dockReport;
    return /^(right|top)\/(float|appbar)$/.test(key) ? key : '无效';
  }

  private logLayoutSkip(reason: string): void {
    if (!(IS_WIN || IS_MAC) || this.lastLayoutSkip === reason) return;
    this.lastLayoutSkip = reason;
    this.deps.log(`跳过小条布局，${reason}`);
  }

  layout(): void {
    if (this.disposed) return this.logLayoutSkip('窗口管理器已释放');
    if (!this.dock || this.dock.isDestroyed() || !this.ready.dock) return this.logLayoutSkip('小条没就绪');
    if (this.dockDragging) return;
    const s = this.effectiveSettings();
    const d = this.display();
    const sf = d.scaleFactor;
    const autohide = s.layer === 'autohide' && s.dockEdge !== null;

    if (!autohide) {
      this.stopAutohide();
      this.destroyEdge();
    } else if (!this.collapsed) {
      this.edge?.hide();
    }

    if (IS_WIN && s.layer === 'appbar') {
      this.cancelDockAnim();
      this.pendingSnapFrom = null;
      const hwnd = hwndOf(this.dock);
      this.appbar ??= new AppBar(hwnd);
      if (!this.appbar.register()) {
        this.deps.log('停靠栏注册失败，改成浮在最上面');
      } else {
        const monitor = screen.dipToScreenRect(null, d.bounds);
        const thickness = Math.round((s.orientation === 'right' ? DOCK_WIDTH : DOCK_HEIGHT) * sf);
        const px = this.appbar.place(s.orientation === 'right' ? ABE_RIGHT : ABE_TOP, monitor, thickness);
        if (px) {
          setWindowRectPx(hwnd, px);
          this.dockRect = screen.screenToDipRect(null, px);
          setCorners(hwnd, false);
          this.lastLayoutSkip = null;
          this.showDock();
          this.positionCard();
          this.positionNotify();
          return;
        }
      }
    } else if (this.appbar?.registered) {
      this.appbar.remove();
      this.appbarFullscreen = false;
      this.dock.setAlwaysOnTop(true);
    }

    if (IS_MAC) {
      const watchEdge = s.layer !== 'appbar' && this.needsMacChromeWatch(d, s.dockEdge) ? s.dockEdge : null;
      if (watchEdge !== this.macChromeWatchedEdge) {
        this.macChromeWatchedEdge = watchEdge;
        this.clearMacChromePreempt();
        if (watchEdge === null) {
          this.stopMacChromeWatch();
          this.macChrome = { ...DEFAULT_MAC_CHROME };
        } else {
          this.macChromeHotUntil = Date.now() + MAC_CHROME_HOT_MS;
          void this.refreshMacChrome(!this.collapsed);
        }
      }
    }

    const area = this.dockWorkArea(d);
    const key = dockLayoutKey(s.orientation, s.layer);
    const report = this.dockReport;
    if (!report || report.key !== key) {
      this.pauseNotify();
      if (!this.collapsed && this.dockRect) this.showDock();
      return this.logLayoutSkip(`等尺寸报告 当前=${key} 已有=${this.reportKeyForLog()}`);
    }
    this.lastLayoutSkip = null;
    const rect = s.layer === 'appbar'
      ? floatingDockRect(s.orientation, area, report)
      : floatingDockRect(s.orientation, area, report, s.dockEdge, s.dockPosition);
    this.cancelDockAnim();
    const snapFrom = this.pendingSnapFrom;
    this.pendingSnapFrom = null;
    this.dockRect = rect;
    const canSlide = Boolean(
      snapFrom && !this.collapsed && this.dock.isVisible() &&
      Math.abs(snapFrom.width - rect.width) < 1 && Math.abs(snapFrom.height - rect.height) < 1 &&
      Math.hypot(rect.x - snapFrom.x, rect.y - snapFrom.y) > 1,
    );
    if (canSlide && snapFrom) this.animateDockBounds(snapFrom, rect, d);
    else this.setWindowBounds(this.dock, rect, d);
    if (IS_WIN) setCorners(hwndOf(this.dock), true);

    if (autohide) {
      const edge = this.ensureEdge();
      this.startAutohide();
      if (this.collapsed) {
        this.pauseNotify();
        this.hideHover();
        this.dock.hide();
        const line = edgeWindowRect(s.orientation, d.bounds, area, s.dockEdge, this.dockRect);
        if (IS_WIN) setCorners(hwndOf(edge), false);
        this.setWindowBounds(edge, line, d);
        edge.webContents.send(IPC.edgeMode, 'line');
        edge.webContents.send(IPC.settingsChanged, this.effectiveSettings());
        edge.showInactive();
        this.syncMacChromeWatch();
        return;
      }
    }
    this.showDock();
    this.positionCard();
    this.positionNotify();
    this.syncMacChromeWatch();
  }

  private showDock(): void {
    if (this.dock.isVisible()) return;
    this.dock.showInactive();
    if (IS_WIN && this.effectiveSettings().layer !== 'appbar') {
      this.dock.setAlwaysOnTop(true);
      this.dock.moveTop();
    } else if (IS_MAC) {
      // macOS 上不能裸调 setAlwaysOnTop(true)（会把层级降回 floating，导致全屏空间呼不出），
      // 须重申 modal-panel 与全工作区可见后再置顶。
      this.configureMacOverlay(this.dock, 'modal-panel');
      this.dock.moveTop();
    }
    // 隐藏后再显示时重设一次磨砂（系统重建窗口表面后模糊可能丢）
    this.refreshGlass('重新显示');
  }

  // ---------- 悬停卡 ----------

  hoverEnter(id: HoverId, rect: AnchorRect): void {
    if (this.dockDragging || this.hover?.pinned) return;
    this.clearHideTimer();
    this.setHover({ id, pinned: false }, rect);
  }

  hoverLeave(): void {
    if (this.hover?.pinned) return;
    this.scheduleHide();
  }

  cardPointer(inside: boolean): void {
    this.cardPointerInside = inside;
    if (inside) this.clearHideTimer();
    else if (!this.hover?.pinned) this.scheduleHide();
  }

  /** 点一下固定住悬停卡；再点同一家、点空白处或按 Esc 收起（设计稿 draft-5）。 */
  togglePin(id: HoverId, rect: AnchorRect): void {
    if (this.dockDragging) return;
    this.clearHideTimer();
    if (this.hover?.pinned && this.hover.id === id) this.unpin();
    else this.setHover({ id, pinned: true }, rect);
  }

  unpin(): void {
    this.hideHover();
  }

  private setHover(h: NonNullable<HoverState>, rect: AnchorRect): void {
    // 退出时悬停卡先销毁，小条的悬停事件可能还在路上：再建一张卡，等它加载好时小条已经没了，会抛异常
    if (this.disposed) return;
    this.pauseNotify();
    const changedId = this.hover?.id !== h.id;
    this.hover = h;
    this.anchor = rect;
    const existed = this.card !== null && !this.card.isDestroyed();
    const card = this.ensureCard();
    if (changedId) this.cardReport = null; // 等卡按新的一家报告尺寸再摆
    if (existed && this.cardSnapshotDirty && this.snapshot) {
      this.cardSnapshotDirty = false;
      card.webContents.send(IPC.snapshot, this.snapshot);
    }
    this.broadcast(IPC.hover, this.hover, existed ? ['dock', 'card'] : ['dock']);
    this.positionCard();
  }

  private hideHover(restoreNotify = true): void {
    this.clearHideTimer();
    if (this.hover === null && !this.card?.isVisible()) return;
    this.hover = null;
    this.anchor = null;
    this.cardShownRect = null;
    if (this.card && !this.card.isDestroyed()) {
      this.card.hide();
      this.scheduleCardDestroy();
    }
    this.broadcast(IPC.hover, null, ['dock', 'card']);
    if (restoreNotify) this.positionNotify();
  }

  private scheduleHide(): void {
    this.clearHideTimer();
    this.hideTimer = setTimeout(() => {
      if (!this.cardPointerInside && !this.hover?.pinned) this.hideHover();
    }, HOVER_HIDE_DELAY);
  }

  private clearHideTimer(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private positionCard(): void {
    if (!this.card || this.card.isDestroyed() || !this.ready.card) return;
    if (!this.hover || !this.anchor || !this.dockRect || !this.dock.isVisible()) {
      if (this.card.isVisible()) this.card.hide();
      return;
    }
    const r = this.cardReport;
    if (!r || r.key !== this.hover.id) return;
    const s = this.effectiveSettings();
    const d = this.display();
    const rect = cardRect(s.orientation, this.dockRect, this.anchor, r, this.dockWorkArea(d), s.layer === 'appbar' ? undefined : s.dockEdge);
    this.setWindowBounds(this.card, rect, d);
    this.cardShownRect = rect;
    if (!this.card.isVisible()) {
      this.card.showInactive();
      this.refreshGlass('重新显示');
    }
    this.card.moveTop();
  }

  // ---------- 新版本提醒 ----------

  setUpdateAvailable(version: string | null): void {
    if (this.updateAvailable === version) return;
    this.updateAvailable = version;
    this.broadcast(IPC.updateAvailable, version, ['dock', 'notify']);
    if (version === null) this.hideUpdateNotify();
    this.deps.onMenuChanged();
  }

  private resetGearForLayout(): void {
    this.gear = null;
    if (!this.notifyVersion) return;
    // 顶部停靠占满屏宽，立即按小条右端摆会闪到屏幕最右边。只让已有的提醒等新齿轮位置。
    this.pauseNotify();
    this.clearNotifyGearTimer();
    this.notifyGearTimer = setTimeout(() => {
      this.notifyGearTimer = null;
      this.positionNotify();
    }, NOTIFY_GEAR_WAIT_MS);
  }

  private clearNotifyGearTimer(): void {
    if (this.notifyGearTimer) clearTimeout(this.notifyGearTimer);
    this.notifyGearTimer = null;
  }

  reportGearRect(rect: AnchorRect): void {
    this.clearNotifyGearTimer();
    this.gear = rect;
    this.positionNotify();
  }

  /** 每次静默检查至多调用一次。挂起只保留这次要提醒的版本，恢复标记不会调用这里。 */
  showUpdateNotify(version: string): void {
    const s = this.effectiveSettings();
    if (this.disposed || !s.autoCheckUpdates || !s.notifyOnUpdate ||
        version !== this.updateAvailable || version === this.notifyVersion) return;
    this.notifyVersion = version;
    this.positionNotify();
  }

  hideUpdateNotify(): void {
    this.clearNotifyGearTimer();
    const win = this.notify;
    this.notify = null;
    this.notifyVersion = null;
    this.notifyHeight = null;
    this.notifyShownRect = null;
    this.ready.notify = false;
    if (win && !win.isDestroyed()) win.destroy();
  }

  private pauseNotify(): void {
    this.notifyShownRect = null;
    if (this.notify && !this.notify.isDestroyed() && this.notify.isVisible()) this.notify.hide();
  }

  private positionNotify(): void {
    if (!this.notifyVersion || this.disposed || this.notifyGearTimer) return;
    const s = this.effectiveSettings();
    if (!s.autoCheckUpdates || !s.notifyOnUpdate || !this.dockRect || this.collapsed || this.dockDragging || this.dockAnimTimer || this.hover ||
        (s.layer === 'appbar' && this.appbarFullscreen) || !this.dock.isVisible() ||
        (s.layer !== 'appbar' && this.dockReport?.key !== dockLayoutKey(s.orientation, s.layer))) {
      this.pauseNotify();
      return;
    }
    if (!this.notify) {
      const win = this.makeGlassWindow('notify', false);
      this.notify = win;
      if (IS_MAC) this.configureMacOverlay(win, 'modal-panel');
      win.once('ready-to-show', () => {
        if (this.notify !== win || win.isDestroyed()) return;
        this.ready.notify = true;
        this.refreshGlass('创建窗口');
        this.positionNotify();
      });
      win.on('closed', () => {
        if (this.notify === win) this.hideUpdateNotify();
      });
    }
    const win = this.notify;
    if (!this.ready.notify || this.notifyHeight === null || win.isDestroyed()) return;
    const display = this.display();
    const rect = notifyCardRect(s.orientation, this.dockRect, this.gear, this.notifyHeight,
      this.dockWorkArea(display), s.layer === 'appbar' ? undefined : s.dockEdge);
    this.setWindowBounds(win, rect, display);
    this.notifyShownRect = rect;
    if (!win.isVisible()) {
      win.showInactive();
      this.refreshGlass('重新显示');
      win.moveTop();
    }
  }

  // ---------- 自动隐藏 ----------

  reportKeyboardFocus(on: boolean): void {
    this.keyboardFocus = on;
  }

  private isPowerPaused(): boolean {
    return this.suspended || this.screenLocked;
  }

  private powerChanged(event: string): void {
    if (IS_WIN || IS_MAC) this.deps.log(`电源通知 ${event} suspended=${this.suspended} screenLocked=${this.screenLocked}`);
    if (!(IS_WIN || IS_MAC) || this.disposed) return;
    if (!this.isPowerPaused()) return this.stopPowerRecheck();
    if (this.powerRecheckTimer) return;

    // 电源/锁屏通知可能漏发或乱序（如唤醒后才送达暂停通知）。仅在确认未锁屏且近期有活动时解除暂停。
    this.powerRecheckTimer = setInterval(() => {
      if (this.disposed || !this.isPowerPaused()) return this.stopPowerRecheck();
      let active: boolean;
      let source: string;
      if (IS_WIN) {
        // Windows 漏掉解锁通知时 Chromium 的锁屏缓存也可能没更新，优先用实时会话状态。
        const locked = isSessionLocked();
        if (locked === true) return;
        if (locked === null && !this.loggedSessionFallback) {
          this.loggedSessionFallback = true;
          this.deps.log('会话锁定状态查询失败，改用 getSystemIdleState');
        }
        active = locked === null
          ? powerMonitor.getSystemIdleState(POWER_RECHECK_IDLE_SECONDS) === 'active'
          : powerMonitor.getSystemIdleTime() < POWER_RECHECK_IDLE_SECONDS;
        source = locked === null ? 'getSystemIdleState' : '会话查询';
      } else {
        // macOS 上 Chromium 的 getSystemIdleState 直接查询 CoreGraphics 会话锁屏状态与实时 HID 空闲时间，不依赖缓存通知。
        active = powerMonitor.getSystemIdleState(POWER_RECHECK_IDLE_SECONDS) === 'active';
        source = 'getSystemIdleState';
      }
      if (!active) return;
      this.deps.log(`电源自愈，清除前 suspended=${this.suspended} screenLocked=${this.screenLocked} 依据=${source}`);
      this.suspended = false;
      this.screenLocked = false;
      this.cachedDisplay = null;
      this.deps.onPowerRecovered?.();
      this.layout();
      this.stopPowerRecheck();
      // 布局成功且已恢复自动隐藏时，立即检查一次鼠标是否已在细线上。
      if (this.autohideTimer) this.autohideTick();
    }, POWER_RECHECK_MS);
  }

  private stopPowerRecheck(): void {
    if (this.powerRecheckTimer) clearInterval(this.powerRecheckTimer);
    this.powerRecheckTimer = null;
  }

  private autohideDelay(): number {
    if (!this.collapsed || this.hotSince !== null) return AUTOHIDE_POLL_MS;
    return this.autohideIdle ? AUTOHIDE_IDLE_POLL_MS : AUTOHIDE_COLLAPSED_POLL_MS;
  }

  private clearAutohideIdle(): void {
    this.lastCursor = null;
    this.cursorStillSince = null;
    this.autohideIdle = false;
  }

  private startAutohide(): void {
    if (this.disposed || this.isPowerPaused()) return;
    const delay = this.autohideDelay();
    if (this.autohideTimer && this.autohideDelayMs === delay) return;
    if (this.autohideTimer) clearTimeout(this.autohideTimer);
    this.autohideDelayMs = delay;
    this.autohideTimer = setTimeout(() => {
      this.autohideTimer = null;
      this.autohideDelayMs = 0;
      this.autohideTick();
    }, delay);
  }

  /** 睡眠或锁屏时只暂停轮询并清掉悬停计时，保留当前的展开/收起状态。 */
  private pauseAutohide(): void {
    if (this.autohideTimer) clearTimeout(this.autohideTimer);
    this.autohideTimer = null;
    this.autohideDelayMs = 0;
    this.hotSince = null;
    this.leaveSince = null;
    this.clearAutohideIdle();
    this.stopMacChromeWatch();
  }

  private stopAutohide(): void {
    this.pauseAutohide();
    this.collapsed = false;
  }

  /** 设置窗口开着、菜单开着、悬停卡固定着、键盘焦点在小条上时都不收（设计稿 draft-5、Gemini 审稿第 5、6 条）。 */
  private isBusy(): boolean {
    // 设置窗口一开始创建就算「忙」，不等它显示出来（审查第 1 轮第 9 条：显示得慢时小条会先收回去）
    const settingsOpen = this.settingsWin !== null && !this.settingsWin.isDestroyed();
    return this.dockDragging !== null || this.menuOpen || settingsOpen || Boolean(this.hover?.pinned) || (this.keyboardFocus && this.dock.isFocused());
  }

  private autohideTick(): void {
    if (this.disposed || this.isPowerPaused()) return;
    const s = this.deps.store.get();
    if (s.layer !== 'autohide' || s.dockEdge === null) {
      if (this.collapsed) this.expand();
      else this.stopAutohide();
      return;
    }
    const d = this.cachedDisplay ?? this.display();
    const p = screen.getCursorScreenPoint();
    const now = Date.now();
    if (IS_WIN || IS_MAC) this.lastAutohideTickAt = now;
    if (this.collapsed) {
      if (inHotZone(s.orientation, p, d.bounds, this.dockWorkArea(d), s.dockEdge, this.dockRect)) {
        this.clearAutohideIdle();
        this.hotSince ??= now;
        if (now - this.hotSince >= AUTOHIDE_SHOW_DELAY) this.expand();
      } else {
        this.hotSince = null;
        if (IS_WIN || IS_MAC) {
          const { x, y, width, height } = d.bounds;
          const dist = { left: p.x - x, right: x + width - p.x, top: p.y - y, bottom: y + height - p.y }[s.dockEdge];
          if (this.lastCursor && this.lastCursor.x === p.x && this.lastCursor.y === p.y) {
            this.cursorStillSince ??= now;
          } else {
            this.lastCursor = { x: p.x, y: p.y };
            this.cursorStillSince = null;
          }
          this.autohideIdle = dist >= AUTOHIDE_NEAR_EDGE_PX
            && this.cursorStillSince !== null
            && now - this.cursorStillSince >= AUTOHIDE_STILL_AFTER_MS;
        }
      }
      this.startAutohide();
      return;
    }
    this.clearAutohideIdle();
    if (!this.dockRect) {
      this.startAutohide();
      return;
    }
    const card = this.card && !this.card.isDestroyed() && this.card.isVisible() ? this.cardShownRect : this.notifyShownRect;
    if (this.isBusy() || inSafeZone(s.orientation, p, this.dockRect, d.bounds, card, s.dockEdge)) {
      this.leaveSince = null;
      this.startAutohide();
      return;
    }
    this.leaveSince ??= now;
    if (now - this.leaveSince >= AUTOHIDE_HIDE_DELAY) this.collapse();
    this.startAutohide();
  }

  private expand(): void {
    this.collapsed = false;
    this.hotSince = null;
    this.leaveSince = null;
    this.flushDockSnapshot();
    if (IS_MAC && this.macChromeWatchedEdge) {
      this.clearMacChromePreempt();
      this.macChromeLeftEdge = false;
      const now = Date.now();
      this.macChromeHotUntil = now + MAC_CHROME_HOT_MS;
      // 顶边自动隐藏时，如果光标已经抵到屏幕最顶（y <= bounds.y），macOS 菜单栏已经在下拉，展开即直接让到菜单栏下方。
      if (this.macChromeWatchedEdge === 'top' && !this.macChrome.menuBarVisible) {
        const d = this.cachedDisplay ?? this.display();
        if (screen.getCursorScreenPoint().y <= d.bounds.y) {
          this.macChromePreemptEdge = 'top';
          this.macChromePreemptUntil = now + MAC_CHROME_PREEMPT_HOLD_MS;
        }
      }
      void this.refreshMacChrome(true);
    }
    this.layout();
  }

  private collapse(): void {
    this.cancelDockAnim();
    this.pendingSnapFrom = null;
    this.collapsed = true;
    this.leaveSince = null;
    this.keyboardFocus = false;
    this.clearMacChromePreempt();
    this.layout();
  }

  // ---------- 磨砂 ----------

  private scheduleGlass(reason: string): void {
    if (this.glassTimer) clearTimeout(this.glassTimer);
    this.glassTimer = setTimeout(() => this.refreshGlass(reason), GLASS_DEBOUNCE_MS);
  }

  /** 判断能不能用磨砂，并对已创建的磨砂窗口重设一次。状态变了就告诉界面、记日志。 */
  refreshGlass(reason: string): void {
    if (this.disposed) return;
    const s = this.effectiveSettings();
    const reducedTransparency = Boolean((nativeTheme as { prefersReducedTransparency?: boolean }).prefersReducedTransparency);
    let status = decideGlass({
      forced: s.glassMode === 'fallback',
      isDarwin: IS_MAC,
      windowsBuild: IS_WIN ? windowsBuildOf(release()) : 0,
      highContrast: nativeTheme.shouldUseHighContrastColors,
      transparencyEnabled: IS_WIN ? isTransparencyEnabled() : !reducedTransparency,
      energySaver: IS_WIN ? isEnergySaverOn() : false,
    });
    const wins: Array<[BrowserWindow, boolean, boolean]> = [
      [this.dock, this.ready.dock, s.layer !== 'appbar'],
    ];
    if (this.card && !this.card.isDestroyed()) wins.push([this.card, this.ready.card, true]);
    if (this.notify && !this.notify.isDestroyed()) wins.push([this.notify, this.ready.notify, true]);
    if (this.dashWin && !this.dashWin.isDestroyed()) wins.push([this.dashWin, this.dashReady, true]);
    if (this.settingsWin && !this.settingsWin.isDestroyed()) wins.push([this.settingsWin, this.settingsReady, true]);
    if (IS_WIN) {
      for (const [win, ready, round] of wins) {
        if (!win || win.isDestroyed() || !ready) continue;
        const hwnd = hwndOf(win);
        if (status.mode === 'frosted') status = afterApply(status, enableFrosted(hwnd));
        else disableFrosted(hwnd);
        setCorners(hwnd, round);
      }
      // 小条接口失败时，悬停卡也一起走退路，两边样子一致
      if (status.mode === 'fallback') for (const [win, ready] of wins) if (win && !win.isDestroyed() && ready) disableFrosted(hwndOf(win));
    } else if (IS_MAC) {
      const vib = status.mode === 'frosted' ? 'under-window' : null;
      for (const [win, ready] of wins) {
        if (!win || win.isDestroyed() || !ready) continue;
        win.setVibrancy?.(vib);
      }
    }

    const changed = JSON.stringify(status) !== JSON.stringify(this.glass);
    this.glass = status;
    if (changed || reason === '创建窗口') {
      const osLabel = IS_MAC ? 'macOS' : IS_WIN ? 'Windows' : process.platform;
      this.deps.log(`玻璃：${describeGlass(status)}；${osLabel} ${release()}；原因：${reason}`);
    }
    if (changed) this.broadcast(IPC.glassStatus, status);
  }

  // ---------- 设置窗口 ----------

  private logDockState(): void {
    const { layer, orientation } = this.effectiveSettings();
    const visible = (win: BrowserWindow | null) => !!win && !win.isDestroyed() && win.isVisible();
    const metrics = (d: Electron.Display | null) => d && { bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor };
    const sessionLocked = IS_WIN
      ? isSessionLocked()
      : (() => {
        const state = powerMonitor.getSystemIdleState?.(POWER_RECHECK_IDLE_SECONDS) ?? 'unknown';
        return state === 'locked' ? true : state === 'unknown' ? null : false;
      })();
    this.deps.log(`打开设置前的小条诊断 ${JSON.stringify({
      layer, orientation, collapsed: this.collapsed, suspended: this.suspended, screenLocked: this.screenLocked,
      sessionLocked, disposed: this.disposed,
      autohideTimer: this.autohideTimer !== null, autohideDelayMs: this.autohideDelayMs,
      lastTickAgoMs: this.lastAutohideTickAt === null ? null : Date.now() - this.lastAutohideTickAt,
      powerRecheckTimer: this.powerRecheckTimer !== null,
      reportKey: this.reportKeyForLog(), layoutKey: dockLayoutKey(orientation, layer),
      edgeVisible: visible(this.edge), dockVisible: visible(this.dock),
      cachedDisplay: metrics(this.cachedDisplay), primaryDisplay: metrics(screen.getPrimaryDisplay()),
    })}`);
  }

  openSettings(tab?: SettingsTab, reveal?: UpdateReveal): void {
    this.hideUpdateNotify();
    if (reveal) tab = 'general';
    if (IS_WIN || IS_MAC) this.logDockState();
    if (this.settingsWin && !this.settingsWin.isDestroyed()) {
      if (tab) this.settingsWin.webContents.send(IPC.settingsTab, tab);
      if (reveal) this.settingsWin.webContents.send(IPC.updateReveal, reveal);
      if (!this.settingsShown) return;
      if (this.settingsWin.isMinimized()) this.settingsWin.restore();
      this.settingsWin.show();
      this.settingsWin.focus();
      return;
    }
    const w = new BrowserWindow({
      width: SETTINGS_WIDTH,
      height: SETTINGS_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: IS_MAC,
      ...(IS_MAC ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const, roundedCorners: true } : { icon: trayIcon() }),
      title: 'TokenDock 设置',
      webPreferences: this.webPreferences(),
    });
    this.settingsWin = w;
    this.settingsReady = false;
    this.settingsShown = false;
    this.guard(w.webContents);
    this.closeOnCrash(w, 'settings');
    // 从仪表盘的「去设置里填单价」打开时，地址里带上 tab，界面一挂上就是模型价格页
    this.deps.load(w, 'settings', reveal ? { tab: 'general', reveal } : tab ? { tab } : undefined);
    w.once('ready-to-show', () => {
      this.settingsReady = true;
      this.refreshGlass('打开设置');
    });
    w.on('restore', () => this.scheduleGlass('设置还原'));
    w.on('show', () => this.scheduleGlass('设置出现'));
    // 界面报告高度后再显示；万一没报告，半秒后按默认高度照样居中显示
    setTimeout(() => {
      if (this.settingsWin === w && !this.settingsShown) this.sizeSettings(SETTINGS_HEIGHT);
    }, 500);
    w.on('closed', () => {
      this.settingsWin = null;
      this.settingsReady = false;
      this.deps.store.flush();
      if (this.previewTransparency !== null) {
        this.previewTransparency = null;
        this.broadcast(IPC.settingsChanged, this.effectiveSettings(), ['dock', 'card', 'notify']);
      }
    });
    // 自动隐藏时打开设置：小条展开并保持，拖滑块能看到效果（Gemini 审稿第 5 条）
    if (this.deps.store.get().layer === 'autohide' && this.collapsed) this.expand();
  }

  private sizeSettings(height: number): void {
    const w = this.settingsWin;
    if (!w || w.isDestroyed()) return;
    const h = Math.ceil(height);
    const current = this.settingsShown ? w.getBounds() : null;
    const wa = (current ? screen.getDisplayMatching(current) : this.display()).workArea;
    const bounds = { width: SETTINGS_WIDTH, height: Math.min(h, wa.height - 16) };
    if (!current) {
      w.setBounds({ ...bounds, x: Math.round(wa.x + (wa.width - bounds.width) / 2), y: Math.round(wa.y + (wa.height - bounds.height) / 2) });
      this.showSettings();
    } else {
      // 磨砂（透明）窗口在 Windows 上最小最大尺寸被锁在当前大小，setSize 缩不回去、底下露出第二道框；setBounds 不受限（第 21 轮验收，待办第 24 条）
      // 窗口已显示后长高（「更新」一节异步挂上、从模型价格页切回）：底边不许出工作区，往上挪（第 24 轮验收）
      const { x, y } = current;
      w.setBounds({ x, y: Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - 8 - bounds.height)), ...bounds });
    }
  }

  private showSettings(): void {
    const w = this.settingsWin;
    if (!w || w.isDestroyed() || this.settingsShown) return;
    this.settingsShown = true;
    if (this.deps.store.get().layer === 'autohide' && this.collapsed) this.expand();
    w.show();
    w.focus();
  }

  closeSettings(): void {
    if (this.settingsWin && !this.settingsWin.isDestroyed()) this.settingsWin.close();
  }

  // ---------- 仪表盘（第二期：R-005、R-019） ----------

  /** 打开仪表盘；已经开着（或最小化了）就还原、提到前面、给焦点。 */
  openDashboard(): void {
    const existing = this.dashWin;
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
    const wa = this.display().workArea;
    const saved = this.deps.store.get().dashboardBounds;
    const bounds = this.clampDash(saved ?? {
      width: DASH_DEFAULT.width,
      height: DASH_DEFAULT.height,
      x: Math.round(wa.x + (wa.width - DASH_DEFAULT.width) / 2),
      y: Math.round(wa.y + (wa.height - DASH_DEFAULT.height) / 2),
    });
    const min = this.dashMin(screen.getDisplayMatching(bounds).workArea);
    const w = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      // 透明窗口没有原生边框；改大小靠界面四边的拖动区（dashboardResize），这里只是让 setBounds 能改尺寸
      resizable: true,
      thickFrame: false,
      maximizable: false,
      fullscreenable: false,
      minimizable: true,
      hasShadow: IS_MAC,
      minWidth: min.width,
      minHeight: min.height,
      ...(IS_MAC ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const, roundedCorners: true } : { icon: trayIcon() }),
      title: 'TokenDock 仪表盘',
      webPreferences: this.webPreferences(),
    });
    // 混合缩放时在副屏上新建的窗口会大几个像素，再设一次就准了
    w.setBounds(bounds);
    this.dashWin = w;
    this.dashReady = false;
    this.guard(w.webContents);
    this.closeOnCrash(w, 'dashboard');
    this.deps.load(w, 'dashboard');
    w.once('ready-to-show', () => {
      this.dashReady = true;
      this.refreshGlass('打开仪表盘');
      w.show();
      w.focus();
    });
    // 最小化后还原、重新出现时，Windows 有时会丢掉模糊，重开一次（第 04 轮 PLAN.md 2.2）
    w.on('restore', () => this.scheduleGlass('仪表盘还原'));
    w.on('show', () => this.scheduleGlass('仪表盘出现'));
    w.on('moved', () => this.saveDashBounds());
    w.on('resized', () => this.saveDashBounds());
    // 关窗前马上记一次（审查第 1 轮第 12 条：拖完 300 毫秒内关掉会丢掉新大小）；最小化时也取正常状态的位置
    w.on('close', () => {
      if (this.dashSaveTimer) clearTimeout(this.dashSaveTimer);
      this.dashSaveTimer = null;
      this.deps.store.update({ dashboardBounds: this.dashBoundsToSave(w) });
    });
    w.on('closed', () => {
      this.dashWin = null;
      this.dashReady = false;
      this.dashResize = null;
      this.dashMinHeight = DASH_MIN.height;
      this.deps.store.flush();
    });
  }

  dashboardAction(action: DashboardAction): void {
    const w = this.dashWin;
    if (!w || w.isDestroyed()) return;
    if (action === 'minimize') w.minimize();
    else w.close();
  }

  /**
   * 概览报上来全部放下需要多高：设成窗口的最小高度（最小尺寸就是为了让概览一屏放全）。
   * 窗口比它矮就往下长高，放不下时往上挪；工作区本身不够高时以工作区为准，概览里再滚。
   */
  dashboardMinHeight(height: number): void {
    const w = this.dashWin;
    if (!w || w.isDestroyed()) return;
    const area = screen.getDisplayMatching(w.getBounds()).workArea;
    const min = Math.min(Math.max(DASH_MIN.height, Math.ceil(height)), area.height);
    if (min === this.dashMinHeight) return;
    this.dashMinHeight = min;
    w.setMinimumSize(this.dashMin(area).width, min);
    if (w.isMinimized()) return;
    const b = w.getBounds();
    if (b.height < min) w.setBounds(this.clampDash(b));
  }

  /** 拖边框改大小：按下记下起点，移动时按位移改窗口，松开时记住大小（不小于最小尺寸，不超出工作区）。 */
  dashboardResize(edge: ResizeEdge, phase: 'start' | 'move' | 'end', x: number, y: number): void {
    const w = this.dashWin;
    if (!w || w.isDestroyed()) return;
    if (phase === 'start') {
      // 用窗口所在那块屏的工作区（审查第 1 轮第 12 条：在副屏上拖不能把窗口夹回主屏）
      const bounds = w.getBounds();
      const area = screen.getDisplayMatching(bounds).workArea;
      this.dashResize = { edge, x, y, bounds, area };
      // 窗口可能刚从另一块屏拖过来，最小尺寸按现在这块屏重设
      const min = this.dashMin(area);
      w.setMinimumSize(min.width, min.height);
      return;
    }
    const r = this.dashResize;
    if (!r) return;
    if (phase === 'end') {
      this.dashResize = null;
      this.saveDashBounds();
      return;
    }
    const min = this.dashMin(r.area);
    const next = resizeDash(r.bounds, r.edge, Math.round(x - r.x), Math.round(y - r.y), r.area, min);
    // 拖左右边时概览会要得更高（格子变大），高度跟着补上
    w.setBounds(next.height < min.height ? this.clampDash(next) : next);
  }

  /** 仪表盘在这块屏上的最小尺寸：工作区比它还小时以工作区为准。 */
  private dashMin(area: Rect): { width: number; height: number } {
    return { width: Math.min(DASH_MIN.width, area.width), height: Math.min(this.dashMinHeight, area.height) };
  }

  /** 夹到窗口所在那块屏的工作区里：不比最小尺寸小、不比工作区大，整个窗口都在工作区里。 */
  private clampDash(b: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } {
    const wa = screen.getDisplayMatching(b).workArea;
    const width = Math.min(Math.max(b.width, DASH_MIN.width), wa.width);
    const height = Math.min(Math.max(b.height, this.dashMinHeight), wa.height);
    const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width);
    const y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height);
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }

  private saveDashBounds(): void {
    if (this.dashSaveTimer) clearTimeout(this.dashSaveTimer);
    this.dashSaveTimer = setTimeout(() => {
      const w = this.dashWin;
      if (!w || w.isDestroyed() || w.isMinimized()) return;
      this.deps.store.update({ dashboardBounds: this.dashBoundsToSave(w) });
    }, 300);
  }

  /** 窄屏上窗口可以小于最小尺寸，但设置只认不小于最小尺寸的记录：补足再存，下次打开时按那块屏夹回去。 */
  private dashBoundsToSave(w: BrowserWindow): Rect {
    const { x, y, width, height } = w.getNormalBounds();
    return { x, y, width: Math.max(width, DASH_MIN.width), height: Math.max(height, DASH_MIN.height) };
  }

  /** 价格表或手填单价变了：仪表盘、设置重查。 */
  notifyPricingChanged(): void {
    this.broadcast(IPC.pricingChanged, null, ['dashboard', 'settings']);
  }

  // ---------- 菜单 ----------

  menuTemplate(): MenuItemConstructorOptions[] {
    const s = this.effectiveSettings();
    const layer = (value: Settings['layer'], label: string): MenuItemConstructorOptions => ({
      label, type: 'radio', checked: s.layer === value, click: () => this.updateSettings({ layer: value }),
    });
    const orient = (value: Settings['orientation'], label: string): MenuItemConstructorOptions => ({
      label, type: 'radio', checked: (s.layer === 'appbar' ? s.orientation : s.dockEdge) === value,
      click: () => this.updateSettings({ orientation: value, dockEdge: value, dockPosition: null }),
    });
    return [
      ...(this.updateAvailable ? [
        { label: `发现新版本 ${this.updateAvailable}…`, click: () => this.openSettings('general', 'focus') },
        { type: 'separator' as const },
      ] : []),
      { label: '打开仪表盘', click: () => this.openDashboard() },
      { label: '立即刷新', click: () => void this.deps.refreshNow() },
      { label: '设置…', click: () => this.openSettings() },
      { type: 'separator' },
      { label: '显示方式', enabled: false },
      layer('topmost', '悬浮窗口'),
      ...(IS_MAC ? [] : [layer('appbar', '停靠屏幕边缘')]),
      layer('autohide', '靠边时自动隐藏'),
      { type: 'separator' },
      { label: '位置', enabled: false },
      orient('right', '屏幕右侧'),
      orient('top', '屏幕顶部'),
      ...(s.layer !== 'appbar' ? [{
        label: s.dockEdge === null ? '回边居中' : '居中对齐',
        enabled: s.dockEdge === null || s.dockPosition !== null,
        click: () => this.updateSettings(
          s.dockEdge === null
            ? { dockEdge: s.orientation, dockPosition: null }
            : { dockPosition: null },
        ),
      }] : []),
      { type: 'separator' },
      { label: '退出 TokenDock', click: () => this.deps.quit() },
    ];
  }

  showContextMenu(): void {
    const menu = Menu.buildFromTemplate(this.menuTemplate());
    menu.on('menu-will-show', () => {
      this.menuOpen = true;
    });
    menu.on('menu-will-close', () => {
      this.menuOpen = false;
    });
    menu.popup({ window: this.dock });
  }

  // ---------- 广播、退出 ----------

  sendToSettings(channel: string, payload: unknown): void {
    this.broadcast(channel, payload, ['settings']);
  }

  private broadcast(channel: string, payload: unknown, only?: ViewName[]): void {
    const targets: Array<[ViewName, BrowserWindow | null]> = [
      ['dock', this.dock],
      ['card', this.card],
      ['notify', this.notify],
      ['edge', this.edge],
      ['settings', this.settingsWin],
      ['dashboard', this.dashWin],
    ];
    for (const [view, win] of targets) {
      if (only && !only.includes(view)) continue;
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    }
  }

  /** 所有退出路径都调：先把屏幕边还给系统。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (IS_WIN || IS_MAC) {
      this.deps.log('释放窗口管理器 dispose');
      this.stopPowerRecheck();
      this.destroyEdge();
    }
    if (IS_MAC && this.spaceSubId !== null) {
      systemPreferences?.unsubscribeWorkspaceNotification?.(this.spaceSubId);
      this.spaceSubId = null;
    }
    if (this.dockReloadTimer) clearTimeout(this.dockReloadTimer);
    this.dockReloadTimer = null;
    if (this.edgeRebuildTimer) clearTimeout(this.edgeRebuildTimer);
    this.edgeRebuildTimer = null;
    this.stopMacChromeWatch();
    this.cancelDockAnim();
    this.pendingSnapFrom = null;
    this.stopAutohide();
    this.destroyCard();
    this.hideUpdateNotify();
    this.appbar?.remove();
    this.deps.store.flush();
  }
}
