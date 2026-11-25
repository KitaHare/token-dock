// 技术验证补充（R-013）：做法 B 运行中改亚克力底色的透明度，窗口不在前台时是否立即生效。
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

// 透明度 t（0–90%）→ 底色不透明度 1 − t；颜色 rgb(16,20,28)，GradientColor 是 ABGR
const tint = (t) => ((Math.round((1 - t / 100) * 255) << 24) >>> 0) + (28 << 16) + (20 << 8) + 16;

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay(); const sf = d.scaleFactor;
  const area = { x: d.workArea.x + 120, y: d.workArea.y + 120, width: 1000, height: 520 };
  const mk = (opts, file, query) => { const w = new BrowserWindow({ show: false, frame: false, resizable: false, skipTaskbar: true, ...opts }); void w.loadFile(path.join(__dirname, file), { query }); return w; };
  const backdrop = mk({ ...area }, 'backdrop.html');
  await new Promise((r) => backdrop.once('ready-to-show', r)); backdrop.show();
  const levels = [0, 30, 60, 90];
  const wins = levels.map((t, i) => mk({ width: 220, height: 300, x: area.x + 30 + i * 245, y: area.y + 110, transparent: true, alwaysOnTop: true }, 'glass.html', { label: `透明度 ${t}%`, tint: '0' }));
  await Promise.all(wins.map((w) => new Promise((r) => w.once('ready-to-show', r))));
  const set = (w, t) => {
    const p = koffi.alloc(ACCENT_POLICY, 1);
    koffi.encode(p, ACCENT_POLICY, { AccentState: 4, AccentFlags: 2, GradientColor: tint(t), AnimationId: 0 });
    return SetWindowCompositionAttribute(hwndOf(w), { Attrib: 19, pvData: p, cbData: koffi.sizeof(ACCENT_POLICY) });
  };
  // 先全部设成 30%，显示出来，再改成各自的值，看运行中改是否生效
  wins.forEach((w) => { set(w, 30); DwmSetWindowAttribute(hwndOf(w), 33, [2], 4); w.showInactive(); });
  await sleep(600);
  const ok = wins.map((w, i) => set(w, levels[i]));
  backdrop.focus(); await sleep(1200);
  const size = { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) };
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const img = src.thumbnail.crop({ x: Math.round(area.x * sf), y: Math.round(area.y * sf), width: Math.round(area.width * sf), height: Math.round(area.height * sf) });
  fs.writeFileSync(path.join(OUT, 'glass-4-alpha-levels-inactive.png'), img.toPNG());
  console.log(JSON.stringify({ changedAtRuntime: ok }));
  app.quit();
});
