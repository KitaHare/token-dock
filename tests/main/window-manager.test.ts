// 自动隐藏轮询节奏与锁屏/睡眠暂停（M1）的单元测试。
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type Settings, type ViewName } from '../../src/shared/contracts';
import { AUTOHIDE_HIDE_DELAY, AUTOHIDE_SHOW_DELAY, dockLayoutKey } from '../../src/shared/layout';

const display = {
  bounds: { x: 0, y: 0, width: 1600, height: 1000 },
  workArea: { x: 0, y: 0, width: 1600, height: 960 },
  scaleFactor: 2,
};

let cursor = { x: 500, y: 500 };
const windows: FakeWindow[] = [];

class FakeWindow extends EventEmitter {
  visible = false;
  destroyed = false;
  focused = false;
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  readonly webContents = {
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
  };
  readonly hookWindowMessage = vi.fn();
  readonly setIgnoreMouseEvents = vi.fn();
  readonly setAlwaysOnTop = vi.fn();
  readonly setVisibleOnAllWorkspaces = vi.fn();
  readonly setVibrancy = vi.fn();
  readonly moveTop = vi.fn();

  constructor() {
    super();
    windows.push(this);
  }

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  show() { this.visible = true; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  focus() { this.focused = true; }
  close() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  setBounds(b: { x: number; y: number; width: number; height: number }) { this.bounds = b; }
  getBounds() { return this.bounds; }
  getNormalBounds() { return this.bounds; }
}

const screenEmitter = new EventEmitter();
const powerEmitter = new EventEmitter();
const themeEmitter = new EventEmitter();
const getCursorScreenPoint = vi.fn(() => cursor);
const getPrimaryDisplay = vi.fn(() => display);

vi.mock('electron', () => ({
  BrowserWindow: FakeWindow,
  Menu: { buildFromTemplate: vi.fn(() => ({ on: vi.fn(), popup: vi.fn() })) },
  nativeTheme: Object.assign(themeEmitter, { shouldUseHighContrastColors: false, prefersReducedTransparency: false }),
  powerMonitor: powerEmitter,
  screen: Object.assign(screenEmitter, {
    getPrimaryDisplay,
    getDisplayMatching: () => display,
    getCursorScreenPoint,
    dipToScreenRect: (_w: unknown, r: unknown) => r,
    screenToDipRect: (_w: unknown, r: unknown) => r,
  }),
}));

vi.mock('../../src/main/win32/ffi', () => ({ hwndOf: vi.fn(() => 1) }));
vi.mock('../../src/main/win32/glass', () => ({ disableFrosted: vi.fn(), enableFrosted: vi.fn(() => true), isEnergySaverOn: vi.fn(() => false), setCorners: vi.fn() }));
vi.mock('../../src/main/win32/registry', () => ({ isTransparencyEnabled: vi.fn(() => true) }));
vi.mock('../../src/main/win32/window-pos', () => ({ setWindowRectPx: vi.fn() }));
vi.mock('../../src/main/tray-icon', () => ({ trayIcon: vi.fn() }));

async function createAutohideManager() {
  const { WindowManager, AUTOHIDE_COLLAPSED_POLL_MS, AUTOHIDE_POLL_MS, CARD_IDLE_DESTROY_MS } = await import('../../src/main/window-manager');
  let settings: Settings = { ...DEFAULT_SETTINGS, orientation: 'right', layer: 'autohide' };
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
    refreshNow: vi.fn(async () => ({ ok: true })),
    quit: vi.fn(),
    log: vi.fn(),
    onMenuChanged: vi.fn(),
  });
  wm.create();
  const dock = views.get('dock')!;
  dock.emit('ready-to-show');
  wm.reportContentSize(dock.webContents as never, { width: 88, height: 500, key: dockLayoutKey('right', 'autohide') });
  return { wm, dock, views, AUTOHIDE_COLLAPSED_POLL_MS, AUTOHIDE_POLL_MS, CARD_IDLE_DESTROY_MS };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  windows.length = 0;
  cursor = { x: 500, y: 500 };
  screenEmitter.removeAllListeners();
  powerEmitter.removeAllListeners();
  themeEmitter.removeAllListeners();
});

afterEach(() => {
  vi.useRealTimers();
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
