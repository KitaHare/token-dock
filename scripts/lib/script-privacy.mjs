// 核对、调试、打包脚本共用的隐私小工具（隐私审计第 10、13 条；审查第 1 轮第 4、9 条）。
// - 临时数据目录：建的时候写下自己的进程号；清旧目录时只清「建它的进程已经不在了」的；退出后由一个独立的小进程等本进程退出（库关掉）再删。
// - 出错文字：把本机用户目录换成 ~（反斜杠、正斜杠、大小写、file:// 写法都认）。
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const OWNER = '.owner';
const HOUR = 3_600_000;

/** 建一个这次运行专用的临时目录，记下进程号。 */
export function makeRunDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(dir, OWNER), String(process.pid), 'utf8');
  return dir;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM'; // 进程在、只是没权限发信号
  }
}

/** 清掉以前留下的同前缀目录：只清目录；有进程号的看那个进程还在不在，没有的（旧版脚本建的）超过 1 小时才清。 */
export function cleanStaleRunDirs(prefix, current) {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(prefix)) continue;
    const dir = join(tmpdir(), name);
    if (dir === current) continue;
    let st;
    try { st = statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    let pid = NaN;
    try { pid = Number(readFileSync(join(dir, OWNER), 'utf8')); } catch { /* 旧版脚本建的，没有进程号 */ }
    const inUse = Number.isInteger(pid) && pid > 0 ? alive(pid) : Date.now() - st.mtimeMs < HOUR;
    if (inUse) continue;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 被占用就下次再清 */ }
  }
}

/** 清理小进程只需要能启动、能找到临时目录的那几个系统变量（审查第 2 轮第 1 条：不能把带 Key 的整份环境交给它）。 */
const CLEANER_ENV = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP'];
export function cleanerEnv(parent = process.env) {
  const env = { ELECTRON_RUN_AS_NODE: '1' };
  const wanted = new Set(CLEANER_ENV.map((n) => n.toUpperCase()));
  for (const [name, value] of Object.entries(parent)) if (wanted.has(name.toUpperCase()) && value !== undefined) env[name] = value;
  return env;
}

/** 清理小进程跑的代码：一直等到本进程退出（数据核心关库），再删目录；删不掉（文件还被占着）就每秒重试，最多 20 次。 */
export function cleanerCode(pid, dir) {
  return `
    const { rmSync, existsSync } = require('node:fs');
    const pid = ${Number(pid)};
    const dir = ${JSON.stringify(dir)};
    const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
    let tries = 0;
    const remove = () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
      if (existsSync(dir) && ++tries < 20) setTimeout(remove, 1000);
    };
    const wait = () => (alive() ? setTimeout(wait, 1000) : setTimeout(remove, 1500));
    wait();`;
}

/** 本进程退出以后再删这个目录：起一个独立的小进程等着（审查第 2 轮第 4、9 条）。 */
export function cleanAfterExit(dir, spawnFn = spawn) {
  try {
    const child = spawnFn(process.execPath, ['-e', cleanerCode(process.pid, dir)], {
      detached: true, stdio: 'ignore', windowsHide: true, env: cleanerEnv(),
    });
    // 异步启动失败只会以 error 事件报出来：接住，目录和进程号标记留给下次 cleanStaleRunDirs
    child.on?.('error', () => {});
    child.unref?.();
  } catch { /* 起不来就留给下次 cleanStaleRunDirs */ }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 用户目录的正则：按段拼，段与段之间认任意多个 \ 或 /（审查第 2 轮第 8 条：JSON 转义的 \\、正反斜杠混用），
 * 盘符也认 /c/ 写法，段名也认 URL 编码（空格写成 %20）；后面必须是分隔符、引号、空白或结尾。
 */
export function homeRegex(home = homedir()) {
  const parts = String(home).split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const drive = /^[A-Za-z]:$/.test(parts[0]) ? parts.shift() : null;
  const sep = String.raw`(?:\\+|/+)`;
  const seg = (p) => `(?:${[...new Set([p, encodeURI(p)])].map(escapeRe).join('|')})`;
  const prefix = drive ? `(?:${escapeRe(drive)}|/${drive[0]})` : '';
  // 复审派活单 22 改坏的第 2 条：后面跟冒号（报错里的「路径: 原因」）、反引号也算结束
  return new RegExp(`${prefix}${sep}${parts.map(seg).join(sep)}(?=$|[\\\\/'"\`\\s,;:)\\]])`, 'gi');
}
const HOME_RE = homeRegex();

/** 出错文字里的本机用户目录换成 ~。 */
export function scrubHome(text, re = HOME_RE) {
  const s = String(text);
  return re ? s.replace(re, '~') : s;
}
