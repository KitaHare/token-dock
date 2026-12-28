// 预加载脚本：界面能调用的主进程功能都从这里暴露为 window.tokendock（接口定义在 src/shared/contracts.ts）。
// 沙箱里的预加载脚本只能是 CommonJS，构建配置里单独输出成 index.cjs。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type TokenDockApi, type ViewName } from '../shared/contracts';

const VIEWS: ViewName[] = ['dock', 'card', 'settings', 'edge', 'dashboard', 'notify'];
const raw = new URLSearchParams(location.search).get('view');
const view: ViewName = VIEWS.includes(raw as ViewName) ? (raw as ViewName) : 'dock';

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: TokenDockApi = {
  view,
  platform: process.platform,
  getInitial: () => ipcRenderer.invoke(IPC.getInitial),
  onSnapshot: (cb) => subscribe(IPC.snapshot, cb),
  onSettingsChanged: (cb) => subscribe(IPC.settingsChanged, cb),
  onGlassStatus: (cb) => subscribe(IPC.glassStatus, cb),
  onHover: (cb) => subscribe(IPC.hover, cb),
  onEdgeMode: (cb) => subscribe(IPC.edgeMode, cb),
  refreshNow: () => ipcRenderer.invoke(IPC.refreshNow),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  previewSettings: (patch) => ipcRenderer.send(IPC.previewSettings, patch),
  reportContentSize: (size) => ipcRenderer.send(IPC.reportContentSize, size),
  dockDrag: (phase, screenX, screenY) => ipcRenderer.send(IPC.dockDrag, phase, screenX, screenY),
  openSettings: (tab) => ipcRenderer.send(IPC.openSettings, tab),
  closeSettings: () => ipcRenderer.send(IPC.closeSettings),
  openDashboard: () => ipcRenderer.send(IPC.openDashboard),
  dashboardAction: (action) => ipcRenderer.send(IPC.dashboardAction, action),
  dashboardResize: (edge, phase, x, y) => ipcRenderer.send(IPC.dashboardResize, edge, phase, x, y),
  dashboardMinHeight: (height) => ipcRenderer.send(IPC.dashboardMinHeight, height),
  getOverview: () => ipcRenderer.invoke(IPC.getOverview),
  getTrends: (query) => ipcRenderer.invoke(IPC.getTrends, query),
  getShare: (range, custom) => (custom === undefined ? ipcRenderer.invoke(IPC.getShare, range) : ipcRenderer.invoke(IPC.getShare, range, custom)),
  getPricing: () => ipcRenderer.invoke(IPC.getPricing),
  syncPricing: () => ipcRenderer.invoke(IPC.syncPricing),
  setPriceOverride: (model, per1M) => ipcRenderer.invoke(IPC.setPriceOverride, model, per1M),
  clearPriceChanges: (model) => ipcRenderer.invoke(IPC.clearPriceChanges, model),
  onPricingChanged: (cb) => subscribe(IPC.pricingChanged, cb),
  onSettingsTab: (cb) => subscribe(IPC.settingsTab, cb),
  getClaudePlugin: () => ipcRenderer.invoke(IPC.getClaudePlugin),
  installClaudePlugin: () => ipcRenderer.invoke(IPC.installClaudePlugin),
  getUpdateState: () => ipcRenderer.invoke(IPC.getUpdateState),
  startUpdate: () => ipcRenderer.invoke(IPC.startUpdate),
  cancelUpdate: () => ipcRenderer.invoke(IPC.cancelUpdate),
  openReleasePage: () => ipcRenderer.invoke(IPC.openReleasePage),
  onUpdateState: (cb) => subscribe(IPC.updateState, cb),
  onUpdateAvailable: (cb) => subscribe(IPC.updateAvailable, cb),
  onUpdateReveal: (cb) => subscribe(IPC.updateReveal, cb),
  reportGearRect: (rect) => ipcRenderer.send(IPC.gearRect, rect),
  skipUpdateVersion: (version) => ipcRenderer.invoke(IPC.skipUpdateVersion, version),
  unskipUpdateVersion: () => ipcRenderer.invoke(IPC.unskipUpdateVersion),
  acceptUpdateNotify: () => ipcRenderer.send(IPC.acceptUpdateNotify),
  dismissUpdateNotify: () => ipcRenderer.send(IPC.dismissUpdateNotify),
  hoverEnter: (id, rect) => ipcRenderer.send(IPC.hoverEnter, id, rect),
  hoverLeave: () => ipcRenderer.send(IPC.hoverLeave),
  togglePin: (id, rect) => ipcRenderer.send(IPC.togglePin, id, rect),
  unpin: () => ipcRenderer.send(IPC.unpin),
  cardPointer: (inside) => ipcRenderer.send(IPC.cardPointer, inside),
  reportKeyboardFocus: (on) => ipcRenderer.send(IPC.keyboardFocus, on),
  showContextMenu: () => ipcRenderer.send(IPC.contextMenu),
};

contextBridge.exposeInMainWorld('tokendock', api);
