// 技术验证补充（R-016）：大圆角 + 自己画模糊。窗口不进屏幕拍摄（WDA_EXCLUDEFROMCAPTURE），
// 拍下整块屏幕的视频，界面里挪到窗口后面那一块、糊开、按 24 圆角裁。量：能不能跑、CPU、内存、有没有黄色录屏框。
'use strict';
const { app, BrowserWindow, screen, desktopCapturer } = require('electron');
const koffi = require('koffi');
const fs = require('node:fs');
const path = require('node:path');
const user32 = koffi.load('user32.dll');
const SetWindowDisplayAffinity = user32.func('bool __stdcall SetWindowDisplayAffinity(intptr_t hwnd, uint32_t affinity)');
const hwndOf = (w) => Number(w.getNativeWindowHandle().readBigUInt64LE(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.resolve(__dirname, '../../evidence/spike');

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay(); const sf = d.scaleFactor;
  const area = { x: d.workArea.x + 40, y: d.workArea.y + 60, width: 1200, height: 800 };
  const backdrop = new BrowserWindow({ ...area, show: false, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true });
  void backdrop.loadFile(path.join(__dirname, 'frosted-backdrop.html'));
  await new Promise((r) => backdrop.once('ready-to-show', r)); backdrop.setAlwaysOnTop(true, 'floating'); backdrop.show();
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
  const before = app.getAppMetrics();
  const W = 220, H = 290;
  const COUNT = Number(process.env.SELFBLUR_COUNT || 2);
  const spots = [{ x: area.x + 340, y: area.y + 60 }, { x: area.x + 340, y: area.y + 460 }].slice(0, COUNT);
  const wins = spots.map((p, i) => {
    const w = new BrowserWindow({ width: W, height: H, x: p.x, y: p.y, show: false, frame: false, resizable: false, skipTaskbar: true, transparent: true, webPreferences: { backgroundThrottling: false } });
    void w.loadFile(path.join(__dirname, 'selfblur.html'), { query: { name: `自绘模糊 + 圆角 24（${i ? '白色文档上' : '彩色背景上'}）`, radius: '24', sw: String(d.size.width), sh: String(d.size.height), wx: String(p.x), wy: String(p.y), src: src.id } });
    return w;
  });
  await Promise.all(wins.map((w) => new Promise((r) => w.once('ready-to-show', r))));
  const affinity = wins.map((w) => SetWindowDisplayAffinity(hwndOf(w), 0x11 /* WDA_EXCLUDEFROMCAPTURE */));
  wins.forEach((w) => { w.setAlwaysOnTop(true, 'screen-saver'); w.showInactive(); });
  await sleep(2500);
  const titles = wins.map((w) => w.getTitle());
  // 量 6 秒的 CPU
  app.getAppMetrics();
  await sleep(6000);
  const m = app.getAppMetrics();
  const cpu = m.map((p) => ({ type: p.type, cpuPercent: +p.cpu.percentCPUUsage.toFixed(1), privateMB: +((p.memory.privateBytes ?? 0) / 1024).toFixed(1) }));
  // 屏幕上实际的样子：截图那一瞬间临时让窗口进拍摄（截窗口内容拍不到视频画面），截完再排除
  let saved = false;
  if (COUNT === 2) {
    wins.forEach((w) => SetWindowDisplayAffinity(hwndOf(w), 0));
    const [s2] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) } });
    wins.forEach((w) => SetWindowDisplayAffinity(hwndOf(w), 0x11));
    const img = s2.thumbnail.crop({ x: Math.round(area.x * sf), y: Math.round(area.y * sf), width: Math.round(area.width * sf), height: Math.round(area.height * sf) });
    const b2 = img.toBitmap(); const IW = img.getSize().width;
    const px = (x, y) => { const i = (Math.round(y * sf) * IW + Math.round(x * sf)) * 4; return { b: b2[i], g: b2[i + 1], r: b2[i + 2] }; };
    const tl = px(8, 8), bl = px(8, area.height - 8), br = px(area.width - 8, area.height - 8);
    if (tl.b > tl.r && tl.r < 60 && [bl, br].every((c) => c.r > 230 && c.g > 230 && c.b > 230)) {
      fs.writeFileSync(path.join(OUT, 'glass-9-selfblur.png'), img.crop({ x: Math.round(300 * sf), y: 0, width: Math.round(300 * sf), height: Math.round(800 * sf) }).toPNG());
      saved = true;
    }
  }
  // 看屏幕边上有没有黄色录屏框：只量最左上角 3×3 像素的颜色，不保存截图
  const [shot] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) } });
  const bmp = shot.thumbnail.toBitmap();
  const corner = [0, 1, 2].map((k) => ({ b: bmp[k * 4], g: bmp[k * 4 + 1], r: bmp[k * 4 + 2] }));
  const result = { count: COUNT, saved, affinity, titles, cpu, totalCpu: +cpu.reduce((s, c) => s + c.cpuPercent, 0).toFixed(1), totalPrivateMB: +cpu.reduce((s, c) => s + c.privateMB, 0).toFixed(1), screenCornerPixels: corner };
  fs.writeFileSync(path.join(OUT, `selfblur-result-${COUNT}.json`), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  app.quit();
});
