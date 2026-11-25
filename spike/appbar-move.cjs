// 技术验证补充：停靠栏注册后，窗口怎么挪进占住的那一条（Electron setBounds 会被拉回工作区）。
'use strict';
const { app, BrowserWindow, screen } = require('electron');
const koffi = require('koffi');
const fs = require('node:fs');
const path = require('node:path');

const user32 = koffi.load('user32.dll');
const shell32 = koffi.load('shell32.dll');
const RECT = koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
const APPBARDATA = koffi.struct('APPBARDATA', { cbSize: 'uint32', hWnd: 'intptr_t', uCallbackMessage: 'uint32', uEdge: 'uint32', rc: RECT, lParam: 'intptr_t' });
const SHAppBarMessage = shell32.func('uintptr_t __stdcall SHAppBarMessage(uint32_t dwMessage, _Inout_ APPBARDATA *pData)');
const SetWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)');
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hWnd, _Out_ RECT *rc)');
const hwndOf = (w) => Number(w.getNativeWindowHandle().readBigUInt64LE(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let abd = null;
app.on('will-quit', () => { if (abd) SHAppBarMessage(0x1, abd); });

app.whenReady().then(async () => {
  const out = {};
  const d = screen.getPrimaryDisplay(); const sf = d.scaleFactor;
  const win = new BrowserWindow({ width: 76, height: 400, x: 200, y: 200, frame: false, resizable: false, skipTaskbar: true, transparent: true, show: false });
  void win.loadFile(path.join(__dirname, 'dock.html'));
  await new Promise((r) => win.once('ready-to-show', r)); win.showInactive();
  const h = hwndOf(win);
  abd = { cbSize: koffi.sizeof(APPBARDATA), hWnd: h, uCallbackMessage: 0x8064, uEdge: 2, rc: { left: 0, top: 0, right: Math.round(d.bounds.width * sf), bottom: Math.round(d.bounds.height * sf) }, lParam: 0 };
  SHAppBarMessage(0x0, abd);
  SHAppBarMessage(0x2, abd); abd.rc.left = abd.rc.right - Math.round(76 * sf); SHAppBarMessage(0x3, abd);
  out.rc = { ...abd.rc };
  out.dip = screen.screenToDipRect(win, { x: abd.rc.left, y: abd.rc.top, width: abd.rc.right - abd.rc.left, height: abd.rc.bottom - abd.rc.top });
  win.setBounds(out.dip); await sleep(300);
  out.afterSetBounds = win.getBounds();
  const r1 = {}; GetWindowRect(h, r1); out.afterSetBoundsPx = r1;
  // SWP_NOZORDER(0x4) | SWP_NOACTIVATE(0x10)
  out.setWindowPosOk = SetWindowPos(h, 0, abd.rc.left, abd.rc.top, abd.rc.right - abd.rc.left, abd.rc.bottom - abd.rc.top, 0x4 | 0x10);
  await sleep(300);
  out.afterSetWindowPos = win.getBounds();
  const r2 = {}; GetWindowRect(h, r2); out.afterSetWindowPosPx = r2;
  SHAppBarMessage(0x1, abd); abd = null;
  fs.writeFileSync(path.resolve(__dirname, '../../evidence/spike/appbar-move.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
  app.quit();
});
