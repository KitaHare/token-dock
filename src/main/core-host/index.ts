// 数据核心进程（Electron utilityProcess）的入口：建库、建导入器和额度服务，把小条数据发回主进程。
// 首次导入几个 GB 的日志也不会卡住界面（第 01 轮 PLAN.md 2.7）。
import { getOverview, getTrends, usedModels } from '../../core/analytics/dashboard';
import { getActiveSessions } from '../../core/analytics/sessions';
import { AntigravityIngest } from '../../core/ingest/antigravity';
import { AntigravitySummaries } from '../../core/ingest/antigravity-summaries';
import { CodexTitles } from '../../core/ingest/codex-titles';
import { IngestEngine } from '../../core/ingest/engine';
import { createGuardedHttp } from '../../core/net/guarded-fetch';
import { PricingService } from '../../core/pricing';
import { createCodexAppServerCache, parseCodexAppServerRateLimits, type CodexAppServerCache } from '../../core/providers/codex-quota';
import { QuotaService } from '../../core/providers/quota-service';
import { ResetCreditService, parseCodexResetCredits } from '../../core/providers/reset-credits';
import { UsageStore } from '../../core/storage/usage-store';
import type { Settings } from '../../shared/contracts';
import { rawRequest } from '../net/raw-request';
import { listAntigravityServers, readDeepSeekKey } from '../platform';
import { setDeepSeekKeyInjected } from '../deepseek-key';
import { readCodexRateLimits } from './codex-appserver';
import { CoreHost } from './host';
import type { FromCore, ToCore } from './protocol';

// 第 06 轮实测通过（evidence/round-06/spike-report.md）；以后发现标题不可靠，改成 false 就关掉 R-022。
const GEMINI_SESSIONS = true;

const port = process.parentPort;
let host: CoreHost | null = null;
let store: UsageStore | null = null;
let settingsSink: ((s: Settings) => void) | null = null;
let codexCache: CodexAppServerCache | null = null;
let forceCodexLive = false;

function send(msg: FromCore): void {
  port.postMessage(msg);
}

port.on('message', (e: { data: ToCore }) => {
  const msg = e.data;
  if (msg.type === 'init' && !host) {
    const { paths, settings } = msg;
    setDeepSeekKeyInjected(msg.deepseekKeyInjected);
    store = UsageStore.open(paths.db);
    const http = createGuardedHttp(rawRequest);
    const engine = new IngestEngine({ store, roots: { claudeProjects: paths.claudeProjects, codexRoots: paths.codexRoots } });
    let current = settings;
    // 共享本机 codex app-server 的额度查询：启动、手动刷新以及每 2 分钟查一次（含失败冷却），同时供 5 小时/周额度和重置卡复用
    const CODEX_LIVE_EVERY_MS = 2 * 60_000;
    const cache = createCodexAppServerCache(() => readCodexRateLimits(), CODEX_LIVE_EVERY_MS);
    codexCache = cache;
    const quota = new QuotaService({
      store,
      claudeDir: paths.claudeQuotaDir,
      claudeConfigFile: paths.claudeConfigFile,
      codexRoots: paths.codexRoots,
      codexLive: async (latestLogAt) => {
        const now = Date.now();
        // 本地 rollout 日志最近 2 分钟刚更新且非手动刷新时，直接用日志即可，不额外拉起子进程
        const force = forceCodexLive;
        forceCodexLive = false;
        if (!force && latestLogAt !== null && now - latestLogAt < CODEX_LIVE_EVERY_MS) return null;
        // 手动刷新入口已先 invalidate()；这里用 cache.read()，即使重置卡分支先完成也能复用本轮结果
        const { raw, at } = await cache.read();
        return raw === null ? null : parseCodexAppServerRateLimits(raw, at);
      },
      gemini: { hubDir: paths.antigravityHubDir, http, listServers: listAntigravityServers },
      deepseek: { http, getApiKey: readDeepSeekKey },
      isEnabled: (id) => current.shown[id],
    });
    // ---- 第二期 ----
    const log = (line: string) => send({ type: 'log', line });
    const s = store;
    const pricing = new PricingService({ http, cacheFile: paths.pricingCache, store: s, now: Date.now, log });
    // Q-001：实测 A 通过（evidence/round-04/spike-a-antigravity.md），Gemini 计入；核实不了时把这里改成 false 走退路
    const gemini = { included: true, reason: null };
    const summaries = GEMINI_SESSIONS ? new AntigravitySummaries({ store: s, file: paths.antigravitySummaries, log }) : undefined;
    const antigravity = new AntigravityIngest({
      store: s, dir: paths.antigravityConversations, log,
      ...(summaries ? { conversationIdle: (id: string) => summaries.isIdle(id) } : {}),
    });
    host = new CoreHost(
      {
        store,
        ingest: engine,
        quota,
        emit: (snapshot) => send({ type: 'snapshot', snapshot }),
        log,
        pricing,
        analytics: {
          overview: () => getOverview({ store: s, pricing, now: Date.now, gemini }),
          trends: (query) => getTrends({ store: s, pricing, now: Date.now, gemini }, query),
          usedModels: () => usedModels(s),
          sessions: (tool, now) => getActiveSessions(s, pricing, tool, now),
        },
        antigravity,
        antigravitySummaries: summaries,
        codexTitles: new CodexTitles({ store: s, file: paths.codexSessionIndex, log }),
        // 重置卡（R-021）：这次只接 GPT（本机 Codex 的 app-server）；Claude、Gemini 先留入口
        resets: new ResetCreditService({
          store: s,
          now: Date.now,
          log,
          sources: {
            codex: async () => {
              const { raw, at } = await cache.read(false);
              return raw === null ? null : parseCodexResetCredits(raw, at);
            },
            claude: null,
            gemini: null,
          },
        }),
        pricingChanged: () => send({ type: 'pricingChanged' }),
        geminiIncluded: gemini.included,
        geminiSessions: GEMINI_SESSIONS,
      },
      settings,
    );
    const h = host;
    const update = (s: Settings) => {
      current = s;
      h.updateSettings(s);
    };
    settingsSink = update;
    void host.start();
    return;
  }
  if (msg.type === 'settings') settingsSink?.(msg.settings);
  if (msg.type === 'query' && host) {
    const id = msg.id;
    host.query(msg.query).then(
      (result) => send({ type: 'queryDone', id, ok: true, result }),
      () => send({ type: 'queryDone', id, ok: false }),
    );
  }
  if (msg.type === 'refresh' && host) {
    const id = msg.id;
    codexCache?.invalidate();
    forceCodexLive = true;
    host.refreshNow().then(
      (ok) => send({ type: 'refreshDone', id, ok }),
      () => send({ type: 'refreshDone', id, ok: false }),
    );
  }
  if (msg.type === 'shutdown') {
    host?.stop();
    try {
      store?.close();
    } catch {
      // 退出时关库失败不要紧（WAL 下次打开会恢复）
    }
    process.exit(0);
  }
});
