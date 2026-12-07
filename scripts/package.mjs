// 打包：按当前系统生成安装包（Windows: release/TokenDock-win32-x64/TokenDock.exe；macOS: release/TokenDock-darwin-<arch>/TokenDock.app）。
// 不在 package.json 里直接写 electron-packager 的 --ignore：Windows 的命令行会把「^」当转义符吃掉，
// 「^/src」变成「/src」，连 node_modules/koffi/src 也一起排除了，打包版一启动就找不到模块（2026-11-25 踩过）。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { scrubHome } from './lib/script-privacy.mjs';
import { extractFile as readFile, listPackage } from '@electron/asar';
import { packager } from '@electron/packager';

const appDir = resolve(import.meta.dirname, '..');
const targetPlatform = process.platform === 'darwin' ? 'darwin' : 'win32';
// Windows 打包固定产出 win32-x64，与 scripts/make-release-zip.ps1 保持一致
const targetArch = targetPlatform === 'darwin' ? (process.arch === 'arm64' ? 'arm64' : 'x64') : 'x64';
// 白名单：顶层只打包构建结果、依赖和 package.json；其余（源码、测试、.git——里面有提交人邮箱、配置文件）一律不进包。
// 只看顶层，依赖包里同名的文件夹不受影响。用了自定义 ignore 后打包工具不再自动排除 .git，所以必须是白名单。
const TOP_LEVEL_KEPT = /^\/(out|node_modules|package\.json)(\/|$)/;
// node_modules 下以点开头的是工具的缓存和记录（.vite、.vitest-cache、.bin 等），程序用不到；缓存里还可能带本机路径，不进包。
const NODE_MODULES_HIDDEN = /^\/node_modules\/\.[^/]+(\/|$)/;
// koffi（和它按平台分的原生包 @koromix/koffi-*）只有 Windows 用：主进程只在第一次调 Windows 接口时才加载它（src/main/win32/ffi.ts），
// macOS 包里不带（#5 第 3 项）
const WINDOWS_ONLY = /^\/node_modules\/(koffi|@koromix)(\/|$)/;
// 下载 Electron 时的校验值直接用 electron 包自带的 checksums.json（和装好的 Electron 同一版本），
// 不再每次从 GitHub 下载 SHASUMS256.txt：网络不稳时那一步常常失败，失败后还会把 100 多 MB 的压缩包重新下一遍
const ELECTRON_CHECKSUMS = JSON.parse(readFileSync(resolve(appDir, 'node_modules', 'electron', 'checksums.json'), 'utf8'));

const paths = await packager({
  dir: appDir,
  name: 'TokenDock',
  platform: targetPlatform,
  arch: targetArch,
  out: resolve(appDir, 'release'),
  overwrite: true,
  download: { checksums: ELECTRON_CHECKSUMS },
  // koffi 的原生文件不能从 asar 里加载，放到 app.asar.unpacked
  asar: { unpack: '**/*.node' },
  ignore: (path) => {
    const p = path.replace(/\\/g, '/');
    return p !== '' && (!TOP_LEVEL_KEPT.test(p) || NODE_MODULES_HIDDEN.test(p) || (targetPlatform === 'darwin' && WINDOWS_ONLY.test(p)));
  },
  // 上面的 ignore 管不到 node_modules 下的包文件夹本身：打包工具对带 package.json 的文件夹只问「是不是生产依赖」，
  // 不问 ignore（@electron/packager 的 copy-filter.js）。koffi 是生产依赖，文件夹会留下来，只是里面是空的。
  // 所以 macOS 在复制完、打成 asar 之前再删一次；删完 node_modules 空了就一起删（#10 第 1 轮 macOS CI）
  afterCopy: targetPlatform === 'darwin' ? [async ({ buildPath }) => {
    const modules = join(buildPath, 'node_modules');
    for (const name of ['koffi', '@koromix']) await rm(join(modules, name), { recursive: true, force: true });
    if (existsSync(modules) && readdirSync(modules).length === 0) await rm(modules, { recursive: true });
  }] : [],
});
console.log(`打包完成：${paths.join(', ')}`);

// ---------- 打包后自检（不开窗口） ----------
const out = paths[0];
const isMac = targetPlatform === 'darwin';
const asarPath = isMac
  ? join(out, 'TokenDock.app', 'Contents', 'Resources', 'app.asar')
  : join(out, 'resources', 'app.asar');
const exePath = isMac
  ? join(out, 'TokenDock.app', 'Contents', 'MacOS', 'TokenDock')
  : join(out, 'TokenDock.exe');
const files = listPackage(asarPath).map((f) => f.split(String.fromCharCode(92)).join('/'));
const top = [...new Set(files.map((f) => f.split('/')[1]))].sort();
const problems = [];
// macOS 包可能一个依赖都不剩，那就没有 node_modules
if (!top.includes('out') || !top.includes('package.json') || top.some((name) => !['node_modules', 'out', 'package.json'].includes(name))) {
  problems.push(`包里顶层只该有 out、node_modules、package.json，实际是 ${top.join('、')}`);
}
if (files.some((f) => /(^|\/)\.git(\/|$)/.test(f))) problems.push('包里有 .git');
const hidden = files.filter((f) => NODE_MODULES_HIDDEN.test(f));
if (hidden.length > 0) problems.push(`包里有 node_modules 下的缓存或隐藏文件 ${hidden.length} 个`);
if (isMac) {
  const windowsOnly = files.filter((f) => WINDOWS_ONLY.test(f));
  if (windowsOnly.length > 0) problems.push(`macOS 包里有只有 Windows 用的 koffi 文件 ${windowsOnly.length} 个`);
} else if (!files.includes('/node_modules/koffi/src/koffi/index.js')) {
  problems.push('包里缺 koffi 的源码文件');
}
// 主进程的构建结果不能在文件顶上 import koffi：那样 macOS 包一启动就找不到模块。
// 构建结果以后要是压缩成一行，import 前面是分号，也要认出来
const mainScripts = files.filter((f) => /^\/out\/main\/.*\.js$/.test(f))
  .map((file) => ({ file, source: readFile(asarPath, file.slice(1).split('/').join(sep)).toString('utf8') }));
const topLevelKoffi = mainScripts.filter(({ source }) => /(?:^|;)\s*import\b[^;]*['"]koffi['"]/m.test(source)).map(({ file }) => file);
if (topLevelKoffi.length > 0) problems.push(`主进程在文件顶上 import 了 koffi：${topLevelKoffi.join('、')}`);
if (mainScripts.some(({ source }) => source.includes('TOKENDOCK_UPDATE_TEST_URL'))) {
  if (process.env.TOKENDOCK_UPDATE_TEST_BUILD === '1') console.warn('这是检查更新的测试包，不能发布');
  else problems.push('正式构建里有检查更新的测试开关');
}
const check = spawnSync(exePath, [join(appDir, 'scripts', 'check-package.mjs'), asarPath], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  encoding: 'utf8',
  timeout: 60_000,
});
console.log((check.stdout || '').trim());
// 隐私审计第 13 条：出错文字里的本机用户目录换成 ~（打包输出会存进证据）
if (check.status !== 0) problems.push(`打包版加载模块失败：${scrubHome((check.stderr || '').trim().split(/\r?\n/).slice(0, 3).join(' | '))}`);
if (problems.length > 0) {
  console.error(`打包自检没通过：\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`打包自检通过：包里只有构建结果、依赖和 package.json；${isMac ? '没带 koffi，node:sqlite 能加载' : 'koffi、node:sqlite 都能加载'}`);
