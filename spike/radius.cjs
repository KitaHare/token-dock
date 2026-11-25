// 技术验证补充（R-016 圆角大一些）：Windows 11 自带圆角固定 8，加不大；
// 试「窗口区域裁成圆角矩形」做 16 / 20 / 24 的圆角，磨砂玻璃（纯模糊 + 叠深色 20%）不在前台时的样子。
'use strict';
const { app, BrowserWindow, screen, desktopCapturer } = require('electron');
const koffi = require('koffi');
const fs = require('node:fs');
const path = require('node:path');

const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const dwmapi = koffi.load('dwmapi.dll');
const ACCENT_POLICY = koffi.struct('ACCENT_POLICY', { AccentState: 'int', AccentFlags: 'int', GradientColor: 'uint32', AnimationId: 'int' });
const WCADATA = koffi.struct('WCADATA', { Attrib: 'int', pvData: 'void *', cbData: 'size_t' });
const SetWindowCompositionAttribute = user32.func('bool __stdcall SetWindowCompositionAttribute(intptr_t hwnd, WCADATA *data)');
const DwmSetWindowAttribute = dwmapi.func('int32_t __stdcall DwmSetWindowAttribute(intptr_t hwnd, uint32_t attr, _In_ int32_t *value, uint32_t size)');
const CreateRoundRectRgn = gdi32.func('intptr_t __stdcall CreateRoundRectRgn(int x1, int y1, int x2, int y2, int w, int h)');
const SetWindowRgn = user32.func('int __stdcall SetWindowRgn(intptr_t hwnd, intptr_t hrgn, bool redraw)');
const hwndOf = (w) => Number(w.getNativeWindowHandle().readBigUInt64LE(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.resolve(__dirname, '../../evidence/spike');

const VARIANTS = [
  { name: 'Windows 自带圆角（8）', radius: 0 },
  { name: '圆角 16', radius: 16 },
  { name: '圆角 20', radius: 20 },
  { name: '圆角 24', radius: 24 },
];

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay(); const sf = d.scaleFactor;
  const area = { x: d.workArea.x + 40, y: d.workArea.y + 60, width: 1200, height: 800 };
  const mk = (opts, file, query) => { const w = new BrowserWindow({ show: false, frame: false, resizable: false, skipTaskbar: true, ...opts }); void w.loadFile(path.join(__dirname, file), { query }); return w; };
  const backdrop = mk({ ...area, alwaysOnTop: true }, 'frosted-backdrop.html');
  await new Promise((r) => backdrop.once('ready-to-show', r)); backdrop.setAlwaysOnTop(true, 'floating'); backdrop.show();
  const W = 220, H = 290;
  const wins = [];
  for (const y of [area.y + 60, area.y + 460]) {
    VARIANTS.forEach((v, i) => wins.push({ v, w: mk({ width: W, height: H, x: area.x + 60 + i * 280, y, transparent: true }, 'frosted-card.html', { name: v.name, overlay: '0.2', radius: v.radius ? String(v.radius) : '' }) }));
  }
  await Promise.all(wins.map(({ w }) => new Promise((r) => w.once('ready-to-show', r))));
  for (const { v, w } of wins) {
    const h = hwndOf(w);
    const p = koffi.alloc(ACCENT_POLICY, 1);
    koffi.encode(p, ACCENT_POLICY, { AccentState: 3, AccentFlags: 0, GradientColor: 0, AnimationId: 0 });
    SetWindowCompositionAttribute(h, { Attrib: 19, pvData: p, cbData: koffi.sizeof(ACCENT_POLICY) });
    if (v.radius) {
      const pw = Math.round(W * sf), ph = Math.round(H * sf), r2 = Math.round(v.radius * 2 * sf);
      SetWindowRgn(h, CreateRoundRectRgn(0, 0, pw + 1, ph + 1, r2, r2), true);
    } else {
      DwmSetWindowAttribute(h, 33, [2], 4);
    }
    w.setAlwaysOnTop(true, 'screen-saver');
    w.showInactive();
  }
  await sleep(1500);
  const size = { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) };
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const img = src.thumbnail.crop({ x: Math.round(area.x * sf), y: Math.round(area.y * sf), width: Math.round(area.width * sf), height: Math.round(area.height * sf) });
  const bmp = img.toBitmap(); const IW = img.getSize().width;
  const px = (x, y) => { const i = (Math.round(y * sf) * IW + Math.round(x * sf)) * 4; return { b: bmp[i], g: bmp[i + 1], r: bmp[i + 2] }; };
  const tl = px(8, 8), bl = px(8, area.height - 8), br = px(area.width - 8, area.height - 8);
  const ok = tl.b > tl.r && tl.r < 60 && [bl, br].every((c) => c.r > 230 && c.g > 230 && c.b > 230);
  if (ok) {
    fs.writeFileSync(path.join(OUT, 'glass-7-radius.png'), img.toPNG());
    // 放大看边缘：圆角 24 那张在白色背景上的右上角
    const zx = Math.round((60 + 3 * 280 + W - 40) * sf), zy = Math.round(460 * sf);
    fs.writeFileSync(path.join(OUT, 'glass-7-radius-edge-zoom.png'), img.crop({ x: zx, y: zy, width: Math.round(60 * sf), height: Math.round(60 * sf) }).resize({ width: 480, quality: 'good' }).toPNG());
  }
  console.log(JSON.stringify({ backdropOnTop: ok }));
  app.quit();
});
