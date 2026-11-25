// 数据核心进程（Electron utilityProcess）的入口：建库、建导入器和额度服务，把小条数据发回主进程。
// 首次导入几个 GB 的日志也不会卡住界面（第 01 轮 PLAN.md 2.7）。
import { IngestEngine } from '../../core/ingest/engine';
import { createGuardedHttp } from '../../core/net/guarded-fetch';
import { QuotaService } from '../../core/providers/quota-service';
import { UsageStore } from '../../core/storage/usage-store';
import type { Settings } from '../../shared/contracts';
import { rawRequest } from '../net/raw-request';
import { listAntigravityServers } from '../win32/processes';
import { setDeepSeekKeyInjected } from '../deepseek-key';
import { readDeepSeekKey } from '../win32/registry';
import { CoreHost } from './host';
import type { FromCore, ToCore } from './protocol';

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
    store = UsageStore.open(paths.db);
    const http = createGuardedHttp(rawRequest);
    const engine = new IngestEngine({ store, roots: { claudeProjects: paths.claudeProjects, codexRoots: paths.codexRoots } });
    let current = settings;
    const quota = new QuotaService({
      store,
      claudeDir: paths.claudeQuotaDir,
      claudeConfigFile: paths.claudeConfigFile,
      codexRoots: paths.codexRoots,
      gemini: { hubDir: paths.antigravityHubDir, http, listServers: listAntigravityServers },
      deepseek: { http, getApiKey: readDeepSeekKey },
      isEnabled: (id) => current.shown[id],
    });
    host = new CoreHost(
      {
        store,
        ingest: engine,
        quota,
        emit: (snapshot) => send({ type: 'snapshot', snapshot }),
        log: (line) => send({ type: 'log', line }),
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
  if (msg.type === 'refresh' && host) {
    const id = msg.id;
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
