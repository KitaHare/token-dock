// 预加载脚本：界面能调用的主进程功能都从这里暴露为 window.tokendock（接口定义在 src/shared/contracts.ts）。
// 沙箱里的预加载脚本只能是 CommonJS，构建配置里单独输出成 index.cjs。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type TokenDockApi, type ViewName } from '../shared/contracts';

const VIEWS: ViewName[] = ['dock', 'card', 'settings', 'edge'];
const raw = new URLSearchParams(location.search).get('view');
const view: ViewName = VIEWS.includes(raw as ViewName) ? (raw as ViewName) : 'dock';

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: TokenDockApi = {
  view,
  getInitial: () => ipcRenderer.invoke(IPC.getInitial),
  onSnapshot: (cb) => subscribe(IPC.snapshot, cb),
  onSettingsChanged: (cb) => subscribe(IPC.settingsChanged, cb),
  onGlassStatus: (cb) => subscribe(IPC.glassStatus, cb),
  onHover: (cb) => subscribe(IPC.hover, cb),
  refreshNow: () => ipcRenderer.invoke(IPC.refreshNow),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  previewSettings: (patch) => ipcRenderer.send(IPC.previewSettings, patch),
  reportContentSize: (size) => ipcRenderer.send(IPC.reportContentSize, size),
  openSettings: () => ipcRenderer.send(IPC.openSettings),
  closeSettings: () => ipcRenderer.send(IPC.closeSettings),
  hoverEnter: (id, rect) => ipcRenderer.send(IPC.hoverEnter, id, rect),
  hoverLeave: () => ipcRenderer.send(IPC.hoverLeave),
  togglePin: (id, rect) => ipcRenderer.send(IPC.togglePin, id, rect),
  unpin: () => ipcRenderer.send(IPC.unpin),
  cardPointer: (inside) => ipcRenderer.send(IPC.cardPointer, inside),
  reportKeyboardFocus: (on) => ipcRenderer.send(IPC.keyboardFocus, on),
  showContextMenu: () => ipcRenderer.send(IPC.contextMenu),
};

contextBridge.exposeInMainWorld('tokendock', api);
