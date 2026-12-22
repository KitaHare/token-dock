// 打包后自检（scripts/package.mjs 会用打包版自己的运行时、以 ELECTRON_RUN_AS_NODE=1 不开窗口地跑它）：
// 主进程用到的外部模块能不能从 app.asar 里找到并加载。不过就让打包失败，免得一启动就弹英文报错框（2026-11-25 用户指出）。
const BS = String.fromCharCode(92);
const base = process.argv[2].split(BS).join('/');
const { createRequire } = await import('node:module');
const req = createRequire(`${base}/out/main/index.js`);
try {
  // 以普通文件读取整个 asar，也覆盖预加载、界面和分块脚本。
  if (process.env.TOKENDOCK_UPDATE_TEST_BUILD !== '1') {
    const fs = req(process.versions.electron ? 'original-fs' : 'node:fs');
    if (fs.readFileSync(base).includes('TOKENDOCK_UPDATE_TEST_')) throw new Error('正式包里有检查更新的测试开关');
  }
  if (process.platform === 'win32') {
    // 主进程第一次调 Windows 接口时用 require 加载 koffi（src/main/win32/ffi.ts），走的是它的 CommonJS 入口
    const resolved = req.resolve('koffi');
    console.log('koffi resolved inside app.asar:', resolved.includes('app.asar'));
    const koffi = req('koffi');
    const lib = koffi.load('user32.dll');
    console.log('koffi native ok:', typeof lib.func === 'function');
  } else {
    // macOS 包不带 koffi（#5 第 3 项）：确认包里找不到它。打包目录在仓库里，往上找可能找到仓库自己的
    // node_modules，那个不算，只看是不是在 app.asar 里
    let packaged = false;
    try {
      packaged = req.resolve('koffi').includes('app.asar');
    } catch {
      // 找不到才对
    }
    if (packaged) throw new Error('macOS 包里还有 koffi');
    console.log('koffi not packaged: true');
  }
  const sqlite = await import('node:sqlite');
  console.log('node:sqlite ok:', typeof sqlite.DatabaseSync === 'function');
} catch (e) {
  // 隐私审计第 13 条：出错文字里的本机用户目录换成 ~（打包输出会存进证据）
  const { scrubHome } = await import('./lib/script-privacy.mjs');
  console.log('FAILED', e.code || '', scrubHome(e.message).slice(0, 200));
  process.exit(1);
}
