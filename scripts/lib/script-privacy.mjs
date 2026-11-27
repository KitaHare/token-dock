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

/** 本进程退出（数据核心关库）以后再删这个目录：起一个独立的小进程等着，最多等 2 分钟。 */
export function cleanAfterExit(dir) {
  const code = `
    const { rmSync } = require('node:fs');
    const pid = ${process.pid};
    const dir = ${JSON.stringify(dir)};
    const t0 = Date.now();
    const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
    const tick = () => {
      if (alive() && Date.now() - t0 < 120000) return setTimeout(tick, 500);
      setTimeout(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} }, 1500);
    };
    tick();`;
  try {
    const child = spawn(process.execPath, ['-e', code], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.unref();
  } catch { /* 起不来就留给下次 cleanStaleRunDirs */ }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const home = homedir();
const forward = home.replace(/\\/g, '/');
const HOME_RE = home
  ? new RegExp([home, forward, encodeURI(forward), `/${forward}`].map(escapeRe).join('|'), 'gi')
  : null;

/** 出错文字里的本机用户目录换成 ~。 */
export function scrubHome(text) {
  const s = String(text);
  return HOME_RE ? s.replace(HOME_RE, '~') : s;
}
