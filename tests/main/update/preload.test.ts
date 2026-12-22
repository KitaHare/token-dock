import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { IPC, type TokenDockApi } from '../../../src/shared/contracts';

const ipcRenderer = Object.assign(new EventEmitter(), { invoke: vi.fn(), send: vi.fn() });
const expose = vi.fn<(key: string, api: TokenDockApi) => void>();
vi.mock('electron', () => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer }));

it('提醒视图和七个预加载接口走约定通道，订阅可撤销', async () => {
  vi.stubGlobal('location', { search: '?view=notify' });
  try {
    await import('../../../src/preload/index');
    const [key, api] = expose.mock.calls[0]!;
    expect([key, api.view]).toEqual(['tokendock', 'notify']);
    const rect = { x: 24, y: 12, width: 28, height: 28 };
    api.reportGearRect(rect);
    api.acceptUpdateNotify();
    api.dismissUpdateNotify();
    expect(ipcRenderer.send.mock.calls).toEqual([[IPC.gearRect, rect], [IPC.acceptUpdateNotify], [IPC.dismissUpdateNotify]]);
    await api.skipUpdateVersion('0.7.1');
    await api.unskipUpdateVersion();
    expect(ipcRenderer.invoke.mock.calls).toEqual([[IPC.skipUpdateVersion, '0.7.1'], [IPC.unskipUpdateVersion]]);
    const available = vi.fn();
    const reveal = vi.fn();
    const offAvailable = api.onUpdateAvailable(available);
    const offReveal = api.onUpdateReveal(reveal);
    ipcRenderer.emit(IPC.updateAvailable, {}, '0.7.1');
    ipcRenderer.emit(IPC.updateReveal, {}, 'scroll');
    offAvailable();
    offReveal();
    ipcRenderer.emit(IPC.updateAvailable, {}, null);
    ipcRenderer.emit(IPC.updateReveal, {}, 'focus');
    expect(available).toHaveBeenCalledExactlyOnceWith('0.7.1');
    expect(reveal).toHaveBeenCalledExactlyOnceWith('scroll');
  } finally {
    vi.unstubAllGlobals();
  }
});
