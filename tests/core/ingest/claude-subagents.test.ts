import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { getActiveSessions } from '../../../src/core/analytics/sessions';
import { IngestEngine } from '../../../src/core/ingest/engine';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { claudeReply, jsonl, makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

it('导入子代理文件时单独记会话，根的上下文保留，用量仍归根', async () => {
  const directory = makeTempDirectory();
  const store = UsageStore.open(':memory:');
  try {
    const now = Date.now();
    const firstTs = now - 180_000;
    const project = join(directory, 'fixture-project');
    const agents = join(project, 'parent', 'subagents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(project, 'parent.jsonl'), jsonl(
      { type: 'custom-title', sessionId: 'parent', customTitle: '修用量查询' },
      claudeReply(firstTs, 'parent', 'root-reply', {
        model: 'claude-root',
        usage: { input_tokens: 70_000, cache_creation_input_tokens: 5000, cache_read_input_tokens: 5000, output_tokens: 10 },
      }),
    ));
    writeFileSync(join(agents, 'agent-first.jsonl'), jsonl(
      claudeReply(now - 200, 'parent', 'agent-reply', {
        model: 'claude-agent', usage: { input_tokens: 100_000, output_tokens: 2 },
      }),
    ));
    writeFileSync(join(agents, 'agent-second.jsonl'), jsonl({
      ...claudeReply(now - 100, 'parent', 'agent-no-id', {
        model: 'claude-agent', usage: { input_tokens: 80_000, output_tokens: 11 },
      }),
      sessionId: undefined,
    }));
    const engine = new IngestEngine({
      store, roots: { claudeProjects: directory, codexRoots: [] }, now: () => now, recentSince: () => firstTs - 1,
    });
    expect((await engine.pollActive()).eventsInserted).toBe(3);
    expect(store.sessionsActiveSince(firstTs)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: 'parent', parentSessionId: null, contextTokens: 80_000, lastTs: firstTs, lastModel: 'claude-root',
      }),
      expect.objectContaining({ sessionId: 'agent-first', parentSessionId: 'parent', contextTokens: 100_000 }),
      expect.objectContaining({ sessionId: 'agent-second', parentSessionId: 'parent', contextTokens: 80_000 }),
    ]));
    expect(getActiveSessions(store, null, 'claude', now)).toEqual({
      total: 1,
      list: [{
        sessionId: 'parent', title: '修用量查询', startedAt: new Date(firstTs).toISOString(), modelsCount: 2,
        primaryModel: 'claude-agent', subagents: 2, lastActiveAt: new Date(now - 100).toISOString(),
        isRunning: true, totalTokens: 260_023, contextPercent: 40, tokensPerSecond: 0,
      }],
    });
  } finally {
    store.close();
    removeTempDirectory(directory);
  }
});
