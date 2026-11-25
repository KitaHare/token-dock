// 技术验证补充：几种「磨砂玻璃」做法对比（用户 2026-11-25 01:49：磨砂玻璃 = 透明的颜色 + 把背景模糊）。
// 上排放在彩色背景上，下排放在白色文档上；截图时所有玻璃窗口都不在前台。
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
// GradientColor 是 ABGR
const abgr = (r, g, b, a) => (((Math.round(a * 255) & 0xff) << 24) >>> 0) + (b << 16) + (g << 8) + r;

// 第一次跑（01:50）：纯模糊（state 3）在本机全黑，亚克力 + 白色 10% 是乳白色、不透。第二次换成底色更透的亚克力（集合 a）。
// 第二次结果：亚克力不论底色怎么调都盖一层不透明底；纯模糊关掉系统底色（flags 0）才是真透明 + 模糊。集合 b：纯模糊 + 界面里叠不同深浅的深色。
const SET = process.env.FROSTED_SET || 'a';
const VARIANTS_A = [
  { name: '① 之前：亚克力 + 深色 70%', state: 4, flags: 2, color: abgr(16, 20, 28, 0.7) },
  { name: '② 亚克力，不加底色', state: 4, flags: 2, color: abgr(0, 0, 0, 0) },
  { name: '③ 亚克力 + 白色 4%', state: 4, flags: 2, color: abgr(255, 255, 255, 0.04) },
  { name: '④ 亚克力 + 深色 12%', state: 4, flags: 2, color: abgr(16, 20, 28, 0.12) },
  { name: '⑤ 纯模糊，不画底色', state: 3, flags: 0, color: 0 },
];
const VARIANTS_B = [0, 0.1, 0.2, 0.3, 0.45].map((a, i) => ({ name: `${'⑥⑦⑧⑨⑩'[i]} 纯模糊 + 叠深色 ${Math.round(a * 100)}%`, state: 3, flags: 0, color: 0, overlay: a }));
const VARIANTS = SET === 'b' ? VARIANTS_B : VARIANTS_A;
const FILE = SET === 'b' ? 'glass-6-frosted-overlay.png' : 'glass-5-frosted-variants.png';

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay(); const sf = d.scaleFactor;
  // 区域收窄、靠左：屏幕右下角有用户自己的置顶窗口（桌宠），不能截进来
  const area = { x: d.workArea.x + 40, y: d.workArea.y + 60, width: 1200, height: 800 };
  const mk = (opts, file, query) => { const w = new BrowserWindow({ show: false, frame: false, resizable: false, skipTaskbar: true, ...opts }); void w.loadFile(path.join(__dirname, file), { query }); return w; };
  // 背景窗口也置顶（比玻璃低一级），保证挡在用户自己的窗口前面
  const backdrop = mk({ ...area, alwaysOnTop: true }, 'frosted-backdrop.html');
  await new Promise((r) => backdrop.once('ready-to-show', r)); backdrop.setAlwaysOnTop(true, 'floating'); backdrop.show();
  const wins = [];
  for (const [row, y] of [[0, area.y + 60], [1, area.y + 460]]) {
    VARIANTS.forEach((v, i) => wins.push({ v, w: mk({ width: 200, height: 290, x: area.x + 40 + i * 230, y, transparent: true }, 'frosted-card.html', { name: v.name, overlay: String(v.overlay ?? 0) }) }));
  }
  await Promise.all(wins.map(({ w }) => new Promise((r) => w.once('ready-to-show', r))));
  const ok = wins.map(({ v, w }) => {
    const p = koffi.alloc(ACCENT_POLICY, 1);
    koffi.encode(p, ACCENT_POLICY, { AccentState: v.state, AccentFlags: v.flags, GradientColor: v.color, AnimationId: 0 });
    const r = SetWindowCompositionAttribute(hwndOf(w), { Attrib: 19, pvData: p, cbData: koffi.sizeof(ACCENT_POLICY) });
    DwmSetWindowAttribute(hwndOf(w), 33, [2], 4);
    w.setAlwaysOnTop(true, 'screen-saver');
    w.showInactive();
    return r;
  });
  await sleep(1500);
  const size = { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) };
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const img = src.thumbnail.crop({ x: Math.round(area.x * sf), y: Math.round(area.y * sf), width: Math.round(area.width * sf), height: Math.round(area.height * sf) });
  // 保存前核对：几个没被玻璃挡住的点必须是背景窗口的颜色，否则说明背景没挡在前面，截到了用户自己的窗口，不保存
  const bmp = img.toBitmap(); const W = img.getSize().width;
  const px = (x, y) => { const i = (Math.round(y * sf) * W + Math.round(x * sf)) * 4; return { b: bmp[i], g: bmp[i + 1], r: bmp[i + 2] }; };
  const topLeft = px(8, 8), bottomLeft = px(8, area.height - 8), bottomRight = px(area.width - 8, area.height - 8);
  const isDarkBlue = (c) => c.b > c.r && c.r < 60;
  const isWhite = (c) => c.r > 230 && c.g > 230 && c.b > 230;
  const backdropOnTop = isDarkBlue(topLeft) && isWhite(bottomLeft) && isWhite(bottomRight);
  if (backdropOnTop) fs.writeFileSync(path.join(OUT, FILE), img.toPNG());
  console.log(JSON.stringify({ backdropOnTop, samples: { topLeft, bottomLeft, bottomRight } }));
  console.log(JSON.stringify({ ok }));
  app.quit();
});
