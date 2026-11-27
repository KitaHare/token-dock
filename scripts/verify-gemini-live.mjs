// 第 06 轮实时核对（PLAN.md 2.5）：用真实日志在单独的数据目录里跑 TokenDock，每秒记一次小条的会话数、每秒 token 数
// 和 Gemini 卡片的运行中会话；同时每秒看一次 Antigravity 对话库的 -shm 有没有被成批改动（TokenDock 每次打开库都会改它）。
// 用法（先 npm run build）：npx electron scripts/verify-gemini-live.mjs [最多分钟]
// 配合：同时派一次 Gemini（tools/gemini.ps1），并用 evidence/round-06/spike_watch.py 记下用量出现的时间。
// 只记标题有几个字；派活对话的标题（脚本传进去的，不是用户内容）照记，方便对照。结果写进 evidence/round-06/live.jsonl。
import { app } from 'electron';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');
const OUT = resolve(appDir, '../evidence/round-06');
mkdirSync(OUT, { recursive: true });
const outFile = join(OUT, 'live.jsonl');
const tmp = mkdtempSync(join(tmpdir(), 'tokendock-live-'));
// 隐私审计第 10 条：上次留下的临时数据目录（里面有真实用量的副本）先清掉
for (const name of readdirSync(tmpdir())) {
  if (name.startsWith('tokendock-live-') && join(tmpdir(), name) !== tmp) {
    try { rmSync(join(tmpdir(), name), { recursive: true, force: true }); } catch { /* 被占用就下次再清 */ }
  }
}
app.setPath('userData', join(tmp, 'userData'));
process.env.TOKENDOCK_DATA_DIR = join(tmp, 'data');
process.env.TOKENDOCK_TEST_HOOK = '1';

const maxMin = Number(process.argv.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 15);
const agentsLog = resolve(appDir, '../../../logs/agents.log');
const convDir = join(homedir(), '.gemini', 'antigravity', 'conversations');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (rec) => appendFileSync(outFile, JSON.stringify({ t: new Date().toISOString(), ...rec }) + '\n');

/** 这次核对开始以后才派出的 Gemini 对话：id → 标题（派活脚本传进去的） */
function dispatched(fromSize) {
  const text = readFileSync(agentsLog).subarray(fromSize).toString('utf8');
  const titles = new Map();
  for (const m of text.matchAll(/gemini start ([0-9a-f-]{36}) model=\S+ title=(.*?) task=/g)) titles.set(m[1], m[2]);
  return { titles, done: /gemini (done|FAILED)/.test(text) };
}

/** 同时跑的观察脚本（evidence/round-06/spike_watch.py）盯过的对话 id：派活对话和它的子对话。它每秒只读打开这些库，会改它们的 -shm。 */
const watchFile = join(OUT, 'spike-watch-live.jsonl');
function watchedIds() {
  try {
    return new Set([...readFileSync(watchFile, 'utf8').matchAll(/"conversation_id": "([0-9a-f-]{36})"/g)].map((m) => m[1]));
  } catch {
    return new Set();
  }
}

function shmStamps() {
  const out = new Map();
  for (const n of readdirSync(convDir)) if (n.endsWith('.db-shm')) {
    try { out.set(n, statSync(join(convDir, n)).mtimeMs); } catch { /* 删掉了 */ }
  }
  return out;
}

app.whenReady().then(async () => {
  const logStart = statSync(agentsLog).size;
  write({ start: true, maxMin });
  await import(pathToFileURL(join(appDir, 'out/main/index.js')).href);
  let hook = null;
  for (let i = 0; i < 300 && !hook; i++) { hook = globalThis.__tokendock ?? null; await sleep(100); }
  if (!hook) { write({ error: '没拿到测试钩子' }); app.exit(1); return; }

  const t0 = Date.now();
  let doneAt = null;
  let lastShm = shmStamps();
  let prevKey = '';
  while (Date.now() - t0 < maxMin * 60_000) {
    await sleep(1000);
    const { titles, done } = dispatched(logStart);
    if (done && doneAt === null) doneAt = Date.now();
    if (doneAt !== null && Date.now() - doneAt > 160_000) break;

    // -shm 变动（审查第 1 轮第 6 条）：派活对话自己的库不算，别的库每秒单独记数。
    // 一次有 5 个以上同时变 = 有程序把库全打开了一遍（旧版 TokenDock 每 30 秒一次）；
    // 不在这种成批变动前后 2 秒里的零星变动，才可能是这个新版实例打开了空闲的库，事后核对应为 0
    // 派活对话的库在整个核对期间都不算：同时跑的 evidence/round-06/spike_watch.py 每秒都会只读打开它（这会改它的 -shm），
    // 这里分不清是谁开的。它空闲时新版开没开库，由单元测试（指纹没变不开库）证明（复审派活单 12 第 6 条，主控判断）。
    // 某个库的 -shm 第一次出现也算一次变动（审查第 2 轮第 6 条）
    // 复审派活单 14 第 7 条：观察脚本还会打开派活对话的子对话库，所以它记录里出现过的对话都排除
    const shm = shmStamps();
    const mine = [...new Set([...titles.keys(), ...watchedIds()])];
    const changedNames = [...shm].filter(([n, v]) => lastShm.get(n) !== v && !mine.some((id) => n.startsWith(id))).map(([n]) => n);
    const changed = changedNames.length;
    lastShm = shm;

    const s = hook.wm.getSnapshot();
    if (!s) continue;
    const card = (id) => s.providers.find((p) => p.id === id);
    const gem = card('gemini');
    const sessions = (gem?.sessions ?? []).map((x) => ({
      id8: x.sessionId.slice(0, 8),
      // 隐私审计第 8 条：不记标题原文，只记派活对话的标题和派活时传进去的是否一致
      titleMatches: titles.has(x.sessionId) ? x.title === titles.get(x.sessionId) : undefined,
      titleLen: x.title === null ? null : [...x.title].length,
      modelsCount: x.modelsCount, primaryModel: x.primaryModel, subagents: x.subagents,
      totalTokens: x.totalTokens, contextPercent: x.contextPercent, lastActiveAt: x.lastActiveAt,
    }));
    const rec = {
      running: s.runningSessions, tps: s.tokensPerSecond, backfill: s.backfill?.percent ?? null,
      geminiSessionsIncluded: s.geminiSessionsIncluded,
      byCard: { claude: card('claude')?.activeSessions ?? null, codex: card('codex')?.activeSessions ?? null, gemini: gem?.activeSessions ?? null },
      gemini: sessions, shmBatch: changed >= 5 ? changed : 0,
      shmIdle: changed > 0 && changed < 5 ? changedNames.map((n) => n.slice(0, 8)) : [],
    };
    const key = JSON.stringify({ ...rec, shmBatch: 0, shmIdle: [] });
    if (key !== prevKey || changed > 0) { write(rec); prevKey = key; }
  }
  write({ end: true, doneAt: doneAt && new Date(doneAt).toISOString() });
  app.exit(0);
});
