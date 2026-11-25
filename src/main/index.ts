// Electron 主进程入口。骨架阶段只开一个小条窗口；窗口外壳（三种显示方式、两种位置、玻璃、托盘）在技术验证之后写。
import { join } from 'node:path';
import { app, BrowserWindow, session } from 'electron';

function createDock(): BrowserWindow {
  const win = new BrowserWindow({
    width: 76,
    height: 560,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once('ready-to-show', () => win.show());
  if (process.env['ELECTRON_RENDERER_URL']) void win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
  return win;
}

app.whenReady().then(() => {
  // 界面进程一律不许联网（C-002）：只放行本地页面和开发时的本机服务
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url;
    const allowed = url.startsWith('file:') || url.startsWith('devtools:') || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url);
    callback({ cancel: !allowed });
  });
  createDock();
});

app.on('window-all-closed', () => app.quit());
