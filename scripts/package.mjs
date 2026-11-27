// 打包：release/TokenDock-win32-x64/TokenDock.exe（PROJECT.md 的 release 命令）。
// 不在 package.json 里直接写 electron-packager 的 --ignore：Windows 的命令行会把「^」当转义符吃掉，
// 「^/src」变成「/src」，连 node_modules/koffi/src 也一起排除了，打包版一启动就找不到模块（2026-11-25 踩过）。
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { scrubHome } from './lib/script-privacy.mjs';
import { listPackage } from '@electron/asar';
import { packager } from '@electron/packager';

const appDir = resolve(import.meta.dirname, '..');
// 白名单：顶层只打包构建结果、依赖和 package.json；其余（源码、测试、.git——里面有提交人邮箱、配置文件）一律不进包。
// 只看顶层，依赖包里同名的文件夹不受影响。用了自定义 ignore 后打包工具不再自动排除 .git，所以必须是白名单。
const TOP_LEVEL_KEPT = /^\/(out|node_modules|package\.json)(\/|$)/;

const paths = await packager({
  dir: appDir,
  name: 'TokenDock',
  platform: 'win32',
  arch: 'x64',
  out: resolve(appDir, 'release'),
  overwrite: true,
  // koffi 的原生文件不能从 asar 里加载，放到 app.asar.unpacked
  asar: { unpack: '**/*.node' },
  ignore: (path) => {
    const p = path.replace(/\\/g, '/');
    return p !== '' && !TOP_LEVEL_KEPT.test(p);
  },
});
console.log(`打包完成：${paths.join(', ')}`);

// ---------- 打包后自检（不开窗口） ----------
const out = paths[0];
const asarPath = join(out, 'resources', 'app.asar');
const files = listPackage(asarPath).map((f) => f.split(String.fromCharCode(92)).join('/'));
const top = [...new Set(files.map((f) => f.split('/')[1]))].sort();
const problems = [];
if (top.join(',') !== 'node_modules,out,package.json') problems.push(`包里顶层只该有 out、node_modules、package.json，实际是 ${top.join('、')}`);
if (files.some((f) => /(^|\/)\.git(\/|$)/.test(f))) problems.push('包里有 .git');
if (!files.includes('/node_modules/koffi/src/koffi/index.js')) problems.push('包里缺 koffi 的源码文件');
const check = spawnSync(join(out, 'TokenDock.exe'), [join(appDir, 'scripts', 'check-package.mjs'), asarPath], {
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
