// 开发用：用单独的数据目录跑一次 TokenDock，打印每家的状态和原因后退出（不打印 Key、令牌）。
// 用法（先 npm run build）：npx electron scripts/print-status.mjs
import { app } from 'electron';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const tmp = mkdtempSync(join(tmpdir(), 'tokendock-snap-'));
// 隐私审计第 10 条：上次留下的临时数据目录（里面有真实用量的副本）先清掉
for (const name of readdirSync(tmpdir())) {
  if (name.startsWith('tokendock-snap-') && join(tmpdir(), name) !== tmp) {
    try { rmSync(join(tmpdir(), name), { recursive: true, force: true }); } catch { /* 被占用就下次再清 */ }
  }
}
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
