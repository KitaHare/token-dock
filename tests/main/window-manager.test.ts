// 自动隐藏轮询节奏与锁屏/睡眠暂停（M1）的单元测试。
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, IPC, type Settings, type ViewName } from '../../src/shared/contracts';
import { AUTOHIDE_HIDE_DELAY, AUTOHIDE_SHOW_DELAY, HOVER_HIDE_DELAY, dockLayoutKey } from '../../src/shared/layout';
import { setWindowRectPx } from '../../src/main/win32/window-pos';

const display = {
  bounds: { x: 0, y: 0, width: 1600, height: 1000 },
  workArea: { x: 0, y: 0, width: 1600, height: 960 },
  scaleFactor: 2,
};

type FakeDisplay = {
  id?: number;
  bounds: Electron.Rectangle;
  workArea: Electron.Rectangle;
  scaleFactor: number;
  pxOrigin?: { x: number; y: number };
};

let activeDisplays: FakeDisplay[] = [display];

function nearestDisplayFor(pt: { x: number; y: number }): FakeDisplay {
  let best = activeDisplays[0] ?? display;
  let bestDist = Infinity;
  for (const d of activeDisplays) {
    const cx = Math.max(d.bounds.x, Math.min(pt.x, d.bounds.x + d.bounds.width));
    const cy = Math.max(d.bounds.y, Math.min(pt.y, d.bounds.y + d.bounds.height));
    const dist = Math.hypot(pt.x - cx, pt.y - cy);
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  return best;
}

function matchingDisplayFor(rect: Electron.Rectangle): FakeDisplay {
  let best: FakeDisplay | null = null;
  let bestArea = 0;
  for (const d of activeDisplays) {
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
  return best ?? nearestDisplayFor({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
}

function fakeDipToScreenRect(_w: unknown, r: Electron.Rectangle): Electron.Rectangle {
  const d = matchingDisplayFor(r);
  if (d.pxOrigin) {
    return {
      x: d.pxOrigin.x + Math.round((r.x - d.bounds.x) * d.scaleFactor),
      y: d.pxOrigin.y + Math.round((r.y - d.bounds.y) * d.scaleFactor),
      width: Math.round(r.width * d.scaleFactor),
      height: Math.round(r.height * d.scaleFactor),
    };
  }
  return r;
}

let cursor = { x: 500, y: 500 };
const windows: FakeWindow[] = [];

class FakeWindow extends EventEmitter {
  visible = false;
  destroyed = false;
  focused = false;
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  readonly options: Record<string, unknown>;
  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    send: vi.fn(),
  });
  readonly hookWindowMessage = vi.fn();
  readonly setIgnoreMouseEvents = vi.fn();
  readonly setAlwaysOnTop = vi.fn();
  readonly setVisibleOnAllWorkspaces = vi.fn();
  readonly setVibrancy = vi.fn();
  readonly moveTop = vi.fn();
  readonly setMinimumSize = vi.fn();

  constructor(options: Record<string, unknown> = {}) {
    super();
    this.options = options;
    windows.push(this);
  }

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  show() { this.visible = true; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  focus() { this.focused = true; }
  isMinimized() { return false; }
  restore() {}
  close() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  setBounds(b: { x: number; y: number; width: number; height: number }) { this.bounds = b; }
  getBounds() { return this.bounds; }
  getNormalBounds() { return this.bounds; }
}

const screenEmitter = new EventEmitter();
const powerEmitter = new EventEmitter();
const getSystemIdleState = vi.fn<Electron.PowerMonitor['getSystemIdleState']>(() => 'locked');
const getSystemIdleTime = vi.fn(() => 0);
const isSessionLocked = vi.fn<() => boolean | null>(() => true);
const themeEmitter = new EventEmitter();
const getCursorScreenPoint = vi.fn(() => cursor);
const getPrimaryDisplay = vi.fn(() => display);
const workspaceListeners = new Map<number, { event: string; cb: () => void }>();
let nextWorkspaceSubId = 0;
const subscribeWorkspaceNotification = vi.fn((event: string, cb: () => void) => {
  const id = nextWorkspaceSubId++;
  workspaceListeners.set(id, { event, cb });
  return id;
});
const unsubscribeWorkspaceNotification = vi.fn((id: number) => {
  workspaceListeners.delete(id);
});

vi.mock('electron', () => ({
  BrowserWindow: FakeWindow,
  Menu: { buildFromTemplate: vi.fn(() => ({ on: vi.fn(), popup: vi.fn() })) },
  nativeTheme: Object.assign(themeEmitter, { shouldUseHighContrastColors: false, prefersReducedTransparency: false }),
  powerMonitor: Object.assign(powerEmitter, { getSystemIdleState, getSystemIdleTime }),
  screen: Object.assign(screenEmitter, {
    getPrimaryDisplay,
    getAllDisplays: () => activeDisplays,
    getDisplayNearestPoint: (pt: { x: number; y: number }) => nearestDisplayFor(pt),
    getDisplayMatching: (r: Electron.Rectangle) => matchingDisplayFor(r),
    getCursorScreenPoint,
    dipToScreenRect: fakeDipToScreenRect,
    screenToDipRect: (_w: unknown, r: unknown) => r,
  }),
  systemPreferences: {
    subscribeWorkspaceNotification,
    unsubscribeWorkspaceNotification,
  },
}));

const hwnds = new WeakMap<object, number>();
let nextHwnd = 1;
function fakeHwnd(win: unknown): number {
  if (!win || typeof win !== 'object') return 1;
  let id = hwnds.get(win);
  if (!id) {
    id = nextHwnd++;
    hwnds.set(win, id);
  }
  return id;
}

vi.mock('../../src/main/win32/ffi', () => ({
  hwndOf: vi.fn((win: unknown) => fakeHwnd(win)),
  isSessionLocked,
  win32: () => ({ sizeof: () => 48, SHAppBarMessage: () => 1 }),
}));
vi.mock('../../src/main/win32/glass', () => ({ disableFrosted: vi.fn(), enableFrosted: vi.fn(() => true), isEnergySaverOn: vi.fn(() => false), setCorners: vi.fn() }));
vi.mock('../../src/main/win32/registry', () => ({ isTransparencyEnabled: vi.fn(() => true) }));
vi.mock('../../src/main/win32/window-pos', () => ({ setWindowRectPx: vi.fn() }));
vi.mock('../../src/main/tray-icon', () => ({ trayIcon: vi.fn() }));

async function createAutohideManager(orientation: Settings['orientation'] = 'right', initial: Partial<Settings> = {}) {
  const {
    WindowManager, AUTOHIDE_COLLAPSED_POLL_MS, AUTOHIDE_POLL_MS, CARD_IDLE_DESTROY_MS, DOCK_SNAP_ANIM_MS, POWER_RECHECK_MS, POWER_RECHECK_IDLE_SECONDS,
  } = await import('../../src/main/window-manager');
  let settings: Settings = { ...DEFAULT_SETTINGS, orientation, dockEdge: orientation, layer: 'autohide', ...initial };
  const store = {
    get: () => settings,
    update: (patch: Partial<Settings>) => { settings = { ...settings, ...patch }; return settings; },
    flush: vi.fn(),
  };
  const views = new Map<ViewName, FakeWindow>();
  const onMenuChanged = vi.fn();
  const queries = new Map<ViewName, Record<string, string> | undefined>();
  const log = vi.fn<(line: string) => void>();
  const onPowerRecovered = vi.fn();
  const wm = new WindowManager({
    preload: '/synthetic/preload.cjs',
    load: (win, view, query) => {
      views.set(view, win as unknown as FakeWindow);
      queries.set(view, query);
    },
    store: store as never,
    onSettingsChanged: vi.fn(),
    onPowerRecovered,
    refreshNow: vi.fn(async () => ({ ok: true, pending: false })),
    quit: vi.fn(),
    log,
    onMenuChanged,
    queryMacChrome: vi.fn(async () => ({ dockVisible: true, menuBarVisible: true, safeAreaTop: 0 })),
  });
  wm.create();
  const dock = views.get('dock')!;
  dock.emit('ready-to-show');
  const size = orientation === 'right' ? { width: 88, height: 500 } : { width: 500, height: 56 };
  wm.reportContentSize(dock.webContents as never, { ...size, key: dockLayoutKey(orientation, 'autohide') });
  return {
    wm, dock, views, queries, onMenuChanged, log, onPowerRecovered, AUTOHIDE_COLLAPSED_POLL_MS, AUTOHIDE_POLL_MS, CARD_IDLE_DESTROY_MS, DOCK_SNAP_ANIM_MS,
    POWER_RECHECK_MS, POWER_RECHECK_IDLE_SECONDS,
  };
}

function expectWindowBoundsOn(win: FakeWindow, bounds: Electron.Rectangle, target: FakeDisplay = display): void {
  if (process.platform === 'win32') {
    const { x, y, width, height } = bounds;
    const scale = target.scaleFactor;
    const origin = target.pxOrigin ?? { x: target.bounds.x, y: target.bounds.y };
    const hwnd = fakeHwnd(win);
    const calls = vi.mocked(setWindowRectPx).mock.calls.filter(([id]) => id === hwnd);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[calls.length - 1]).toEqual([hwnd, {
      x: origin.x + Math.round((x - target.bounds.x) * scale),
      y: origin.y + Math.round((y - target.bounds.y) * scale),
      width: Math.ceil(width * scale - 0.01),
      height: Math.ceil(height * scale - 0.01),
    }]);
  } else {
    expect(win.getBounds()).toEqual(bounds);
  }
}

function expectWindowBounds(win: FakeWindow, bounds: Electron.Rectangle): void {
  expectWindowBoundsOn(win, bounds, display);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  getSystemIdleState.mockReset();
  getSystemIdleTime.mockReset();
  isSessionLocked.mockReset();
  windows.length = 0;
  activeDisplays = [display];
  getPrimaryDisplay.mockReturnValue(display);
  cursor = { x: 500, y: 500 };
  screenEmitter.removeAllListeners();
  powerEmitter.removeAllListeners();
  themeEmitter.removeAllListeners();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('退出时的悬停卡', () => {
  const anchor = { x: 10, y: 20, width: 32, height: 32 };

  it.each(['悬停', '点击固定'])('退出开始后再收到%s，不再新建悬停卡', async (action) => {
    const { wm, views } = await createAutohideManager();
    wm.hoverEnter('claude', anchor);
    const card = views.get('card')!;
    wm.dispose();
    expect(card.destroyed).toBe(true);
    const count = windows.length;
    if (action === '悬停') wm.hoverEnter('codex', anchor);
    else wm.togglePin('codex', anchor);
    expect(windows).toHaveLength(count);
    expect(views.get('card')).toBe(card);
  });
});

describe('新版本提醒', () => {
  const version = '0.7.1';
  const anchor = { x: 10, y: 20, width: 32, height: 32 };

  function ready({ views, wm }: Awaited<ReturnType<typeof createAutohideManager>>) {
    const win = views.get('notify')!;
    win.emit('ready-to-show');
    wm.reportContentSize(win.webContents as never, { width: 404, height: 160, key: 'notify' });
    expect(win.isVisible()).toBe(true);
    return win;
  }

  it('恢复标记只改菜单和齿轮，自动检查才显示无焦点的卡；同版不重复开，稍后仍保留菜单', async () => {
    const ctx = await createAutohideManager();
    const { wm, views, dock, onMenuChanged } = ctx;
    wm.setUpdateAvailable(version);
    expect(views.has('notify')).toBe(false);
    expect(dock.webContents.send).toHaveBeenCalledWith(IPC.updateAvailable, version);
    expect(onMenuChanged).toHaveBeenCalledTimes(1);
    expect(wm.menuTemplate().slice(0, 2)).toMatchObject([{ label: '发现新版本 0.7.1…' }, { type: 'separator' }]);
    wm.showUpdateNotify(version);
    const win = ready(ctx);
    expect(win.options).toMatchObject({ focusable: false, show: false, width: 288, hasShadow: process.platform === 'darwin' });
    expect(win.focused).toBe(false);
    expectWindowBounds(win, { x: 1208, y: 570, width: 288, height: 160 });
    wm.showUpdateNotify(version);
    expect(views.get('notify')).toBe(win);
    expect(win.moveTop).toHaveBeenCalledTimes(1);
    wm.hideUpdateNotify();
    wm.layout();
    expect(win.destroyed).toBe(true);
    expect(views.get('notify')).toBe(win);
    expect(wm.menuTemplate()[0]?.label).toBe('发现新版本 0.7.1…');
    wm.showUpdateNotify(version);
    const next = ready(ctx);
    expect(next).not.toBe(win);
    wm.setUpdateAvailable(null);
    expect(next.webContents.send).toHaveBeenCalledWith(IPC.updateAvailable, null);
    expect(next.destroyed).toBe(true);
    expect(onMenuChanged).toHaveBeenCalledTimes(2);
    expect(wm.menuTemplate()[0]?.label).toBe('打开仪表盘');
    wm.dispose();
  });

  it('收成细线先挂起，展开再弹；鼠标在卡片或通道内保持展开，未操作则随小条反复收放', async () => {
    const ctx = await createAutohideManager();
    const { wm, dock, views } = ctx;
    vi.advanceTimersByTime(500);
    expect(dock.isVisible()).toBe(false);
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    expect(views.has('notify')).toBe(false);
    cursor = { x: 1599, y: 480 };
    vi.advanceTimersByTime(400);
    const win = ready(ctx);
    for (const x of [1300, 1500]) {
      cursor = { x, y: 650 };
      vi.advanceTimersByTime(1000);
      expect(win.isVisible()).toBe(true);
      expect(dock.isVisible()).toBe(true);
    }
    cursor = { x: 10, y: 10 };
    vi.advanceTimersByTime(500);
    expect(win.isVisible()).toBe(false);
    expect(dock.isVisible()).toBe(false);
    cursor = { x: 1599, y: 480 };
    vi.advanceTimersByTime(400);
    expect(win.isVisible()).toBe(true);
    wm.dispose();
    expect(win.destroyed).toBe(true);
  });

  it('悬停卡出现或固定时让位，拖动期间隐藏，松手后在新位置恢复', async () => {
    const ctx = await createAutohideManager();
    const { wm, views } = ctx;
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    const win = ready(ctx);
    wm.hoverEnter('claude', anchor);
    const card = views.get('card')!;
    card.emit('ready-to-show');
    wm.reportContentSize(card.webContents as never, { width: 288, height: 200, key: 'claude' });
    expect(card.isVisible()).toBe(true);
    expect(win.isVisible()).toBe(false);
    wm.togglePin('claude', anchor);
    wm.hoverLeave();
    vi.advanceTimersByTime(500);
    expect(win.isVisible()).toBe(false);
    wm.unpin();
    expect(card.isVisible()).toBe(false);
    expect(win.isVisible()).toBe(true);
    wm.dockDrag('start', 1548, 480);
    wm.dockDrag('move', 344, 450);
    expect(win.isVisible()).toBe(false);
    wm.dockDrag('end', 344, 450);
    expect(win.isVisible()).toBe(true);
    expectWindowBounds(win, { x: 396, y: 540, width: 288, height: 160 });
    wm.dispose();
  });

  it.skipIf(process.platform !== 'win32')('停靠时收到全屏通知先挂起，退出后显示', async () => {
    const { APPBAR_CALLBACK, ABN_FULLSCREENAPP } = await import('../../src/main/win32/appbar');
    const ctx = await createAutohideManager();
    const { wm, dock, views } = ctx;
    wm.updateSettings({ layer: 'appbar' });
    const callback = dock.hookWindowMessage.mock.calls.find(([msg]) => msg === APPBAR_CALLBACK)![1];
    const fullscreen = (on: boolean) => callback(Buffer.from([ABN_FULLSCREENAPP, 0, 0, 0]), Buffer.from([Number(on), 0, 0, 0]));
    fullscreen(true);
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    expect(views.has('notify')).toBe(false);
    fullscreen(false);
    const win = ready(ctx);
    fullscreen(true);
    expect(win.isVisible()).toBe(false);
    fullscreen(false);
    expect(win.isVisible()).toBe(true);
    wm.dispose();
  });

  it.each(['标记消失', '打开设置', '关提醒', '关自动', '稍后'])('%s清掉挂起，不在悬停结束或重新开开关后补弹', async (action) => {
    const { wm, views } = await createAutohideManager();
    wm.hoverEnter('claude', anchor);
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    if (action === '标记消失') wm.setUpdateAvailable(null);
    else if (action === '打开设置') wm.openSettings();
    else if (action === '关提醒') wm.updateSettings({ notifyOnUpdate: false });
    else if (action === '关自动') wm.updateSettings({ autoCheckUpdates: false });
    else wm.hideUpdateNotify();
    wm.unpin();
    wm.updateSettings({ autoCheckUpdates: true, notifyOnUpdate: true });
    wm.layout();
    expect(views.has('notify')).toBe(false);
    wm.dispose();
  });

  it('关闭提醒时保留标记；开关重开不弹，下一次查到时弹，支持磨砂预览', async () => {
    const ctx = await createAutohideManager();
    const { wm, views } = ctx;
    wm.setUpdateAvailable(version);
    wm.updateSettings({ notifyOnUpdate: false });
    wm.showUpdateNotify(version);
    wm.updateSettings({ notifyOnUpdate: true });
    expect(views.has('notify')).toBe(false);
    expect(wm.menuTemplate()[0]?.label).toBe('发现新版本 0.7.1…');
    wm.showUpdateNotify(version);
    const win = ready(ctx);
    wm.previewSettings({ glassTransparency: 65 });
    expect(win.webContents.send).toHaveBeenCalledWith(IPC.settingsChanged, expect.objectContaining({ glassTransparency: 65 }));
    wm.setUpdateAvailable('0.7.2');
    expect(win.webContents.send).toHaveBeenCalledWith(IPC.updateAvailable, '0.7.2');
    wm.updateSettings({ notifyOnUpdate: false });
    expect(win.destroyed).toBe(true);
    wm.dispose();
  });

  it.skipIf(process.platform !== 'win32').each([
    { event: '收到齿轮位置后对齐齿轮', gear: { x: 960, y: 12, width: 32, height: 32 }, right: 960 + 32 + 12 },
    { event: '等满 1 秒仍无位置就靠右显示', gear: null, right: 1600 - 8 },
  ])('从竖条悬浮切到顶部停靠，先隐藏提醒卡，$event', async ({ gear, right }) => {
    const primary = { ...display, scaleFactor: 1 };
    activeDisplays = [primary];
    getPrimaryDisplay.mockReturnValue(primary);
    const ctx = await createAutohideManager();
    const { wm, dock } = ctx;
    wm.reportGearRect(anchor);
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    const win = ready(ctx);

    wm.updateSettings({ orientation: 'top', layer: 'appbar' });
    expect(win.isVisible()).toBe(false);
    wm.reportContentSize(dock.webContents as never, { width: 1600, height: 56, key: 'top/appbar' });
    vi.advanceTimersByTime(999);
    expect(win.isVisible()).toBe(false);
    if (gear) wm.reportGearRect(gear);
    else vi.advanceTimersByTime(1);
    expect(win.isVisible()).toBe(true);
    expectWindowBoundsOn(win, { x: right - 288, y: 64, width: 288, height: 160 }, primary);
    wm.dispose();
  });

  it('已挂起的提醒换向后也等齿轮，期间取消不影响下一次直接弹出', async () => {
    const ctx = await createAutohideManager();
    const { wm, dock } = ctx;
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    const win = ready(ctx);
    wm.hoverEnter('claude', anchor);
    expect(win.isVisible()).toBe(false);
    wm.updateSettings({ orientation: 'top' });
    wm.reportContentSize(dock.webContents as never, { width: 500, height: 56, key: 'top/float' });
    expect(win.isVisible()).toBe(false);
    wm.hideUpdateNotify();
    wm.showUpdateNotify(version);
    expectWindowBounds(ready(ctx), { x: 762, y: 72, width: 288, height: 160 });
    wm.dispose();
  });

  it('换向和调整齿轮位置时重算；副屏异 DPI 定位及拔屏回落', async () => {
    const ctx = await createAutohideManager();
    const { wm, dock } = ctx;
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    const win = ready(ctx);
    wm.updateSettings({ orientation: 'top' });
    expect(win.isVisible()).toBe(false);
    wm.reportContentSize(dock.webContents as never, { width: 500, height: 56, key: 'top/float' });
    expect(win.isVisible()).toBe(false);
    cursor = { x: 800, y: 32 }; // 等齿轮位置时让小条保持展开
    vi.advanceTimersByTime(1000);
    expect(win.isVisible()).toBe(true);
    expectWindowBounds(win, { x: 762, y: 72, width: 288, height: 160 });
    wm.reportGearRect({ x: 410, y: 12, width: 32, height: 32 });
    expectWindowBounds(win, { x: 716, y: 72, width: 288, height: 160 });
    const bounds = { x: -1200, y: -200, width: 1200, height: 900 };
    const secondary = { id: 2, bounds, workArea: bounds, scaleFactor: 1.5, pxOrigin: { x: -1800, y: -300 } };
    activeDisplays = [display, secondary];
    wm.updateSettings({ dockDisplayId: 2 });
    expectWindowBoundsOn(win, { x: -684, y: -128, width: 288, height: 160 }, secondary);
    activeDisplays = [display];
    screenEmitter.emit('display-removed');
    expectWindowBounds(win, { x: 716, y: 72, width: 288, height: 160 });
    wm.dispose();
  });

  it('菜单新开设置带 focus，已开窗口按先常规、后 reveal 的顺序发送并聚焦', async () => {
    const ctx = await createAutohideManager();
    const { wm, views, queries } = ctx;
    wm.setUpdateAvailable(version);
    wm.showUpdateNotify(version);
    const win = ready(ctx);
    wm.menuTemplate()[0]?.click?.({} as never, undefined, {} as never);
    expect(win.destroyed).toBe(true);
    expect(queries.get('settings')).toEqual({ tab: 'general', reveal: 'focus' });
    const settings = views.get('settings')!;
    wm.reportContentSize(settings.webContents as never, { width: 440, height: 500, key: 'settings' });
    for (const reveal of ['scroll', 'focus', 'accepted'] as const) {
      settings.webContents.send.mockClear();
      settings.focused = false;
      wm.openSettings('pricing', reveal);
      expect(settings.webContents.send.mock.calls).toEqual([[IPC.settingsTab, 'general'], [IPC.updateReveal, reveal]]);
      expect(settings.focused).toBe(true);
    }
    wm.closeSettings();
    wm.openSettings('pricing');
    expect(queries.get('settings')).toEqual({ tab: 'pricing' });
    wm.dispose();
  });

  it('设置窗口显示后再长高：底边不出工作区，往上挪（第 24 轮验收判卷第 1 条）', async () => {
    const { wm, views } = await createAutohideManager();
    wm.openSettings();
    const settings = views.get('settings')!;
    wm.reportContentSize(settings.webContents as never, { width: 440, height: 500, key: 'settings' });
    const wa = { y: 0, height: 960 };
    expect(settings.getBounds()).toMatchObject({ y: (wa.height - 500) / 2, height: 500 });
    // 「更新」一节异步挂上后内容比工作区还高：窗口限高、贴到离上下边各 8
    wm.reportContentSize(settings.webContents as never, { width: 440, height: 2000, key: 'settings' });
    expect(settings.getBounds()).toMatchObject({ y: wa.y + 8, height: wa.height - 16 });
    // 长到 700：留在原来的位置会出底边，往上挪到底边离工作区 8
    wm.reportContentSize(settings.webContents as never, { width: 440, height: 500, key: 'settings' });
    settings.setBounds({ ...settings.getBounds(), y: 400 });
    wm.reportContentSize(settings.webContents as never, { width: 440, height: 700, key: 'settings' });
    expect(settings.getBounds()).toMatchObject({ y: wa.height - 8 - 700, height: 700 });
    wm.dispose();
  });

  it('设置窗口从主屏移到上方副屏后，长高时按副屏工作区限高并往上挪', async () => {
    const workArea = { x: 0, y: -760, width: 1280, height: 720 };
    activeDisplays = [display, { bounds: { x: 0, y: -800, width: 1280, height: 800 }, workArea, scaleFactor: 1 }];
    const { wm, views } = await createAutohideManager();
    wm.openSettings();
    const settings = views.get('settings')!;
    const resize = (height: number) => wm.reportContentSize(settings.webContents as never, { width: 440, height, key: 'settings' });
    resize(500);
    expect(settings.getBounds()).toMatchObject({ y: 230, height: 500 });
    settings.setBounds({ ...settings.getBounds(), x: 100, y: -560 });
    resize(600);
    expect(settings.getBounds()).toMatchObject({ x: 100, y: workArea.y + workArea.height - 8 - 600, height: 600 });
    resize(900);
    expect(settings.getBounds()).toMatchObject({ x: 100, y: workArea.y + 8, height: workArea.height - 16 });
    wm.dispose();
  });
});

describe('WindowManager 自由拖动与贴边', () => {
  it.each([
    {
      edge: 'left', orientation: 'right', dx: -1600, dy: -130,
      moving: { x: 0, y: 100 }, dock: { x: 8, y: 100 }, savedY: 100,
      card: { x: 104, y: 60 }, hot: { x: 0, y: 350 }, line: { x: 0, y: 290, width: 30, height: 120 },
    },
    {
      edge: 'right', orientation: 'right', dx: 200, dy: -130,
      moving: { x: 1512, y: 100 }, dock: { x: 1504, y: 100 }, savedY: 100,
      card: { x: 1296, y: 60 }, hot: { x: 1599, y: 350 }, line: { x: 1570, y: 290, width: 30, height: 120 },
    },
    {
      edge: 'top', orientation: 'top', dx: -1204, dy: -350,
      moving: { x: 300, y: 0 }, dock: { x: 57, y: 8 }, savedY: 8,
      card: { x: 8, y: 72 }, hot: { x: 307, y: 0 }, line: { x: 247, y: 0, width: 120, height: 36 },
    },
    {
      edge: 'bottom', orientation: 'top', dx: -1204, dy: 350,
      moving: { x: 300, y: 460 }, dock: { x: 57, y: 896 }, savedY: 896,
      card: { x: 8, y: 768 }, hot: { x: 307, y: 999 }, line: { x: 247, y: 964, width: 120, height: 36 },
    },
  ] as const)('拖到 $edge 边后保存吸附，悬停卡向内展开并能从细线唤回小条', async (test) => {
    const { wm, dock, views, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS, DOCK_SNAP_ANIM_MS } = await createAutohideManager();
    const sender = dock.webContents as never;
    const x = 1548;
    const y = 480;
    wm.dockDrag('start', x, y);
    wm.dockDrag('move', x + test.dx, y + test.dy);
    const moving = { ...test.moving, width: 88, height: 500 };
    expectWindowBounds(dock, moving);
    expect(wm.effectiveSettings().dockPosition).toBeNull();
    wm.dockDrag('end', x + test.dx, y + test.dy);
    expect(wm.effectiveSettings()).toMatchObject({
      dockEdge: test.edge, orientation: test.orientation, dockPosition: { x: test.dock.x, y: test.savedY },
    });
    const size = test.orientation === 'top' ? { width: 500, height: 56 } : { width: 88, height: 500 };
    if (test.orientation === 'top') {
      wm.reportContentSize(sender, { width: 90, height: 500, key: 'right/float' });
      expectWindowBounds(dock, moving);
      wm.reportContentSize(sender, { ...size, key: 'top/float' });
    } else {
      vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    }
    expectWindowBounds(dock, { ...test.dock, ...size });

    wm.hoverEnter('claude', { x: 10, y: 10, width: 20, height: 20 });
    const card = views.get('card')!;
    card.emit('ready-to-show');
    wm.reportContentSize(card.webContents as never, { width: 200, height: 120, key: 'claude' });
    expectWindowBounds(card, { ...test.card, width: 200, height: 120 });
    expect(card.isVisible()).toBe(true);

    cursor = test.hot;
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(true);
    cursor = { x: 500, y: 500 };
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    const line = views.get('edge')!;
    expect(line.isVisible()).toBe(true);
    expectWindowBounds(line, test.line);
    expect(dock.isVisible()).toBe(false);
    expect(card.isVisible()).toBe(false);

    cursor = test.hot;
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(true);
    expect(line.isVisible()).toBe(false);
    wm.dispose();
  });

  it.each([
    { lastX: 25, releaseX: 24, edge: 'left', finalX: 8 },
    { lastX: 24, releaseX: 25, edge: null, finalX: 25 },
  ] as const)('最后一次移动到 x=$lastX、松手时到 x=$releaseX，按松手坐标保存位置', async (test) => {
    const { wm, dock, DOCK_SNAP_ANIM_MS } = await createAutohideManager();
    // 起拖时鼠标距小条左侧 44 像素，两个坐标分处 24 像素吸附阈值两侧。
    wm.dockDrag('start', 1548, 480);
    wm.dockDrag('move', test.lastX + 44, 460);
    expectWindowBounds(dock, { x: test.lastX, y: 210, width: 88, height: 500 });

    wm.dockDrag('end', test.releaseX + 44, 450);
    expect(wm.effectiveSettings()).toMatchObject({
      dockEdge: test.edge, dockPosition: { x: test.finalX, y: 200 },
    });
    if (test.edge !== null) vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    expectWindowBounds(dock, { x: test.finalX, y: 200, width: 88, height: 500 });
    wm.dispose();
  });

  it('同向吸附时平滑过渡到目标位置，新拖动或销毁会立即取消动画', async () => {
    const { wm, dock, DOCK_SNAP_ANIM_MS } = await createAutohideManager();
    wm.dockDrag('start', 1548, 480);
    wm.dockDrag('move', 68, 450);
    wm.dockDrag('end', 68, 450);
    // 动画中段位于起点 x=24 与终点 x=8 之间，动画结束后精确落到 x=8
    vi.advanceTimersByTime(Math.round(DOCK_SNAP_ANIM_MS / 2));
    if (process.platform !== 'win32') {
      const midX = dock.getBounds().x;
      expect(midX).toBeGreaterThan(8);
      expect(midX).toBeLessThan(24);
    }
    vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    expectWindowBounds(dock, { x: 8, y: 200, width: 88, height: 500 });

    // 再次触发吸附后中途开始新拖动，动画被取消不会把窗口拉回
    wm.dockDrag('start', 52, 450);
    wm.dockDrag('move', 68, 450);
    wm.dockDrag('end', 68, 450);
    vi.advanceTimersByTime(32);
    wm.dockDrag('start', 68, 450);
    wm.dockDrag('move', 760, 450);
    vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS * 2);
    expectWindowBounds(dock, { x: 700, y: 200, width: 88, height: 500 });
    wm.dispose();
  });

  it('拖动进入吸附区时复用 edge 显示预览框，拉回中间隐藏；非自动隐藏模式松手后销毁临时窗口', async () => {
    const { wm, dock, views } = await createAutohideManager();
    const edge = views.get('edge')!;
    // 自动隐藏模式下复用现有 edge，拖到顶边预览横向框，拉回中间隐藏，松手不销毁 edge
    wm.dockDrag('start', 1548, 480);
    wm.dockDrag('move', 344, 130);
    expect(edge.isVisible()).toBe(true);
    expect(edge.webContents.send).toHaveBeenCalledWith(IPC.edgeMode, 'preview');
    expectWindowBounds(edge, { x: 57, y: 8, width: 575, height: 56 });

    wm.dockDrag('move', 744, 450);
    expect(edge.isVisible()).toBe(false);
    expect(edge.webContents.send).toHaveBeenLastCalledWith(IPC.edgeMode, 'line');
    wm.dockDrag('end', 744, 450);
    expect(edge.isDestroyed()).toBe(true);

    // 切回非自动隐藏（topmost）并靠右：此时无 edge 窗口；拖动进顶边临时创建，松手后立即销毁（零常驻）
    wm.updateSettings({ layer: 'topmost', orientation: 'right', dockEdge: 'right', dockPosition: null });
    expect(views.get('edge')?.isDestroyed()).toBe(true);
    wm.dockDrag('start', 1548, 480);
    wm.dockDrag('move', 344, 130);
    const tempEdge = views.get('edge')!;
    expect(tempEdge).not.toBe(edge);
    expect(tempEdge.isVisible()).toBe(true);
    expect(tempEdge.isDestroyed()).toBe(false);
    wm.dockDrag('end', 744, 450);
    expect(tempEdge.isDestroyed()).toBe(true);
    wm.dispose();
  });

  it('拖动中不收起，移到屏幕中央后保存自由位置并停止自动隐藏', async () => {
    const { wm, dock, views } = await createAutohideManager();
    wm.togglePin('claude', { x: 10, y: 10, width: 20, height: 20 });
    const line = views.get('edge')!;
    wm.dockDrag('start', 1548, 480);
    expect(wm.getHover()).toBeNull();
    wm.dockDrag('move', 744, 450);
    wm.reportContentSize(dock.webContents as never, { width: 88, height: 500, key: 'right/float' });
    expectWindowBounds(dock, { x: 700, y: 200, width: 88, height: 500 });
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY * 3);
    expect(dock.isVisible()).toBe(true);

    wm.dockDrag('end', 744, 450);
    expect(wm.effectiveSettings()).toMatchObject({ orientation: 'right', dockEdge: null, dockPosition: { x: 700, y: 200 }, layer: 'autohide' });
    expect(line.isDestroyed()).toBe(true);
    getCursorScreenPoint.mockClear();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY * 3);
    expect(dock.isVisible()).toBe(true);
    expect(getCursorScreenPoint).not.toHaveBeenCalled();

    wm.updateSettings({ orientation: 'top' });
    expect(wm.effectiveSettings()).toMatchObject({ orientation: 'top', dockEdge: 'top', dockPosition: null });
    wm.reportContentSize(dock.webContents as never, { width: 500, height: 56, key: 'top/float' });
    expectWindowBounds(dock, { x: 550, y: 8, width: 500, height: 56 });
    wm.dispose();
  });

  it('收起后改为自由悬浮会立即展开并销毁细线', async () => {
    const { wm, dock, views, AUTOHIDE_POLL_MS } = await createAutohideManager();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(false);

    wm.updateSettings({ dockEdge: null, dockPosition: { x: 400, y: 200 } });
    expect(views.get('edge')?.isDestroyed()).toBe(true);
    expectWindowBounds(dock, { x: 400, y: 200, width: 88, height: 500 });
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY * 3);
    expect(dock.isVisible()).toBe(true);
    wm.dispose();
  });

  it('菜单提供一键居中对齐与回边居中，已在边缘居中时禁用', async () => {
    const { wm, dock } = await createAutohideManager();
    const findCenter = () => wm.menuTemplate().find((item) => item.label === '居中对齐' || item.label === '回边居中');

    // 默认贴右边且居中：禁用
    expect(findCenter()).toMatchObject({ label: '居中对齐', enabled: false });

    // 贴左边且上下偏移：启用，点击后保留在左边并回到垂直居中
    wm.updateSettings({ dockEdge: 'left', dockPosition: { x: 8, y: 100 } });
    const alignLeft = findCenter();
    expect(alignLeft).toMatchObject({ label: '居中对齐', enabled: true });
    alignLeft?.click?.({} as never, undefined, {} as never);
    expect(wm.effectiveSettings()).toMatchObject({ dockEdge: 'left', dockPosition: null });
    expectWindowBounds(dock, { x: 8, y: 230, width: 88, height: 500 });
    expect(findCenter()).toMatchObject({ label: '居中对齐', enabled: false });

    // 自由悬浮：文案为「回边居中」且启用，点击后回当前朝向对应边缘并居中
    wm.updateSettings({ dockEdge: null, dockPosition: { x: 400, y: 200 } });
    const returnEdge = findCenter();
    expect(returnEdge).toMatchObject({ label: '回边居中', enabled: true });
    returnEdge?.click?.({} as never, undefined, {} as never);
    expect(wm.effectiveSettings()).toMatchObject({ dockEdge: 'right', dockPosition: null });
    expectWindowBounds(dock, { x: 1504, y: 230, width: 88, height: 500 });
    wm.dispose();
  });

  it.skipIf(process.platform !== 'win32')('占用屏幕边时忽略整个拖动序列', async () => {
    const { wm } = await createAutohideManager();
    const initial = wm.updateSettings({ layer: 'appbar' });
    vi.mocked(setWindowRectPx).mockClear();
    wm.dockDrag('start', 1548, 480);
    wm.dockDrag('move', 900, 350);
    wm.dockDrag('end', 900, 350);
    expect(setWindowRectPx).not.toHaveBeenCalled();
    expect(wm.effectiveSettings()).toEqual(initial);
    wm.dispose();
  });
});

describe('WindowManager 自动隐藏轮询与锁屏/睡眠暂停（M1）', () => {
  it('展开时每 50ms 轮询并在离开 350ms 后收起；收起且鼠标远离热区时放慢到 150ms 且不重复查显示器', async () => {
    const { wm, dock, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
    expect(dock.isVisible()).toBe(true);

    // 离开安全区：经过 350ms 后收起
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(false);

    // 收起后鼠标在别处：600ms 内只轮询 600 / 150 = 4 次，且不重复调 getPrimaryDisplay
    getCursorScreenPoint.mockClear();
    getPrimaryDisplay.mockClear();
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS * 4);
    expect(getCursorScreenPoint).toHaveBeenCalledTimes(4);
    expect(getPrimaryDisplay).not.toHaveBeenCalled();

    // 鼠标移入右侧细线热区：检测到后切回 50ms 轮询，悬停满 120ms 展开
    cursor = { x: 1599, y: 480 };
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS);
    expect(dock.isVisible()).toBe(false);
    vi.advanceTimersByTime(AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(true);

    wm.dispose();
  });

  it('设置窗口打开或悬停卡固定时保持不收起', async () => {
    const { wm, dock, AUTOHIDE_HIDE_DELAY: _unused } = { ...(await createAutohideManager()), AUTOHIDE_HIDE_DELAY };
    wm.openSettings();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY * 3);
    expect(dock.isVisible()).toBe(true);
    wm.closeSettings();

    // 固定悬停卡时也不收起
    wm.togglePin('claude', { x: 4, y: 100, width: 80, height: 70 });
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY * 3);
    expect(dock.isVisible()).toBe(true);
    wm.unpin();

    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + 100);
    expect(dock.isVisible()).toBe(false);
    wm.dispose();
  });

  it('锁屏期间完全停止自动隐藏轮询，解锁后恢复', async () => {
    const { wm, dock, AUTOHIDE_HIDE_DELAY: _unused, AUTOHIDE_COLLAPSED_POLL_MS } = {
      ...(await createAutohideManager()),
      AUTOHIDE_HIDE_DELAY,
    };
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + 50);
    expect(dock.isVisible()).toBe(false);

    powerEmitter.emit('lock-screen');
    getCursorScreenPoint.mockClear();
    // 锁屏 5 分钟：零次鼠标轮询
    vi.advanceTimersByTime(5 * 60_000);
    expect(getCursorScreenPoint).not.toHaveBeenCalled();

    // 解锁后恢复轮询，且仍保持收起状态
    powerEmitter.emit('unlock-screen');
    expect(dock.isVisible()).toBe(false);
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS);
    expect(getCursorScreenPoint).toHaveBeenCalledTimes(1);
    wm.dispose();
  });

  it('同时睡眠和锁屏时，仅收到 resume 不恢复轮询，直到 unlock-screen 才恢复', async () => {
    const { wm, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + 50);

    powerEmitter.emit('lock-screen');
    powerEmitter.emit('suspend');
    getCursorScreenPoint.mockClear();

    // 后台唤醒（仍在锁屏界面）：不启动轮询
    powerEmitter.emit('resume');
    vi.advanceTimersByTime(60_000);
    expect(getCursorScreenPoint).not.toHaveBeenCalled();

    // 真正解锁后恢复轮询
    powerEmitter.emit('unlock-screen');
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS);
    expect(getCursorScreenPoint).toHaveBeenCalledTimes(1);
    wm.dispose();
  });

  it('未锁屏直接睡眠并在 resume 后立即恢复轮询并刷新显示器缓存', async () => {
    const { wm, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + 50);

    powerEmitter.emit('suspend');
    getCursorScreenPoint.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(getCursorScreenPoint).not.toHaveBeenCalled();

    getPrimaryDisplay.mockClear();
    powerEmitter.emit('resume');
    expect(getPrimaryDisplay).toHaveBeenCalled();
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS);
    expect(getCursorScreenPoint).toHaveBeenCalledTimes(1);
    wm.dispose();
  });

  it('按顺序锁屏、睡眠、唤醒、解锁后立即恢复，Windows 和 macOS 记录通知后的状态', async () => {
    const { wm, log, onPowerRecovered, POWER_RECHECK_MS } = await createAutohideManager();
    log.mockClear();
    for (const event of ['lock-screen', 'suspend', 'resume', 'unlock-screen']) powerEmitter.emit(event);
    vi.advanceTimersByTime(POWER_RECHECK_MS);
    expect(getCursorScreenPoint).toHaveBeenCalled();
    expect(isSessionLocked).not.toHaveBeenCalled();
    expect(getSystemIdleState).not.toHaveBeenCalled();
    expect(onPowerRecovered).not.toHaveBeenCalled();
    if (process.platform === 'win32' || process.platform === 'darwin') {
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        '电源通知 lock-screen suspended=false screenLocked=true',
        '电源通知 suspend suspended=true screenLocked=true',
        '电源通知 resume suspended=false screenLocked=true',
        '电源通知 unlock-screen suspended=false screenLocked=false',
      ]);
    }
    wm.dispose();
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')('其他平台仍等对应通知恢复，展开时不重设置顶', async () => {
    const { wm, dock, onPowerRecovered, POWER_RECHECK_MS, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    dock.setAlwaysOnTop.mockClear();
    getCursorScreenPoint.mockClear();
    getSystemIdleState.mockReturnValue('active');
    powerEmitter.emit('lock-screen');
    powerEmitter.emit('resume');
    vi.advanceTimersByTime(POWER_RECHECK_MS * 2);
    expect(isSessionLocked).not.toHaveBeenCalled();
    expect(getSystemIdleState).not.toHaveBeenCalled();
    expect(onPowerRecovered).not.toHaveBeenCalled();
    expect(getCursorScreenPoint).not.toHaveBeenCalled();
    powerEmitter.emit('unlock-screen');
    cursor = { x: 1599, y: 480 };
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(true);
    expect(dock.setAlwaysOnTop).not.toHaveBeenCalled();
    expect(dock.moveTop).not.toHaveBeenCalled();
    wm.dispose();
  });

  describe.skipIf(process.platform !== 'win32')('Windows 电源自愈与小条显示', () => {
    it.each([
      { orientation: 'top', events: ['resume', 'suspend'], before: 'suspended=true screenLocked=false' },
      { orientation: 'right', events: ['lock-screen', 'suspend', 'unlock-screen'], before: 'suspended=true screenLocked=false' },
      { orientation: 'right', events: ['lock-screen', 'resume'], before: 'suspended=false screenLocked=true' },
      { orientation: 'right', events: ['lock-screen'], before: 'suspended=false screenLocked=true' },
    ] as const)('通知 $events 后会话已解锁但缓存仍为 locked，恢复轮询并能从 $orientation 细线展开', async ({ orientation, events, before }) => {
      const {
        wm, dock, log, onPowerRecovered, POWER_RECHECK_MS, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS,
      } = await createAutohideManager(orientation);
      vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
      expect(dock.isVisible()).toBe(false);
      isSessionLocked.mockReturnValue(false);
      getSystemIdleTime.mockReturnValue(0);
      getSystemIdleState.mockReturnValue('locked');
      for (const event of events) powerEmitter.emit(event);
      getCursorScreenPoint.mockClear();
      getPrimaryDisplay.mockClear();
      vi.advanceTimersByTime(POWER_RECHECK_MS - 1);
      expect(isSessionLocked).not.toHaveBeenCalled();
      expect(getCursorScreenPoint).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onPowerRecovered).toHaveBeenCalledTimes(1);
      expect(getSystemIdleState).not.toHaveBeenCalled();
      expect(getPrimaryDisplay).toHaveBeenCalled();
      expect(getCursorScreenPoint).toHaveBeenCalled();
      expect(dock.isVisible()).toBe(false);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`电源自愈，清除前 ${before} 依据=会话查询`));

      cursor = orientation === 'top' ? { x: 800, y: 0 } : { x: 1599, y: 480 };
      vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
      expect(dock.isVisible()).toBe(true);
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(isSessionLocked).toHaveBeenCalledTimes(1);
      expect(onPowerRecovered).toHaveBeenCalledTimes(1);
      wm.dispose();
    });

    it('会话锁定 60 秒，即使有输入也不恢复；新增睡眠通知不重置复查时间，期间不查鼠标、不刷日志', async () => {
      const { wm, log, onPowerRecovered, POWER_RECHECK_MS } = await createAutohideManager();
      isSessionLocked.mockReturnValue(true);
      getSystemIdleTime.mockReturnValue(0);
      getSystemIdleState.mockReturnValue('active');
      powerEmitter.emit('lock-screen');
      vi.advanceTimersByTime(1_000);
      powerEmitter.emit('suspend');
      powerEmitter.emit('resume');
      log.mockClear();
      vi.advanceTimersByTime(59_000);
      expect(isSessionLocked).toHaveBeenCalledTimes(60_000 / POWER_RECHECK_MS);
      expect(getCursorScreenPoint).not.toHaveBeenCalled();
      expect(onPowerRecovered).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      powerEmitter.emit('unlock-screen');
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(getCursorScreenPoint).toHaveBeenCalled();
      expect(isSessionLocked).toHaveBeenCalledTimes(60_000 / POWER_RECHECK_MS);
      wm.dispose();
    });

    it('会话已解锁但空闲达到或超过阈值时继续等待，有输入后的下一次复查才恢复', async () => {
      const { wm, onPowerRecovered, POWER_RECHECK_MS, POWER_RECHECK_IDLE_SECONDS } = await createAutohideManager();
      isSessionLocked.mockReturnValue(false);
      getSystemIdleTime.mockReturnValueOnce(POWER_RECHECK_IDLE_SECONDS).mockReturnValueOnce(60);
      getSystemIdleState.mockReturnValue('active');
      powerEmitter.emit('suspend');
      vi.advanceTimersByTime(2 * POWER_RECHECK_MS);
      expect(getCursorScreenPoint).not.toHaveBeenCalled();
      expect(onPowerRecovered).not.toHaveBeenCalled();
      getSystemIdleTime.mockReturnValue(POWER_RECHECK_IDLE_SECONDS - 1);
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(getCursorScreenPoint).toHaveBeenCalled();
      expect(onPowerRecovered).toHaveBeenCalledTimes(1);
      wm.dispose();
    });

    it('查询失败时 locked、idle 和 unknown 都继续等待，直到 active 才恢复，跨多次暂停只提示一次', async () => {
      const { wm, log, onPowerRecovered, POWER_RECHECK_MS, POWER_RECHECK_IDLE_SECONDS } = await createAutohideManager();
      isSessionLocked.mockReturnValue(null);
      getSystemIdleState.mockReturnValueOnce('locked').mockReturnValueOnce('idle').mockReturnValueOnce('unknown').mockReturnValue('active');
      const warnings = () => log.mock.calls.filter(([line]) => line === '会话锁定状态查询失败，改用 getSystemIdleState');
      powerEmitter.emit('lock-screen');
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(warnings()).toHaveLength(1);
      expect(getSystemIdleState).toHaveBeenCalledWith(POWER_RECHECK_IDLE_SECONDS);
      vi.advanceTimersByTime(2 * POWER_RECHECK_MS);
      expect(getCursorScreenPoint).not.toHaveBeenCalled();
      expect(onPowerRecovered).not.toHaveBeenCalled();
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(getCursorScreenPoint).toHaveBeenCalled();
      expect(onPowerRecovered).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('依据=getSystemIdleState'));
      powerEmitter.emit('suspend');
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(onPowerRecovered).toHaveBeenCalledTimes(2);
      expect(warnings()).toHaveLength(1);
      wm.dispose();
    });

    it('连续收起、展开十次，每次重新置顶，随后收起一小时也不增加日志', async () => {
      const { wm, dock, log, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
      log.mockClear();
      dock.setAlwaysOnTop.mockClear();
      dock.moveTop.mockClear();
      for (let i = 0; i < 10; i++) {
        cursor = { x: 500, y: 500 };
        vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
        expect(dock.isVisible()).toBe(false);
        cursor = { x: 1599, y: 480 };
        vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
        expect(dock.isVisible()).toBe(true);
      }
      expect(dock.setAlwaysOnTop.mock.calls).toEqual(Array(10).fill([true]));
      expect(dock.moveTop).toHaveBeenCalledTimes(10);
      cursor = { x: 500, y: 500 };
      vi.advanceTimersByTime(60 * 60_000);
      expect(dock.isVisible()).toBe(false);
      expect(log).not.toHaveBeenCalled();
      wm.dispose();
    });

    it('收起后切到一直置顶会重申置顶，切到停靠栏不干预置顶，再切回自动隐藏仍能收起', async () => {
      const { wm, dock, AUTOHIDE_POLL_MS } = await createAutohideManager();
      for (const layer of ['topmost', 'appbar'] as const) {
        vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
        expect(dock.isVisible()).toBe(false);
        dock.setAlwaysOnTop.mockClear();
        dock.moveTop.mockClear();
        wm.updateSettings({ layer });
        expect(dock.isVisible()).toBe(true);
        expect(dock.setAlwaysOnTop.mock.calls).toEqual(layer === 'topmost' ? [[true]] : []);
        expect(dock.moveTop).toHaveBeenCalledTimes(layer === 'topmost' ? 1 : 0);
        wm.updateSettings({ layer: 'autohide' });
      }
      vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
      expect(dock.isVisible()).toBe(false);
      wm.dispose();
    });

    it('布局连续等同一份报告只记一次，成功后重置，异常报告不写入日志', async () => {
      const { wm, dock, log } = await createAutohideManager();
      log.mockClear();
      for (let i = 0; i < 2; i++) {
        wm.updateSettings({ orientation: 'top' });
        wm.layout();
        wm.layout();
        wm.updateSettings({ orientation: 'right' });
      }
      expect(log).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('等尺寸报告 当前=top/float 已有=right/float'));
      wm.reportContentSize(dock.webContents as never, { width: 88, height: 500, key: '合成标题/私有内容' });
      wm.openSettings();
      expect(log.mock.calls.join()).not.toContain('合成标题');
      log.mockClear();
      dock.destroy();
      wm.layout();
      wm.layout();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('小条没就绪'));
      wm.dispose();
    });

    it('打开设置先记一行收起时的现场，再次打开也记录暂停状态，实时显示器读数不覆盖缓存', async () => {
      const { wm, dock, log, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
      isSessionLocked.mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(null);
      vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS + 25);
      const live = { ...display, scaleFactor: 1 };
      const openAndRead = () => {
        log.mockClear();
        getPrimaryDisplay.mockReturnValueOnce(live);
        wm.openSettings();
        expect(log).toHaveBeenCalledTimes(1);
        const line = log.mock.calls[0]![0];
        return JSON.parse(line.slice(line.indexOf('{')));
      };
      expect(openAndRead()).toEqual({
        layer: 'autohide', orientation: 'right', collapsed: true, suspended: false, screenLocked: false, sessionLocked: false, disposed: false,
        autohideTimer: true, autohideDelayMs: AUTOHIDE_COLLAPSED_POLL_MS, lastTickAgoMs: 25, powerRecheckTimer: false,
        reportKey: 'right/float', layoutKey: 'right/float', edgeVisible: true, dockVisible: false,
        cachedDisplay: display, primaryDisplay: live,
      });
      expect(dock.isVisible()).toBe(true);
      powerEmitter.emit('suspend');
      vi.advanceTimersByTime(100);
      expect(openAndRead()).toMatchObject({
        collapsed: false, suspended: true, autohideTimer: false, autohideDelayMs: 0, lastTickAgoMs: 125, powerRecheckTimer: true,
        sessionLocked: true, edgeVisible: false, dockVisible: true,
      });
      expect(openAndRead()).toMatchObject({ sessionLocked: null, cachedDisplay: display, primaryDisplay: live });
      wm.dispose();
    });

    it('记下小条渲染进程退出和 session-end，dispose 只执行一次并销毁细线、停止复查', async () => {
      const { wm, dock, views, log, onPowerRecovered, POWER_RECHECK_MS, AUTOHIDE_POLL_MS } = await createAutohideManager();
      vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
      const edge = views.get('edge')!;
      expect(edge.isVisible()).toBe(true);
      powerEmitter.emit('lock-screen');
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(isSessionLocked).toHaveBeenCalledTimes(1);
      log.mockClear();
      dock.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 42 });
      dock.emit('session-end');
      wm.dispose();
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        expect.stringContaining('render-process-gone reason=crashed exitCode=42'),
        expect.stringContaining('session-end'),
        expect.stringContaining('dispose'),
      ]);
      expect(edge.isDestroyed()).toBe(true);
      isSessionLocked.mockReturnValue(false);
      vi.advanceTimersByTime(2 * POWER_RECHECK_MS);
      expect(isSessionLocked).toHaveBeenCalledTimes(1);
      expect(onPowerRecovered).not.toHaveBeenCalled();
    });
  });

  describe.skipIf(process.platform !== 'darwin')('macOS 电源自愈与小条显示', () => {
    it.each([
      { orientation: 'top', events: ['resume', 'suspend'], before: 'suspended=true screenLocked=false' },
      { orientation: 'right', events: ['lock-screen', 'suspend', 'unlock-screen'], before: 'suspended=true screenLocked=false' },
      { orientation: 'right', events: ['lock-screen', 'resume'], before: 'suspended=false screenLocked=true' },
      { orientation: 'right', events: ['lock-screen'], before: 'suspended=false screenLocked=true' },
    ] as const)('通知 $events 后经 getSystemIdleState 自愈，不调 Windows 会话接口，并能从 $orientation 细线展开', async ({ orientation, events, before }) => {
      const {
        wm, dock, log, onPowerRecovered, POWER_RECHECK_MS, POWER_RECHECK_IDLE_SECONDS, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS,
      } = await createAutohideManager(orientation);
      vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
      expect(dock.isVisible()).toBe(false);
      getSystemIdleState.mockReturnValue('active');
      for (const event of events) powerEmitter.emit(event);
      getCursorScreenPoint.mockClear();
      getPrimaryDisplay.mockClear();
      vi.advanceTimersByTime(POWER_RECHECK_MS - 1);
      expect(getSystemIdleState).not.toHaveBeenCalled();
      expect(getCursorScreenPoint).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(isSessionLocked).not.toHaveBeenCalled();
      expect(getSystemIdleState).toHaveBeenCalledWith(POWER_RECHECK_IDLE_SECONDS);
      expect(onPowerRecovered).toHaveBeenCalledTimes(1);
      expect(getPrimaryDisplay).toHaveBeenCalled();
      expect(getCursorScreenPoint).toHaveBeenCalled();
      expect(dock.isVisible()).toBe(false);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`电源自愈，清除前 ${before} 依据=getSystemIdleState`));
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('会话锁定状态查询失败'));

      cursor = orientation === 'top' ? { x: 800, y: 0 } : { x: 1599, y: 480 };
      vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
      expect(dock.isVisible()).toBe(true);
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(getSystemIdleState).toHaveBeenCalledTimes(1);
      expect(onPowerRecovered).toHaveBeenCalledTimes(1);
      wm.dispose();
    });

    it('locked、idle 和 unknown 期间持续等待且不查鼠标、不刷日志，直到 active 才自愈', async () => {
      const { wm, log, onPowerRecovered, POWER_RECHECK_MS, POWER_RECHECK_IDLE_SECONDS } = await createAutohideManager();
      getSystemIdleState.mockReturnValueOnce('locked').mockReturnValueOnce('idle').mockReturnValueOnce('unknown').mockReturnValue('active');
      powerEmitter.emit('lock-screen');
      log.mockClear();
      getCursorScreenPoint.mockClear();
      vi.advanceTimersByTime(3 * POWER_RECHECK_MS);
      expect(getSystemIdleState).toHaveBeenCalledTimes(3);
      expect(getSystemIdleState).toHaveBeenCalledWith(POWER_RECHECK_IDLE_SECONDS);
      expect(getCursorScreenPoint).not.toHaveBeenCalled();
      expect(onPowerRecovered).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(getCursorScreenPoint).toHaveBeenCalled();
      expect(onPowerRecovered).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('依据=getSystemIdleState'));
      wm.dispose();
    });

    it('连续收起、展开十次，每次重申 modal-panel 全工作区置顶与 moveTop，收起一小时不增加日志', async () => {
      const { wm, dock, log, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
      log.mockClear();
      dock.setAlwaysOnTop.mockClear();
      dock.setVisibleOnAllWorkspaces.mockClear();
      dock.moveTop.mockClear();
      for (let i = 0; i < 10; i++) {
        cursor = { x: 500, y: 500 };
        vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
        expect(dock.isVisible()).toBe(false);
        cursor = { x: 1599, y: 480 };
        vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
        expect(dock.isVisible()).toBe(true);
      }
      expect(dock.setAlwaysOnTop.mock.calls).toEqual(Array(10).fill([true, 'modal-panel']));
      expect(dock.setVisibleOnAllWorkspaces.mock.calls).toEqual(Array(10).fill([true, { visibleOnFullScreen: true }]));
      expect(dock.moveTop).toHaveBeenCalledTimes(10);
      cursor = { x: 500, y: 500 };
      vi.advanceTimersByTime(60 * 60_000);
      expect(dock.isVisible()).toBe(false);
      expect(log).not.toHaveBeenCalled();
      wm.dispose();
    });

    it('打开设置记一行诊断快照（含 sessionLocked），布局跳过只记一次且清洗非法 key', async () => {
      const { wm, dock, log, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
      getSystemIdleState.mockReturnValueOnce('active').mockReturnValueOnce('locked').mockReturnValueOnce('unknown');
      vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS + 25);
      const openAndRead = () => {
        log.mockClear();
        wm.openSettings();
        expect(log).toHaveBeenCalledTimes(1);
        const line = log.mock.calls[0]![0];
        return JSON.parse(line.slice(line.indexOf('{')));
      };
      expect(openAndRead()).toEqual({
        layer: 'autohide', orientation: 'right', collapsed: true, suspended: false, screenLocked: false, sessionLocked: false, disposed: false,
        autohideTimer: true, autohideDelayMs: AUTOHIDE_COLLAPSED_POLL_MS, lastTickAgoMs: 25, powerRecheckTimer: false,
        reportKey: 'right/float', layoutKey: 'right/float', edgeVisible: true, dockVisible: false,
        cachedDisplay: display, primaryDisplay: display,
      });
      expect(openAndRead()).toMatchObject({ sessionLocked: true });
      expect(openAndRead()).toMatchObject({ sessionLocked: null });

      log.mockClear();
      wm.updateSettings({ orientation: 'top' });
      wm.layout();
      wm.layout();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('等尺寸报告 当前=top/float 已有=right/float'));
      wm.reportContentSize(dock.webContents as never, { width: 88, height: 500, key: '合成标题/私有内容' });
      wm.openSettings();
      expect(log.mock.calls.join()).not.toContain('合成标题');
      wm.dispose();
    });

    it('记下小条渲染进程退出，dispose 销毁细线并停止复查定时器', async () => {
      const { wm, dock, views, log, onPowerRecovered, POWER_RECHECK_MS, AUTOHIDE_POLL_MS } = await createAutohideManager();
      vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
      const edge = views.get('edge')!;
      expect(edge.isVisible()).toBe(true);
      getSystemIdleState.mockReturnValue('locked');
      powerEmitter.emit('lock-screen');
      vi.advanceTimersByTime(POWER_RECHECK_MS);
      expect(getSystemIdleState).toHaveBeenCalledTimes(1);
      log.mockClear();
      dock.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 42 });
      wm.dispose();
      wm.dispose();
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        expect.stringContaining('render-process-gone reason=crashed exitCode=42'),
        expect.stringContaining('dispose'),
      ]);
      expect(edge.isDestroyed()).toBe(true);
      getSystemIdleState.mockReturnValue('active');
      vi.advanceTimersByTime(2 * POWER_RECHECK_MS);
      expect(getSystemIdleState).toHaveBeenCalledTimes(1);
      expect(onPowerRecovered).not.toHaveBeenCalled();
    });

    it('macOS 底边/顶边吸附在全屏程序坞或菜单栏隐藏时贴物理边，呼出时平滑让位，dispose 退订空间通知（含 id=0）', async () => {
      const macDisplay = {
        bounds: { x: 0, y: 0, width: 1408, height: 881 },
        workArea: { x: 0, y: 30, width: 1408, height: 762 },
        scaleFactor: 2,
      };
      getPrimaryDisplay.mockReturnValue(macDisplay);
      workspaceListeners.clear();
      nextWorkspaceSubId = 0;
      subscribeWorkspaceNotification.mockClear();
      unsubscribeWorkspaceNotification.mockClear();

      let chrome = { dockVisible: false, menuBarVisible: false, safeAreaTop: 0 };
      const queryMacChrome = vi.fn(async () => ({ ...chrome }));
      const {
        WindowManager, DOCK_SNAP_ANIM_MS, MAC_CHROME_WATCH_MS,
        MAC_CHROME_PREEMPT_DELAY_MS, MAC_CHROME_PREEMPT_HOLD_MS,
      } = await import('../../src/main/window-manager');
      let settings: Settings = { ...DEFAULT_SETTINGS, orientation: 'top', dockEdge: 'bottom', layer: 'autohide' };
      const store = {
        get: () => settings,
        update: (patch: Partial<Settings>) => { settings = { ...settings, ...patch }; return settings; },
        flush: vi.fn(),
      };
      const views = new Map<ViewName, FakeWindow>();
      const wm = new WindowManager({
        preload: '/synthetic/preload.cjs',
        load: (win, view) => { views.set(view, win as unknown as FakeWindow); },
        store: store as never,
        onSettingsChanged: vi.fn(),
        refreshNow: vi.fn(async () => ({ ok: true, pending: false })),
        quit: vi.fn(),
        log: vi.fn(),
        onMenuChanged: vi.fn(),
        queryMacChrome,
      });
      wm.create();
      const dock = views.get('dock')!;
      expect(dock.options.enableLargerThanScreen).toBe(true);
      expect(subscribeWorkspaceNotification).toHaveBeenCalledWith('NSWorkspaceActiveSpaceDidChangeNotification', expect.any(Function));

      dock.emit('ready-to-show');
      cursor = { x: 700, y: 840 };
      wm.reportContentSize(dock.webContents as never, { width: 500, height: 56, key: dockLayoutKey('top', 'autohide') });
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS + 32);
      // 全屏隐藏程序坞时：贴物理底边（881 - 8 - 56 = 817）
      expect(dock.getBounds()).toEqual({ x: 454, y: 817, width: 500, height: 56 });

      // 光标压到物理底边（y=880）时，即使系统程序坞还没真正出现（chrome.dockVisible 仍为 false），也提前上移让位
      cursor = { x: 700, y: 880 };
      vi.advanceTimersByTime(MAC_CHROME_WATCH_MS + MAC_CHROME_PREEMPT_DELAY_MS + DOCK_SNAP_ANIM_MS + 32);
      expect(dock.getBounds()).toEqual({ x: 454, y: 728, width: 500, height: 56 });

      // 若是误触（移回小条上且系统程序坞一直未呼出），过保持期后平滑落回底边
      cursor = { x: 700, y: 750 };
      vi.advanceTimersByTime(MAC_CHROME_PREEMPT_HOLD_MS + MAC_CHROME_WATCH_MS + DOCK_SNAP_ANIM_MS + 32);
      await Promise.resolve();
      await Promise.resolve();
      expect(dock.getBounds()).toEqual({ x: 454, y: 817, width: 500, height: 56 });

      // 再次压边且随后真实程序坞呼出：无抖动无缝交接给真实状态并保持在程序坞上方
      cursor = { x: 700, y: 880 };
      vi.advanceTimersByTime(MAC_CHROME_WATCH_MS + MAC_CHROME_PREEMPT_DELAY_MS + DOCK_SNAP_ANIM_MS + 32);
      expect(dock.getBounds()).toEqual({ x: 454, y: 728, width: 500, height: 56 });
      chrome = { dockVisible: true, menuBarVisible: false, safeAreaTop: 0 };
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      await Promise.resolve();
      cursor = { x: 700, y: 750 };
      vi.advanceTimersByTime(MAC_CHROME_PREEMPT_HOLD_MS + 250);
      expect(dock.getBounds()).toEqual({ x: 454, y: 728, width: 500, height: 56 });

      // 切换到顶边且菜单栏隐藏：贴物理顶边（0 + 8 = 8）；未抵到最顶（y=3）不误让位，真正抵到 y=0 才提前让到 38
      cursor = { x: 700, y: 36 };
      wm.updateSettings({ dockEdge: 'top', dockPosition: null });
      await Promise.resolve();
      await Promise.resolve();
      expect(dock.getBounds()).toEqual({ x: 454, y: 8, width: 500, height: 56 });

      cursor = { x: 700, y: 3 };
      vi.advanceTimersByTime(MAC_CHROME_WATCH_MS + MAC_CHROME_PREEMPT_DELAY_MS + DOCK_SNAP_ANIM_MS + 32);
      expect(dock.getBounds()).toEqual({ x: 454, y: 8, width: 500, height: 56 });

      cursor = { x: 700, y: 0 };
      vi.advanceTimersByTime(MAC_CHROME_WATCH_MS + MAC_CHROME_PREEMPT_DELAY_MS + DOCK_SNAP_ANIM_MS + 32);
      expect(dock.getBounds()).toEqual({ x: 454, y: 38, width: 500, height: 56 });

      chrome = { dockVisible: false, menuBarVisible: true, safeAreaTop: 0 };
      for (const { cb } of workspaceListeners.values()) cb();
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS + 32);
      expect(dock.getBounds()).toEqual({ x: 454, y: 38, width: 500, height: 56 });

      wm.dispose();
      expect(unsubscribeWorkspaceNotification).toHaveBeenCalledWith(0);
      getPrimaryDisplay.mockReturnValue(display);
    });
  });

  it('自动隐藏收起期间不向隐藏的小条推送快照，展开时立刻补发最新快照', async () => {
    const { wm, dock, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS } = await createAutohideManager();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(false);

    dock.webContents.send.mockClear();
    wm.applySnapshot({
      generatedAt: '2026-12-06T00:00:00.000Z', todayTokens: 456, todayCostUsd: 0.2,
      todayUnpricedModels: [], runningSessions: 0, tokensPerSecond: 0,
      geminiIncluded: true, geminiSessionsIncluded: true, backfill: null, providers: [], running: { total: 0, list: [] },
    });
    expect(dock.webContents.send).not.toHaveBeenCalled();

    cursor = { x: 1599, y: 480 };
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(true);
    expect(dock.webContents.send).toHaveBeenCalledWith('dock:snapshot', expect.objectContaining({ todayTokens: 456 }));
    wm.dispose();
  });

  it('悬停卡按需创建，隐藏时不收快照广播，闲置超时后销毁并可再次重建', async () => {
    const { wm, views, CARD_IDLE_DESTROY_MS } = await createAutohideManager();
    // 启动时不建悬停卡窗口
    expect(views.get('card')).toBeUndefined();

    // 首次悬停才创建，就绪并报尺寸后显示
    wm.hoverEnter('claude', { x: 4, y: 100, width: 80, height: 70 });
    const firstCard = views.get('card')!;
    expect(firstCard).toBeDefined();
    firstCard.emit('ready-to-show');
    wm.reportContentSize(firstCard.webContents as never, { width: 288, height: 200, key: 'claude' });
    expect(firstCard.isVisible()).toBe(true);

    // 隐藏后快照更新不再发给隐藏的 card；再次悬停时才补发最新快照
    wm.unpin();
    expect(firstCard.isVisible()).toBe(false);
    firstCard.webContents.send.mockClear();
    wm.applySnapshot({
      generatedAt: '2026-12-06T00:00:00.000Z', todayTokens: 123, todayCostUsd: 0.1,
      todayUnpricedModels: [], runningSessions: 0, tokensPerSecond: 0,
      geminiIncluded: true, geminiSessionsIncluded: true, backfill: null, providers: [], running: { total: 0, list: [] },
    });
    expect(firstCard.webContents.send).not.toHaveBeenCalled();

    wm.hoverEnter('sessions', { x: 4, y: 200, width: 80, height: 70 });
    expect(firstCard.webContents.send).toHaveBeenCalledWith('dock:snapshot', expect.objectContaining({ todayTokens: 123 }));

    // 隐藏超过 CARD_IDLE_DESTROY_MS 后自动销毁
    wm.unpin();
    vi.advanceTimersByTime(CARD_IDLE_DESTROY_MS);
    expect(firstCard.isDestroyed()).toBe(true);

    // 再次悬停能正常新建窗口
    wm.hoverEnter('sessions', { x: 4, y: 200, width: 80, height: 70 });
    const secondCard = views.get('card')!;
    expect(secondCard).not.toBe(firstCard);
    expect(secondCard.isDestroyed()).toBe(false);
    wm.dispose();
  });
});

describe('WindowManager 多屏跨屏拖动与混合 DPI', () => {
  // 还原真实双屏场景：主屏 125%，右侧竖屏副屏 150% 且含负 Y 坐标
  const primary: FakeDisplay = {
    id: 101,
    bounds: { x: 0, y: 0, width: 2048, height: 1152 },
    workArea: { x: 0, y: 0, width: 2048, height: 1104 },
    scaleFactor: 1.25,
    pxOrigin: { x: 0, y: 0 },
  };
  const secondary: FakeDisplay = {
    id: 102,
    bounds: { x: 2048, y: -428, width: 1068, height: 1708 },
    workArea: { x: 2048, y: -428, width: 1068, height: 1708 },
    scaleFactor: 1.5,
    pxOrigin: { x: 2560, y: -641 },
  };

  it('从 125% 主屏跨屏拖到 150% 负 Y 副屏右边吸附，悬停卡、自动隐藏细线和设置窗都跟随副屏', async () => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock, views, AUTOHIDE_POLL_MS, AUTOHIDE_COLLAPSED_POLL_MS, DOCK_SNAP_ANIM_MS } = await createAutohideManager();

    // 初始在主屏右边居中：x = 2048 - 8 - 88 = 1952, y = (1104 - 500) / 2 = 302
    expectWindowBoundsOn(dock, { x: 1952, y: 302, width: 88, height: 500 }, primary);

    // 起拖：从主屏拖过共享边界（x=2048）到副屏右侧（负 Y 区域）
    wm.dockDrag('start', 1996, 552);
    // 先停在主屏右边缘内侧（x=2040）仍归主屏
    wm.dockDrag('move', 2040, 552);
    expectWindowBoundsOn(dock, { x: 1960, y: 302, width: 88, height: 500 }, primary);

    // 指针越过 x=2048 进入副屏，小条切到副屏左沿
    wm.dockDrag('move', 2056, 552);
    expectWindowBoundsOn(dock, { x: 2048, y: 302, width: 88, height: 500 }, secondary);

    // 继续拖到副屏右沿偏上（y = -100，小条顶部 y = -350）
    wm.dockDrag('move', 3070, -100);
    expectWindowBoundsOn(dock, { x: 3026, y: -350, width: 88, height: 500 }, secondary);
    wm.dockDrag('end', 3070, -100);
    expect(wm.effectiveSettings()).toMatchObject({
      dockEdge: 'right',
      orientation: 'right',
      dockPosition: { x: 3020, y: -350 },
    });
    vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    expectWindowBoundsOn(dock, { x: 3020, y: -350, width: 88, height: 500 }, secondary);

    // 悬停卡在副屏小条左侧展开并按 150% 物理原点定位
    wm.hoverEnter('claude', { x: 10, y: 100, width: 20, height: 20 });
    const card = views.get('card')!;
    card.emit('ready-to-show');
    wm.reportContentSize(card.webContents as never, { width: 200, height: 120, key: 'claude' });
    expectWindowBoundsOn(card, { x: 2812, y: -300, width: 200, height: 120 }, secondary);
    expect(card.isVisible()).toBe(true);

    // 离开安全区自动收起，细线贴副屏右边并能从副屏边缘热区唤回
    cursor = { x: 2500, y: 0 };
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    const line = views.get('edge')!;
    expect(dock.isVisible()).toBe(false);
    expect(line.isVisible()).toBe(true);
    expectWindowBoundsOn(line, { x: 3086, y: -160, width: 30, height: 120 }, secondary);

    cursor = { x: 3115, y: -100 };
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(true);
    expect(line.isVisible()).toBe(false);

    // 打开设置窗口居中在副屏工作区
    wm.openSettings();
    const settingsWin = views.get('settings')!;
    wm.reportContentSize(settingsWin.webContents as never, { width: 420, height: 500, key: 'settings' });
    const sb = settingsWin.getBounds();
    expect(sb.x).toBeGreaterThanOrEqual(secondary.workArea.x);
    expect(sb.x + sb.width).toBeLessThanOrEqual(secondary.workArea.x + secondary.workArea.width);

    wm.dispose();
  });

  it('跨屏自由悬浮与顶边换向吸附到副屏，断开副屏后自动回落主屏并在重连后恢复', async () => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock } = await createAutohideManager();

    // 拖到副屏中部自由悬浮
    wm.dockDrag('start', 1996, 552);
    wm.dockDrag('move', 2544, 200);
    wm.dockDrag('end', 2544, 200);
    expect(wm.effectiveSettings()).toMatchObject({
      dockEdge: null,
      dockPosition: { x: 2500, y: -50 },
    });
    expectWindowBoundsOn(dock, { x: 2500, y: -50, width: 88, height: 500 }, secondary);

    // 断开副屏：display-removed 触发后自动回落并夹紧到主屏工作区
    activeDisplays = [primary];
    screenEmitter.emit('display-removed');
    expectWindowBoundsOn(dock, { x: 1960, y: 0, width: 88, height: 500 }, primary);

    // 副屏重新接回：未移动位置时自动回到副屏原位置
    activeDisplays = [primary, secondary];
    screenEmitter.emit('display-added');
    expectWindowBoundsOn(dock, { x: 2500, y: -50, width: 88, height: 500 }, secondary);

    // 从副屏自由态拖到副屏顶边，切换为横条吸附
    wm.dockDrag('start', 2544, 200);
    wm.dockDrag('move', 2544, -400);
    wm.dockDrag('end', 2544, -400);
    expect(wm.effectiveSettings()).toMatchObject({
      dockEdge: 'top',
      orientation: 'top',
    });
    expect(wm.effectiveSettings().dockPosition?.y).toBe(-420);
    wm.reportContentSize(dock.webContents as never, { width: 500, height: 56, key: 'top/float' });
    const savedPos = wm.effectiveSettings().dockPosition!;
    expectWindowBoundsOn(dock, { x: savedPos.x, y: -420, width: 500, height: 56 }, secondary);

    wm.dispose();
  });

  it('副屏上点居中对齐、回边居中和切边都在副屏内居中，不弹回主屏；拖回主屏后恢复主屏居中', async () => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock, DOCK_SNAP_ANIM_MS } = await createAutohideManager();

    // 拖到副屏右边偏上
    wm.dockDrag('start', 1996, 552);
    wm.dockDrag('move', 3070, -100);
    wm.dockDrag('end', 3070, -100);
    vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    expect(wm.effectiveSettings()).toMatchObject({
      dockEdge: 'right',
      dockPosition: { x: 3020, y: -350 },
      dockDisplayId: secondary.id,
    });

    // 在副屏点「居中对齐」：dockPosition 清零但留在副屏右边居中（y = -428 + (1708 - 500) / 2 = 176）
    wm.updateSettings({ dockPosition: null });
    expect(wm.effectiveSettings()).toMatchObject({
      dockEdge: 'right',
      dockPosition: null,
      dockDisplayId: secondary.id,
    });
    expectWindowBoundsOn(dock, { x: 3020, y: 176, width: 88, height: 500 }, secondary);

    // 在副屏切「屏幕顶部」：留在副屏顶边居中（x = 2048 + (1068 - 500) / 2 = 2332, y = -428 + 8 = -420）
    wm.updateSettings({ orientation: 'top', dockEdge: 'top', dockPosition: null });
    wm.reportContentSize(dock.webContents as never, { width: 500, height: 56, key: 'top/float' });
    expectWindowBoundsOn(dock, { x: 2332, y: -420, width: 500, height: 56 }, secondary);

    // 副屏居中状态下断开副屏：自动回落主屏顶边居中（x = (2048 - 500) / 2 = 774, y = 8）；重连后回到副屏居中
    activeDisplays = [primary];
    screenEmitter.emit('display-removed');
    expectWindowBoundsOn(dock, { x: 774, y: 8, width: 500, height: 56 }, primary);
    activeDisplays = [primary, secondary];
    screenEmitter.emit('display-added');
    expectWindowBoundsOn(dock, { x: 2332, y: -420, width: 500, height: 56 }, secondary);

    // 拖回主屏后记主屏的 ID，再点「居中对齐」清成 null，跟随主屏居中
    wm.dockDrag('start', 2582, -392);
    wm.dockDrag('move', 500, 10);
    wm.dockDrag('end', 500, 10);
    vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    expect(wm.effectiveSettings().dockDisplayId).toBe(primary.id);
    wm.updateSettings({ dockPosition: null });
    expect(wm.effectiveSettings().dockDisplayId).toBeNull();
    expectWindowBoundsOn(dock, { x: 774, y: 8, width: 500, height: 56 }, primary);

    // 兼容旧配置：仅有副屏 dockPosition、无 dockDisplayId 时点「居中对齐」仍留在副屏居中
    wm.updateSettings({ orientation: 'right', dockEdge: 'right', dockPosition: { x: 3020, y: -350 }, dockDisplayId: null });
    wm.reportContentSize(dock.webContents as never, { width: 88, height: 500, key: 'right/float' });
    wm.updateSettings({ dockPosition: null });
    expect(wm.effectiveSettings().dockDisplayId).toBe(secondary.id);
    expectWindowBoundsOn(dock, { x: 3020, y: 176, width: 88, height: 500 }, secondary);

    wm.dispose();
  });

  it('主屏分辨率变大、旧坐标落到主屏时，小条仍在记下的副屏，居中后也不跳', async () => {
    const full = (id: number, x: number, width: number, height = 1080): FakeDisplay => {
      const bounds = { x, y: 0, width, height };
      return { id, bounds, workArea: bounds, scaleFactor: 1, pxOrigin: { x, y: 0 } };
    };
    const main = full(1, 0, 1920);
    const side = full(2, 1920, 1920);
    activeDisplays = [main, side];
    getPrimaryDisplay.mockReturnValue(main);
    const { wm, dock } = await createAutohideManager();
    wm.updateSettings({ dockEdge: 'left', dockPosition: { x: 1928, y: 200 }, dockDisplayId: 2 });
    expectWindowBoundsOn(dock, { x: 1928, y: 200, width: 88, height: 500 }, side);

    const wideMain = full(1, 0, 2560, 1440);
    const movedSide = full(2, 2560, 1920);
    activeDisplays = [wideMain, movedSide];
    getPrimaryDisplay.mockReturnValue(wideMain);
    screenEmitter.emit('display-metrics-changed');
    expectWindowBoundsOn(dock, { x: 2568, y: 200, width: 88, height: 500 }, movedSide);
    wm.updateSettings({ dockPosition: null });
    expect(wm.effectiveSettings().dockDisplayId).toBe(2);
    expectWindowBoundsOn(dock, { x: 2568, y: 290, width: 88, height: 500 }, movedSide);
    wm.dispose();
  });

  it('副屏换成另一块新屏后按坐标显示在新屏，点居中时改记新屏，不跳回主屏', async () => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock } = await createAutohideManager();
    wm.updateSettings({ dockPosition: { x: 3020, y: -350 }, dockDisplayId: 102 });
    const replaced = { ...secondary, id: 103 };
    activeDisplays = [primary, replaced];
    screenEmitter.emit('display-added');
    expectWindowBoundsOn(dock, { x: 3020, y: -350, width: 88, height: 500 }, replaced);
    wm.updateSettings({ dockPosition: null });
    expect(wm.effectiveSettings().dockDisplayId).toBe(103);
    expectWindowBoundsOn(dock, { x: 3020, y: 176, width: 88, height: 500 }, replaced);
    wm.dispose();
  });

  it('从矮屏拖到高屏时按没裁短的尺寸摆放、预览和吸附，松手前后一致', async () => {
    const lowBounds = { x: 0, y: 0, width: 1600, height: 500 };
    const low: FakeDisplay = { id: 1, bounds: lowBounds, workArea: lowBounds, scaleFactor: 1, pxOrigin: { x: 0, y: 0 } };
    const tallBounds = { x: 1600, y: 0, width: 1600, height: 1040 };
    const tall: FakeDisplay = { id: 2, bounds: tallBounds, workArea: tallBounds, scaleFactor: 1, pxOrigin: { x: 1600, y: 0 } };
    activeDisplays = [low, tall];
    getPrimaryDisplay.mockReturnValue(low);
    const { wm, dock, views, DOCK_SNAP_ANIM_MS } = await createAutohideManager();
    wm.reportContentSize(dock.webContents as never, { width: 88, height: 620, key: 'right/float' });
    expectWindowBoundsOn(dock, { x: 1504, y: 0, width: 88, height: 500 }, low);

    wm.dockDrag('start', 1548, 10);
    wm.dockDrag('move', 2400, 505); // 小条顶部 495：按裁短的 500 高算离底边还有 45，按 620 高已经贴底
    const moving = { x: 2356, y: 420, width: 88, height: 620 };
    expectWindowBoundsOn(dock, moving, tall);
    expect(views.get('edge')?.isVisible()).toBe(true);

    // 拉到副屏右边吸附：预览、松手后的位置和大小一致
    wm.dockDrag('move', 3170, 200);
    expectWindowBoundsOn(views.get('edge')!, { x: 3104, y: 190, width: 88, height: 620 }, tall);
    wm.dockDrag('end', 3170, 200);
    vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    expect(wm.effectiveSettings()).toMatchObject({ dockEdge: 'right', dockPosition: { x: 3104, y: 190 }, dockDisplayId: 2 });
    expectWindowBoundsOn(dock, { x: 3104, y: 190, width: 88, height: 620 }, tall);
    wm.dispose();
  });

  it.each([
    { from: '拖到主屏后', initial: {} },
    { from: '旧配置只有坐标，启动时补上 ID', initial: { dockPosition: { x: 1952, y: 200 } } },
  ])('主屏变窄、旧坐标落到副屏时，小条仍在主屏（$from）', async ({ initial }) => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock, DOCK_SNAP_ANIM_MS } = await createAutohideManager('right', initial);
    if (!('dockPosition' in initial)) {
      wm.dockDrag('start', 1996, 552);
      wm.dockDrag('end', 1996, 450);
      vi.advanceTimersByTime(DOCK_SNAP_ANIM_MS);
    }
    expect(wm.effectiveSettings()).toMatchObject({ dockPosition: { x: 1952, y: 200 }, dockDisplayId: primary.id });
    const small = { ...primary, bounds: { x: 0, y: 0, width: 1600, height: 900 }, workArea: { x: 0, y: 0, width: 1600, height: 860 } };
    const moved = { ...secondary, bounds: { ...secondary.bounds, x: 1600 }, workArea: { ...secondary.workArea, x: 1600 } };
    activeDisplays = [small, moved];
    getPrimaryDisplay.mockReturnValue(small);
    screenEmitter.emit('display-metrics-changed');
    expectWindowBoundsOn(dock, { x: 1504, y: 200, width: 88, height: 500 }, small);
    wm.dispose();
  });

  it('旧配置的坐标在没接上的副屏时不补 ID，接回后仍回到副屏', async () => {
    activeDisplays = [primary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock } = await createAutohideManager('right', { dockPosition: { x: 3020, y: -350 } });
    expect(wm.effectiveSettings().dockDisplayId).toBeNull();
    activeDisplays = [primary, secondary];
    screenEmitter.emit('display-added');
    expectWindowBoundsOn(dock, { x: 3020, y: -350, width: 88, height: 500 }, secondary);
    wm.dispose();
  });

  it('起拖时报来的横条尺寸只给预览用：首次拖到上边，预览和松手后一样长', async () => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock, views } = await createAutohideManager();
    const top = { width: 783, height: 56, key: 'top/float' };
    wm.dockDrag('start', 1996, 552);
    wm.reportContentSize(dock.webContents as never, top);
    wm.dockDrag('move', 1000, 255);
    expectWindowBoundsOn(dock, { x: 956, y: 5, width: 88, height: 500 }, primary);
    const shown = { x: 609, y: 8, width: 783, height: 56 };
    expectWindowBoundsOn(views.get('edge')!, shown, primary);
    wm.dockDrag('end', 1000, 255);
    wm.reportContentSize(dock.webContents as never, top);
    expectWindowBoundsOn(dock, shown, primary);
    wm.dispose();
  });

  it('指针的小数坐标还在左屏时不提前换屏', async () => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, dock } = await createAutohideManager();
    wm.dockDrag('start', 1996, 552);
    wm.dockDrag('move', 2047.5, 552);
    expectWindowBoundsOn(dock, { x: 1960, y: 302, width: 88, height: 500 }, primary);
    wm.dockDrag('move', 2048, 552);
    expectWindowBoundsOn(dock, { x: 2048, y: 302, width: 88, height: 500 }, secondary);
    wm.dispose();
  });

  it('设置窗口加载时重复打开只转发页签和定位请求，半秒没报告高度也等副屏居中再显示', async () => {
    activeDisplays = [primary, secondary];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, views } = await createAutohideManager();
    wm.updateSettings({ dockDisplayId: 102 });
    wm.openSettings();
    const win = views.get('settings')!;
    vi.advanceTimersByTime(200);
    wm.openSettings('pricing');
    wm.openSettings('general', 'focus');
    expect(win.webContents.send.mock.calls).toEqual([
      [IPC.settingsTab, 'pricing'], [IPC.settingsTab, 'general'], [IPC.updateReveal, 'focus'],
    ]);
    expect(win.isVisible()).toBe(false);
    expect(win.isFocused()).toBe(false);
    vi.advanceTimersByTime(300);
    expect(win.isVisible()).toBe(true);
    expect(win.isFocused()).toBe(true);
    const { x, y, width, height } = win.getBounds();
    expect(height).toBe(560);
    expect(x + width / 2).toBe(2048 + 1068 / 2);
    expect(y + height / 2).toBe(-428 + 1708 / 2);
    wm.dispose();
  });

  it('窄副屏上仪表盘最小宽度不超过工作区，存下的尺寸仍能通过设置校验', async () => {
    const bounds = { x: 2048, y: 0, width: 720, height: 1280 };
    const narrow: FakeDisplay = { id: 5, bounds, workArea: bounds, scaleFactor: 1.5 };
    activeDisplays = [primary, narrow];
    getPrimaryDisplay.mockReturnValue(primary);
    const { wm, views } = await createAutohideManager();
    wm.updateSettings({ dockDisplayId: 5 });
    wm.openDashboard();
    const win = views.get('dashboard')!;
    expect(win.options).toMatchObject({ x: 2048, width: 720, minWidth: 720 });
    win.setBounds({ x: 2048, y: 100, width: 720, height: 800 });
    wm.dashboardMinHeight(700);
    expect(win.setMinimumSize).toHaveBeenLastCalledWith(720, 700);
    wm.dashboardResize('e', 'start', 2768, 300);
    wm.dashboardResize('e', 'move', 2700, 300);
    expect(win.getBounds()).toEqual({ x: 2048, y: 100, width: 720, height: 800 });
    wm.dashboardResize('e', 'end', 2700, 300);
    vi.advanceTimersByTime(300);
    expect(wm.effectiveSettings().dashboardBounds).toEqual({ x: 2048, y: 100, width: 920, height: 800 });
    wm.dispose();
  });
});

describe('界面进程崩溃后的恢复', () => {
  const crash = (win: FakeWindow) => win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 2 });
  const anchor = { x: 4, y: 100, width: 80, height: 70 };

  function readyCard({ wm, views }: Awaited<ReturnType<typeof createAutohideManager>>, key: string) {
    const win = views.get('card')!;
    win.emit('ready-to-show');
    wm.reportContentSize(win.webContents as never, { width: 288, height: 200, key });
    expect(win.isVisible()).toBe(true);
    return win;
  }

  it.each(['崩溃', '意外销毁'])('固定卡%s后通知小条取消固定，能打开别的卡并按时自动隐藏', async (reason) => {
    const ctx = await createAutohideManager();
    const { wm, dock } = ctx;
    wm.togglePin('claude', anchor);
    const first = readyCard(ctx, 'claude');
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY * 2);
    expect(dock.isVisible()).toBe(true);
    expect(dock.webContents.send).toHaveBeenCalledWith(IPC.hover, { id: 'claude', pinned: true });

    if (reason === '崩溃') crash(first);
    else first.destroy();
    vi.advanceTimersByTime(0);
    expect(first.isDestroyed()).toBe(true);
    expect(dock.webContents.send).toHaveBeenCalledWith(IPC.hover, null);
    expect(wm.getHover()).toBeNull();

    wm.hoverEnter('codex', anchor);
    const next = readyCard(ctx, 'codex');
    expect(next).not.toBe(first);
    expect(dock.webContents.send).toHaveBeenCalledWith(IPC.hover, { id: 'codex', pinned: false });
    // 鼠标一直在安全区外，卡片关闭时就应重新开始计时。
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY);
    expect(dock.isVisible()).toBe(false);
    expect(next.isVisible()).toBe(false);
    wm.dispose();
  });

  it('鼠标在卡内时崩溃，下一张卡仍按悬停延时收起', async () => {
    const ctx = await createAutohideManager();
    const { wm, dock } = ctx;
    wm.hoverEnter('claude', anchor);
    const first = readyCard(ctx, 'claude');
    wm.cardPointer(true);
    crash(first);
    vi.advanceTimersByTime(0);

    wm.hoverEnter('codex', anchor);
    const next = readyCard(ctx, 'codex');
    wm.hoverLeave();
    vi.advanceTimersByTime(HOVER_HIDE_DELAY - 1);
    expect(next.isVisible()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(next.isVisible()).toBe(false);
    expect(dock.isVisible()).toBe(true);
    wm.dispose();
  });

  it('旧卡已销毁但 closed 迟到，不取消新卡的固定或通知小条收起', async () => {
    const ctx = await createAutohideManager();
    const { wm, dock } = ctx;
    wm.hoverEnter('claude', anchor);
    const first = readyCard(ctx, 'claude');
    first.destroyed = true;
    first.visible = false;
    wm.togglePin('codex', anchor);
    const next = readyCard(ctx, 'codex');
    expect(next).not.toBe(first);

    dock.webContents.send.mockClear();
    first.emit('closed');
    wm.hoverLeave();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY * 2);
    expect(dock.webContents.send).not.toHaveBeenCalledWith(IPC.hover, null);
    expect(wm.getHover()).toEqual({ id: 'codex', pinned: true });
    expect(next.isVisible()).toBe(true);
    expect(dock.isVisible()).toBe(true);
    wm.dispose();
  });

  it('小条重新加载，连着崩溃时越等越久；退出后不再加载', async () => {
    const { wm, dock, views } = await createAutohideManager();
    const reloaded = () => { const did = views.has('dock'); views.delete('dock'); return did; };
    reloaded();
    crash(dock);
    crash(dock); // 等着重新加载时又来一次通知，不重复安排
    vi.advanceTimersByTime(999);
    expect(reloaded()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(reloaded()).toBe(true);
    crash(dock);
    vi.advanceTimersByTime(1_999);
    expect(reloaded()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(reloaded()).toBe(true);

    crash(dock);
    wm.dispose();
    vi.advanceTimersByTime(60_000);
    expect(reloaded()).toBe(false);
  });

  it('设置、仪表盘关掉，下次打开重新建', async () => {
    const { wm, views } = await createAutohideManager();
    for (const [view, open] of [['settings', () => wm.openSettings()], ['dashboard', () => wm.openDashboard()]] as const) {
      open();
      const win = views.get(view)!;
      crash(win);
      vi.advanceTimersByTime(0);
      expect(win.isDestroyed()).toBe(true);
      open();
      expect(views.get(view)).not.toBe(win);
    }
    wm.dispose();
  });

  it('收起时的细线窗口崩溃后补一个，连着崩溃时越等越久', async () => {
    const { wm, dock, views, AUTOHIDE_POLL_MS } = await createAutohideManager();
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(false);
    for (const delay of [1_000, 2_000]) {
      const edge = views.get('edge')!;
      crash(edge);
      vi.advanceTimersByTime(delay - 1);
      expect(edge.isDestroyed()).toBe(true);
      expect(views.get('edge')).toBe(edge);
      vi.advanceTimersByTime(1);
      expect(views.get('edge')).not.toBe(edge);
    }
    wm.dispose();
  });
});
