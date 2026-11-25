// 技术验证补充：做法 B（SetWindowCompositionAttribute 亚克力）加 Windows 11 圆角，窗口不在前台时的样子。
'use strict';
const { app, BrowserWindow, screen, desktopCapturer } = require('electron');
const koffi = require('koffi');
const fs = require('node:fs');
const path = require('node:path');

const user32 = koffi.load('user32.dll');
const dwmapi = koffi.load('dwmapi.dll');
const ACCENT_POLICY = koffi.struct('ACCENT_POLICY', { AccentState: 'int', AccentFlags: 'int', GradientColor: 'uint32', AnimationId: 'int' });
const WCADATA = koffi.struct('WCADATA', { Attrib: 'int', pvData: 'void *', cbData: 'size_t' });
const SetWindowCompositionAttribute = user32.func('bool __stdcall SetWindowCompositionAttribute(intptr_t hwnd, WCADATA *data)');
const DwmSetWindowAttribute = dwmapi.func('int32_t __stdcall DwmSetWindowAttribute(intptr_t hwnd, uint32_t attr, _In_ int32_t *value, uint32_t size)');
const hwndOf = (w) => Number(w.getNativeWindowHandle().readBigUInt64LE(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.resolve(__dirname, '../../evidence/spike');

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay(); const sf = d.scaleFactor;
  const area = { x: d.workArea.x + 120, y: d.workArea.y + 120, width: 760, height: 520 };
  const mk = (opts, file, query) => { const w = new BrowserWindow({ show: false, frame: false, resizable: false, skipTaskbar: true, ...opts }); void w.loadFile(path.join(__dirname, file), { query }); return w; };
  const backdrop = mk({ ...area }, 'backdrop.html');
  await new Promise((r) => backdrop.once('ready-to-show', r)); backdrop.show();
  const mkGlass = (x, label, round) => mk({ width: 240, height: 300, x, y: area.y + 110, transparent: true, alwaysOnTop: true }, 'glass.html', { label, tint: '0', round: round ? '1' : '0' });
  const square = mkGlass(area.x + 80, 'B 直角', false);
  const round = mkGlass(area.x + 420, 'B + 圆角', true);
  await Promise.all([square, round].map((w) => new Promise((r) => w.once('ready-to-show', r))));
  const out = {};
  for (const [name, w] of [['square', square], ['round', round]]) {
    const p = koffi.alloc(ACCENT_POLICY, 1);
    koffi.encode(p, ACCENT_POLICY, { AccentState: 4, AccentFlags: 2, GradientColor: 0x99141008, AnimationId: 0 });
    out[name + 'Accent'] = SetWindowCompositionAttribute(hwndOf(w), { Attrib: 19, pvData: p, cbData: koffi.sizeof(ACCENT_POLICY) });
  }
  // DWMWA_WINDOW_CORNER_PREFERENCE = 33，DWMWCP_ROUND = 2
  out.roundHr = DwmSetWindowAttribute(hwndOf(round), 33, [2], 4);
  [square, round].forEach((w) => w.showInactive());
  backdrop.focus(); await sleep(1500);
  const size = { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) };
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const img = src.thumbnail.crop({ x: Math.round(area.x * sf), y: Math.round(area.y * sf), width: Math.round(area.width * sf), height: Math.round(area.height * sf) });
  fs.writeFileSync(path.join(OUT, 'glass-3-B-round-inactive.png'), img.toPNG());
  console.log(JSON.stringify(out));
  app.quit();
});
