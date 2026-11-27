// 实机核对脚本（第 02 轮 PLAN.md 2.5）：在真机上跑 TokenDock，量磨砂、圆角、透明度、溢出、自动隐藏、退路、停靠栏，并截图。
// 用法（先 npm run build）：npx electron scripts/verify-glass.mjs
// 防误截：背景窗口置顶、截图只截背景窗口那一块、保存前核对背景像素（对不上说明有别的窗口挡在前面，不保存）。
// 用单独的数据目录（不碰用户自己的设置）；结果写进 projects/token-dock/evidence/build-1/。
import { app, BrowserWindow, desktopCapturer, screen } from 'electron';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import koffi from 'koffi';
import { cleanAfterExit, cleanStaleRunDirs, makeRunDir, scrubHome } from './lib/script-privacy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');
const OUT = resolve(appDir, process.env.VERIFY_OUT || '../evidence/build-1');
mkdirSync(OUT, { recursive: true });
// 隐私审计第 10 条、审查第 1 轮第 4 条：临时数据目录里有真实用量的副本。只清建它的进程已经退出的旧目录；
// 这次的目录等本进程退出、数据核心关库以后再删
const tmp = makeRunDir('tokendock-verify-');
cleanStaleRunDirs('tokendock-verify-', tmp);
cleanAfterExit(tmp);
/** 隐私审计第 13 条、审查第 1 轮第 9 条：写进证据的出错文字把本机用户目录换成 ~ */
const scrubPath = scrubHome;
/** 隐私审计第 9 条：用真实数据截图之前，把卡片里的运行中会话（会有真实标题）去掉，额度、套餐等数字照留 */
const withoutSessions = (snap) => snap && { ...snap, providers: snap.providers.map((p) => ({ ...p, sessions: [] })) };
// 背景窗口有一部分被小条盖着时，Chromium 会误判它被挡住、停止往屏幕上画（实测只剩白底），核对时关掉这个判断
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.setPath('userData', join(tmp, 'userData'));
process.env.TOKENDOCK_DATA_DIR = join(tmp, 'data');
process.env.TOKENDOCK_TEST_HOOK = '1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? '通过' : '不通过'}  ${name}  ${JSON.stringify(detail)}`);
}

// ---------- 背景窗口 ----------
const PARA = '本周完成了额度小条的需求确认和方案拍板。两份方案的分歧主要在玻璃效果的做法和数据核心放在哪个进程，最后决定先做半天技术验证再定。数据部分分成几包派给后端，界面和窗口管理自己写，要边改边看。下周计划：设计稿定稿以后开始实现，验收时各家数字要和官方界面对得上。';
const BACKDROPS = {
  doc: `<body style="margin:0;background:#f4f5f7;color:#1f2329;font:13px/1.9 'Microsoft YaHei UI',sans-serif;padding:24px 28px;overflow:hidden">${Array.from({ length: 40 }, () => `<p style="margin:0 0 6px">${PARA}</p>`).join('')}</body>`,
  wall: `<body style="margin:0;overflow:hidden"><div style="position:fixed;inset:0;background-image:radial-gradient(600px 400px at 70% 30%, #ff8a3d 0%, rgba(255,138,61,0) 60%), radial-gradient(500px 500px at 20% 75%, #1fbf8f 0%, rgba(31,191,143,0) 65%), linear-gradient(160deg, #173a8c 0%, #5b2a9e 55%, #0e2546 100%)"></div></body>`,
};
let backdrop = null;
let backdropBounds = null;
/** 背景窗口比截图区四边各大 40（贴屏幕边的那边除外），磨砂取样不会取到背景外面的东西。 */
async function showBackdrop(kind, region) {
  const file = join(tmp, `backdrop-${kind}.html`);
  writeFileSync(file, `<!doctype html><meta charset="utf-8">${BACKDROPS[kind]}`, 'utf8');
  const b = screen.getPrimaryDisplay().bounds;
  const x0 = Math.max(b.x, region.x - 40), y0 = Math.max(b.y, region.y - 40);
  const x1 = Math.min(b.x + b.width, region.x + region.width + 40), y1 = Math.min(b.y + b.height, region.y + region.height + 40);
  backdropBounds = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  if (!backdrop) {
    backdrop = new BrowserWindow({ ...backdropBounds, show: false, frame: false, resizable: true, skipTaskbar: true, focusable: false, alwaysOnTop: true, backgroundColor: '#ffffff' });
  }
  backdrop.setBounds(backdropBounds);
  await backdrop.loadFile(file);
  backdrop.showInactive();
  await sleep(500);
}

// ---------- 截图和像素 ----------
async function captureScreen(region) {
  const d = screen.getPrimaryDisplay();
  const sf = d.scaleFactor;
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) } });
  return src.thumbnail.crop({ x: Math.round(region.x * sf), y: Math.round(region.y * sf), width: Math.round(region.width * sf), height: Math.round(region.height * sf) });
}
function pixels(img) {
  const { width, height } = img.getSize();
  const bmp = img.toBitmap();
  return {
    width, height,
    at(x, y) {
      const i = (Math.round(y) * width + Math.round(x)) * 4;
      return { r: bmp[i + 2], g: bmp[i + 1], b: bmp[i] };
    },
  };
}
const diff = (a, b) => Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b));
const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
function stats(p, rect) {
  const vals = [];
  const sum = { r: 0, g: 0, b: 0 };
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) {
      const c = p.at(x, y);
      vals.push(lum(c));
      sum.r += c.r; sum.g += c.g; sum.b += c.b;
    }
  }
  const n = vals.length;
  const mean = vals.reduce((a, v) => a + v, 0) / n;
  const sd = Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / n);
  return { mean, sd, rgb: { r: sum.r / n, g: sum.g / n, b: sum.b / n } };
}

// ---------- 压在背景窗口上面的别人的窗口（修 bug 分支审查第 1 轮第 2 条） ----------
const user32 = koffi.load('user32.dll');
const dwmapi = koffi.load('dwmapi.dll');
const V_RECT = koffi.struct('V_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
const GetTopWindow = user32.func('intptr_t __stdcall GetTopWindow(intptr_t h)');
const GetWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t h, uint32_t cmd)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t h)');
const GetWindowRectV = user32.func('bool __stdcall GetWindowRect(intptr_t h, _Out_ V_RECT *r)');
const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t h, int idx)');
// 压在背景上的别人窗口是谁：只记窗口类名和程序文件名，不记标题（标题可能带用户的文档名）
const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr_t h, _Out_ uint16_t *buf, int max)');
const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t h, _Out_ uint32_t *pid)');
const kernel32 = koffi.load('kernel32.dll');
const OpenProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');
const QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr_t h, uint32_t flags, _Out_ uint16_t *buf, _Inout_ uint32_t *size)');
const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr_t h)');
function whoIs(h) {
  const cls = new Uint16Array(128);
  const n = GetClassNameW(h, cls, 128);
  const pid = [0];
  GetWindowThreadProcessId(h, pid);
  let exe = '?';
  const ph = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid[0]);
  if (ph) {
    const buf = new Uint16Array(520);
    const size = [520];
    if (QueryFullProcessImageNameW(ph, 0, buf, size)) exe = String.fromCharCode(...buf.slice(0, size[0])).split(/[\\/]/).pop();
    CloseHandle(ph);
  }
  return { 类名: String.fromCharCode(...cls.slice(0, n)), 程序: exe };
}
const DwmGetWindowAttribute = dwmapi.func('int32_t __stdcall DwmGetWindowAttribute(intptr_t h, uint32_t attr, _Out_ int32_t *v, uint32_t size)');
const hwndOf = (w) => Number(w.getNativeWindowHandle().readBigUInt64LE(0));

/**
 * 按前后层次从最上面往下数，到背景窗口为止：可见、没被系统隐藏（cloaked）、和截图区重叠的别人的窗口有几个。
 * 「点不中又全透明」的覆盖层（WS_EX_LAYERED + WS_EX_TRANSPARENT，比如显卡的叠加层）不算。不记录窗口标题。
 */
function windowsAboveBackdrop(region) {
  const sf = screen.getPrimaryDisplay().scaleFactor;
  const r = { left: region.x * sf, top: region.y * sf, right: (region.x + region.width) * sf, bottom: (region.y + region.height) * sf };
  const ours = new Set([dockWin(), cardWin(), edgeWin(), viewWin('settings'), viewWin('dashboard')].filter(Boolean).map(hwndOf));
  const target = hwndOf(backdrop);
  const who = [];
  for (let h = Number(GetTopWindow(0)); h && h !== target; h = Number(GetWindow(h, 2 /* GW_HWNDNEXT */))) {
    if (ours.has(h) || !IsWindowVisible(h)) continue;
    const cloaked = [0];
    if (DwmGetWindowAttribute(h, 14 /* DWMWA_CLOAKED */, cloaked, 4) === 0 && cloaked[0] !== 0) continue;
    const ex = Number(GetWindowLongPtrW(h, -20 /* GWL_EXSTYLE */));
    if ((ex & 0x80000) && (ex & 0x20)) continue;
    const w = {};
    if (!GetWindowRectV(h, w) || w.right <= w.left || w.bottom <= w.top) continue;
    if (w.left < r.right && w.right > r.left && w.top < r.bottom && w.bottom > r.top) who.push(whoIs(h));
  }
  return who;
}

/** 截屏 + 背景自己的渲染（参照）。返回两张图和换算函数（屏幕逻辑像素 → 图里的实际像素）。 */
async function shoot(region) {
  // 背景提到最前（压住用户自己的置顶小窗），再把小条、悬停卡提到背景前面
  backdrop.moveTop();
  for (const w of [dockWin(), edgeWin(), cardWin(), viewWin('dashboard')]) if (w?.isVisible()) w.moveTop();
  await sleep(400);
  const aboveWho = windowsAboveBackdrop(region);
  const above = aboveWho.length;
  const shot = await captureScreen(region);
  const ref = await backdrop.webContents.capturePage({ x: region.x - backdropBounds.x, y: region.y - backdropBounds.y, width: region.width, height: region.height });
  const sf = screen.getPrimaryDisplay().scaleFactor;
  return { shot, above, aboveWho, p: pixels(shot), ref: pixels(ref.resize({ width: shot.getSize().width, height: shot.getSize().height })), toPx: (x, y) => ({ x: (x - region.x) * sf, y: (y - region.y) * sf }), sf };
}

/**
 * 保存前核对：小条和卡以外的整片背景都要和背景自己的渲染一样（审查第 2 轮第 7 条：只看四个角时，
 * 中间被别的置顶窗口挡住也会放过）。按 24 像素的小块比平均颜色（逐点比会被文字的亚像素颜色干扰），
 * 小块首尾相接铺满、不留缝（修 bug 分支审查第 1 轮第 2 条：隔一块取一块时，细长的遮挡能躲在缝里）。小条和卡四周留 80 像素不比：Windows 给圆角窗口画了一圈柔和的阴影。
 * 两个指标一起看：平均颜色差 ≥ 70，或者块内明暗起伏（标准差）差 ≥ 12。饱和的渐变在截屏和背景自己的渲染两条路上
 * 本来就有五十几个色阶的系统色差，但起伏不变；被别的窗口挡住时会带进边缘和纹理，起伏会变。有一块对不上就不存。
 */
function backdropOnTop(s, avoid) {
  const { width, height } = s.p;
  const B = 24;
  const M = 80;
  const near = (x, y) => avoid.some((r) => x + B >= r.x - M && x <= r.x + r.w + M && y + B >= r.y - M && y <= r.y + r.h + M);
  let blocks = 0;
  const bad = [];
  for (let y = 4; y + B <= height - 4; y += B) {
    for (let x = 4; x + B <= width - 4; x += B) {
      if (near(x, y)) continue;
      blocks++;
      const a = stats(s.p, { x, y, w: B, h: B });
      const b = stats(s.ref, { x, y, w: B, h: B });
      const d = diff(a.rgb, b.rgb);
      const sd = Math.abs(a.sd - b.sd);
      if (d >= 70 || sd >= 12) bad.push({ at: [x, y], 色差: Math.round(d), 起伏差: Math.round(sd) });
    }
  }
  const above = s.above ?? 0;
  return { ok: blocks >= 8 && bad.length === 0 && above === 0, d: { 压在上面的别人窗口: above, ...(above ? { 是谁: s.aboveWho } : {}), 比了几块: blocks, 对不上: bad.slice(0, 5) } };
}
function save(s, name, avoid) {
  const { ok, d } = backdropOnTop(s, avoid);
  if (ok) writeFileSync(join(OUT, name), s.shot.toPNG());
  check(`截图 ${name} 背景在最前面（没截到别的窗口）`, ok, { 保存: ok, ...d });
}

// ---------- TokenDock 的窗口 ----------
const viewWin = (v) => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().includes(`view=${v}`));
const dockWin = () => viewWin('dock');
const cardWin = () => viewWin('card');
const edgeWin = () => viewWin('edge');
async function waitFor(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  return null;
}
const js = (w, code) => w.webContents.executeJavaScript(code);
async function anchor(id) {
  return js(dockWin(), `(() => { const r = document.querySelector('[data-p="${id}"]').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
}
/** 窗口在屏幕上的位置（逻辑像素），换成截图里的实际像素矩形。 */
function pxRect(s, b) {
  const tl = s.toPx(b.x, b.y);
  return { x: Math.round(tl.x), y: Math.round(tl.y), w: Math.round(b.width * s.sf), h: Math.round(b.height * s.sf) };
}

// ---------- 固定数据：极端值 ----------
function fixedSnapshot(now) {
  const iso = (ms) => new Date(ms).toISOString();
  const w = (pct, h) => ({ remainingPercent: pct, resetsAt: iso(now + h * 3600e3), isReset: false, isLow: pct < 10, seenAt: iso(now - 40 * 60e3) });
  const notice = { title: 'Codex 最近没在用', text: '显示的是上次读到的数字，下次用 Codex 时自动更新。', badge: '最近没更新，悬停看详情' };
  const base = { today: { tokens: 132_800_000, costUsd: null }, month: { tokens: 3_080_000_000, costUsd: null }, activeSessions: 0, sessions: [], updatedAt: iso(now - 40 * 60e3) };
  return {
    generatedAt: iso(now), todayTokens: 185_700_000, todayCostUsd: null, runningSessions: 3, tokensPerSecond: 98, backfill: null,
    providers: [
      { ...base, id: 'claude', displayName: 'Claude', plan: null, fiveHour: w(100, 2), week: w(100, 50), status: 'stale', issue: 'idle', notice: { ...notice, title: 'Claude Code 最近没在用' } },
      { ...base, id: 'codex', displayName: 'GPT', plan: 'Plus', fiveHour: w(100, 1), week: w(100, 90), status: 'stale', issue: 'idle', notice },
      { ...base, id: 'gemini', displayName: 'Gemini', plan: null, fiveHour: w(6, 3), week: w(9, 40), status: 'live', issue: null, notice: null, today: { tokens: null, costUsd: null }, month: { tokens: null, costUsd: null } },
      { ...base, id: 'deepseek', displayName: 'DeepSeek', plan: null, balance: { amount: 12345.67, currency: 'CNY', isLow: false, granted: 0, toppedUp: 12345.67 }, status: 'error', issue: 'network', notice: { title: '这次没查到 DeepSeek 余额', text: '显示的是上次查到的余额。', badge: '这次没查到，悬停看详情' }, today: { tokens: null, costUsd: null }, month: { tokens: null, costUsd: null } },
    ],
  };
}

// ---------- 固定数据：第二期（费用、reset、运行中会话） ----------
function phase2Snapshot(now) {
  const s = fixedSnapshot(now);
  const iso = (ms) => new Date(ms).toISOString();
  s.todayCostUsd = 1234.56;
  s.geminiIncluded = true;
  const sess = (t, sub, models, ctx) => ({ sessionId: `s-${t ?? 'x'}`, title: t, startedAt: iso(now - 3600e3), modelsCount: models, primaryModel: 'gpt-6.2-sol', subagents: sub, lastActiveAt: iso(now - 20e3), isRunning: true, totalTokens: 31_500_000, contextPercent: ctx });
  for (const p of s.providers) {
    p.resets = null;
    if (p.id === 'codex' || p.id === 'claude') {
      p.status = 'live'; p.issue = null; p.notice = null;
      p.today = { tokens: 140_400_000, costUsd: 67.38 }; p.month = { tokens: 3_080_000_000, costUsd: 401.95 };
    }
    if (p.id === 'codex') {
      p.resets = { count: 2, expiresAt: [iso(now + (5 * 24 + 18) * 3600e3 + 120e3), iso(now + (16 * 24 + 17) * 3600e3 + 120e3)], seenAt: iso(now) };
      p.sessions = [sess('修复小条自动隐藏的边角问题', 2, 2, 71), sess(null, 0, 1, 9)];
      p.activeSessions = 7;
    }
    // 第 06 轮（R-022）：Gemini 卡片也列运行中的对话；还没回复的写「等待首条回复」
    if (p.id === 'gemini') {
      p.today = { tokens: 2_400_000, costUsd: 0.81 }; p.month = { tokens: 61_000_000, costUsd: 18.2 };
      p.sessions = [
        { ...sess('token-dock：06-gemini-sessions 方案', 1, 1, 12), primaryModel: 'gemini-4-neon' },
        { ...sess(null, 0, 0, null), sessionId: 's-waiting', primaryModel: 'unknown', totalTokens: 0, lastActiveAt: iso(now - 4e3) },
      ];
      p.activeSessions = 2;
    }
  }
  s.geminiSessionsIncluded = true;
  s.runningSessions = 9;
  return s;
}

// ---------- 主流程 ----------
app.whenReady().then(() => run().catch((err) => {
  check('脚本跑完', false, `${err?.name ?? 'Error'}：${scrubPath(err?.message ?? err).split(String.fromCharCode(10))[0]}`);
  finish();
}));

async function run() {
  const d = screen.getPrimaryDisplay();
  const wa = d.workArea;
  // 右侧一条（避开屏幕右下角：用户可能有自己的置顶小窗）
  const rightRegion = { x: wa.x + wa.width - 460, y: wa.y + 80, width: 460, height: wa.height - 220 };
  await showBackdrop('doc', rightRegion);
  {
    // 背景窗口真的画到屏幕上了：截图和背景自己的渲染逐点对得上（这时还没有小条）
    const s = await shoot(rightRegion);
    // 按块比平均亮度（逐点比会被文字的亚像素颜色干扰）
    const blocks = [];
    for (let i = 1; i < 4; i++) for (let j = 1; j < 4; j++) {
      const r = { x: Math.round((s.p.width * i) / 4) - 20, y: Math.round((s.p.height * j) / 4) - 20, w: 40, h: 40 };
      blocks.push(Math.abs(stats(s.p, r).mean - stats(s.ref, r).mean));
    }
    check('背景窗口画到屏幕上了（截图和背景自己的渲染对得上）', blocks.every((v) => v < 12), blocks.map((v) => +v.toFixed(1)));

  }

  await import(pathToFileURL(join(appDir, 'out/main/index.js')).href);
  const hook = await waitFor(() => globalThis.__tokendock);
  const dock = await waitFor(() => dockWin()?.isVisible() && dockWin());
  check('小条出现了', Boolean(dock), dock ? dock.getBounds() : null);
  if (!dock) return finish();
  // 等数据核心出第一份数
  const first = await waitFor(() => {
    const snap = hook.wm.getSnapshot();
    return snap && snap.todayTokens !== null && snap.providers.length > 0 && snap.providers.every((p) => p.status !== 'loading') && snap;
  }, 30000);
  check('数据核心出了第一份数', Boolean(first), first ? { todayTokens: first.todayTokens, providers: first.providers.map((p) => `${p.id}:${p.status}`) } : null);
  if (!first) return finish();
  // 审查第 1 轮第 5 条：套餐可能比额度晚到，等 Claude、Gemini 的套餐都读到（最多 20 秒）再冻结快照，免得冻住一份还没有套餐的
  const ready = await waitFor(() => {
    const snap = hook.wm.getSnapshot();
    const planOf = (id) => snap?.providers.find((p) => p.id === id);
    return snap && ['claude', 'gemini'].every((id) => !planOf(id) || planOf(id).plan) && snap;
  }, 20000);
  hook.setFixedSnapshot(withoutSessions(ready ?? hook.wm.getSnapshot()));
  await sleep(500);

  // 1) 窗口正好包住内容：窗口尺寸 = 小条内容尺寸
  const inner = await js(dock, `(() => { const r = document.querySelector('.dock-inner').getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
  const db = dock.getBounds();
  check('窗口贴合内容（一直在最上面，竖条）', Math.abs(db.width - inner.w) <= 1 && Math.abs(db.height - inner.h) <= 1, { window: db, content: inner });
  check('竖条离屏幕右边 8', Math.abs(wa.x + wa.width - (db.x + db.width) - 8) <= 1, { right: wa.x + wa.width - (db.x + db.width) });

  // 2) 白底文档 × 透明度 40 / 80 / 100（悬停 Claude）
  hook.wm.hoverEnter('claude', await anchor('claude'));
  const card = await waitFor(() => cardWin()?.isVisible() && cardWin());
  check('悬停卡出现了', Boolean(card), card?.getBounds());
  const lumByT = {};
  let ringByT = {};
  for (const t of [40, 80, 100]) {
    hook.wm.updateSettings({ glassTransparency: t });
    await sleep(500);
    const s = await shoot(rightRegion);
    const cb = cardWin().getBounds();
    const cr = pxRect(s, cb);
    // 悬停卡左边内边距那一条（没有字）
    const strip = { x: cr.x + Math.round(4 * s.sf), y: cr.y + Math.round(20 * s.sf), w: Math.round(8 * s.sf), h: cr.h - Math.round(40 * s.sf) };
    const st = stats(s.p, strip);
    const sr = stats(s.ref, strip);
    lumByT[t] = Math.round(st.mean);
    if (t === 80) {
      check('白底文档上背后的字被糊开（明暗差比原图小一半以上）', st.sd < sr.sd * 0.5 && sr.sd > 20, { 磨砂后: +st.sd.toFixed(1), 原图: +sr.sd.toFixed(1) });
    }
    // 圆环颜色：Claude 外圈最上面那一点
    const ring = await js(dock, `(() => { const r = document.querySelector('[data-p="claude"] svg.rings').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 3 / 48 }; })()`);
    const rp = s.toPx(dockWin().getBounds().x + ring.x, dockWin().getBounds().y + ring.y);
    ringByT[t] = s.p.at(rp.x, rp.y);
    save(s, `doc-hover-claude-${t}.png`, [cr, pxRect(s, dockWin().getBounds())]);
  }
  check('透明度 40% / 80% / 100% 时白底上越来越亮', lumByT[40] < lumByT[80] && lumByT[80] < lumByT[100], lumByT);
  check('圆环颜色不随透明度变', diff(ringByT[40], ringByT[100]) < 40, ringByT);
  hook.wm.updateSettings({ glassTransparency: 80 });

  // 2b) 真的用鼠标操作设置里的滑块（审查第 1 轮第 16 条、第 2 轮第 8 条）：
  //     按下时小条和悬停卡的底色都实时变、设置还没写；松开才保存；从设置文件重新读出来也是这个值；关掉再开还是这个值
  {
    hook.wm.hoverEnter('claude', await anchor('claude'));
    await waitFor(() => cardWin()?.isVisible(), 3000);
    hook.wm.openSettings();
    const sw = await waitFor(() => viewWin('settings')?.isVisible() && viewWin('settings'), 5000);
    await sleep(300);
    const geo = await js(sw, `(() => { const r = document.getElementById('glass').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; })()`);
    // 滑槽上某个透明度的位置（两头各留 8 像素给滑块本身）
    const xAt = (t) => Math.round(geo.x + 8 + ((t - 40) / 60) * (geo.w - 16));
    const y = Math.round(geo.y);
    const tintOf = (w) => js(w, 'getComputedStyle(document.documentElement).getPropertyValue("--tint")').then(Number);
    const { readFileSync } = await import('node:fs');
    const onDisk = () => JSON.parse(readFileSync(join(process.env.TOKENDOCK_DATA_DIR, 'settings.json'), 'utf8')).glassTransparency;
    const shownValue = async () => Number((await js(sw, 'document.querySelector("output").textContent')).replace('%', ''));
    const previewOk = async (v) => {
      const want = (100 - v) / 100;
      const [d, c] = [await tintOf(dockWin()), await tintOf(cardWin())];
      return { ok: Math.abs(d - want) < 0.001 && Math.abs(c - want) < 0.001, 小条叠色: d, 悬停卡叠色: c };
    };
    // 按下（落在 60% 那一档）→ 按住拖到 45% 那一档 → 松开；每一步都看小条和悬停卡，松开前后各读一次设置文件
    sw.webContents.sendInputEvent({ type: 'mouseDown', x: xAt(60), y, button: 'left', clickCount: 1 });
    await sleep(400);
    const v1 = await shownValue();
    const p1 = await previewOk(v1);
    sw.webContents.sendInputEvent({ type: 'mouseMove', x: xAt(52), y, button: 'left', modifiers: ['leftButtonDown'] });
    await sleep(80);
    sw.webContents.sendInputEvent({ type: 'mouseMove', x: xAt(45), y, button: 'left', modifiers: ['leftButtonDown'] });
    await sleep(400);
    const v2 = await shownValue();
    const p2 = await previewOk(v2);
    const diskBefore = onDisk();
    check('按住拖动时小条和悬停卡跟着每一档变、设置和设置文件都还没变', v1 !== 80 && v2 !== v1 && p1.ok && p2.ok && hook.store.get().glassTransparency === 80 && diskBefore === 80,
      { 按下时: v1, 拖到: v2, 按下时预览: p1, 拖动后预览: p2, 设置: hook.store.get().glassTransparency, 设置文件: diskBefore });
    sw.webContents.sendInputEvent({ type: 'mouseUp', x: xAt(45), y, button: 'left', clickCount: 1 });
    await sleep(600);
    const v = v2;
    check(`松开后保存成 ${v}%，设置文件里也是 ${v}%`, hook.store.get().glassTransparency === v && onDisk() === v, { 设置: hook.store.get().glassTransparency, 设置文件: onDisk() });
    hook.wm.closeSettings();
    await sleep(500);
    hook.wm.openSettings();
    const sw2 = await waitFor(() => viewWin('settings')?.isVisible() && viewWin('settings'), 5000);
    const reopened = await js(sw2, 'document.getElementById("glass").value');
    check(`关掉设置再打开，滑块还是 ${v}%`, Number(reopened) === v, { 滑块: reopened });
    hook.wm.closeSettings();
    hook.wm.unpin();
    hook.wm.updateSettings({ glassTransparency: 80 });
    await sleep(300);
  }

  // 2c) 第 03 轮：悬停卡标题行显示 Claude、Gemini 的套餐（真实数据：本机应为 Pro、Google AI Pro）
  {
    const planOf = async (id) => {
      hook.wm.hoverEnter(id, await anchor(id));
      await sleep(500);
      return js(cardWin(), 'document.querySelector(".card-inner .plan")?.textContent ?? null');
    };
    // 和本机验收值比（REQUIREMENTS.md 第 6 节：本机应为 Pro、Google AI Pro），不拿程序自己的数据当预期（第 03 轮审查第 1 轮第 6 条）。
    // 换了机器或套餐时用环境变量改：VERIFY_CLAUDE_PLAN、VERIFY_GEMINI_PLAN
    const want = { claude: process.env.VERIFY_CLAUDE_PLAN ?? 'Pro', gemini: process.env.VERIFY_GEMINI_PLAN ?? 'Google AI Pro' };
    await waitFor(() => hook.wm.getSnapshot()?.providers.find((p) => p.id === 'gemini')?.plan, 10000);
    const claudePlan = await planOf('claude');
    check(`悬停 Claude，标题行显示「${want.claude}」`, claudePlan === want.claude, { 显示: claudePlan });
    const geminiPlan = await planOf('gemini');
    check(`悬停 Gemini，标题行显示「${want.gemini}」`, geminiPlan === want.gemini, { 显示: geminiPlan });
    await showBackdrop('wall', rightRegion);
    hook.wm.hoverEnter('gemini', await anchor('gemini'));
    await sleep(600);
    const s = await shoot(rightRegion);
    save(s, 'wall-hover-gemini-plan.png', [pxRect(s, cardWin().getBounds()), pxRect(s, dockWin().getBounds())]);
    hook.wm.hoverEnter('claude', await anchor('claude'));
    await sleep(600);
    const s2 = await shoot(rightRegion);
    save(s2, 'wall-hover-claude-plan.png', [pxRect(s2, cardWin().getBounds()), pxRect(s2, dockWin().getBounds())]);
    hook.wm.unpin();
  }

  // 3) 彩色壁纸：窗口带着背景的颜色（不是灰板、黑板）
  await showBackdrop('wall', rightRegion);
  hook.wm.hoverEnter('codex', await anchor('codex'));
  await sleep(600);
  {
    const s = await shoot(rightRegion);
    const cr = pxRect(s, cardWin().getBounds());
    const strip = { x: cr.x + Math.round(4 * s.sf), y: cr.y + Math.round(20 * s.sf), w: Math.round(8 * s.sf), h: cr.h - Math.round(40 * s.sf) };
    const st = stats(s.p, strip).rgb;
    const sr = stats(s.ref, strip).rgb;
    const tint = 0.2;
    const expect = { r: sr.r * (1 - tint) + 16 * tint, g: sr.g * (1 - tint) + 20 * tint, b: sr.b * (1 - tint) + 28 * tint };
    const fmt = (c) => [c.r, c.g, c.b].map(Math.round);
    check('彩色背景上悬停卡带着背景的颜色', diff(st, expect) < 30 && Math.max(sr.r, sr.g, sr.b) - Math.min(sr.r, sr.g, sr.b) > 30, { 实际: fmt(st), 预期: fmt(expect), 背景: fmt(sr) });
    // 圆角：窗口矩形四个角往里 1 像素（圆角外面）应该和窗口外 3 像素处一样是没模糊的背景；有方块的话会暗 20%。
    // 用同一张截图比（截图和背景自己的渲染之间本来就差十几个色阶）；壁纸颜色平滑，相邻几个像素本来就差不多。
    const corners = (r) => [
      [[r.x + 1, r.y + 1], [r.x - 3, r.y - 3]],
      [[r.x + r.w - 2, r.y + 1], [r.x + r.w + 2, r.y - 3]],
      [[r.x + 1, r.y + r.h - 2], [r.x - 3, r.y + r.h + 2]],
      [[r.x + r.w - 2, r.y + r.h - 2], [r.x + r.w + 2, r.y + r.h + 2]],
    ].map(([[x, y], [ox, oy]]) => diff(s.p.at(x, y), s.p.at(ox, oy)));
    const cd = corners(cr);
    check('悬停卡四个角外面是背景色（圆角 8，没有方块）', cd.every((v) => v < 12), cd);
    const dd = corners(pxRect(s, dockWin().getBounds()));
    check('小条四个角外面是背景色（圆角 8，没有方块）', dd.every((v) => v < 12), dd);
    save(s, 'wall-hover-codex.png', [cr, pxRect(s, dockWin().getBounds())]);
  }

  // 4) 极端值「100%/100%」+ 角标不溢出、不折行；金额和 token 数不带「%」
  hook.setFixedSnapshot(fixedSnapshot(Date.now()));
  await sleep(500);
  const overflow = await js(dock, `(() => [...document.querySelectorAll('.provider .vals')].map((v) => ({ text: v.textContent, sw: v.scrollWidth, cw: v.clientWidth, h: v.getBoundingClientRect().height, btn: v.closest('.provider').scrollWidth <= v.closest('.provider').clientWidth })))()`);
  check('竖条「100%/100%」+ 角标不溢出、不折行', overflow.every((o) => o.sw <= o.cw + 0.5 && o.h < 22 && o.btn), overflow);
  const texts = await js(dock, `(() => ({ stats: [...document.querySelectorAll('.stat .value')].map((e) => e.textContent), vals: [...document.querySelectorAll('.provider .vals')].map((e) => e.textContent) }))()`);
  const pctOk = texts.vals.slice(0, 3).every((t) => /^\d+%\/\d+%$|^—\/—$/.test(t)) && !/%/.test(texts.vals[3]) && texts.stats.every((t) => !/%/.test(t));
  check('百分比带「%」，金额和 token 数不带', pctOk, texts);
  hook.wm.hoverEnter('deepseek', await anchor('deepseek'));
  await sleep(500);
  const cardText = await js(cardWin(), 'document.querySelector(".card-inner").innerText');
  check('DeepSeek 悬停卡金额不带「%」', !/%/.test(cardText), cardText.replace(/\n/g, ' | '));
  {
    const s = await shoot(rightRegion);
    save(s, 'extreme-values.png', [pxRect(s, cardWin().getBounds()), pxRect(s, dockWin().getBounds())]);
  }
  // 横条也量一次
  hook.wm.updateSettings({ orientation: 'top' });
  await sleep(800);
  const topOverflow = await js(dockWin(), `(() => [...document.querySelectorAll('.stat, .provider .vals')].map((v) => ({ text: v.textContent, h: v.getBoundingClientRect().height })))()`);
  check('横条统计块和数值都是一行', topOverflow.every((o) => o.h < 40), topOverflow);
  const topInner = await js(dockWin(), `(() => { const r = document.querySelector('.dock-inner').getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
  const tb = dockWin().getBounds();
  check('窗口贴合内容（一直在最上面，横条）', Math.abs(tb.width - topInner.w) <= 1 && Math.abs(tb.height - topInner.h) <= 1, { window: tb, content: topInner });
  {
    const topRegion = { x: Math.round(wa.x + wa.width / 2 - 480), y: wa.y, width: 960, height: 400 };
    await showBackdrop('wall', topRegion);
    hook.wm.hoverEnter('codex', await anchor('codex'));
    await sleep(600);
    const s = await shoot(topRegion);
    save(s, 'top-topmost-hover.png', [pxRect(s, cardWin().getBounds()), pxRect(s, dockWin().getBounds())]);
  }
  hook.setFixedSnapshot(null);
  hook.wm.unpin();
  hook.wm.updateSettings({ orientation: 'right' });
  await showBackdrop('wall', rightRegion);
  await sleep(600);

  // 5) 自动隐藏：收起时小条窗口不可见，只剩细线
  hook.wm.updateSettings({ layer: 'autohide' });
  const collapsed = await waitFor(() => !dockWin().isVisible() && edgeWin()?.isVisible(), 4000);
  check('自动隐藏收起时小条窗口不可见、细线出现', Boolean(collapsed), { dock: dockWin().isVisible(), edge: edgeWin()?.isVisible(), edgeBounds: edgeWin()?.getBounds() });
  if (collapsed) {
    const s = await shoot(rightRegion);
    save(s, 'autohide-collapsed.png', [pxRect(s, edgeWin().getBounds())]);
  }
  // 打开设置时展开并保持
  hook.wm.openSettings();
  const expanded = await waitFor(() => dockWin().isVisible(), 3000);
  await sleep(800);
  check('自动隐藏时打开设置，小条展开并保持', Boolean(expanded) && dockWin().isVisible(), {});
  const settingsWin = viewWin('settings');
  if (settingsWin) {
    await sleep(300);
    const img = await settingsWin.webContents.capturePage();
    writeFileSync(join(OUT, 'settings.png'), img.toPNG());
    const sb = settingsWin.getBounds();
    const sh = await js(settingsWin, 'document.querySelector(".settings").getBoundingClientRect().height');
    check('设置窗口高度贴合内容', Math.abs(sb.height - Math.ceil(sh)) <= 1, { window: sb, content: sh });
  }
  hook.wm.closeSettings();

  // 6) 退路：配置文件应急项 glassMode = fallback
  hook.wm.updateSettings({ layer: 'topmost' });
  await sleep(500);
  hook.wm.updateSettings({ glassMode: 'fallback' });
  await sleep(500);
  const g = hook.wm.getGlass();
  const tint = await js(dockWin(), 'getComputedStyle(document.documentElement).getPropertyValue("--tint")');
  check('应急项 glassMode=fallback 时走退路、叠色按 0.74', g.mode === 'fallback' && g.reason === 'forced' && Math.abs(Number(tint) - 0.74) < 0.01, { glass: g, tint });
  hook.setFixedSnapshot(withoutSessions(hook.wm.getSnapshot()));
  hook.wm.hoverEnter('claude', await anchor('claude'));
  await sleep(600);
  {
    const s = await shoot(rightRegion);
    save(s, 'fallback-hover-claude.png', [pxRect(s, cardWin().getBounds()), pxRect(s, dockWin().getBounds())]);
  }
  hook.setFixedSnapshot(null);
  hook.wm.unpin();
  hook.wm.updateSettings({ glassMode: 'auto' });
  await sleep(400);
  check('应急项改回 auto 后恢复磨砂', hook.wm.getGlass().mode === 'frosted', hook.wm.getGlass());

  // 7) 占一条屏幕边：贴右边、从顶到任务栏、直角
  hook.wm.updateSettings({ layer: 'appbar' });
  await sleep(1200);
  {
    const ab = dockWin().getBounds();
    const d2 = screen.getPrimaryDisplay();
    check('停靠栏贴右边、宽 88、高到任务栏上沿', Math.abs(ab.x + ab.width - (d2.bounds.x + d2.bounds.width)) <= 1 && Math.abs(ab.width - 88) <= 1 && Math.abs(ab.y - d2.bounds.y) <= 1, { dock: ab, workArea: d2.workArea });
    check('其他窗口的工作区让出了这一条', Math.abs(d2.workArea.x + d2.workArea.width - ab.x) <= 1, { workArea: d2.workArea });
    const region = { x: d2.bounds.x + d2.bounds.width - 460, y: d2.bounds.y, width: 460, height: 600 };
    await showBackdrop('wall', region);
    const s = await shoot(region);
    const dr = pxRect(s, ab);
    const corner = diff(s.p.at(dr.x + 1, dr.y + 1), s.ref.at(dr.x + 1, dr.y + 1));
    check('停靠栏是直角（角上也是玻璃）', corner > 8, { corner });
    save(s, 'appbar-right.png', [dr]);
  }
  hook.wm.updateSettings({ layer: 'topmost' });
  await sleep(800);
  const restored = screen.getPrimaryDisplay();
  check('换回「一直在最上面」后工作区还给系统', restored.workArea.width === wa.width, { before: wa, after: restored.workArea });

  // ================= 第二期（第 04、05 轮）：费用、reset、会话、仪表盘、模型价格 =================
  await phase2(hook, wa, rightRegion);

  // 防误截自检：故意在背景中间放一个别的窗口（带字的白底小窗、一块纯色小窗），核对必须判「不通过」（审查第 2 轮第 7 条）
  for (const kind of ['doc', 'flat', 'strip']) {
    await showBackdrop('wall', rightRegion);
    const size = kind === 'strip' ? { width: 160, height: 10 } : { width: 180, height: 130 };
    const occ = new BrowserWindow({ x: rightRegion.x + 30, y: rightRegion.y + 260, ...size, show: false, frame: false, skipTaskbar: true, focusable: false, alwaysOnTop: true, backgroundColor: '#2d6a4f' });
    if (kind === 'doc') await occ.loadFile(join(tmp, 'backdrop-doc.html'));
    occ.showInactive();
    await sleep(300);
    backdrop.moveTop();
    occ.moveTop();
    await sleep(400);
    const above = windowsAboveBackdrop(rightRegion).length;
    const shot = await captureScreen(rightRegion);
    const ref = await backdrop.webContents.capturePage({ x: rightRegion.x - backdropBounds.x, y: rightRegion.y - backdropBounds.y, width: rightRegion.width, height: rightRegion.height });
    // 窗口检查和像素检查分开验：两条各自都要能发现遮挡
    const pixelOnly = { above: 0 };
    const s2 = { shot, ...pixelOnly, p: pixels(shot), ref: pixels(ref.resize({ width: shot.getSize().width, height: shot.getSize().height })), toPx: (x, y) => ({ x: (x - rightRegion.x) * screen.getPrimaryDisplay().scaleFactor, y: (y - rightRegion.y) * screen.getPrimaryDisplay().scaleFactor }), sf: screen.getPrimaryDisplay().scaleFactor };
    const { ok } = backdropOnTop(s2, [pxRect(s2, dockWin().getBounds())]);
    const name = kind === 'doc' ? '带字的白底小窗' : kind === 'flat' ? '纯色小窗' : '160×10 的细长条';
    check(`防误截的像素检查能发现背景中间被挡住（${name}）`, !ok, { 判为: ok ? '没挡住（错）' : '被挡住（对）' });
    check(`防误截的窗口检查能发现背景上面压着别的窗口（${name}）`, above >= 1, { 压在上面的别人窗口: above });
    occ.destroy();
  }

  finish();
}

async function phase2(hook, wa, rightRegion) {
  // 1) 等后台把真实日志导完（数据目录是临时的，从头导；Antigravity 30 秒读一次）
  const done = await waitFor(() => hook.wm.getSnapshot()?.backfill === null && hook.wm.getSnapshot()?.todayTokens !== null, 600_000);
  check('真实日志导完（临时数据目录）', Boolean(done), { todayTokens: hook.wm.getSnapshot()?.todayTokens });
  await sleep(35_000); // 等 Antigravity 读一轮、价格表读完缓存
  const snap = hook.wm.getSnapshot();
  check('小条有今日费用（R-010），Gemini 计入（R-020）', snap?.todayCostUsd !== null && snap?.geminiIncluded === true, { todayCostUsd: snap?.todayCostUsd, geminiIncluded: snap?.geminiIncluded });

  // 2) 小条的今日费用：12 号、比 token 小、灰色
  const dockCost = await js(dockWin(), `(() => { const c = document.querySelector('.stat .cost'), v = document.querySelector('.stat .value'); if (!c) return null; const cs = getComputedStyle(c), vs = getComputedStyle(v); return { text: c.textContent, size: cs.fontSize, valueSize: vs.fontSize, color: cs.color }; })()`);
  check('小条今日费用比 token 小、用更次要的灰字（DESIGN.md 第 2 节）', dockCost && parseFloat(dockCost.size) < parseFloat(dockCost.valueSize) && /^\$/.test(dockCost.text) && /0\.78\)/.test(dockCost.color), dockCost);
  const dashBtn = await js(dockWin(), `!!document.querySelector('button[aria-label="打开仪表盘"]')`);
  check('小条有「打开仪表盘」按钮（R-005）', dashBtn, {});

  // 3) 悬停卡：费用小字灰色、reset、运行中会话（固定数据）
  hook.setFixedSnapshot(phase2Snapshot(Date.now()));
  await sleep(500);
  hook.wm.hoverEnter('codex', await anchor('codex'));
  await sleep(600);
  const cardInfo = await js(cardWin(), `(() => {
    const cost = document.querySelector('.totals .cost'), val = document.querySelector('.totals .value');
    const reset = document.querySelector('.reset-row'), sess = document.querySelectorAll('.sess .srow2');
    const order = [...document.querySelector('.card-inner').children].map((e) => e.className);
    return { cost: cost && { text: cost.textContent, size: getComputedStyle(cost).fontSize, color: getComputedStyle(cost).color }, valueSize: val && getComputedStyle(val).fontSize,
      reset: reset && reset.innerText.replace(/\\n/g, ' '), sessions: sess.length, more: document.querySelector('.sess .more')?.textContent ?? null, order };
  })()`);
  check('悬停卡费用比 token 小、灰色', cardInfo.cost && parseFloat(cardInfo.cost.size) < parseFloat(cardInfo.valueSize) && /0\.78\)/.test(cardInfo.cost.color), cardInfo.cost);
  check('GPT 卡有 reset 行：「reset 2」和两张卡的过期时间（R-021）', /^reset\s*2\b/.test(cardInfo.reset ?? '') && /5天18小时 · 16天17小时/.test(cardInfo.reset ?? ''), cardInfo.reset);
  const iTotals = cardInfo.order.indexOf('totals'), iReset = cardInfo.order.indexOf('reset-row'), iSess = cardInfo.order.indexOf('sess');
  check('reset 在今日 / 本月和运行中的会话之间', iTotals >= 0 && iTotals < iReset && iReset < iSess, cardInfo.order);
  check('运行中的会话列出来了，多出来的写「另有 N 个运行中」（R-012）', cardInfo.sessions === 2 && cardInfo.more === '另有 5 个运行中', { sessions: cardInfo.sessions, more: cardInfo.more });
  hook.wm.hoverEnter('claude', await anchor('claude'));
  await sleep(500);
  const claudeReset = await js(cardWin(), `!!document.querySelector('.reset-row')`);
  check('Claude 卡没有 reset 行（先留入口，读不到时不显示）', !claudeReset, {});

  // 第 06 轮（R-022、R-023）：Gemini 卡也列运行中的对话；小条提示不再写「只算 Claude、GPT」
  hook.wm.hoverEnter('gemini', await anchor('gemini'));
  await sleep(600);
  const gem = await js(cardWin(), `(() => [...document.querySelectorAll('.sess .srow2')].map((r) => ({ t: r.querySelector('.t')?.textContent, m: r.querySelector('.m')?.textContent, ctx: r.querySelector('.ctx')?.textContent ?? null })))()`);
  check('Gemini 卡列出运行中的对话：标题、子代理、模型、上下文（R-022）', gem.length === 2 && gem[0].t === 'token-dock：06-gemini-sessions 方案' && /1 子代理 · gemini-4-neon$/.test(gem[0].m ?? '') && gem[0].ctx === '上下文 12%', gem);
  check('还没回复的 Gemini 对话写「未命名会话」「等待首条回复」，不显示上下文', /^未命名会话（\d\d:\d\d 开始）$/.test(gem[1]?.t ?? '') && /· 等待首条回复$/.test(gem[1]?.m ?? '') && gem[1]?.ctx === null, gem[1]);
  {
    await showBackdrop('wall', rightRegion);
    const s = await shoot(rightRegion);
    save(s, 'round06-hover-gemini.png', [pxRect(s, cardWin().getBounds()), pxRect(s, dockWin().getBounds())]);
  }
  const tips = await js(dockWin(), `[...document.querySelectorAll('[title]')].map((e) => e.getAttribute('title')).filter((t) => /^最近 [12] 分钟/.test(t))`);
  check('小条的会话数、速率提示不再写「只算 Claude、GPT」（第 06 轮）', tips.length === 2 && tips.every((t) => !/只算/.test(t)) && tips.some((t) => /会话：9 个$/.test(t)), tips);

  // 审查第 1 轮第 6、7、13 条：读数之后过期的卡要减掉；额度从没读到时照样显示用量；全没单价写「—」
  {
    const t = Date.now();
    const s = phase2Snapshot(t);
    const iso = (ms) => new Date(ms).toISOString();
    s.todayCostUsd = null;
    for (const p of s.providers) {
      if (p.id === 'codex') p.resets = { count: 2, expiresAt: [iso(t - 60e3), iso(t + 5 * 24 * 3600e3)], seenAt: iso(t - 24 * 3600e3) };
      if (p.id === 'gemini') {
        p.status = 'never'; p.issue = 'not-running'; p.notice = { title: 'Antigravity 没开', text: '打开 Antigravity 后自动读取额度', badge: '!' };
        p.today = { tokens: 4_100_000, costUsd: null }; p.month = { tokens: 96_300_000, costUsd: 9.87 };
        p.fiveHour = null; p.week = null;
      }
    }
    hook.setFixedSnapshot(s);
    await sleep(500);
    const dockCostNull = await js(dockWin(), `document.querySelector('.stat .cost')?.textContent ?? null`);
    check('小条：有用量但模型全没单价时费用写「—」', dockCostNull === '—', { 文字: dockCostNull });
    hook.wm.hoverEnter('codex', await anchor('codex'));
    await sleep(500);
    const expired = await js(cardWin(), `document.querySelector('.reset-row')?.innerText.replace(/\\n/g, ' ') ?? null`);
    check('悬停卡：读数之后过期的那张卡从 reset 张数里减掉', /^reset\s*1\b/.test(expired ?? '') && !/reset\s*2/.test(expired ?? ''), expired);
    hook.wm.hoverEnter('gemini', await anchor('gemini'));
    await sleep(500);
    const never = await js(cardWin(), `(() => ({ totals: !!document.querySelector('.totals'), costs: [...document.querySelectorAll('.totals .cost')].map((e) => e.textContent), notice: !!document.querySelector('.notice') }))()`);
    check('悬停卡：额度从没读到时照样显示今日 / 本月用量；全没单价写「—」', never.totals && never.notice && never.costs[0] === '—' && never.costs[1] === '$9.87', never);
    hook.setFixedSnapshot(phase2Snapshot(Date.now()));
    await sleep(300);
  }
  hook.wm.hoverEnter('codex', await anchor('codex'));
  await sleep(500);
  {
    await showBackdrop('wall', rightRegion);
    const s = await shoot(rightRegion);
    save(s, 'phase2-hover-codex.png', [pxRect(s, cardWin().getBounds()), pxRect(s, dockWin().getBounds())]);
  }
  hook.wm.unpin();
  hook.wm.hoverLeave();
  hook.setFixedSnapshot(null);
  await sleep(500);

  // 4) 仪表盘：大小、磨砂、固定叠色、不跟滑块
  hook.wm.openDashboard();
  const dash = await waitFor(() => viewWin('dashboard')?.isVisible() && viewWin('dashboard'), 15_000);
  check('仪表盘窗口打开了（R-005）', Boolean(dash), dash?.getBounds());
  if (!dash) return;
  const db0 = dash.getBounds();
  check('默认 1080×720，在工作区里', db0.width === 1080 && db0.height === 720 && db0.x >= wa.x && db0.y >= wa.y && db0.x + db0.width <= wa.x + wa.width, { bounds: db0, workArea: wa });
  await waitFor(() => js(dash, `!!document.querySelector('.dstats')`), 60_000);
  const tintOf = () => js(dash, `getComputedStyle(document.querySelector('.dash')).getPropertyValue('--tint').trim()`);
  const tint0 = await tintOf();
  hook.wm.previewSettings({ glassTransparency: 40 });
  await sleep(400);
  const tint1 = await tintOf();
  hook.wm.previewSettings({ glassTransparency: 80 });
  check('仪表盘叠色固定 0.54，拖透明度滑块不变（R-019）', tint0 === '0.54' && tint1 === '0.54' && hook.wm.getGlass().mode === 'frosted', { tint0, tint1, glass: hook.wm.getGlass() });

  // 5) 把真实数据算出来的概览、趋势、价格页导出来，交给 Python 独立核对（scripts/verify-dashboard.py）
  // 先填一个手填单价，让独立核对也核到手填覆盖（审查第 2 轮第 6 条）；临时数据目录，不影响用户
  await js(dash, `window.tokendock.setPriceOverride('codex-auto-review', { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: null, cacheWrite1h: null })`);
  await sleep(1500);
  const overview = await js(dash, 'window.tokendock.getOverview()');
  const trends = {};
  for (const [groupBy, chart, range] of [['tool', 'bars', '30d'], ['model', 'bars', '90d'], ['tool', 'bars', 'all'], ['tool', 'kline', '30d'], ['model', 'kline', '1y']]) {
    trends[`${groupBy}-${chart}-${range}`] = await js(dash, `window.tokendock.getTrends(${JSON.stringify({ groupBy, chart, range, include: null })})`);
  }
  const pricing = await js(dash, 'window.tokendock.getPricing()');
  // 把这次用的价格表和手填单价一起存下来，独立核对读这份副本（复审第 2 条：核对时目录里的价格可能已经变了）
  const dataDir = process.env.TOKENDOCK_DATA_DIR;
  const cacheCopy = pricing?.source === 'litellm' ? 'pricing-cache-used.json' : null;
  if (cacheCopy) copyFileSync(join(dataDir, 'pricing-cache.json'), join(OUT, cacheCopy));
  const { DatabaseSync } = await import('node:sqlite');
  const usageDb = new DatabaseSync(join(dataDir, 'tokendock.db'), { readOnly: true });
  const overrides = usageDb.prepare('SELECT model, input, output, cacheRead, cacheWrite, cacheWrite1h FROM price_overrides').all().map((r) => ({ ...r }));
  usageDb.close();
  writeFileSync(join(OUT, 'dashboard-data.json'), JSON.stringify({ exportedAt: Date.now(), priceSnapshot: { cacheFile: cacheCopy, overrides }, overview, trends, pricing }, null, 1), 'utf8');
  check('概览、趋势、价格页都读得到', overview?.totalTokens > 0 && Object.values(trends).every((t) => t?.series?.length > 0) && pricing?.rows?.length > 0,
    { totalTokens: overview?.totalTokens, cost: overview?.totalCost, trends: Object.keys(trends).length, pricingRows: pricing?.rows?.length, source: pricing?.source });

  // 6) 截图：白色文档、彩色壁纸上的概览；趋势柱状、K 线
  // 四周多截 160：窗口阴影那一圈（80 像素）不比，外面还要留出能和背景比的小块
  const pad = 160;
  const rx0 = Math.max(wa.x, db0.x - pad), ry0 = Math.max(wa.y, db0.y - pad);
  const rx1 = Math.min(wa.x + wa.width, db0.x + db0.width + pad), ry1 = Math.min(wa.y + wa.height, db0.y + db0.height + pad);
  const dashRegion = { x: rx0, y: ry0, width: rx1 - rx0, height: ry1 - ry0 };
  const shootDash = async (bg, name) => {
    await showBackdrop(bg, dashRegion);
    // 仪表盘是普通窗口，背景是置顶的：截图那一下临时置顶，免得被背景盖住
    dash.setAlwaysOnTop(true);
    const s = await shoot(dashRegion);
    dash.setAlwaysOnTop(false);
    const r = pxRect(s, dash.getBounds());
    const inner = { x: r.x + 40, y: r.y + 40, w: r.w - 80, h: r.h - 80 };
    const seen = diff(stats(s.p, inner).rgb, stats(s.ref, inner).rgb);
    check(`截图 ${name} 里仪表盘在背景前面`, seen >= 30, { 和背景的色差: Math.round(seen) });
    save(s, name, [r, pxRect(s, dockWin().getBounds())]);
  };
  await shootDash('doc', 'dash-overview-doc.png');
  await shootDash('wall', 'dash-overview-wall.png');
  await js(dash, `document.querySelector('[data-tab="trends"]').click()`);
  await sleep(800);
  await shootDash('wall', 'dash-trends-bars.png');
  await js(dash, `document.querySelector('[data-v="kline"]').click()`);
  await sleep(800);
  await shootDash('doc', 'dash-trends-kline.png');
  const kline = await js(dash, `(() => ({ hollow: document.querySelectorAll('.chart rect[fill="none"]').length, solid: [...document.querySelectorAll('.chart .bar-g rect:not(.hit)')].filter((r) => r.getAttribute('fill') !== 'none').length, hint: document.querySelector('.khint')?.textContent.slice(0, 12) }))()`);
  check('K 线有实心也有真正空心的柱子，带说明（审查第 1 轮第 16 条：两种都要有）', kline.hint && kline.hollow > 0 && kline.solid > 0, kline);

  // 7) 拖边框改大小：从界面右下角的拖动区真的按下、拖动、松开（审查第 1 轮第 16 条：不直接调窗口管理器，界面和转发坏了要能发现）
  //    缩不到 920×620 以下；往右下拖出工作区时只停在工作区边上，左上角不动（第 12 条）
  const b = dash.getBounds();
  const at = (dx, dy) => ({ x: b.width - 4 + dx, y: b.height - 4 + dy, globalX: b.x + b.width - 4 + dx, globalY: b.y + b.height - 4 + dy });
  dash.webContents.sendInputEvent({ type: 'mouseMove', ...at(0, 0) });
  await sleep(100);
  dash.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...at(0, 0) });
  await sleep(150);
  dash.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], ...at(-600, -600) });
  await sleep(400);
  const small = dash.getBounds();
  dash.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], ...at(3000, 3000) });
  await sleep(400);
  const big = dash.getBounds();
  dash.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...at(3000, 3000) });
  await sleep(200);
  check('拖界面的边框改大小：最小 920×620，最大停在工作区边上、左上角不动（用户 1B）',
    small.width === 920 && small.height === 620 && big.x === b.x && big.y === b.y && big.x + big.width === wa.x + wa.width && big.y + big.height === wa.y + wa.height,
    { small, big, start: b, workArea: wa });
  dash.setBounds(b);
  await sleep(300);
  dash.minimize();
  await sleep(600);
  dash.restore();
  await sleep(800);
  check('最小化再还原后仍是磨砂', dash.isVisible() && hook.wm.getGlass().mode === 'frosted', hook.wm.getGlass());
  await shootDash('wall', 'dash-after-restore.png');

  // 8) 设置 · 模型价格（从仪表盘的「去设置里填单价」进来时直接到这一页）
  hook.wm.openSettings('pricing');
  const sw = await waitFor(() => viewWin('settings')?.isVisible() && viewWin('settings'), 8000);
  await sleep(1200);
  if (sw) {
    const info = await js(sw, `(() => ({ tab: document.querySelector('[data-stab][aria-selected="true"]')?.dataset.stab, rows: document.querySelectorAll('.mlist li').length, missing: [...document.querySelectorAll('.mlist .warn')].length, foot: document.querySelector('footer .hint')?.textContent }))()`);
    check('设置直接打开到模型价格页，列出用过的模型（R-010、R-011）', info.tab === 'pricing' && info.rows > 0 && info.foot === '保存后立即重算费用', info);
    const img = await sw.webContents.capturePage();
    writeFileSync(join(OUT, 'settings-pricing.png'), img.toPNG());
    // 审查第 1 轮第 5 条：从价格页切回「常规」后拖透明度滑块，松手要存下来
    const settingsFile = () => JSON.parse(readFileSync(join(process.env.TOKENDOCK_DATA_DIR, 'settings.json'), 'utf8'));
    const before = settingsFile().glassTransparency;
    const target = before === 55 ? 65 : 55;
    const setSlider = (v) => js(sw, `(() => { const el = document.querySelector('input[type="range"]'); if (!el) return false; el.value = '${Number(v)}'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await js(sw, `document.querySelector('[data-stab="general"]').click()`);
    await sleep(500);
    const moved = await setSlider(target);
    await sleep(800);
    const saved = settingsFile().glassTransparency;
    check('切过页签后拖透明度滑块，松手照样保存', moved && saved === target, { 原来: before, 拖到: target, 存下: saved });
    await setSlider(before);
    await sleep(800);
  } else check('设置直接打开到模型价格页', false, {});
  hook.wm.closeSettings();
  await sleep(300);

  // 审查第 1 轮第 12 条：改了大小马上关掉（不到 300 毫秒），下次打开还是新大小
  const nb = { x: b.x + 10, y: b.y + 10, width: 1000, height: 680 };
  dash.setBounds(nb);
  hook.wm.dashboardAction('close');
  await sleep(500);
  check('关掉仪表盘后窗口销毁（释放内存）', !viewWin('dashboard'), {});
  const kept = JSON.parse(readFileSync(join(process.env.TOKENDOCK_DATA_DIR, 'settings.json'), 'utf8')).dashboardBounds;
  check('改了大小马上关掉，新大小也记下了', kept && kept.width === nb.width && kept.height === nb.height && kept.x === nb.x && kept.y === nb.y, { 设成: nb, 记下: kept });
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  writeFileSync(join(OUT, 'verify-glass.json'), JSON.stringify({ ranAt: new Date().toISOString(), pass, total: results.length, results }, null, 2), 'utf8');
  console.log(`\n${pass}/${results.length} 通过`);
  backdrop?.destroy();
  // 有一项没过就以非零退出码结束（审查第 1 轮第 16 条）
  app.exit(pass === results.length && results.length > 0 ? 0 : 1);
}
