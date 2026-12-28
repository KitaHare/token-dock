// Electron 主进程入口：只允许开一个；建窗口、托盘、数据核心进程；转发界面和数据核心之间的消息。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Menu, Tray, app, ipcMain, powerMonitor, session, utilityProcess, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type UtilityProcess } from 'electron';
import { parseVersion } from '../core/update/release';
import { HOVER_IDS, IPC, type AnchorRect, type CustomDateRange, type HoverId, type ModelPriceRow, type ResizeEdge, type Settings, type ShareRange, type TrendsQuery, type ViewName } from '../shared/contracts';
import { sanitizeCustomRange } from '../shared/date-range';
import { installClaudeQuotaPlugin, readClaudePluginState } from './claude-plugin';
import type { CorePaths, CoreQuery, CoreQueryResult, FromCore, ToCore } from './core-host/protocol';
import { createDarwinUpdateDriver } from './darwin/updater';
import { initLog, log } from './log';
import { downloadFile, fetchLatestRelease } from './net/update-transport';
import { deepSeekKeyInjectedAtStartup } from './win32/registry';
import { SettingsStore } from './settings-store';
import { RestartBackoff } from './restart-backoff';
import { trayIcon } from './tray-icon';
import { readCheckRecord } from './update/check-record';
import { openReleasePage } from './update/open-release-page';
import { UpdateScheduler, parseTestSchedule } from './update/scheduler';
import { UpdateService } from './update/service';
import { isSessionLocked } from './win32/ffi';
import { createWin32UpdateDriver } from './win32/updater';
import { POWER_RECHECK_IDLE_SECONDS, WindowManager } from './window-manager';

const testDataDir = __ENABLE_UPDATE_TEST_SERVER__ ? process.env['TOKENDOCK_DATA_DIR'] : undefined;
const hasLoopbackUpdateUrls = __ENABLE_UPDATE_TEST_SERVER__
  && /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(process.env['TOKENDOCK_UPDATE_TEST_URL'] ?? '')
  && /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(process.env['TOKENDOCK_UPDATE_TEST_ASSET_URL'] ?? '');

if (__ENABLE_UPDATE_TEST_SERVER__ && testDataDir && hasLoopbackUpdateUrls && process.platform === 'darwin') {
  // macOS 上 Chromium 单实例锁默认落在 NSHomeDirectory()/Library/Application Support/TokenDock（不读 $HOME），
  // 真机核对测试包改到独立 userData，避免与本机正在运行的 TokenDock 冲突。
  app.setPath?.('userData', join(resolve(testDataDir), 'user-data'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// Windows 端界面仅含扁平 DOM/SVG，磨砂由 DWM（SetWindowCompositionAttribute）合成，关闭 Chromium 硬件加速可省掉常驻 GPU 进程大头内存与线程。
// macOS 的 vibrancy 依赖系统 GPU 合成，仅对 Windows 关闭；脚本在 ready 后动态 import 主入口时跳过。
if (process.platform === 'win32' && !app.isReady?.()) app.disableHardwareAcceleration?.();

let home = app.getPath('home');
if (__ENABLE_UPDATE_TEST_SERVER__) {
  if (testDataDir && hasLoopbackUpdateUrls) {
    // 真机核对用合成日志目录，即使带令牌重启也从同一目录读。
    home = join(resolve(testDataDir), 'home');
  }

  // 验收时通过本机远程调试给程序窗口截图。
  const debugPort = process.env['TOKENDOCK_UPDATE_TEST_DEBUG_PORT'];
  if (debugPort && /^\d{4,5}$/.test(debugPort) && Number(debugPort) >= 1024 && Number(debugPort) <= 65535 && hasLoopbackUpdateUrls) {
    app.commandLine.appendSwitch('remote-debugging-port', debugPort);
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  }
}

/** Zed 的数据目录：Windows 在 %LOCALAPPDATA%\Zed，macOS 在 ~/Library/Application Support/Zed，Linux 在 $XDG_DATA_HOME/zed。 */
function zedThreadsFile(): string {
  const dataDir = process.platform === 'win32'
    ? join(process.env['LOCALAPPDATA'] || join(home, 'AppData', 'Local'), 'Zed')
    : process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Zed')
      : join(process.env['XDG_DATA_HOME'] || join(home, '.local', 'share'), 'zed');
  return join(dataDir, 'threads', 'threads.db');
}
// 核对脚本（scripts/verify-glass.mjs）用单独的数据目录，不碰用户自己的设置
const dataDirOverride = process.env['TOKENDOCK_DATA_DIR'];
const dataDir = dataDirOverride ? resolve(dataDirOverride) : join(home, '.token-dock');
if (dataDirOverride) process.env['TOKENDOCK_DATA_DIR'] = dataDir;
initLog(join(dataDir, 'app.log'));
const claudeHome = process.env['CLAUDE_CONFIG_DIR'] || join(home, '.claude');
const codexHome = process.env['CODEX_HOME'] || join(home, '.codex');
const dshHome = process.env['DSH_HOME'] ? resolve(process.env['DSH_HOME']) : join(home, '.dsh');
const grokHome = process.env['GROK_HOME'] ? resolve(process.env['GROK_HOME']) : join(home, '.grok');
const paths: CorePaths = {
  db: join(dataDir, 'tokendock.db'),
  claudeProjects: join(claudeHome, 'projects'),
  codexRoots: [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')],
  claudeQuotaDir: join(home, '.token-dock', 'claude-quota'),
  // 设了 CLAUDE_CONFIG_DIR 时 Claude Code 把 .claude.json 放在那个目录里，否则在用户目录下
  claudeConfigFile: process.env['CLAUDE_CONFIG_DIR'] ? join(process.env['CLAUDE_CONFIG_DIR'], '.claude.json') : join(home, '.claude.json'),
  antigravityHubDir: join(home, '.gemini', 'antigravity', 'daemon'),
  antigravityConversations: join(home, '.gemini', 'antigravity', 'conversations'),
  antigravityAcpConversations: join(home, '.gemini', 'antigravity-acp', 'conversations'),
  antigravitySummaries: join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
  zedThreads: zedThreadsFile(),
  dshSessions: join(dshHome, 'sessions'),
  grokHome,
  pricingCache: join(dataDir, 'pricing-cache.json'),
  codexSessionIndex: join(codexHome, 'session_index.jsonl'),
};

const store = new SettingsStore(join(dataDir, 'settings.json'), (what) => log(what));
// TokenDock 一启动就判断环境里的 DeepSeek Key 是不是另外注入的；数据核心重启后也沿用这个判断
const deepseekKeyInjected = process.platform === 'win32' ? deepSeekKeyInjectedAtStartup() : false;
let quitting = false;
let tray: Tray | null = null;
let scheduler: UpdateScheduler | undefined;

// ---------- 数据核心进程 ----------

let core: UtilityProcess | null = null;
/** 意外退出后先隔 2～10 秒重启，连着 5 次还不行就每 5 分钟试一次。 */
const coreBackoff = new RestartBackoff([2_000, 4_000, 6_000, 8_000, 10_000]);
let coreRestartTimer: ReturnType<typeof setTimeout> | null = null;
let refreshSeq = 0;
const pendingRefresh = new Map<number, (r: { ok: boolean }) => void>();
let querySeq = 0;
const pendingQuery = new Map<number, { resolve: (r: CoreQueryResult) => void; reject: (e: Error) => void }>();
let firstCoreSnapshot = true;

function toCore(msg: ToCore): void {
  core?.postMessage(msg);
}

function startCore(): void {
  if (coreRestartTimer) clearTimeout(coreRestartTimer);
  coreRestartTimer = null;
  if (quitting || core) return;
  coreBackoff.started();
  const child = utilityProcess.fork(join(__dirname, 'core-host.js'), [], { serviceName: 'TokenDock 数据核心' });
  core = child;
  child.on('message', (msg: FromCore) => {
    if (msg.type === 'snapshot') {
      applyCoreSnapshot(msg.snapshot);
      if (firstCoreSnapshot) {
        firstCoreSnapshot = false;
        void markUpdateReady();
      }
    }
    else if (msg.type === 'refreshDone') {
      pendingRefresh.get(msg.id)?.({ ok: msg.ok });
      pendingRefresh.delete(msg.id);
    } else if (msg.type === 'queryDone') {
      const p = pendingQuery.get(msg.id);
      pendingQuery.delete(msg.id);
      if (p) {
        if (msg.ok && msg.result) p.resolve(msg.result);
        else p.reject(new Error('数据核心没算出来'));
      }
    } else if (msg.type === 'pricingChanged') wm.notifyPricingChanged();
    else if (msg.type === 'log') log(`数据核心：${msg.line}`);
  });
  child.on('exit', (code) => {
    core = null;
    for (const resolve of pendingRefresh.values()) resolve({ ok: false });
    pendingRefresh.clear();
    for (const p of pendingQuery.values()) p.reject(new Error('数据核心退出了'));
    pendingQuery.clear();
    if (quitting) return;
    log(`数据核心退出了（代码 ${code}）`);
    coreRestartTimer = setTimeout(startCore, coreBackoff.nextDelay());
  });
  child.postMessage({ type: 'init', settings: store.get(), paths, deepseekKeyInjected, appVersion: app.getVersion() } satisfies ToCore);
  if (systemSuspended || screenLocked) child.postMessage({ type: 'power', active: false } satisfies ToCore);
}

async function shutdownCoreGracefully(): Promise<void> {
  const child = core;
  if (!child) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      child.removeListener('exit', finish);
      resolve();
    };
    const timeout = setTimeout(() => {
      try {
        child.kill();
      } catch {
        log('更新退出时未能结束数据核心');
      } finally {
        finish();
      }
    }, 3_000);
    child.once('exit', finish);
    try {
      child.postMessage({ type: 'shutdown' } satisfies ToCore);
    } catch {
      log('更新退出时未能通知数据核心');
    }
  });
}

// 锁屏、睡眠时让数据核心停下定时器；唤醒时屏幕往往还锁着，两样都恢复了才接着走
let systemSuspended = false;
let screenLocked = false;
function updatePower(change: () => void): void {
  const before = !systemSuspended && !screenLocked;
  change();
  const active = !systemSuspended && !screenLocked;
  if (active !== before) {
    toCore({ type: 'power', active });
    scheduler?.setActive(active);
  }
}

function watchPower(): void {
  powerMonitor.on('suspend', () => updatePower(() => { systemSuspended = true; }));
  powerMonitor.on('resume', () => updatePower(() => { systemSuspended = false; }));
  powerMonitor.on('lock-screen', () => updatePower(() => { screenLocked = true; }));
  powerMonitor.on('unlock-screen', () => updatePower(() => { screenLocked = false; }));
  // 启动前已锁屏时补一次通知，让窗口管理器也能在漏掉解锁事件时复查会话。
  const locked = isSessionLocked() ?? (powerMonitor.getSystemIdleState(POWER_RECHECK_IDLE_SECONDS) === 'locked');
  if (locked) powerMonitor.emit('lock-screen');
}

/** 手动操作立即唤醒；仪表盘和价格页的读查询共用一次提前唤醒的机会。 */
function wakeCore(kind: 'refreshNow' | CoreQuery['kind']): void {
  if (!coreRestartTimer) return;
  const manual = kind === 'refreshNow' || kind === 'syncPricing' || kind === 'setOverride' || kind === 'clearPriceChanges';
  if (manual || coreBackoff.allowQueryWake()) startCore();
}

function refreshNow(): Promise<{ ok: boolean }> {
  wakeCore('refreshNow');
  if (!core) return Promise.resolve({ ok: false });
  const id = ++refreshSeq;
  return new Promise((resolve) => {
    pendingRefresh.set(id, resolve);
    toCore({ type: 'refresh', id });
    setTimeout(() => {
      if (pendingRefresh.delete(id)) resolve({ ok: false });
    }, 30_000);
  });
}

/** 仪表盘、价格页的查询：带序号发给数据核心，30 秒没回就算失败（界面显示「暂时读不到统计数据」）。 */
function queryCore<T extends CoreQueryResult>(query: CoreQuery): Promise<T> {
  wakeCore(query.kind);
  if (!core) return Promise.reject(new Error('数据核心没在运行'));
  const id = ++querySeq;
  return new Promise<T>((resolve, reject) => {
    pendingQuery.set(id, { resolve: resolve as (r: CoreQueryResult) => void, reject });
    toCore({ type: 'query', id, query });
    setTimeout(() => {
      if (pendingQuery.delete(id)) reject(new Error('数据核心超时'));
    }, 30_000);
  });
}

// ---------- 窗口 ----------

function parseDevRendererUrl(value: string | undefined): URL | null {
  const url = value ? URL.parse(value) : null;
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null;
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url : null;
}

function isDevRendererOrigin(url: URL, devUrl: URL | null): boolean {
  return devUrl !== null && url.protocol === devUrl.protocol && url.origin === devUrl.origin;
}

export function isRendererRequestAllowed(address: string, devUrl: URL | null): boolean {
  const url = URL.parse(address);
  if (!url) return false;
  return url.protocol === 'file:' || url.protocol === 'devtools:' || url.protocol === 'data:' || isDevRendererOrigin(url, devUrl);
}

export function isRendererPageAllowed(address: string, devUrl: URL | null, packagedPage: URL | null): boolean {
  const url = URL.parse(address);
  if (!url) return false;
  if (!packagedPage) return isDevRendererOrigin(url, devUrl);
  // loadFile 用查询参数指定窗口视图，核对时只比较页面文件。
  url.search = '';
  url.hash = '';
  return url.href === packagedPage.href;
}

const rendererFile = join(__dirname, '../renderer/index.html');
const devRendererUrl = app.isPackaged ? null : parseDevRendererUrl(process.env['ELECTRON_RENDERER_URL']);
// 不从开发地址加载时（打包版，以及核对脚本直接跑构建结果）只认包里的这个页面文件；用开发地址时只认开发地址（主控读派活单 19 时改）
const packagedRendererPage = devRendererUrl ? null : pathToFileURL(rendererFile);

function load(win: BrowserWindow, view: ViewName, query: Record<string, string> = {}): void {
  const params = { view, ...query };
  if (devRendererUrl) {
    const page = new URL(devRendererUrl);
    for (const [name, value] of Object.entries(params)) page.searchParams.set(name, value);
    void win.loadURL(page.href);
  } else {
    void win.loadFile(rendererFile, { query: params });
  }
}

function applyAutostart(on: boolean): void {
  if (!app.isPackaged) {
    log('开发模式不写开机自启');
    return;
  }
  if (process.platform === 'darwin') {
    app.setLoginItemSettings({ openAtLogin: on });
    return;
  }
  // 只写 HKCU\Software\Microsoft\Windows\CurrentVersion\Run\TokenDock（PROJECT.md 已批准）
  app.setLoginItemSettings({ openAtLogin: on, name: 'TokenDock', path: process.execPath, args: [] });
}

const wm = new WindowManager({
  preload: join(__dirname, '../preload/index.cjs'),
  load,
  store,
  onSettingsChanged(next: Settings, prev: Settings) {
    toCore({ type: 'settings', settings: next });
    if (next.autoCheckUpdates !== prev.autoCheckUpdates) scheduler?.setEnabled(next.autoCheckUpdates);
    if (next.autostart !== prev.autostart) applyAutostart(next.autostart);
  },
  onPowerRecovered() {
    updatePower(() => {
      systemSuspended = false;
      screenLocked = false;
    });
  },
  refreshNow,
  quit: () => app.quit(),
  log,
  onMenuChanged: () => tray?.setContextMenu(Menu.buildFromTemplate(wm.menuTemplate())),
});

const updateDriver = process.platform === 'win32' ? createWin32UpdateDriver() : createDarwinUpdateDriver();
// macOS 打包后 process.execPath 位于 TokenDock.app/Contents/MacOS/TokenDock，需要替换的是整包目录 TokenDock.app
const updateAppDir = process.platform === 'darwin' && app.isPackaged
  ? resolve(process.execPath, '../../..')
  : dirname(process.execPath);
const updater = new UpdateService({
  appVersion: app.getVersion(),
  isPackaged: app.isPackaged,
  appDir: updateAppDir,
  dataDir,
  driver: updateDriver,
  fetchLatestRelease,
  downloadFile,
  async sha256File(path, signal) {
    const hash = createHash('sha256');
    const stream = createReadStream(path, { signal });
    const closed = new Promise<void>((resolve) => { stream.once('close', resolve); });
    try {
      for await (const chunk of stream) hash.update(chunk);
      return hash.digest('hex');
    } finally {
      stream.destroy();
      await closed;
    }
  },
  settings: store.get(),
  saveSkippedVersion(skippedUpdateVersion) {
    wm.updateSettings({ skippedUpdateVersion });
    store.flush();
  },
  send(state) {
    wm.setUpdateAvailable(state.availableVersion);
    wm.sendToSettings(IPC.updateState, state);
  },
  notify: (version) => wm.showUpdateNotify(version),
  onManualUpdate: (running, checkedAt) => scheduler?.onManualUpdate(running, checkedAt),
  async quitForUpdate() {
    quitting = true;
    scheduler?.dispose();
    wm.dispose();
    tray?.destroy();
    await shutdownCoreGracefully();
    app.exit(0);
  },
  log,
});

if (updateDriver.supported) {
  scheduler = new UpdateScheduler({
    service: updater,
    now: Date.now,
    setTimer(callback, ms) {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    timing: __ENABLE_UPDATE_TEST_SERVER__ && hasLoopbackUpdateUrls
      ? parseTestSchedule(process.env['TOKENDOCK_UPDATE_TEST_SCHEDULE']) : undefined,
    log,
  });
}

async function markUpdateReady(): Promise<void> {
  await updater.markReady(process.env);
  if (__ENABLE_UPDATE_TEST_SERVER__) {
    if (process.env['TOKENDOCK_UPDATE_TEST_AUTOSTART'] === '1') {
      setTimeout(() => { if (!quitting) updater.start(); }, 2_000).unref();
    }
  }
}

type Snapshot = Parameters<WindowManager['applySnapshot']>[0];
let applyCoreSnapshot = (snapshot: Snapshot): void => wm.applySnapshot(snapshot);

// 只给核对脚本用：可以注入固定数据，或从实时快照里隐藏会话明细。
if (process.env['TOKENDOCK_TEST_HOOK'] === '1') {
  let fixedSnapshot = false;
  let sessionFilter = false;
  let latestSnapshot: Snapshot | null = null;

  function applyLatestSnapshot(): void {
    if (fixedSnapshot || !latestSnapshot) return;
    wm.applySnapshot(sessionFilter
      ? {
        ...latestSnapshot,
        providers: latestSnapshot.providers.map((provider) => ({ ...provider, sessions: [] })),
        running: latestSnapshot.running ? { ...latestSnapshot.running, list: [] } : null,
      }
      : latestSnapshot);
  }

  applyCoreSnapshot = (snapshot) => {
    latestSnapshot = snapshot;
    applyLatestSnapshot();
  };

  (globalThis as Record<string, unknown>)['__tokendock'] = {
    wm,
    store,
    setFixedSnapshot(s: Snapshot | null) {
      fixedSnapshot = s !== null;
      if (s) wm.applySnapshot(s);
      else if (sessionFilter) applyLatestSnapshot();
    },
    setSessionFilter(on: boolean): void {
      sessionFilter = on;
      applyLatestSnapshot();
    },
  };
}

// ---------- 界面消息（先核对来源和参数） ----------

const isHoverId = (v: unknown): v is HoverId => typeof v === 'string' && (HOVER_IDS as readonly string[]).includes(v);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
const EDGES: readonly ResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
/** 趋势查询只接收分组、图表类型和时间范围的枚举值；custom 时校验合法起止日期。 */
function cleanTrends(v: unknown): TrendsQuery | null {
  const q = v as Record<string, unknown> | null;
  if (!q || typeof q !== 'object') return null;
  if (!oneOf(q.groupBy, ['tool', 'harness', 'model'] as const) || !oneOf(q.chart, ['bars', 'line'] as const)
    || !oneOf(q.range, ['7d', '30d', '90d', '1y', 'all', 'custom'] as const)) return null;
  if (q.range === 'custom') {
    const custom = sanitizeCustomRange(q.from, q.to);
    if (!custom) return null;
    return { groupBy: q.groupBy, chart: q.chart, range: 'custom', from: custom.from, to: custom.to };
  }
  return { groupBy: q.groupBy, chart: q.chart, range: q.range };
}
function cleanShare(range: unknown, customRaw: unknown): { range: ShareRange; custom?: CustomDateRange } | null {
  if (!oneOf(range, ['1d', '7d', '30d', '90d', '1y', 'all', 'custom'] as const)) return null;
  if (range === 'custom') {
    const c = customRaw as Record<string, unknown> | null;
    const custom = c && typeof c === 'object' ? sanitizeCustomRange(c.from, c.to) : null;
    if (!custom) return null;
    return { range: 'custom', custom };
  }
  if (customRaw !== undefined) return null;
  return { range };
}
/** 手填单价：美元 / 百万 token；输入、输出必填，其余可空；都要是 0 到 10000（不含）之间的数。 */
function cleanPer1M(v: unknown): ModelPriceRow['per1M'] | undefined {
  if (v === null) return null;
  const p = v as Record<string, unknown> | null;
  if (!p || typeof p !== 'object') return undefined;
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x < 10_000;
  const opt = (x: unknown) => x === null || x === undefined || num(x);
  if (!num(p.input) || !num(p.output) || !opt(p.cacheRead) || !opt(p.cacheWrite) || !opt(p.cacheWrite1h)) return undefined;
  const n = (x: unknown) => (num(x) ? (x as number) : null);
  return { input: p.input as number, output: p.output as number, cacheRead: n(p.cacheRead), cacheWrite: n(p.cacheWrite), cacheWrite1h: n(p.cacheWrite1h) };
}
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 100_000;
const isRect = (v: unknown): v is AnchorRect => {
  const r = v as AnchorRect | null;
  return !!r && isNum(r.x) && isNum(r.y) && isNum(r.width) && isNum(r.height);
};
/** 界面能改的设置项；glassMode 是应急项，只能手改配置文件。 */
const EDITABLE: ReadonlyArray<keyof Settings> = [
  'orientation', 'dockEdge', 'dockPosition', 'layer', 'order', 'shown', 'deepseekIntervalMinutes',
  'autostart', 'glassTransparency', 'dashboardPrefs', 'autoCheckUpdates', 'notifyOnUpdate',
];
function cleanPatch(v: unknown): Partial<Settings> {
  if (!v || typeof v !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const k of EDITABLE) if (k in v) out[k] = (v as Record<string, unknown>)[k];
  return out as Partial<Settings>;
}

function isTrustedRenderer(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return wm.isOwnSender(event.sender) && !!frame && frame === event.sender.mainFrame &&
    isRendererPageAllowed(frame.url, devRendererUrl, packagedRendererPage);
}

function on(channel: string, fn: (e: IpcMainEvent, ...args: unknown[]) => void): void {
  ipcMain.on(channel, (e, ...args) => {
    if (isTrustedRenderer(e)) fn(e, ...args);
  });
}
function handle(channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (e, ...args) => {
    if (!isTrustedRenderer(e)) throw new Error('拒绝');
    return fn(e, ...args);
  });
}

handle(IPC.getInitial, (e) => ({
  snapshot: wm.getInitialSnapshot(e.sender),
  settings: wm.effectiveSettings(),
  glass: wm.getGlass(),
  hover: wm.getHover(),
  updateAvailable: updater.getState().availableVersion,
  appVersion: app.getVersion(),
}));
handle(IPC.refreshNow, () => refreshNow());
handle(IPC.updateSettings, (_e, patch) => wm.updateSettings(cleanPatch(patch)));
handle(IPC.getClaudePlugin, (e) => {
  if (!wm.isSettingsSender(e.sender)) throw new Error('拒绝');
  return readClaudePluginState();
});
handle(IPC.installClaudePlugin, (e) => {
  if (!wm.isSettingsSender(e.sender)) throw new Error('拒绝');
  return installClaudeQuotaPlugin();
});
handle(IPC.getUpdateState, (e) => {
  if (!wm.isSettingsSender(e.sender)) throw new Error('拒绝');
  const state = updater.getState();
  updater.acknowledgeOpenedForFailure();
  return state;
});
handle(IPC.startUpdate, (e) => {
  if (!wm.isSettingsSender(e.sender) || !updateDriver.supported) throw new Error('拒绝');
  return updater.start();
});
handle(IPC.cancelUpdate, (e) => {
  if (!wm.isSettingsSender(e.sender) || !updateDriver.supported) throw new Error('拒绝');
  return updater.cancel();
});
handle(IPC.openReleasePage, (e) => {
  if (!wm.isSettingsSender(e.sender)) throw new Error('拒绝');
  return openReleasePage().then((ok) => ({ ok }));
});
handle(IPC.skipUpdateVersion, (e, version) => {
  if (!updateDriver.supported || !(wm.isSettingsSender(e.sender) || wm.isNotifySender(e.sender)) ||
      typeof version !== 'string' || !parseVersion(version)) throw new Error('拒绝');
  return updater.skipVersion(version);
});
handle(IPC.unskipUpdateVersion, (e) => {
  if (!updateDriver.supported || !wm.isSettingsSender(e.sender)) throw new Error('拒绝');
  return updater.clearSkippedVersion();
});
on(IPC.acceptUpdateNotify, (e) => {
  if (!updateDriver.supported || !wm.isNotifySender(e.sender) || !updater.getState().availableVersion) return;
  // 先让设置知道是从卡片来的，再开始更新：已开着的设置不会先念「正在检查更新」（第 24 轮验收）
  wm.openSettings('general', 'accepted');
  updater.start();
});
on(IPC.dismissUpdateNotify, (e) => {
  if (updateDriver.supported && wm.isNotifySender(e.sender)) wm.hideUpdateNotify();
});
on(IPC.gearRect, (e, rect) => {
  if (wm.isDockSender(e.sender) && isRect(rect) && rect.x > 0 && rect.y > 0 && rect.width > 0 && rect.height > 0) {
    wm.reportGearRect(rect);
  }
});
on(IPC.previewSettings, (_e, patch) => wm.previewSettings(cleanPatch(patch)));
on(IPC.reportContentSize, (e, size) => {
  const s = size as { width: unknown; height: unknown; key?: unknown };
  if (!s || !isNum(s.width) || !isNum(s.height) || s.width <= 0 || s.height <= 0) return;
  wm.reportContentSize(e.sender, { width: s.width, height: s.height, key: typeof s.key === 'string' ? s.key.slice(0, 64) : '' });
});
on(IPC.dockDrag, (e, phase, x, y) =>
  wm.isDockSender(e.sender) && oneOf(phase, ['start', 'move', 'end'] as const) && isNum(x) && isNum(y) && wm.dockDrag(phase, x, y));
on(IPC.openSettings, (e, tab) => {
  if (wm.isDockSender(e.sender) && updater.getState().availableVersion) wm.openSettings('general', 'scroll');
  else wm.openSettings(tab === 'pricing' ? 'pricing' : undefined);
});
on(IPC.openDashboard, () => wm.openDashboard());
on(IPC.dashboardAction, (_e, action) => (action === 'minimize' || action === 'close') && wm.dashboardAction(action));
on(IPC.dashboardResize, (_e, edge, phase, x, y) =>
  oneOf(edge, EDGES) && oneOf(phase, ['start', 'move', 'end'] as const) && isNum(x) && isNum(y) && wm.dashboardResize(edge, phase, x, y));
on(IPC.dashboardMinHeight, (_e, height) => isNum(height) && height > 0 && wm.dashboardMinHeight(height));
handle(IPC.getOverview, () => queryCore({ kind: 'overview' }));
handle(IPC.getTrends, (_e, q) => {
  const query = cleanTrends(q);
  if (!query) throw new Error('趋势查询参数不对');
  return queryCore({ kind: 'trends', query });
});
handle(IPC.getShare, (_e, range, custom) => {
  const clean = cleanShare(range, custom);
  if (!clean) throw new Error('百分比查询参数不对');
  return queryCore(clean.custom ? { kind: 'share', range: clean.range, custom: clean.custom } : { kind: 'share', range: clean.range });
});
handle(IPC.getPricing, () => queryCore({ kind: 'pricing' }));
handle(IPC.syncPricing, () => queryCore({ kind: 'syncPricing' }));
handle(IPC.setPriceOverride, (_e, model, per1M) => {
  const clean = cleanPer1M(per1M);
  if (typeof model !== 'string' || model.length === 0 || model.length > 80 || clean === undefined) throw new Error('单价参数不对');
  return queryCore({ kind: 'setOverride', model, per1M: clean });
});
handle(IPC.clearPriceChanges, (_e, model) => {
  if (typeof model !== 'string' || model.length === 0 || model.length > 80) throw new Error('模型名不对');
  return queryCore({ kind: 'clearPriceChanges', model });
});
on(IPC.closeSettings, () => wm.closeSettings());
on(IPC.hoverEnter, (_e, id, rect) => isHoverId(id) && isRect(rect) && wm.hoverEnter(id, rect));
on(IPC.hoverLeave, () => wm.hoverLeave());
on(IPC.togglePin, (_e, id, rect) => isHoverId(id) && isRect(rect) && wm.togglePin(id, rect));
on(IPC.unpin, () => wm.unpin());
on(IPC.cardPointer, (_e, inside) => wm.cardPointer(inside === true));
on(IPC.keyboardFocus, (_e, focused) => wm.reportKeyboardFocus(focused === true));
on(IPC.contextMenu, () => wm.showContextMenu());

// ---------- 生命周期 ----------

let readyForActivate = false;
app.on('second-instance', () => wm.openSettings());
app.on('activate', () => {
  if (readyForActivate) wm.openSettings();
});

app.whenReady().then(async () => {
  log(`启动 TokenDock ${app.getVersion()}`);
  if (process.platform === 'darwin') app.dock?.hide();
  // 界面进程一律不许联网（C-002）：只放行本地页面和开发时的本机服务
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isRendererRequestAllowed(details.url, devRendererUrl) });
  });
  wm.create();
  watchPower();
  const openForFailure = await updater.onStartup(process.env);
  if (quitting) return;
  if (openForFailure) wm.openSettings();
  startCore();
  tray = new Tray(trayIcon());
  tray.setToolTip('TokenDock');
  tray.setContextMenu(Menu.buildFromTemplate(wm.menuTemplate()));
  if (process.platform !== 'darwin') tray.on('click', () => wm.openSettings());
  // 避免 macOS 首次启动或开机自启时触发的 activate 把设置窗口弹出来；启动完成后用户再次打开应用再响应
  setTimeout(() => { readyForActivate = true; }, 1_000);
  scheduler?.setActive(!systemSuspended && !screenLocked);
  scheduler?.start({
    record: readCheckRecord(dataDir),
    enabled: store.get().autoCheckUpdates,
    packaged: app.isPackaged,
    loopback: hasLoopbackUpdateUrls,
    verifying: process.env['TOKENDOCK_UPDATE_VERIFY_TOKEN'] !== undefined,
    openedForFailure: openForFailure,
  });
});

// 托盘程序：关掉设置窗口不退出
app.on('window-all-closed', () => {});

app.on('before-quit', () => {
  quitting = true;
  scheduler?.dispose();
  updater.dispose();
  wm.dispose();
  toCore({ type: 'shutdown' });
  const c = core;
  setTimeout(() => c?.kill(), 1500);
});

// 异常退出时也要把屏幕边还给系统
process.on('exit', () => wm.dispose());
process.on('uncaughtException', (err) => {
  log(`主进程异常：${err.name}`);
  wm.dispose();
  app.exit(1);
});
