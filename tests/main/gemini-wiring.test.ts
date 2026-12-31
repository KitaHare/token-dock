import { EventEmitter } from 'node:events';
import { mkdirSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { setCodexClientVersion } from '../../src/main/core-host/codex-appserver';
import type { CoreHost } from '../../src/main/core-host/host';
import type { CorePaths, ToCore } from '../../src/main/core-host/protocol';
import { DEFAULT_SETTINGS } from '../../src/shared/contracts';
import { makeTempDirectory, removeTempDirectory } from '../fixtures/usage/fixtures';

vi.mock('../../src/main/net/raw-request', () => ({ rawRequest: vi.fn() }));
vi.mock('../../src/main/win32/processes', () => ({ listAntigravityServers: async () => [] }));
vi.mock('../../src/main/win32/registry', () => ({ readDeepSeekKey: () => null }));
vi.mock('../../src/main/core-host/codex-appserver', () => ({ readCodexRateLimits: async () => null, setCodexClientVersion: vi.fn() }));

function stepMetadata(ts: number): Buffer {
  const timestamp = [8]; // Timestamp.seconds 的 varint 标签
  let seconds = Math.floor(ts / 1000);
  while (seconds >= 128) {
    timestamp.push(seconds % 128 + 128);
    seconds = Math.floor(seconds / 128);
  }
  timestamp.push(seconds);
  return Buffer.from([10, timestamp.length, ...timestamp]);
}

it.each(['应用', 'CLI'])('只有 Antigravity %s 的对话库时也统计用量，IDLE 会话写入新步骤后才出现在 Gemini 卡片', async (source) => {
  // 入口在加载时绑定 parentPort，每个用例分别启动数据核心。
  vi.resetModules();
  const { CoreHost: Host } = await import('../../src/main/core-host/host');
  const start = new Date(2026, 10, 26, 12).getTime();
  const dir = makeTempDirectory();
  const paths: CorePaths = {
    db: join(dir, 'usage.db'),
    claudeProjects: join(dir, 'claude-projects'),
    codexRoots: [],
    claudeQuotaDir: join(dir, 'claude-quota'),
    claudeConfigFile: join(dir, 'claude.json'),
    antigravityHubDir: join(dir, 'hub'),
    antigravityConversations: join(dir, 'conversations'),
    antigravityAcpConversations: join(dir, 'acp-conversations'),
    antigravityCliConversations: join(dir, 'cli-conversations'),
    antigravitySummaries: join(dir, 'conversation_summaries.db'),
    zedThreads: join(dir, 'zed-threads.db'),
    dshSessions: join(dir, 'dsh-sessions'),
    grokHome: join(dir, 'grok'),
    pricingCache: join(dir, 'pricing-cache.json'),
    codexSessionIndex: join(dir, 'session_index.jsonl'),
  };
  const conversations = source === 'CLI' ? paths.antigravityCliConversations : paths.antigravityConversations;
  mkdirSync(conversations);
  const dbPath = join(conversations, 'old.db');
  const conversation = new DatabaseSync(dbPath);
  const summaries = new DatabaseSync(paths.antigravitySummaries);
  const port = Object.assign(new EventEmitter(), { postMessage: () => {} });
  const send = (data: ToCore) => port.emit('message', { data });
  const originalPort = Object.getOwnPropertyDescriptor(process, 'parentPort');
  const startup = vi.spyOn(Host.prototype, 'start');
  vi.useFakeTimers();
  vi.setSystemTime(start);
  Object.defineProperty(process, 'parentPort', { configurable: true, value: port });
  try {
    conversation.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    const insert = conversation.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
    insert.run(0, 132, 1, stepMetadata(start - 420_000));
    // metadata 第 9 号字段记录模型编号 1、输入 10、输出 2。
    const usage = Buffer.from([74, 6, 8, 1, 16, 10, 24, 2]);
    insert.run(1, 15, 3, Buffer.concat([stepMetadata(start - 180_000), usage]));
    summaries.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, status TEXT
      );
      INSERT INTO conversation_summaries VALUES ('old', '合成任务', '', 'CASCADE_RUN_STATUS_RUNNING');
    `);

    await import('../../src/main/core-host/index');
    send({ type: 'init', settings: DEFAULT_SETTINGS, paths, deepseekKeyInjected: false, appVersion: '1.2.3' });
    expect(setCodexClientVersion).toHaveBeenCalledWith('1.2.3');
    const host = startup.mock.contexts[0] as CoreHost;
    await startup.mock.results[0]?.value;
    await host.backfillDone;
    await host.refreshNow();
    const geminiCard = () => host.snapshot().providers.find(({ id }) => id === 'gemini');
    expect(geminiCard()).toMatchObject({ today: { tokens: 12 }, activeSessions: 0, sessions: [] });

    summaries.exec("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'");
    for (const elapsed of [6_000, 51_000]) {
      vi.setSystemTime(start + elapsed);
      const { atime, mtimeMs } = statSync(dbPath);
      utimesSync(dbPath, atime, new Date(mtimeMs - 60_000));
      await host.refreshNow();
      expect(geminiCard()).toMatchObject({ activeSessions: 0, sessions: [] });
    }

    vi.setSystemTime(start + 57_000);
    insert.run(2, 132, 9, stepMetadata(start + 56_000));
    await host.refreshNow();
    expect(geminiCard()).toMatchObject({
      today: { tokens: 12 }, activeSessions: 1, sessions: [{ sessionId: 'old', title: '合成任务', totalTokens: 12 }],
    });
  } finally {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      send({ type: 'shutdown' });
    } finally {
      exit.mockRestore();
      startup.mockRestore();
      if (originalPort) Object.defineProperty(process, 'parentPort', originalPort);
      else Reflect.deleteProperty(process, 'parentPort');
      vi.useRealTimers();
      summaries.close();
      conversation.close();
      removeTempDirectory(dir);
    }
  }
});
