// 数据核心进程（Electron utilityProcess）的入口：建库、建导入器和额度服务，把小条数据发回主进程。
// 首次导入几个 GB 的日志也不会卡住界面（第 01 轮 PLAN.md 2.7）。
import { getOverview, getShare, getTrends, usedModels } from '../../core/analytics/dashboard';
import { getActiveSessions } from '../../core/analytics/sessions';
import { AntigravityIngest } from '../../core/ingest/antigravity';
import { AntigravitySummaries } from '../../core/ingest/antigravity-summaries';
import { DshSessionsIngest } from '../../core/ingest/dsh';
import { GrokIngest } from '../../core/ingest/grok';
import { ZedThreadsIngest } from '../../core/ingest/zed-threads';
import { CodexTitles } from '../../core/ingest/codex-titles';
import { IngestEngine } from '../../core/ingest/engine';
import { createGuardedHttp } from '../../core/net/guarded-fetch';
import { PricingService } from '../../core/pricing';
import { readGrokQuota } from '../../core/providers/grok-quota';
import { QuotaService } from '../../core/providers/quota-service';
import { ResetCreditService, parseCodexResetCredits } from '../../core/providers/reset-credits';
import { UsageStore } from '../../core/storage/usage-store';
import type { Settings } from '../../shared/contracts';
import { rawRequest } from '../net/raw-request';
import { listAntigravityServers, readDeepSeekKey } from '../platform';
import { setDeepSeekKeyInjected } from '../deepseek-key';
import { readCodexRateLimits, setCodexClientVersion } from './codex-appserver';
import { readGrokUsage, stopGrokUsage } from './grok-usage';
import { CoreHost } from './host';
import type { FromCore, ToCore } from './protocol';

// 第 06 轮实测通过（evidence/round-06/spike-report.md）；以后发现标题不可靠，改成 false 就关掉 R-022。
const GEMINI_SESSIONS = true;

const port = process.parentPort;
let host: CoreHost | null = null;
let store: UsageStore | null = null;
let settingsSink: ((s: Settings) => void) | null = null;

function send(msg: FromCore): void {
  port.postMessage(msg);
}

port.on('message', (e: { data: ToCore }) => {
  const msg = e.data;
  if (msg.type === 'init' && !host) {
    const { paths, settings } = msg;
    setDeepSeekKeyInjected(msg.deepseekKeyInjected);
    setCodexClientVersion(msg.appVersion);
    store = UsageStore.open(paths.db);
    const http = createGuardedHttp(rawRequest);
    const engine = new IngestEngine({ store, roots: { claudeProjects: paths.claudeProjects, codexRoots: paths.codexRoots } });
    let current = settings;
    const quota = new QuotaService({
      store,
      claudeDir: paths.claudeQuotaDir,
      claudeConfigFile: paths.claudeConfigFile,
      codexRoots: paths.codexRoots,
      codexRollouts: () => engine.codexRollouts(),
      gemini: { hubDir: paths.antigravityHubDir, http, listServers: listAntigravityServers },
      deepseek: { http, getApiKey: readDeepSeekKey },
      harnessQuota: { grok: () => readGrokQuota({ readUsage: () => readGrokUsage() }, Date.now) },
      isEnabled: (id) => current.shown[id] === true,
    });
    // ---- 第二期 ----
    const log = (line: string) => send({ type: 'log', line });
    const s = store;
    const pricing = new PricingService({ http, cacheFile: paths.pricingCache, store: s, now: Date.now, log });
    // Q-001：实测 A 通过（evidence/round-04/spike-a-antigravity.md），Gemini 计入；核实不了时把这里改成 false 走退路
    const gemini = { included: true, reason: null };
    const summaries = GEMINI_SESSIONS ? new AntigravitySummaries({ store: s, file: paths.antigravitySummaries, log }) : undefined;
    const antigravity = new AntigravityIngest({
      store: s, dir: [paths.antigravityConversations, paths.antigravityAcpConversations, paths.antigravityCliConversations], log,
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
          overview: () => {
            const data = getOverview({ store: s, pricing, now: Date.now, gemini });
            s.shrinkMemory();
            return data;
          },
          trends: (query) => {
            const data = getTrends({ store: s, pricing, now: Date.now, gemini }, query);
            s.shrinkMemory();
            return data;
          },
          share: (range, custom) => {
            const data = getShare({ store: s, pricing, now: Date.now, gemini }, range, custom);
            s.shrinkMemory();
            return data;
          },
          usedModels: () => usedModels(s),
          // Gemini 每个会话的速率和小条的 tok/s 一样，按导入时看到的输出摊算
          sessions: (tool, now) => getActiveSessions(s, pricing, tool, now, tool === 'antigravity' ? antigravity.recentOutputBySession(now) : undefined),
        },
        antigravity,
        antigravitySummaries: summaries,
        codexTitles: new CodexTitles({ store: s, file: paths.codexSessionIndex, log }),
        zed: new ZedThreadsIngest({ store: s, file: paths.zedThreads, log }),
        dsh: new DshSessionsIngest({ store: s, dir: paths.dshSessions, log }),
        harnesses: { grok: new GrokIngest({ store: s, home: paths.grokHome, log }) },
        // 重置卡（R-021）：这次只接 GPT（本机 Codex 的 app-server）；Claude、Gemini 先留入口
        resets: new ResetCreditService({
          store: s,
          now: Date.now,
          log,
          sources: {
            codex: async () => {
              const result = await readCodexRateLimits();
              return result === null ? null : parseCodexResetCredits(result, Date.now());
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
  if (msg.type === 'power') host?.setActive(msg.active);
  if (msg.type === 'query' && host) {
    const id = msg.id;
    host.query(msg.query).then(
      (result) => send({ type: 'queryDone', id, ok: true, result }),
      () => send({ type: 'queryDone', id, ok: false }),
    );
  }
  if (msg.type === 'refresh' && host) {
    const id = msg.id;
    host.refreshNow().then(
      (result) => send({ type: 'refreshDone', id, ...result }),
      () => send({ type: 'refreshDone', id, ok: false, pending: false }),
    );
  }
  if (msg.type === 'shutdown') {
    host?.stop();
    stopGrokUsage();
    try {
      store?.close();
    } catch {
      // 退出时关库失败不要紧（WAL 下次打开会恢复）
    }
    process.exit(0);
  }
});
