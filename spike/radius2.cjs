// 技术验证补充（R-016）：圆角 20 时，模糊区域也要是圆角。试几种组合，看圆角外面还有没有方形的模糊。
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
const DWM_BLURBEHIND = koffi.struct('DWM_BLURBEHIND', { dwFlags: 'uint32', fEnable: 'int', hRgnBlur: 'intptr_t', fTransitionOnMaximized: 'int' });
const SetWindowCompositionAttribute = user32.func('bool __stdcall SetWindowCompositionAttribute(intptr_t hwnd, WCADATA *data)');
const DwmEnableBlurBehindWindow = dwmapi.func('int32_t __stdcall DwmEnableBlurBehindWindow(intptr_t hwnd, DWM_BLURBEHIND *bb)');
const CreateRoundRectRgn = gdi32.func('intptr_t __stdcall CreateRoundRectRgn(int x1, int y1, int x2, int y2, int w, int h)');
const SetWindowRgn = user32.func('int __stdcall SetWindowRgn(intptr_t hwnd, intptr_t hrgn, bool redraw)');
const hwndOf = (w) => Number(w.getNativeWindowHandle().readBigUInt64LE(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.resolve(__dirname, '../../evidence/spike');

const R = 20, W = 220, H = 290;
const VARIANTS = [
  { name: 'A 模糊 + 窗口区域', accent: true, winRgn: true, bbRgn: false },
  { name: 'B 模糊 + 模糊区域', accent: true, winRgn: false, bbRgn: true },
  { name: 'C 模糊 + 两个区域', accent: true, winRgn: true, bbRgn: true },
  { name: 'D 只用模糊区域', accent: false, winRgn: true, bbRgn: true },
];

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay(); const sf = d.scaleFactor;
  const area = { x: d.workArea.x + 40, y: d.workArea.y + 60, width: 1200, height: 800 };
  const mk = (opts, file, query) => { const w = new BrowserWindow({ show: false, frame: false, resizable: false, skipTaskbar: true, ...opts }); void w.loadFile(path.join(__dirname, file), { query }); return w; };
  const backdrop = mk({ ...area, alwaysOnTop: true }, 'frosted-backdrop.html');
  await new Promise((r) => backdrop.once('ready-to-show', r)); backdrop.setAlwaysOnTop(true, 'floating'); backdrop.show();
  const wins = [];
  for (const y of [area.y + 60, area.y + 460]) {
    VARIANTS.forEach((v, i) => wins.push({ v, w: mk({ width: W, height: H, x: area.x + 60 + i * 280, y, transparent: true }, 'frosted-card.html', { name: v.name, overlay: '0.2', radius: String(R) }) }));
  }
  await Promise.all(wins.map(({ w }) => new Promise((r) => w.once('ready-to-show', r))));
  const res = [];
  const rgn = () => CreateRoundRectRgn(0, 0, Math.round(W * sf) + 1, Math.round(H * sf) + 1, Math.round(R * 2 * sf), Math.round(R * 2 * sf));
  for (const { v, w } of wins) {
    const h = hwndOf(w); const r = { name: v.name };
    if (v.accent) {
      const p = koffi.alloc(ACCENT_POLICY, 1);
      koffi.encode(p, ACCENT_POLICY, { AccentState: 3, AccentFlags: 0, GradientColor: 0, AnimationId: 0 });
      r.accent = SetWindowCompositionAttribute(h, { Attrib: 19, pvData: p, cbData: koffi.sizeof(ACCENT_POLICY) });
    }
    if (v.bbRgn) r.bb = DwmEnableBlurBehindWindow(h, { dwFlags: 0x1 | 0x2, fEnable: 1, hRgnBlur: rgn(), fTransitionOnMaximized: 0 });
    if (v.winRgn) r.winRgn = SetWindowRgn(h, rgn(), true);
    w.setAlwaysOnTop(true, 'screen-saver');
    w.showInactive();
    res.push(r);
  }
  await sleep(1500);
  const size = { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) };
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const img = src.thumbnail.crop({ x: Math.round(area.x * sf), y: Math.round(area.y * sf), width: Math.round(area.width * sf), height: Math.round(area.height * sf) });
  const bmp = img.toBitmap(); const IW = img.getSize().width;
  const px = (x, y) => { const i = (Math.round(y * sf) * IW + Math.round(x * sf)) * 4; return { b: bmp[i], g: bmp[i + 1], r: bmp[i + 2] }; };
  const tl = px(8, 8), bl = px(8, area.height - 8), br = px(area.width - 8, area.height - 8);
  const ok = tl.b > tl.r && tl.r < 60 && [bl, br].every((c) => c.r > 230 && c.g > 230 && c.b > 230);
  // 每种做法量一下：圆角外面紧贴的那个点（白色背景那排、右上角往里 3 像素）是不是还是背景的白色
  const corner = VARIANTS.map((v, i) => ({ name: v.name, cornerPixel: px(60 + i * 280 + W - 3, 400 + 3) }));
  if (ok) {
    fs.writeFileSync(path.join(OUT, 'glass-8-radius-clip.png'), img.toPNG());
    const strips = VARIANTS.map((v, i) => img.crop({ x: Math.round((60 + i * 280 + W - 50) * sf), y: Math.round(400 * sf), width: Math.round(60 * sf), height: Math.round(60 * sf) }));
    strips.forEach((s, i) => fs.writeFileSync(path.join(OUT, `glass-8-zoom-${'ABCD'[i]}.png`), s.resize({ width: 240, quality: 'good' }).toPNG()));
  }
  console.log(JSON.stringify({ backdropOnTop: ok, res, corner }));
  app.quit();
});
