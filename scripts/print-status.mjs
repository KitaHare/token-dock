// 开发用：用单独的数据目录跑一次 TokenDock，打印每家的状态和原因后退出（不打印 Key、令牌）。
// 用法（先 npm run build）：npx electron scripts/print-status.mjs
import { app } from 'electron';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanAfterExit, cleanStaleRunDirs, makeRunDir } from './lib/script-privacy.mjs';
// 隐私审计第 10 条、审查第 1 轮第 4 条：临时数据目录里有真实用量的副本。只清建它的进程已经退出的旧目录；
// 这次的目录等本进程退出、数据核心关库以后再删
const tmp = makeRunDir('tokendock-snap-');
cleanStaleRunDirs('tokendock-snap-', tmp);
cleanAfterExit(tmp);
app.setPath('userData', join(tmp, 'u'));
process.env.TOKENDOCK_DATA_DIR = join(tmp, 'data');
process.env.TOKENDOCK_TEST_HOOK = '1';
// 顶层 await 会拖住 ready 事件，所以等 ready 之后再加载
app.whenReady().then(async () => {
await import(pathToFileURL(resolve(import.meta.dirname, '../out/main/index.js')).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 100; i++) {
  const s = globalThis.__tokendock?.wm.getSnapshot();
  if (s && s.providers.every((p) => p.status !== 'loading')) {
    for (const p of s.providers) console.log(p.id, p.status, p.issue, JSON.stringify(p.notice), p.updatedAt, 'plan=' + p.plan);
    break;
  }
  await sleep(200);
}
app.quit();
});
