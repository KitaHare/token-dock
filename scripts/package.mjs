// 打包：按当前系统生成安装包（Windows: release/TokenDock-win32-x64/TokenDock.exe；macOS: release/TokenDock-darwin-<arch>/TokenDock.app）。
// 不在 package.json 里直接写 electron-packager 的 --ignore：Windows 的命令行会把「^」当转义符吃掉，
// 「^/src」变成「/src」，连 node_modules/koffi/src 也一起排除了，打包版一启动就找不到模块（2026-11-25 踩过）。
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { scrubHome } from './lib/script-privacy.mjs';
import { listPackage } from '@electron/asar';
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

const paths = await packager({
  dir: appDir,
  name: 'TokenDock',
  platform: targetPlatform,
  arch: targetArch,
  out: resolve(appDir, 'release'),
  overwrite: true,
  // koffi 的原生文件不能从 asar 里加载，放到 app.asar.unpacked
  asar: { unpack: '**/*.node' },
  ignore: (path) => {
    const p = path.replace(/\\/g, '/');
    return p !== '' && (!TOP_LEVEL_KEPT.test(p) || NODE_MODULES_HIDDEN.test(p));
  },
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
if (top.join(',') !== 'node_modules,out,package.json') problems.push(`包里顶层只该有 out、node_modules、package.json，实际是 ${top.join('、')}`);
if (files.some((f) => /(^|\/)\.git(\/|$)/.test(f))) problems.push('包里有 .git');
const hidden = files.filter((f) => NODE_MODULES_HIDDEN.test(f));
if (hidden.length > 0) problems.push(`包里有 node_modules 下的缓存或隐藏文件 ${hidden.length} 个`);
if (!files.includes('/node_modules/koffi/src/koffi/index.js')) problems.push('包里缺 koffi 的源码文件');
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
console.log('打包自检通过：包里只有构建结果、依赖和 package.json；koffi、node:sqlite 都能加载');
