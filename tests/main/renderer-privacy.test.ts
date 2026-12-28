import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installClaudeQuotaPlugin, readClaudePluginState } from '../../src/main/claude-plugin';
import { buildSnapshot } from '../../src/main/core-host/snapshot';
import { downloadFile, fetchLatestRelease } from '../../src/main/net/update-transport';
import { readCheckRecord, writeCheckRecord } from '../../src/main/update/check-record';
import { ASSET_DOWNLOAD_PREFIX, MAC_ARM64_ASSET, WINDOWS_ASSET } from '../../src/core/update/release';
import { DEFAULT_SETTINGS, IPC, type ActiveSession, type DockSnapshot, type InitialState, type Settings, type ViewName } from '../../src/shared/contracts';
import { dockLayoutKey } from '../../src/shared/layout';

const windows: TestWindow[] = [];

class TestWindow extends EventEmitter {
  readonly webContents = {
    mainFrame: { url: '' },
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
  };

  readonly loadURL = vi.fn(async (url: string) => {
    this.webContents.mainFrame.url = url;
  });

  readonly loadFile = vi.fn(async (path: string, { query }: { query: Record<string, string> }) => {
    const url = pathToFileURL(path);
    url.search = new URLSearchParams(query).toString();
    this.webContents.mainFrame.url = url.href;
  });

  constructor() {
    super();
    windows.push(this);
  }

  destroyed = false;
  visible = false;
  readonly hookWindowMessage = vi.fn();
  readonly setIgnoreMouseEvents = vi.fn();
  readonly setAlwaysOnTop = vi.fn();
  readonly moveTop = vi.fn();
  readonly setVisibleOnAllWorkspaces = vi.fn();
  readonly setVibrancy = vi.fn();
  readonly setBounds = vi.fn();
  readonly hide = vi.fn(() => { this.visible = false; });
  readonly show = vi.fn(() => { this.visible = true; });
  readonly focus = vi.fn();
  readonly showInactive = vi.fn(() => { this.visible = true; });
  readonly destroy = vi.fn(() => { this.destroyed = true; this.visible = false; this.emit('closed'); });
  isVisible() { return this.visible; }
  isDestroyed() { return this.destroyed; }
}

const app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  commandLine: { appendSwitch: vi.fn() },
  requestSingleInstanceLock: () => true,
  getPath: () => resolve('tests/fixtures/synthetic-home'),
  getVersion: () => '0.7.0',
  whenReady: vi.fn(async () => {}),
});
const core = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
let sessionLocked: boolean | null = false;
const getSystemIdleState = vi.fn(() => 'locked');
const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleState, getSystemIdleTime: () => 0 });
type IpcListener = (event: { sender: TestWindow['webContents']; senderFrame: { url: string } | null }, ...args: unknown[]) => unknown;
type RequestListener = (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void;
const handle = vi.fn<(channel: string, listener: IpcListener) => void>();
const on = vi.fn<(channel: string, listener: IpcListener) => void>();
const onBeforeRequest = vi.fn<(listener: RequestListener) => void>();
const openExternal = vi.fn(async (_url: string) => {});
let unsupportedUpdates = false;
let simulateSupported = false;
const buildMenu = vi.fn<(items: Electron.MenuItemConstructorOptions[]) => void>();

vi.mock('electron', () => {
  const display = { bounds: { x: 0, y: 0, width: 1600, height: 1000 }, workArea: { x: 0, y: 0, width: 1600, height: 1000 }, scaleFactor: 1 };
  return {
    app,
    BrowserWindow: TestWindow,
    ipcMain: { handle, on },
    shell: { openExternal },
    session: { defaultSession: { webRequest: { onBeforeRequest } } },
    utilityProcess: { fork: () => core },
    screen: { on: vi.fn(), getPrimaryDisplay: () => display, getDisplayMatching: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor,
    nativeTheme: { on: vi.fn(), shouldUseHighContrastColors: false },
    Menu: { buildFromTemplate: buildMenu },
    systemPreferences: { subscribeWorkspaceNotification: vi.fn(() => 0), unsubscribeWorkspaceNotification: vi.fn() },
    Tray: class { setToolTip = vi.fn(); setContextMenu = vi.fn(); on = vi.fn(); },
  };
});
vi.mock('../../src/main/log', () => ({ initLog: vi.fn(), log: vi.fn() }));
vi.mock('../../src/main/update/check-record', () => ({
  readCheckRecord: vi.fn(() => ({ lastCheckedAt: null, latestVersion: null })),
  writeCheckRecord: vi.fn(),
}));
vi.mock('../../src/main/claude-plugin', () => ({
  readClaudePluginState: vi.fn(async () => ({ state: 'not-installed', claude: 'external' })),
  installClaudeQuotaPlugin: vi.fn(async () => ({ ok: true, claude: 'external' })),
}));
let mockSettings: Settings = DEFAULT_SETTINGS;
vi.mock('../../src/main/settings-store', () => ({
  SettingsStore: class {
    get() { return mockSettings; }
    update(patch: Partial<Settings>) { mockSettings = { ...mockSettings, ...patch }; return mockSettings; }
    flush() {}
  },
}));
vi.mock('../../src/main/tray-icon', () => ({ trayIcon: vi.fn() }));
vi.mock('../../src/main/win32/registry', () => ({ deepSeekKeyInjectedAtStartup: () => false, isTransparencyEnabled: () => true }));
vi.mock('../../src/main/win32/ffi', () => ({ win32: vi.fn(), hwndOf: vi.fn(() => 1), isSessionLocked: () => sessionLocked }));
vi.mock('../../src/main/win32/glass', () => ({ disableFrosted: vi.fn(), enableFrosted: vi.fn(() => true), isEnergySaverOn: vi.fn(() => false), setCorners: vi.fn() }));
vi.mock('../../src/main/win32/window-pos', () => ({ setWindowRectPx: vi.fn() }));
vi.mock('../../src/main/win32/updater', () => ({
  createWin32UpdateDriver: () => ({
    supported: !unsupportedUpdates,
    assetName: 'TokenDock-win-x64.zip',
    cleanupStale: async () => {},
  }),
}));
vi.mock('../../src/main/darwin/updater', () => ({
  createDarwinUpdateDriver: () => ({
    supported: !unsupportedUpdates && (simulateSupported || process.arch === 'arm64'),
    assetName: 'TokenDock-mac-arm64.zip',
    cleanupStale: async () => {},
  }),
}));
// 不加载真模块：它在文件顶上引入 electron，会在 `app` 初始化前触发上面的 electron 模拟。
vi.mock('../../src/main/net/update-transport', () => ({
  TransportError: class TransportError extends Error {
    constructor(readonly code: string, message: string, readonly resetAt: number | null = null) { super(message); }
  },
  fetchLatestRelease: vi.fn(async () => ({ kind: 'not-found' })),
  downloadFile: vi.fn(async () => {}),
}));

const processEvents = ['exit', 'uncaughtException'] as const;
const processEmitter: EventEmitter = process;
const originalListeners = new Map<string, Set<Function>>();

beforeEach(() => {
  mockSettings = DEFAULT_SETTINGS;
  unsupportedUpdates = false;
  simulateSupported = false;
  sessionLocked = false;
  vi.mocked(fetchLatestRelease).mockReset();
  vi.mocked(readCheckRecord).mockReset();
  getSystemIdleState.mockReset().mockReturnValue('locked');
  for (const event of processEvents) originalListeners.set(event, new Set(processEmitter.listeners(event)));
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubEnv('TOKENDOCK_TEST_HOOK', undefined);
  vi.stubEnv('TOKENDOCK_DATA_DIR', undefined);
  vi.stubEnv('TOKENDOCK_UPDATE_VERIFY_TOKEN', undefined);
});

afterEach(() => {
  for (const event of processEvents) {
    for (const listener of processEmitter.listeners(event)) {
      if (!originalListeners.get(event)?.has(listener)) processEmitter.removeListener(event, listener as () => void);
    }
  }
  windows.length = 0;
  app.removeAllListeners();
  core.removeAllListeners();
  powerMonitor.removeAllListeners();
  delete (globalThis as Record<string, unknown>)['__tokendock'];
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function startMain(isPackaged: boolean, devUrl?: string): Promise<void> {
  app.isPackaged = isPackaged;
  vi.stubEnv('ELECTRON_RENDERER_URL', devUrl);
  await import('../../src/main/index');
  await vi.waitFor(() => expect(core.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'init', appVersion: app.getVersion() })));
}

function windowFor(view: ViewName): TestWindow {
  const win = windows.find((w) => new URL(w.webContents.mainFrame.url).searchParams.get('view') === view);
  if (!win) throw new Error(`找不到窗口 ${view}`);
  return win;
}

function getInitial(win: TestWindow, senderFrame: { url: string } | null = win.webContents.mainFrame): InitialState {
  const listener = handle.mock.calls.find(([channel]) => channel === IPC.getInitial)![1];
  return listener({ sender: win.webContents, senderFrame }) as InitialState;
}

function openFrom(win: TestWindow, channel: typeof IPC.openSettings | typeof IPC.openDashboard): void {
  const listener = on.mock.calls.find(([name]) => name === channel)![1];
  listener({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
}

function hoverFrom(dock: TestWindow): void {
  const listener = on.mock.calls.find(([name]) => name === IPC.hoverEnter)![1];
  listener({ sender: dock.webContents, senderFrame: dock.webContents.mainFrame }, 'claude', { x: 4, y: 100, width: 80, height: 70 });
}

function setLayer(dock: TestWindow, layer: Settings['layer']): void {
  const update = handle.mock.calls.find(([name]) => name === IPC.updateSettings)![1];
  const report = on.mock.calls.find(([name]) => name === IPC.reportContentSize)![1];
  dock.emit('ready-to-show');
  update({ sender: dock.webContents, senderFrame: dock.webContents.mainFrame }, { layer });
  report({ sender: dock.webContents, senderFrame: dock.webContents.mainFrame }, {
    width: 88, height: 500, key: dockLayoutKey(mockSettings.orientation, layer),
  });
}

function requestAllowed(url: string): boolean {
  const reply = vi.fn<(response: { cancel: boolean }) => void>();
  onBeforeRequest.mock.calls[0]![0]({ url }, reply);
  return reply.mock.calls[0]![0].cancel === false;
}

async function startTestHook() {
  vi.stubEnv('TOKENDOCK_TEST_HOOK', '1');
  await startMain(true);
  return (globalThis as Record<string, unknown>)['__tokendock'] as {
    setSessionFilter(on: boolean): void;
    setFixedSnapshot(snapshot: DockSnapshot | null): void;
  };
}

function snapshotWithSessions(plan: string | null, remainingPercent: number): DockSnapshot {
  const now = Date.UTC(2026, 10, 27);
  const timestamp = new Date(now).toISOString();
  const session: ActiveSession = {
    sessionId: 'synthetic-id', title: '合成会话标题', startedAt: timestamp, modelsCount: 1, primaryModel: 'synthetic-model',
    subagents: 0, lastActiveAt: timestamp, isRunning: true, totalTokens: 10, contextPercent: null, tokensPerSecond: 0,
  };
  const snapshot = buildSnapshot({
    now, settings: DEFAULT_SETTINGS, states: [], backfillPercent: null, geminiSessionsIncluded: true,
    metrics: {
      todayTokens: 30,
      todayByTool: { claude: 10, codex: 10, antigravity: 10, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      monthByTool: { claude: 10, codex: 10, antigravity: 10, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 },
      todayCost: { usd: null, unpricedModels: [], unknownTokens: 0 },
      todayCostByTool: { claude: null, codex: null, antigravity: null, zed: null, dsh: null, grok: null, kimi: null, glm: null, minimax: null },
      monthCostByTool: { claude: null, codex: null, antigravity: null, zed: null, dsh: null, grok: null, kimi: null, glm: null, minimax: null },
      todayUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      monthUnpricedByTool: { claude: [], codex: [], antigravity: [], zed: [], dsh: [], grok: [], kimi: [], glm: [], minimax: [] },
      activeSessions: { total: 4, byTool: { claude: 2, codex: 1, antigravity: 1, zed: 0, dsh: 0, grok: 0, kimi: 0, glm: 0, minimax: 0 } },
      tokensPerSecond: 0,
    },
    sessions: {
      claude: { total: 2, list: [session] },
      codex: { total: 1, list: [session] },
      antigravity: { total: 1, list: [session] },
    },
  });
  return {
    ...snapshot, todayCostUsd: remainingPercent / 100,
    providers: snapshot.providers.map((provider) => provider.id === 'gemini' ? {
      ...provider, plan,
      fiveHour: { remainingPercent, resetsAt: null, isReset: false, isLow: false, seenAt: timestamp },
      today: { ...provider.today, costUsd: remainingPercent / 100 },
    } : provider),
  };
}

function expectFilteredSnapshot(snapshot: DockSnapshot): void {
  const filtered = {
    ...snapshot,
    providers: snapshot.providers.map((provider) => ({ ...provider, sessions: [] })),
    running: snapshot.running ? { ...snapshot.running, list: [] } : null,
  };
  for (const view of ['dock', 'card'] as const) {
    const win = windowFor(view);
    expect(getInitial(win).snapshot, view).toEqual(filtered);
    expect(win.webContents.send, view).toHaveBeenCalledWith(IPC.snapshot, filtered);
  }
}

describe('更新验收的远程调试', () => {
  beforeEach(() => {
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_DEBUG_PORT', '9333');
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_URL', 'http://127.0.0.1:9123');
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_ASSET_URL', 'http://127.0.0.1:9124');
  });

  it('正式构建忽略远程调试环境变量', async () => {
    await startMain(true);
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });

  it.each(['9333', '1024', '65535'])('测试构建在 whenReady 前以端口 %s 启用本机远程调试', async (port) => {
    vi.stubGlobal('__ENABLE_UPDATE_TEST_SERVER__', true);
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_DEBUG_PORT', port);
    await startMain(true);
    const appendSwitch = app.commandLine.appendSwitch;
    expect(appendSwitch.mock.calls).toEqual([
      ['remote-debugging-port', port],
      ['remote-debugging-address', '127.0.0.1'],
    ]);
    expect(appendSwitch.mock.invocationCallOrder[1]).toBeLessThan(app.whenReady.mock.invocationCallOrder[0]!);
  });

  it.each([undefined, '933', '009333', '93a3', '1023', '65536'])('测试构建忽略不合格的调试端口 %s', async (port) => {
    vi.stubGlobal('__ENABLE_UPDATE_TEST_SERVER__', true);
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_DEBUG_PORT', port);
    await startMain(true);
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });

  it.each(['TOKENDOCK_UPDATE_TEST_URL', 'TOKENDOCK_UPDATE_TEST_ASSET_URL'])('测试构建要求 %s 是本机测试地址', async (name) => {
    vi.stubGlobal('__ENABLE_UPDATE_TEST_SERVER__', true);
    vi.stubEnv(name, 'http://example.invalid:9123');
    await startMain(true);
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });
});

it('测试接口即时过滤会话，新的套餐、额度和费用仍更新，关闭时恢复会话', async () => {
  const hook = await startTestHook();
  const dock = windowFor('dock');
  hoverFrom(dock);
  const current = snapshotWithSessions(null, 88);
  core.emit('message', { type: 'snapshot', snapshot: current });
  expect(getInitial(dock).snapshot).toEqual(current);

  const sent = (win: TestWindow) => win.webContents.send.mock.calls
    .filter(([channel]) => channel === IPC.snapshot).map(([, snap]) => snap as DockSnapshot);
  const before = { dock: sent(dock).length, card: sent(windowFor('card')).length };
  hook.setSessionFilter(true);
  expectFilteredSnapshot(current);

  const first = snapshotWithSessions(null, 77);
  core.emit('message', { type: 'snapshot', snapshot: first });
  expectFilteredSnapshot(first);
  const latest = snapshotWithSessions('Pro', 66);
  // 预期值另存一份：主进程要是原地清空了快照里的列表，同一个对象当预期就看不出来
  const latestCopy = structuredClone(latest);
  core.emit('message', { type: 'snapshot', snapshot: latest });
  expectFilteredSnapshot(latestCopy);
  // 过滤开着的这段时间，推给小条和悬停卡的每一份快照都不能带会话明细（不只是最后一份）
  for (const view of ['dock', 'card'] as const) {
    const pushed = sent(windowFor(view)).slice(before[view]);
    expect(pushed.length, view).toBeGreaterThanOrEqual(3);
    for (const snap of pushed) {
      expect(snap.running?.list ?? [], view).toEqual([]);
      expect(snap.providers.every((provider) => provider.sessions.length === 0), view).toBe(true);
    }
  }

  hook.setSessionFilter(false);
  for (const view of ['dock', 'card'] as const) {
    const win = windowFor(view);
    expect(getInitial(win).snapshot, view).toEqual(latestCopy);
    expect(getInitial(win).snapshot?.running?.list.map(({ title }) => title), view).toEqual(['合成会话标题', '合成会话标题', '合成会话标题']);
    expect(win.webContents.send, view).toHaveBeenCalledWith(IPC.snapshot, latestCopy);
  }
});

it('固定快照优先，取消固定后会话过滤继续作用于核心快照', async () => {
  const hook = await startTestHook();
  const dock = windowFor('dock');
  hoverFrom(dock);
  const fixed = snapshotWithSessions('Synthetic Fixed', 100);
  hook.setFixedSnapshot(fixed);
  hook.setSessionFilter(true);
  const latest = snapshotWithSessions('Pro', 66);
  core.emit('message', { type: 'snapshot', snapshot: latest });
  expect(getInitial(dock).snapshot).toEqual(fixed);

  hook.setFixedSnapshot(null);
  expectFilteredSnapshot(latest);
  const next = snapshotWithSessions('Ultra', 55);
  core.emit('message', { type: 'snapshot', snapshot: next });
  expectFilteredSnapshot(next);
});

const devUrl = 'http://127.0.0.1:5173/';

it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')('电源自愈只通知数据核心恢复一次，迟到的唤醒和解锁不重复通知', async () => {
  if (process.platform === 'darwin') getSystemIdleState.mockReturnValue('active');
  await startMain(true);
  const { POWER_RECHECK_MS } = await import('../../src/main/window-manager');
  core.postMessage.mockClear();
  powerMonitor.emit('lock-screen');
  powerMonitor.emit('suspend');
  expect(core.postMessage.mock.calls).toEqual([[{ type: 'power', active: false }]]);

  vi.advanceTimersByTime(POWER_RECHECK_MS);
  expect(core.postMessage).toHaveBeenLastCalledWith({ type: 'power', active: true });
  powerMonitor.emit('resume');
  powerMonitor.emit('unlock-screen');
  vi.advanceTimersByTime(POWER_RECHECK_MS);
  expect(core.postMessage).toHaveBeenCalledTimes(2);
});

it('主进程让数据核心只从用户目录的 .token-dock/claude-quota 读 Claude 额度，不跟 TOKENDOCK_DATA_DIR 走', async () => {
  vi.stubEnv('TOKENDOCK_DATA_DIR', resolve('tests/fixtures/synthetic-data'));
  await startMain(true);
  const init = core.postMessage.mock.calls.map(([message]) => message as { type: string; paths?: Record<string, unknown> })
    .find((message) => message.type === 'init');
  expect(init?.paths?.['claudeQuotaDir']).toBe(join(app.getPath(), '.token-dock', 'claude-quota'));
});

it('打包版即使配置了开发地址，也只加载包内 index.html', async () => {
  await startMain(true, devUrl);
  const dock = windowFor('dock');
  expect(dock.loadFile).toHaveBeenCalledWith(expect.stringMatching(/[\\/]renderer[\\/]index\.html$/), { query: { view: 'dock' } });
  expect(dock.loadURL).not.toHaveBeenCalled();
  expect('__tokendock' in globalThis).toBe(false);
});

it('打包版请求只放行 file、devtools 和 data，拦截配置及其他端口的开发地址', async () => {
  await startMain(true, devUrl);
  for (const url of ['file:///app/index.html', 'devtools://devtools/bundled/inspector.html', 'data:text/plain,synthetic']) {
    expect(requestAllowed(url), url).toBe(true);
  }
  for (const url of [devUrl, 'http://localhost:5173/']) expect(requestAllowed(url), url).toBe(false);
});

it('开发版加载开发服务，资源请求的协议、主机和端口必须与开发服务一致', async () => {
  await startMain(false, devUrl);
  expect(windowFor('dock').loadURL).toHaveBeenCalledWith(devUrl + '?view=dock');
  expect(requestAllowed(devUrl + 'src/main.tsx')).toBe(true);
  for (const url of ['http://127.0.0.1:9999/', 'https://127.0.0.1:5173/', 'http://localhost:5173/', 'blob:' + devUrl + 'synthetic']) {
    expect(requestAllowed(url), url).toBe(false);
  }
});

it.each(['https://localhost:5173/', 'http://[::1]:5173/'])('开发版接受本机开发地址 %s 的请求和 IPC', async (url) => {
  await startMain(false, url);
  const dock = windowFor('dock');
  expect(dock.loadURL).toHaveBeenCalledWith(url + '?view=dock');
  expect(requestAllowed(url)).toBe(true);
  expect(getInitial(dock)).toMatchObject({ snapshot: null });
});

it.each(['http://dev.example.test:5173/', 'http://127.0.0.2:5173/', 'ftp://127.0.0.1:5173/'])('开发版拒绝开发地址 %s 并回退到包内页面', async (url) => {
  await startMain(false, url);
  const dock = windowFor('dock');
  const frame = dock.webContents.mainFrame;
  const renderer = frame.url;
  expect.soft(dock.loadURL).not.toHaveBeenCalled();
  expect.soft(dock.loadFile).toHaveBeenCalledWith(expect.stringMatching(/[\\/]renderer[\\/]index\.html$/), { query: { view: 'dock' } });
  expect.soft(requestAllowed(url)).toBe(false);
  expect(requestAllowed(renderer)).toBe(true);
  expect(getInitial(dock)).toMatchObject({ snapshot: null });

  for (const other of [url, new URL('other.html', renderer).href]) {
    frame.url = other;
    expect.soft(() => getInitial(dock), other).toThrow('拒绝');
  }
});

it('打包版拒绝来自其他页面、子帧或其他窗口的 IPC', async () => {
  await startMain(true, devUrl);
  const dock = windowFor('dock');
  const frame = dock.webContents.mainFrame;
  const renderer = frame.url;
  expect(getInitial(dock)).toMatchObject({ snapshot: null });
  expect(() => getInitial(dock, null)).toThrow('拒绝');
  expect(() => getInitial(dock, { url: renderer })).toThrow('拒绝');
  const foreignWindow = new TestWindow();
  foreignWindow.webContents.mainFrame.url = renderer;
  expect(() => getInitial(foreignWindow)).toThrow('拒绝');
  const before = windows.length;
  for (const url of [devUrl, new URL('other.html', renderer).href]) {
    frame.url = url;
    expect(() => getInitial(dock)).toThrow('拒绝');
    openFrom(dock, IPC.openSettings);
    expect(windows).toHaveLength(before);
  }
});

it('开发版的 IPC 只接受开发服务的来源', async () => {
  await startMain(false, devUrl);
  const dock = windowFor('dock');
  expect(getInitial(dock)).toMatchObject({ snapshot: null });
  for (const url of ['http://127.0.0.1:9999/', 'https://127.0.0.1:5173/', 'http://localhost:5173/', 'file:///app/index.html']) {
    dock.webContents.mainFrame.url = url;
    expect(() => getInitial(dock)).toThrow('拒绝');
  }
});

it('小条拖动 IPC 只接受小条主帧发来的合法阶段和屏幕坐标', async () => {
  await startMain(true);
  const { WindowManager } = await import('../../src/main/window-manager');
  const drag = vi.spyOn(WindowManager.prototype, 'dockDrag');
  try {
    const dock = windowFor('dock');
    setLayer(dock, 'autohide');
    hoverFrom(dock);
    openFrom(dock, IPC.openSettings);
    openFrom(dock, IPC.openDashboard);
    const send = on.mock.calls.find(([name]) => name === IPC.dockDrag)![1];
    for (const view of ['card', 'edge', 'settings', 'dashboard'] as const) {
      const { webContents } = windowFor(view);
      send({ sender: webContents, senderFrame: webContents.mainFrame }, 'start', 1500, 480);
    }
    const { webContents } = dock;
    send({ sender: webContents, senderFrame: { ...webContents.mainFrame } }, 'start', 1500, 480);
    const mainFrame = { sender: webContents, senderFrame: webContents.mainFrame };
    for (const args of [['cancel', 1500, 480], ['move', NaN, 480], ['move', 900, Infinity], ['end', 900, '480'], ['end', 100_000, 480]]) {
      send(mainFrame, ...args);
    }
    expect(drag).not.toHaveBeenCalled();

    send(mainFrame, 'start', 1548, 480);
    send(mainFrame, 'move', 744, 450);
    send(mainFrame, 'end', 744, 450);
    expect(drag.mock.calls).toEqual([['start', 1548, 480], ['move', 744, 450], ['end', 744, 450]]);
    expect(getInitial(dock).settings).toMatchObject({ dockEdge: null, dockPosition: { x: 700, y: 220 } });
  } finally {
    drag.mockRestore();
  }
});

it('设置 IPC 允许显式更新停靠边和位置，切换方向时保留这次指定的坐标', async () => {
  await startMain(true);
  const dock = windowFor('dock');
  openFrom(dock, IPC.openSettings);
  const { webContents } = windowFor('settings');
  const update = handle.mock.calls.find(([name]) => name === IPC.updateSettings)![1];
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const dockPosition = { x: 470, y: 930 };
  update(event, { orientation: 'top', dockEdge: 'bottom', dockPosition, glassMode: 'fallback' });
  expect(getInitial(dock).settings).toMatchObject({ orientation: 'top', dockEdge: 'bottom', dockPosition, glassMode: DEFAULT_SETTINGS.glassMode });

  update(event, { dockEdge: null });
  expect(getInitial(dock).settings).toMatchObject({ dockEdge: null, dockPosition });
});

it('Claude 插件状态和安装的 IPC 只接受设置窗口的主帧', async () => {
  await startMain(true);
  const dock = windowFor('dock');
  setLayer(dock, 'autohide');
  hoverFrom(dock);
  openFrom(dock, IPC.openSettings);
  openFrom(dock, IPC.openDashboard);
  const settings = windowFor('settings');
  const cases = [
    [IPC.getClaudePlugin, readClaudePluginState, { state: 'not-installed', claude: 'external' }],
    [IPC.installClaudePlugin, installClaudeQuotaPlugin, { ok: true, claude: 'external' }],
  ] as const;
  for (const [channel, operation, result] of cases) {
    const listener = handle.mock.calls.find(([name]) => name === channel)![1];
    const call = (win: TestWindow, senderFrame = win.webContents.mainFrame) => listener({ sender: win.webContents, senderFrame });
    for (const view of ['dock', 'card', 'edge', 'dashboard'] as const) {
      expect(() => call(windowFor(view)), view).toThrow('拒绝');
    }
    expect(() => call(settings, { url: settings.webContents.mainFrame.url })).toThrow('拒绝');
    expect(operation).not.toHaveBeenCalled();
    await expect(call(settings)).resolves.toEqual(result);
    expect(operation).toHaveBeenCalledTimes(1);
  }
});

it('百分比 IPC 拒绝非主帧和非法范围，只转发六档时间；趋势仍只接受五档', async () => {
  await startMain(true);
  openFrom(windowFor('dock'), IPC.openDashboard);
  const sender = windowFor('dashboard').webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  const share = handle.mock.calls.find(([name]) => name === IPC.getShare)![1];
  const trends = handle.mock.calls.find(([name]) => name === IPC.getTrends)![1];
  core.postMessage.mockClear();
  expect(() => share({ sender, senderFrame: { ...sender.mainFrame } }, '1d')).toThrow('拒绝');
  for (const range of ['2d', 'ALL', 1, { range: '7d' }, ['1d'], null, undefined]) {
    expect(() => share(event, range)).toThrow('查询参数不对');
  }
  const trendQuery = { chart: 'bars', groupBy: 'tool' };
  expect(() => trends(event, { ...trendQuery, range: '1d' })).toThrow('趋势查询参数不对');
  expect(core.postMessage).not.toHaveBeenCalled();

  for (const range of ['1d', '7d', '30d', '90d', '1y', 'all']) {
    const response = share(event, range);
    const msg = core.postMessage.mock.lastCall![0];
    expect(msg).toEqual({ type: 'query', id: expect.any(Number), query: { kind: 'share', range } });
    core.emit('message', { type: 'queryDone', id: msg.id, ok: true, result: { range } });
    await expect(response).resolves.toEqual({ range });
    if (range === '1d') continue;
    const query = { ...trendQuery, range };
    const trendResponse = trends(event, query);
    const trendMsg = core.postMessage.mock.lastCall![0];
    expect(trendMsg.query).toEqual({ kind: 'trends', query });
    core.emit('message', { type: 'queryDone', id: trendMsg.id, ok: true, result: { query } });
    await expect(trendResponse).resolves.toEqual({ query });
  }
});

it('趋势和百分比 IPC 校验自定义日期区间，拒绝缺省/倒挂/非法日期，并允许更新仪表盘偏好', async () => {
  await startMain(true);
  openFrom(windowFor('dock'), IPC.openDashboard);
  const sender = windowFor('dashboard').webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  const share = handle.mock.calls.find(([name]) => name === IPC.getShare)![1];
  const trends = handle.mock.calls.find(([name]) => name === IPC.getTrends)![1];
  const updateSettings = handle.mock.calls.find(([name]) => name === IPC.updateSettings)![1];
  core.postMessage.mockClear();

  // 非法 custom 参数一律拒绝
  expect(() => share(event, 'custom')).toThrow('查询参数不对');
  expect(() => share(event, 'custom', { from: '2026-11-25', to: '2026-11-20' })).toThrow('查询参数不对');
  expect(() => share(event, '7d', { from: '2026-11-20', to: '2026-11-22' })).toThrow('查询参数不对');
  expect(() => trends(event, { chart: 'bars', groupBy: 'tool', range: 'custom' })).toThrow('趋势查询参数不对');
  expect(() => trends(event, { chart: 'bars', groupBy: 'tool', range: 'custom', from: '2026-02-30', to: '2026-03-01' })).toThrow('趋势查询参数不对');
  expect(core.postMessage).not.toHaveBeenCalled();

  // 合法 custom 参数转发到 core
  const custom = { from: '2026-11-22', to: '2026-11-24' };
  const shareRes = share(event, 'custom', custom);
  const shareMsg = core.postMessage.mock.lastCall![0];
  expect(shareMsg.query).toEqual({ kind: 'share', range: 'custom', custom });
  core.emit('message', { type: 'queryDone', id: shareMsg.id, ok: true, result: { range: 'custom' } });
  await expect(shareRes).resolves.toEqual({ range: 'custom' });

  const trendQuery = { chart: 'line', groupBy: 'model', range: 'custom', ...custom };
  const trendRes = trends(event, trendQuery);
  const trendMsg = core.postMessage.mock.lastCall![0];
  expect(trendMsg.query).toEqual({ kind: 'trends', query: trendQuery });
  core.emit('message', { type: 'queryDone', id: trendMsg.id, ok: true, result: { query: trendQuery } });
  await expect(trendRes).resolves.toEqual({ query: trendQuery });

  // 更新 dashboardPrefs 经 EDITABLE 放行
  const nextSettings = updateSettings(event, {
    dashboardPrefs: {
      tab: 'share',
      overviewHeat: 'cost',
      trends: { groupBy: 'model', chart: 'line', range: '7d' },
      share: { groupBy: 'tool', metric: 'cost', range: 'custom', ...custom },
    },
  }) as { dashboardPrefs: { tab: string; share: { range: string; from?: string; to?: string } } };
  expect(nextSettings.dashboardPrefs.tab).toBe('share');
  expect(nextSettings.dashboardPrefs.share).toMatchObject({ range: 'custom', ...custom });
});

it('四个检查更新的 IPC 只接受设置窗口主帧，状态只推给设置窗口', async () => {
  await startMain(true);
  const dock = windowFor('dock');
  setLayer(dock, 'autohide');
  hoverFrom(dock);
  openFrom(dock, IPC.openSettings);
  openFrom(dock, IPC.openDashboard);
  const settings = windowFor('settings');
  const otherViews = ['dock', 'card', 'edge', 'dashboard'] as const;
  function invoke(channel: string, win: TestWindow, senderFrame = win.webContents.mainFrame) {
    const listener = handle.mock.calls.find(([name]) => name === channel)![1];
    return listener({ sender: win.webContents, senderFrame });
  }
  for (const channel of [IPC.getUpdateState, IPC.startUpdate, IPC.cancelUpdate, IPC.openReleasePage]) {
    for (const view of otherViews) expect(() => invoke(channel, windowFor(view)), view).toThrow('拒绝');
    expect(() => invoke(channel, settings, { url: settings.webContents.mainFrame.url })).toThrow('拒绝');
  }
  expect(fetchLatestRelease).not.toHaveBeenCalled();
  expect(openExternal).not.toHaveBeenCalled();
  const state = invoke(IPC.getUpdateState, settings) as { supported: boolean };
  const expectedSupported = process.platform === 'win32' || (process.platform === 'darwin' && process.arch === 'arm64');
  expect(state).toMatchObject({ supported: expectedSupported, phase: 'idle' });
  await expect(invoke(IPC.openReleasePage, settings)).resolves.toEqual({ ok: true });

  if (state.supported) {
    expect(invoke(IPC.startUpdate, settings)).toMatchObject({ phase: 'checking' });
    await vi.waitFor(() => expect(settings.webContents.send).toHaveBeenCalledWith(IPC.updateState, expect.objectContaining({ phase: 'up-to-date' })));
    for (const view of otherViews) {
      expect(windowFor(view).webContents.send.mock.calls.some(([channel]) => channel === IPC.updateState), view).toBe(false);
    }
  }
});

it('不支持自动更新的平台仍返回状态，设置窗口也不能开始或取消检查', async () => {
  unsupportedUpdates = true;
  await startMain(true);
  openFrom(windowFor('dock'), IPC.openSettings);
  const { webContents } = windowFor('settings');
  function invoke(channel: string, ...args: unknown[]) {
    const listener = handle.mock.calls.find(([name]) => name === channel)![1];
    return listener({ sender: webContents, senderFrame: webContents.mainFrame }, ...args);
  }
  expect(invoke(IPC.getUpdateState)).toMatchObject({ supported: false, phase: 'idle' });
  expect(() => invoke(IPC.startUpdate)).toThrow('拒绝');
  expect(() => invoke(IPC.cancelUpdate)).toThrow('拒绝');
  expect(() => invoke(IPC.skipUpdateVersion, '0.7.1')).toThrow('拒绝');
  expect(() => invoke(IPC.unskipUpdateVersion)).toThrow('拒绝');
  await vi.advanceTimersByTimeAsync(2 * 86_400_000);
  expect(readCheckRecord).not.toHaveBeenCalled();
  expect(getInitial(windowFor('dock')).updateAvailable).toBeNull();
  expect(() => windowFor('notify')).toThrow('找不到窗口');
  expect(fetchLatestRelease).not.toHaveBeenCalled();
});

describe('自动检查、标记和提醒窗口的 IPC', () => {
  const version = '0.7.1';
  const asset = process.platform === 'win32' ? WINDOWS_ASSET : MAC_ARM64_ASSET;
  const release = {
    kind: 'json' as const,
    json: {
      tag_name: 'v' + version, draft: false, prerelease: false,
      assets: [asset, asset + '.sha256'].map((name) => ({
        name, size: 100, browser_download_url: ASSET_DOWNLOAD_PREFIX + 'v' + version + '/' + name,
      })),
    },
  };
  const event = (win: TestWindow) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const invoke = (win: TestWindow, channel: string, ...args: unknown[]) =>
    handle.mock.calls.find(([name]) => channel === name)![1](event(win), ...args);
  const send = (win: TestWindow, channel: string, ...args: unknown[]) =>
    on.mock.calls.find(([name]) => channel === name)![1](event(win), ...args);
  const menu = () => buildMenu.mock.lastCall![0][0]!.label;
  const params = (win: TestWindow) => Object.fromEntries(new URL(win.webContents.mainFrame.url).searchParams);

  beforeEach(() => {
    simulateSupported = true;
    vi.mocked(fetchLatestRelease).mockResolvedValue(release);
  });

  async function showDock() {
    await startMain(true);
    const dock = windowFor('dock');
    setLayer(dock, 'topmost');
    return dock;
  }

  it('启动先恢复缓存标记，不弹卡片；设置只能改两个开关，重开自动检查立即恢复标记', async () => {
    vi.mocked(readCheckRecord).mockReturnValue({ lastCheckedAt: Date.now(), latestVersion: version });
    const dock = await showDock();
    expect(getInitial(dock)).toMatchObject({ appVersion: '0.7.0', updateAvailable: version });
    expect(menu()).toBe('发现新版本 0.7.1…');
    openFrom(dock, IPC.openSettings);
    const settings = windowFor('settings');
    expect(params(settings)).toEqual({ view: 'settings', tab: 'general', reveal: 'scroll' });
    expect(invoke(settings, IPC.updateSettings, {
      autoCheckUpdates: false, notifyOnUpdate: false, skippedUpdateVersion: version,
    })).toMatchObject({ autoCheckUpdates: false, notifyOnUpdate: false, skippedUpdateVersion: null });
    expect(getInitial(dock).updateAvailable).toBeNull();
    expect(menu()).toBe('打开仪表盘');
    await vi.advanceTimersByTimeAsync(2 * 86_400_000);
    invoke(settings, IPC.updateSettings, { autoCheckUpdates: true, notifyOnUpdate: true });
    expect(getInitial(dock).updateAvailable).toBe(version);
    expect(() => windowFor('notify')).toThrow('找不到窗口');
    expect(fetchLatestRelease).not.toHaveBeenCalled();
  });

  it('静默发现新版本后三处标记同步，提醒卡没有快照，跳过和恢复需要正确窗口、主帧和版本', async () => {
    const dock = await showDock();
    openFrom(dock, IPC.openSettings);
    const settings = windowFor('settings');
    openFrom(dock, IPC.openDashboard);
    const dashboard = windowFor('dashboard');
    expect(params(settings)).toEqual({ view: 'settings' });
    const snapshot = snapshotWithSessions(null, 88);
    core.emit('message', { type: 'snapshot', snapshot });
    await vi.advanceTimersByTimeAsync(30_000);
    const notify = windowFor('notify');
    expect(getInitial(notify)).toMatchObject({ snapshot: null, appVersion: '0.7.0', updateAvailable: version });
    core.emit('message', { type: 'snapshot', snapshot });
    expect(notify.webContents.send).not.toHaveBeenCalledWith(IPC.snapshot, expect.anything());
    expect(writeCheckRecord).toHaveBeenCalledWith(expect.any(String), { lastCheckedAt: expect.any(Number), latestVersion: version });
    expect(downloadFile).not.toHaveBeenCalled();
    expect(dock.webContents.send).toHaveBeenCalledWith(IPC.updateAvailable, version);
    expect(menu()).toBe('发现新版本 0.7.1…');
    expect(settings.webContents.send).toHaveBeenCalledWith(IPC.updateState, expect.objectContaining({
      phase: 'available', targetVersion: version, availableVersion: version,
    }));
    for (const win of [dock, dashboard, settings]) {
      send(win, IPC.acceptUpdateNotify);
      send(win, IPC.dismissUpdateNotify);
    }
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
    expect(notify.isDestroyed()).toBe(false);
    for (const win of [dock, dashboard]) expect(() => invoke(win, IPC.skipUpdateVersion, version)).toThrow('拒绝');
    for (const win of [dock, dashboard, notify]) expect(() => invoke(win, IPC.unskipUpdateVersion)).toThrow('拒绝');
    const current = invoke(settings, IPC.getUpdateState);
    for (const win of [settings, notify]) {
      for (const value of [null, [version], '0.7', '0.7.1-beta']) {
        expect(() => invoke(win, IPC.skipUpdateVersion, value)).toThrow('拒绝');
      }
      for (const stale of ['0.7.2', 'v0.7.1']) {
        expect(invoke(win, IPC.skipUpdateVersion, stale)).toEqual(current);
        expect(getInitial(dock).settings.skippedUpdateVersion).toBeNull();
        expect(notify.isDestroyed()).toBe(false);
      }
    }
    const skip = handle.mock.calls.find(([name]) => name === IPC.skipUpdateVersion)![1];
    expect(() => skip({ ...event(notify), senderFrame: { ...notify.webContents.mainFrame } }, version)).toThrow('拒绝');
    expect(invoke(notify, IPC.skipUpdateVersion, version)).toMatchObject({ skippedVersion: version, phase: 'idle', availableVersion: null });
    expect(notify.isDestroyed()).toBe(true);
    expect(getInitial(dock).settings.skippedUpdateVersion).toBe(version);
    expect(menu()).toBe('打开仪表盘');
    expect(invoke(settings, IPC.unskipUpdateVersion)).toMatchObject({ phase: 'available', availableVersion: version });
    const skipped = invoke(settings, IPC.skipUpdateVersion, version);
    expect(skipped).toMatchObject({ phase: 'idle', skippedVersion: version });
    expect(invoke(settings, IPC.skipUpdateVersion, '0.7.2')).toEqual(skipped);
    expect(getInitial(dock).settings.skippedUpdateVersion).toBe(version);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
    expect(windows.filter((w) => params(w).view === 'notify')).toHaveLength(1);
  });

  it('稍后只收卡片，下次查到同版本再弹；旧窗口不能操作新卡片', async () => {
    const dock = await showDock();
    await vi.advanceTimersByTimeAsync(30_000);
    const notify = windowFor('notify');
    send(notify, IPC.dismissUpdateNotify);
    expect(notify.isDestroyed()).toBe(true);
    expect(getInitial(dock).updateAvailable).toBe(version);
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(2);
    const next = windows.at(-1)!;
    expect(params(next)).toMatchObject({ view: 'notify' });
    expect(next).not.toBe(notify);
    send(notify, IPC.acceptUpdateNotify);
    expect(next.isDestroyed()).toBe(false);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(2);
    vi.mocked(fetchLatestRelease).mockResolvedValueOnce({ kind: 'not-found' });
    send(next, IPC.acceptUpdateNotify);
    expect(next.isDestroyed()).toBe(true);
    expect(getInitial(dock).updateAvailable).toBeNull();
    expect(params(windowFor('settings'))).toEqual({ view: 'settings', tab: 'general', reveal: 'accepted' });
    expect(fetchLatestRelease).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke(windowFor('settings'), IPC.getUpdateState)).toMatchObject({ phase: 'up-to-date' });
  });

  it.each(['关自动', '关提醒', '手动开始', '查到已是最新', '齿轮', '仪表盘', '第二实例'])('%s关闭当前卡片并按入口决定是否保留标记', async (action) => {
    const dock = await showDock();
    if (action === '手动开始') openFrom(dock, IPC.openSettings);
    await vi.advanceTimersByTimeAsync(30_000);
    const notify = windowFor('notify');
    vi.mocked(fetchLatestRelease).mockResolvedValueOnce({ kind: 'not-found' });
    if (action === '关自动') invoke(dock, IPC.updateSettings, { autoCheckUpdates: false });
    if (action === '关提醒') invoke(dock, IPC.updateSettings, { notifyOnUpdate: false });
    if (action === '手动开始') invoke(windowFor('settings'), IPC.startUpdate);
    if (action === '查到已是最新') await vi.advanceTimersByTimeAsync(86_400_000);
    if (action === '齿轮') {
      openFrom(dock, IPC.openSettings);
      expect(params(windowFor('settings'))).toMatchObject({ tab: 'general', reveal: 'scroll' });
    }
    if (action === '仪表盘') {
      openFrom(dock, IPC.openDashboard);
      send(windowFor('dashboard'), IPC.openSettings, 'pricing');
      expect(params(windowFor('settings'))).toEqual({ view: 'settings', tab: 'pricing' });
    }
    if (action === '第二实例') app.emit('second-instance');
    expect(notify.isDestroyed()).toBe(true);
    expect(getInitial(dock).updateAvailable).toBe(['关自动', '手动开始', '查到已是最新'].includes(action) ? null : version);
    await vi.advanceTimersByTimeAsync(0);
  });

  it('齿轮坐标只接受悬浮栏主帧发来的有限正数', async () => {
    const dock = await showDock();
    openFrom(dock, IPC.openSettings);
    const { WindowManager } = await import('../../src/main/window-manager');
    const report = vi.spyOn(WindowManager.prototype, 'reportGearRect');
    try {
      const rect = { x: 10, y: 10, width: 30, height: 30 };
      send(windowFor('settings'), IPC.gearRect, rect);
      const gear = on.mock.calls.find(([name]) => name === IPC.gearRect)![1];
      gear({ ...event(dock), senderFrame: { ...dock.webContents.mainFrame } }, rect);
      for (const key of Object.keys(rect)) {
        for (const v of [0, -1, NaN, Infinity, undefined, '1']) send(dock, IPC.gearRect, { ...rect, [key]: v });
      }
      send(dock, IPC.gearRect, rect);
      expect(report).toHaveBeenCalledExactlyOnceWith(rect);
    } finally {
      report.mockRestore();
    }
  });

  async function expectCheckAfterUnlock() {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    sessionLocked = false;
    powerMonitor.emit('unlock-screen');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
  }

  it('读取启动结果期间锁屏，超过启动延迟也等解锁后再查', async () => {
    const { UpdateService } = await import('../../src/main/update/service');
    const startup = vi.spyOn(UpdateService.prototype, 'onStartup').mockImplementationOnce(async () => {
      await Promise.resolve();
      sessionLocked = true;
      powerMonitor.emit('lock-screen');
      return false;
    });
    try {
      await showDock();
      await expectCheckAfterUnlock();
    } finally {
      startup.mockRestore();
    }
  });

  it('Windows 启动时会话已经锁定，没有新的锁屏事件也等解锁后再查', async () => {
    sessionLocked = true;
    await showDock();
    await expectCheckAfterUnlock();
  });

  it.each(['darwin', 'win32'])('%s 启动时会话查询无结果，系统明确锁屏，漏掉解锁通知也能恢复检查', async (platform) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    sessionLocked = null;
    getSystemIdleState.mockReturnValue('locked');
    await showDock();
    const { POWER_RECHECK_MS } = await import('../../src/main/window-manager');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    getSystemIdleState.mockReturnValue('active');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(POWER_RECHECK_MS + 1);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
  });

  it.each(['active', 'idle', 'unknown'])('启动时会话查询无结果，系统状态为 %s 仍按启动延迟检查', async (state) => {
    sessionLocked = null;
    getSystemIdleState.mockReturnValue(state);
    // startMain 等待初始化时也会推进假时钟，从发出初始化消息的时刻算启动延迟。
    let startedAt = 0;
    core.postMessage.mockImplementationOnce(() => { startedAt = Date.now(); });
    await showDock();
    await vi.advanceTimersByTimeAsync(startedAt + 29_999 - Date.now());
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform !== 'win32')('启动时已锁屏，漏掉解锁事件后会话复查仍能恢复自动检查', async () => {
    sessionLocked = true;
    await showDock();
    const { POWER_RECHECK_MS } = await import('../../src/main/window-manager');
    await vi.advanceTimersByTimeAsync(60_000);
    sessionLocked = false;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(POWER_RECHECK_MS + 1);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
  });

  it('锁屏和睡眠同时发生时等两者都恢复再延迟 30 秒查', async () => {
    await showDock();
    await vi.advanceTimersByTimeAsync(29_000);
    powerMonitor.emit('suspend');
    powerMonitor.emit('lock-screen');
    await vi.advanceTimersByTimeAsync(2_000);
    powerMonitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1_000);
    powerMonitor.emit('unlock-screen');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchLatestRelease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
  });

  it('关闭自动检查会取消在途请求，旧响应不会重新挂起卡片或写入成功记录', async () => {
    let finish!: () => void;
    vi.mocked(fetchLatestRelease).mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve(release);
    }));
    const dock = await showDock();
    await vi.advanceTimersByTimeAsync(30_000);
    const signal = vi.mocked(fetchLatestRelease).mock.calls[0]![1]!;
    expect(signal.aborted).toBe(false);
    invoke(dock, IPC.updateSettings, { autoCheckUpdates: false });
    expect(signal.aborted).toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(2 * 86_400_000);
    expect(writeCheckRecord).not.toHaveBeenCalled();
    expect(getInitial(dock).updateAvailable).toBeNull();
    expect(() => windowFor('notify')).toThrow('找不到窗口');
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1);
  });

  it.each([
    { test: true, local: true, checks: 1 },
    { test: true, local: false, checks: 0 },
    { test: false, local: true, checks: 0 },
  ])('只有测试构建接上本机假 GitHub 才采纳缩短的时长 %j', async ({ test, local, checks }) => {
    vi.stubGlobal('__ENABLE_UPDATE_TEST_SERVER__', test);
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_URL', 'http://127.0.0.1:9123');
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_ASSET_URL', local ? 'http://127.0.0.1:9124' : undefined);
    vi.stubEnv('TOKENDOCK_UPDATE_TEST_SCHEDULE', 'startup=3,cooldown=20,period=60,retry=10,resume=3');
    await showDock();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchLatestRelease).toHaveBeenCalledTimes(checks);
  });
});

// 主控读派活单 19 时改：没打包、也没配开发地址时（核对脚本直接跑构建结果），页面从包里的文件加载，要能用；回环 HTTP 照样拒绝
it('开发版未配置开发地址时只接受包里的页面文件，不接受回环 HTTP 请求', async () => {
  await startMain(false);
  expect(requestAllowed(devUrl)).toBe(false);
  expect(() => getInitial(windowFor('dock'))).not.toThrow();
});

it('getInitial 只给小条和悬停卡会话明细，其余三个窗口仍能拿到会话计数', async () => {
  await startMain(true);
  const dock = windowFor('dock');
  setLayer(dock, 'autohide');
  hoverFrom(dock);
  openFrom(dock, IPC.openSettings);
  openFrom(dock, IPC.openDashboard);
  const snapshot = snapshotWithSessions(null, 88);
  expect(snapshot.running?.list).toHaveLength(3);
  const copy = structuredClone(snapshot);
  core.emit('message', { type: 'snapshot', snapshot });
  for (const view of ['settings', 'dashboard', 'edge'] as const) {
    const win = windowFor(view);
    const initial = getInitial(win).snapshot;
    expect.soft(initial?.running, view).toEqual({ total: 4, list: [] });
    expect(initial?.providers.map(({ sessions }) => sessions), view).toEqual(snapshot.providers.map(() => []));
    expect(initial?.providers.map(({ activeSessions }) => activeSessions), view)
      .toEqual(snapshot.providers.map(({ activeSessions }) => activeSessions));
    expect(win.webContents.send).not.toHaveBeenCalledWith(IPC.snapshot, expect.anything());
  }
  // 先给过其余三个窗口，再看小条和悬停卡：列表和标题都还在（和事先另存的一份比）
  for (const view of ['dock', 'card'] as const) {
    const win = windowFor(view);
    expect(getInitial(win).snapshot).toEqual(copy);
    expect(getInitial(win).snapshot?.running?.list).toHaveLength(3);
    expect(win.webContents.send).toHaveBeenCalledWith(IPC.snapshot, copy);
  }
});

it('E-4 running 为 null 时：其余窗口拿到 null，打开会话过滤后小条和悬停卡也是 null', async () => {
  const hook = await startTestHook();
  const dock = windowFor('dock');
  hoverFrom(dock);
  openFrom(dock, IPC.openSettings);
  openFrom(dock, IPC.openDashboard);
  const empty = buildSnapshot({ now: Date.UTC(2026, 11, 5), settings: DEFAULT_SETTINGS, states: [], metrics: null, backfillPercent: null });
  expect(empty.running).toBeNull();
  core.emit('message', { type: 'snapshot', snapshot: empty });
  for (const view of ['settings', 'dashboard'] as const) expect(getInitial(windowFor(view)).snapshot?.running, view).toBeNull();
  hook.setSessionFilter(true);
  expectFilteredSnapshot(empty);
  for (const view of ['dock', 'card'] as const) expect(getInitial(windowFor(view)).snapshot?.running, view).toBeNull();
});

it('E-5 会话过滤打开再关上：小条和悬停卡恢复完整列表，设置和仪表盘仍只拿个数', async () => {
  const hook = await startTestHook();
  const dock = windowFor('dock');
  hoverFrom(dock);
  openFrom(dock, IPC.openSettings);
  openFrom(dock, IPC.openDashboard);
  const snapshot = snapshotWithSessions(null, 88);
  const copy = structuredClone(snapshot);
  core.emit('message', { type: 'snapshot', snapshot });
  hook.setSessionFilter(true);
  for (const view of ['dock', 'card', 'settings', 'dashboard'] as const) {
    expect(getInitial(windowFor(view)).snapshot?.running, view).toEqual({ total: 4, list: [] });
  }
  hook.setSessionFilter(false);
  for (const view of ['dock', 'card'] as const) {
    expect(getInitial(windowFor(view)).snapshot?.running, view).toEqual(copy.running);
    expect(getInitial(windowFor(view)).snapshot?.running?.list, view).toHaveLength(3);
  }
  for (const view of ['settings', 'dashboard'] as const) {
    expect(getInitial(windowFor(view)).snapshot?.running, view).toEqual({ total: 4, list: [] });
  }
});

it('非自动隐藏模式不创建细线窗口，切到自动隐藏时按需创建并在切回后销毁', async () => {
  await startMain(true);
  const dock = windowFor('dock');
  expect(() => windowFor('edge')).toThrow('找不到窗口 edge');

  setLayer(dock, 'autohide');
  const edge = windowFor('edge');
  expect(edge.isDestroyed()).toBe(false);

  setLayer(dock, 'topmost');
  expect(edge.isDestroyed()).toBe(true);
});
