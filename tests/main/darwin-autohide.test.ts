// macOS 自动隐藏收起态远离边缘静止退避轮询的单元测试。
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

class FakeWindow extends EventEmitter {
  visible = false;
  destroyed = false;
  focused = false;
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  readonly webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn(), send: vi.fn() };
  readonly hookWindowMessage = vi.fn();
  readonly setIgnoreMouseEvents = vi.fn();
  readonly setAlwaysOnTop = vi.fn();
  readonly setVisibleOnAllWorkspaces = vi.fn();
  readonly setVibrancy = vi.fn();
  readonly moveTop = vi.fn();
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

vi.mock('electron', () => ({
  BrowserWindow: FakeWindow,
  Menu: { buildFromTemplate: vi.fn(() => ({ on: vi.fn(), popup: vi.fn() })) },
  nativeTheme: Object.assign(themeEmitter, { shouldUseHighContrastColors: false, prefersReducedTransparency: false }),
  powerMonitor: powerEmitter,
  screen: Object.assign(screenEmitter, {
    getPrimaryDisplay: () => display,
    getDisplayMatching: () => display,
    getCursorScreenPoint,
    dipToScreenRect: (_w: unknown, r: unknown) => r,
    screenToDipRect: (_w: unknown, r: unknown) => r,
  }),
  systemPreferences: {
    subscribeWorkspaceNotification: vi.fn(() => 0),
    unsubscribeWorkspaceNotification: vi.fn(),
  },
}));

vi.mock('../../src/main/win32/ffi', () => ({ hwndOf: vi.fn(() => 1) }));
vi.mock('../../src/main/win32/glass', () => ({ disableFrosted: vi.fn(), enableFrosted: vi.fn(() => true), isEnergySaverOn: vi.fn(() => false), setCorners: vi.fn() }));
vi.mock('../../src/main/win32/registry', () => ({ isTransparencyEnabled: vi.fn(() => true) }));
vi.mock('../../src/main/win32/window-pos', () => ({ setWindowRectPx: vi.fn() }));
vi.mock('../../src/main/tray-icon', () => ({ trayIcon: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  cursor = { x: 500, y: 500 };
  screenEmitter.removeAllListeners();
  powerEmitter.removeAllListeners();
  themeEmitter.removeAllListeners();
});

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(process.platform !== 'darwin' && process.platform !== 'win32')('自动隐藏静止退避轮询', () => {
  it('远离热区静止满 2 秒后降频到 450ms，鼠标一动立刻回到 150ms，靠近边缘不退避，进热区切回 50ms 展开', async () => {
    const {
      WindowManager,
      AUTOHIDE_POLL_MS,
      AUTOHIDE_COLLAPSED_POLL_MS,
      AUTOHIDE_IDLE_POLL_MS,
      AUTOHIDE_STILL_AFTER_MS,
    } = await import('../../src/main/window-manager');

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
      refreshNow: vi.fn(async () => ({ ok: true, pending: false })),
      quit: vi.fn(),
      log: vi.fn(),
      onMenuChanged: vi.fn(),
    });
    wm.create();
    const dock = views.get('dock')!;
    dock.emit('ready-to-show');
    wm.reportContentSize(dock.webContents as never, { width: 88, height: 500, key: dockLayoutKey('right', 'autohide') });

    // 收起
    vi.advanceTimersByTime(AUTOHIDE_HIDE_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(false);

    // 远离边缘静止超过 2 秒后进入 450ms 退避
    vi.advanceTimersByTime(AUTOHIDE_STILL_AFTER_MS + AUTOHIDE_COLLAPSED_POLL_MS * 2);
    getCursorScreenPoint.mockClear();
    vi.advanceTimersByTime(AUTOHIDE_IDLE_POLL_MS * 4);
    expect(getCursorScreenPoint).toHaveBeenCalledTimes(4);

    // 鼠标移动 1px（仍远离边缘）：立刻恢复 150ms
    cursor = { x: 501, y: 500 };
    vi.advanceTimersByTime(AUTOHIDE_IDLE_POLL_MS);
    getCursorScreenPoint.mockClear();
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS * 4);
    expect(getCursorScreenPoint).toHaveBeenCalledTimes(4);

    // 靠近边缘（< 160px）即使静止很久也不退避，保持 150ms
    cursor = { x: 1500, y: 500 };
    vi.advanceTimersByTime(AUTOHIDE_STILL_AFTER_MS + AUTOHIDE_COLLAPSED_POLL_MS * 3);
    getCursorScreenPoint.mockClear();
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS * 4);
    expect(getCursorScreenPoint).toHaveBeenCalledTimes(4);

    // 进入热区：120ms 后正常展开
    cursor = { x: 1599, y: 480 };
    vi.advanceTimersByTime(AUTOHIDE_COLLAPSED_POLL_MS + AUTOHIDE_SHOW_DELAY + AUTOHIDE_POLL_MS);
    expect(dock.isVisible()).toBe(true);
    wm.dispose();
  });
});
