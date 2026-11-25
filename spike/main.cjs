// 技术验证（PLAN.md 2.1）：玻璃两种做法在窗口不在前台时的样子、停靠栏（AppBar）、常驻内存。
// 用法：npm run spike。结果写到 projects/token-dock/evidence/spike/。一次性脚本，不进产品。
'use strict';
const { app, BrowserWindow, screen, desktopCapturer } = require('electron');
const koffi = require('koffi');
const fs = require('node:fs');
const path = require('node:path');

const OUT = path.resolve(__dirname, '../../evidence/spike');
fs.mkdirSync(OUT, { recursive: true });
const result = { startedAt: new Date().toISOString(), steps: [] };
const log = (step, data) => { result.steps.push({ step, ...data }); console.log(step, JSON.stringify(data)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Windows 接口 ----------
const user32 = koffi.load('user32.dll');
const shell32 = koffi.load('shell32.dll');
const RECT = koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
const APPBARDATA = koffi.struct('APPBARDATA', {
  cbSize: 'uint32', hWnd: 'intptr_t', uCallbackMessage: 'uint32', uEdge: 'uint32', rc: RECT, lParam: 'intptr_t',
});
const SHAppBarMessage = shell32.func('uintptr_t __stdcall SHAppBarMessage(uint32_t dwMessage, _Inout_ APPBARDATA *pData)');
const SystemParametersInfoW = user32.func('bool __stdcall SystemParametersInfoW(uint32_t uiAction, uint32_t uiParam, _Out_ RECT *pvParam, uint32_t fWinIni)');
const ACCENT_POLICY = koffi.struct('ACCENT_POLICY', { AccentState: 'int', AccentFlags: 'int', GradientColor: 'uint32', AnimationId: 'int' });
const WCADATA = koffi.struct('WCADATA', { Attrib: 'int', pvData: 'void *', cbData: 'size_t' });
const SetWindowCompositionAttribute = user32.func('bool __stdcall SetWindowCompositionAttribute(intptr_t hwnd, WCADATA *data)');

let registeredAppBar = null;
app.on('will-quit', () => { if (registeredAppBar) { try { SHAppBarMessage(0x1, registeredAppBar); } catch {} } });
const hwndOf = (win) => { const b = win.getNativeWindowHandle(); return b.length >= 8 ? Number(b.readBigUInt64LE(0)) : b.readUInt32LE(0); };
function workArea() { const r = {}; SystemParametersInfoW(0x30 /* SPI_GETWORKAREA */, 0, r, 0); return r; }
function setAccent(win, state, abgr) {
  const p = koffi.alloc(ACCENT_POLICY, 1);
  koffi.encode(p, ACCENT_POLICY, { AccentState: state, AccentFlags: 2, GradientColor: abgr, AnimationId: 0 });
  return SetWindowCompositionAttribute(hwndOf(win), { Attrib: 19 /* WCA_ACCENT_POLICY */, pvData: p, cbData: koffi.sizeof(ACCENT_POLICY) });
}

async function captureRegion(dipRect, file) {
  const d = screen.getPrimaryDisplay();
  const sf = d.scaleFactor;
  const size = { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) };
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  // 只裁测试背景窗口盖住的那一块，用户自己的窗口不会进截图
  const img = src.thumbnail.crop({ x: Math.round(dipRect.x * sf), y: Math.round(dipRect.y * sf), width: Math.round(dipRect.width * sf), height: Math.round(dipRect.height * sf) });
  fs.writeFileSync(path.join(OUT, file), img.toPNG());
}

const page = (name) => path.join(__dirname, name);
const mkWin = (opts, file, query) => {
  const w = new BrowserWindow({ show: false, frame: false, resizable: false, skipTaskbar: true, ...opts, webPreferences: { contextIsolation: true, sandbox: true } });
  void w.loadFile(page(file), { query });
  return w;
};

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay();
  log('display', { bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor, winWorkAreaPx: workArea() });

  // ---------- 1. 常驻内存：只有小条和隐藏的悬停卡 ----------
  const dock = mkWin({ width: 76, height: 560, x: d.workArea.x + d.workArea.width - 84, y: d.workArea.y + 200, transparent: true, alwaysOnTop: true }, 'dock.html');
  const hover = mkWin({ width: 288, height: 300, transparent: true, focusable: false }, 'dock.html');
  await new Promise((r) => dock.once('ready-to-show', r));
  dock.showInactive();
  await sleep(3000);
  const m = app.getAppMetrics();
  log('memory', {
    processes: m.map((p) => ({ type: p.type, workingSetMB: +(p.memory.workingSetSize / 1024).toFixed(1), privateMB: +((p.memory.privateBytes ?? 0) / 1024).toFixed(1) })),
    totalWorkingSetMB: +(m.reduce((s, p) => s + p.memory.workingSetSize, 0) / 1024).toFixed(1),
    totalPrivateMB: +(m.reduce((s, p) => s + (p.memory.privateBytes ?? 0), 0) / 1024).toFixed(1),
  });
  hover.destroy();

  // ---------- 2. 玻璃：背景窗口上叠三种做法，再把背景窗口切到前台，看玻璃还在不在 ----------
  const area = { x: d.workArea.x + 120, y: d.workArea.y + 120, width: 1000, height: 520 };
  const backdrop = mkWin({ ...area, focusable: true }, 'backdrop.html');
  await new Promise((r) => backdrop.once('ready-to-show', r));
  backdrop.show();
  const gw = 240, gh = 300, gy = area.y + 110;
  const glassA = mkWin({ width: gw, height: gh, x: area.x + 60, y: gy, transparent: false, backgroundColor: '#00000000', backgroundMaterial: 'acrylic', alwaysOnTop: true }, 'glass.html', { label: 'A：backgroundMaterial acrylic（系统材质）' });
  const glassB = mkWin({ width: gw, height: gh, x: area.x + 380, y: gy, transparent: true, alwaysOnTop: true }, 'glass.html', { label: 'B：SetWindowCompositionAttribute 亚克力', tint: '0' });
  const glassC = mkWin({ width: gw, height: gh, x: area.x + 700, y: gy, transparent: true, alwaysOnTop: true }, 'glass.html', { label: 'C：SetWindowCompositionAttribute 模糊（旧式）', tint: '1' });
  await Promise.all([glassA, glassB, glassC].map((w) => new Promise((r) => w.once('ready-to-show', r))));
  log('accent', { B_acrylic: setAccent(glassB, 4 /* ACCENT_ENABLE_ACRYLICBLURBEHIND */, 0x99141008), C_blur: setAccent(glassC, 3 /* ACCENT_ENABLE_BLURBEHIND */, 0) });
  [glassA, glassB, glassC].forEach((w) => w.showInactive());
  await sleep(800);
  glassA.focus(); await sleep(800);
  await captureRegion(area, 'glass-1-A-in-front.png');
  backdrop.focus(); await sleep(1200);
  await captureRegion(area, 'glass-2-all-inactive.png');
  log('glass', { note: '截图：glass-1（A 在前台）、glass-2（三个都不在前台，背景窗口在前台）' });
  [glassA, glassB, glassC, backdrop].forEach((w) => w.destroy());

  // ---------- 3. 停靠栏：占屏幕右边一条 → 最大化测试窗口看是否让开 → 注销后还回去 ----------
  const sf = d.scaleFactor;
  const widthPx = Math.round(76 * sf);
  const before = workArea();
  const abd = { cbSize: koffi.sizeof(APPBARDATA), hWnd: hwndOf(dock), uCallbackMessage: 0x8000 + 100, uEdge: 2 /* ABE_RIGHT */, rc: { left: 0, top: 0, right: 0, bottom: 0 }, lParam: 0 };
  const notes = [];
  dock.hookWindowMessage(0x8000 + 100, (wParam) => notes.push(Number(wParam.readBigUInt64LE ? wParam.readBigUInt64LE(0) : wParam)));
  const newOk = SHAppBarMessage(0x0 /* ABM_NEW */, abd);
  registeredAppBar = abd;
  const full = { left: Math.round(d.bounds.x * sf), top: Math.round(d.bounds.y * sf), right: Math.round((d.bounds.x + d.bounds.width) * sf), bottom: Math.round((d.bounds.y + d.bounds.height) * sf) };
  abd.rc = { ...full, left: full.right - widthPx };
  SHAppBarMessage(0x2 /* ABM_QUERYPOS */, abd);
  const rcAfterQuery = { ...abd.rc };
  abd.rc.left = abd.rc.right - widthPx;
  SHAppBarMessage(0x3 /* ABM_SETPOS */, abd);
  const rcAfterSet = { ...abd.rc };
  const dip = screen.screenToDipRect(dock, { x: abd.rc.left, y: abd.rc.top, width: abd.rc.right - abd.rc.left, height: abd.rc.bottom - abd.rc.top });
  dock.setBounds(dip);
  await sleep(800);
  const during = workArea();
  const tester = mkWin({ width: 600, height: 400, x: 100, y: 100, frame: true, resizable: true, skipTaskbar: false, focusable: true }, 'backdrop.html');
  await new Promise((r) => tester.once('ready-to-show', r));
  tester.show(); tester.maximize(); await sleep(1000);
  const maxBounds = tester.getBounds();
  const dockBounds = dock.getBounds();
  tester.destroy();
  SHAppBarMessage(0x1 /* ABM_REMOVE */, abd);
  registeredAppBar = null;
  await sleep(800);
  const after = workArea();
  log('appbar', {
    registered: Number(newOk) === 1, widthPx, workAreaBeforePx: before, workAreaDuringPx: during, workAreaAfterPx: after,
    shrunkBy: before.right - during.right, restored: JSON.stringify(before) === JSON.stringify(after),
    dockBoundsDip: dockBounds, maximizedWindowDip: maxBounds,
    maximizedStopsBeforeDock: maxBounds.x + maxBounds.width <= dockBounds.x + 1,
    callbackMessages: notes, rcFull: full, rcAfterQuery, rcAfterSet,
  });

  dock.destroy();
  result.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT, 'spike-result.json'), JSON.stringify(result, null, 2));
  app.quit();
}).catch((e) => {
  result.error = String(e && e.stack || e);
  // 出错也要把屏幕边还给系统
  if (registeredAppBar) { try { SHAppBarMessage(0x1, registeredAppBar); result.appbarRemovedAfterError = true; } catch {} }
  fs.writeFileSync(path.join(OUT, 'spike-result.json'), JSON.stringify(result, null, 2));
  app.quit();
});
