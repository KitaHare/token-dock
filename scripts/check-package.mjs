// 打包后自检（scripts/package.mjs 会用打包版自己的运行时、以 ELECTRON_RUN_AS_NODE=1 不开窗口地跑它）：
// 主进程用到的外部模块能不能从 app.asar 里找到并加载。不过就让打包失败，免得一启动就弹英文报错框（2026-11-25 用户指出）。
const BS = String.fromCharCode(92);
const base = process.argv[2].split(BS).join('/');
const { createRequire } = await import('node:module');
const { pathToFileURL } = await import('node:url');
const req = createRequire(`${base}/out/main/index.js`);
try {
  const resolved = req.resolve('koffi');
  console.log('koffi resolved inside app.asar:', resolved.includes('app.asar'));
  const k = await import(pathToFileURL(resolved).href);
  const koffi = k.default ?? k;
  const lib = koffi.load(process.platform === 'win32' ? 'user32.dll' : '/usr/lib/libSystem.B.dylib');
  console.log('koffi native ok:', typeof lib.func === 'function');
  // ESM 入口（主进程 import 'koffi' 走的是这个）
  const esm = await import(pathToFileURL(`${base}/node_modules/koffi/index.js`).href);
  console.log('koffi ESM entry ok:', typeof esm.default.load === 'function');
  const sqlite = await import('node:sqlite');
  console.log('node:sqlite ok:', typeof sqlite.DatabaseSync === 'function');
} catch (e) {
  // 隐私审计第 13 条：出错文字里的本机用户目录换成 ~（打包输出会存进证据）
  const { scrubHome } = await import('./lib/script-privacy.mjs');
  console.log('FAILED', e.code || '', scrubHome(e.message).slice(0, 200));
  process.exit(1);
}
