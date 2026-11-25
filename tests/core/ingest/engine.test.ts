import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDockMetrics } from '../../../src/core/analytics/dock-metrics';
import { IngestEngine, type IngestRoots } from '../../../src/core/ingest/engine';
import { UsageStore } from '../../../src/core/storage/usage-store';
import {
  claudeReply, codexCount, codexMeta, codexRecord, codexTurn, jsonl, makeTempDirectory, privateValues,
  removeTempDirectory,
} from '../../fixtures/usage/fixtures';

const now = +new Date(2026, 10, 25, 12);
const todayStart = +new Date(2026, 10, 25);
const recentSince = +new Date(2026, 10, 24);
const monthStart = +new Date(2026, 10, 1);
const oldTime = +new Date(2026, 10, 20, 12);
const staleMtime = new Date(oldTime);
const ts = now - 90_000;
const today = ['2026', '11', '25'];
const yesterday = ['2026', '11', '24'];
const oldDate = ['2026', '11', '20'];

function writeLog(file: string, data: string | Buffer, mtime?: Date): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  if (mtime) utimesSync(file, mtime, mtime);
}

describe('IngestEngine', () => {
  let directory: string;
  let databaseFile: string;
  let roots: IngestRoots;
  let archived: string;
  let sessions: string;
  let store: UsageStore;
  let engine: IngestEngine;

  function createEngine(target: UsageStore): IngestEngine {
    return new IngestEngine({ store: target, roots, now: () => now, recentSince: () => recentSince });
  }

  function claudeFile(id: string): string {
    return join(roots.claudeProjects, 'fake-project', `${id}.jsonl`);
  }

  function codexFile(id: string, date = today): string {
    return join(sessions, ...date, `rollout-${date.join('-')}T00-00-00-${id}.jsonl`);
  }

  function expectPrivateValuesAbsent(): void {
    const dbFiles = readdirSync(directory).filter((name) => name === 'usage.db' || name === 'usage.db-wal');
    for (const file of dbFiles) {
      const bytes = readFileSync(join(directory, file));
      for (const value of Object.values(privateValues)) expect(bytes.includes(value)).toBe(false);
    }
  }

  beforeEach(() => {
    directory = makeTempDirectory();
    databaseFile = join(directory, 'usage.db');
    sessions = join(directory, 'sessions');
    archived = join(directory, 'archived_sessions');
    roots = { claudeProjects: join(directory, 'claude-projects'), codexRoots: [sessions, archived] };
    store = UsageStore.open(databaseFile);
    engine = createEngine(store);
  });

  afterEach(() => {
    store.close();
    removeTempDirectory(directory);
  });

  it('合并 Claude 在同一文件与跨文件的重复用量，保留缓存档位和标题', async () => {
    const reply = claudeReply(ts, 's-a', 'msg-a');
    const duplicate = {
      ...reply, timestamp: new Date(ts - 1).toISOString(), uuid: 'another-fixture-line',
      message: { ...reply.message, usage: { ...reply.message.usage, output_tokens: 17 } },
    };
    const title = '🛠'.repeat(49);
    writeLog(claudeFile('s-a'), jsonl(
      { type: 'custom-title', sessionId: 's-a', customTitle: title },
      reply,
      duplicate,
      {
        type: 'session-owner', sessionId: 's-a',
        accountUuid: privateValues.account, organizationUuid: privateValues.organization,
      },
      { type: 'user', sessionId: 's-a', message: { email: privateValues.email, text: privateValues.content } },
      claudeReply(ts + 100, 's-a', 'msg-synthetic', { model: '<synthetic>' }),
    ));
    writeLog(claudeFile('s-b'), jsonl(
      reply,
      claudeReply(ts + 50, 's-a', 'msg-b', {
        requestId: null, model: 'claude-fixture-next',
        usage: {
          input_tokens: 3, cache_creation_input_tokens: 7, cache_read_input_tokens: 5,
          output_tokens: 23, output_tokens_details: { thinking_tokens: 2 },
        },
      }),
    ));

    expect((await engine.pollActive()).eventsInserted).toBe(2);
    expect(store.sumByTool(0, now).claude).toEqual({
      uncachedInput: 5, cacheWrite5m: 11, cacheWrite1h: 5, cacheRead: 16,
      output: 40, reasoning: 5, total: 77, events: 2,
    });
    expect(store.sessionsActiveSince(ts)).toEqual([{
      tool: 'claude', sessionId: 's-a', parentSessionId: null, title: '🛠'.repeat(48),
      firstTs: ts - 1, lastTs: ts + 50, lastModel: 'claude-fixture-next', contextTokens: 15, contextLimit: null,
    }]);

    appendFileSync(claudeFile('s-a'), jsonl({
      type: 'custom-title', sessionId: 's-a', customTitle: `本地测试 ${privateValues.email}`,
    }));
    await engine.pollActive();
    expect(store.sessionsActiveSince(ts)[0]?.title).toBe('本地测试 …');
    expectPrivateValuesAbsent();
  });

  it('按 Codex 文件区分正式记录和累计事件，归档迁移与子代理归并保持总数', async () => {
    const modern = codexFile('modern');
    const legacy = codexFile('legacy');
    writeLog(modern, jsonl(
      codexMeta(ts - 5, 'modern'),
      codexTurn(ts - 4, 'codex-fixture'),
      codexCount(ts - 1, 200, { input_tokens: 190, output_tokens: 10 }),
      codexRecord(ts, 'modern', 'resp-modern', {
        input_tokens: 195, cached_input_tokens: 152, cache_write_input_tokens: 3,
        output_tokens: 19, reasoning_output_tokens: 7,
      }),
      codexCount(ts + 20, 214, { input_tokens: 260, output_tokens: 19 }),
    ));
    writeLog(legacy, jsonl(
      codexMeta(ts - 600, 'legacy'),
      codexTurn(ts - 500, 'codex-legacy-fixture'),
      codexCount(ts + 100, 120, {
        input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 4,
      }),
      codexCount(ts + 200, 180, {
        input_tokens: 55, cached_input_tokens: 20, output_tokens: 5, reasoning_output_tokens: 1,
      }),
      codexCount(ts + 300, 180, { input_tokens: 70, cached_input_tokens: 45, output_tokens: 5 }, 123_456),
    ));
    writeLog(codexFile('child'), jsonl(
      codexMeta(ts + 30, 'child', 'modern'),
      codexRecord(ts + 40, 'child', 'resp-child', {
        input_tokens: 10, cached_input_tokens: 15, cache_write_input_tokens: 2,
        output_tokens: 7, reasoning_output_tokens: 2,
      }),
    ));

    expect((await engine.pollActive()).eventsInserted).toBe(4);
    const sums = store.sumByTool(0, now);
    expect(sums.codex).toEqual({
      uncachedInput: 138, cacheWrite5m: 5, cacheWrite1h: 0, cacheRead: 227,
      output: 51, reasoning: 14, total: 421, events: 4,
    });
    expect(store.sessionsActiveSince(ts)).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'modern', lastTs: ts, contextTokens: 260, contextLimit: 475_000 }),
      expect.objectContaining({ sessionId: 'legacy', lastTs: ts + 200, contextTokens: 70, contextLimit: 123_456 }),
      expect.objectContaining({ sessionId: 'child', parentSessionId: 'modern', lastModel: 'unknown', lastTs: ts + 40 }),
    ]));

    const archivedModern = join(archived, ...today, basename(modern));
    mkdirSync(dirname(archivedModern), { recursive: true });
    renameSync(modern, archivedModern);
    renameSync(legacy, join(archived, basename(legacy)));

    expect((await engine.pollActive()).eventsInserted).toBe(0);
    expect(store.sumByTool(0, now)).toEqual(sums);
    expect(getDockMetrics(store, { now, todayStart, monthStart }).activeSessions.byTool.codex).toBe(2);

    const database = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      expect(database.prepare('SELECT sessionId FROM usage_events WHERE tool = ? AND key = ?')
        .get('codex', 'codex:resp-child')?.sessionId).toBe('modern');
    } finally {
      database.close();
    }
    expectPrivateValuesAbsent();
  });

  it('续读跨块正式记录时撤回该文件的旧版计数，保留其他来源的历史', async () => {
    const upgrading = codexFile('upgrading');
    writeLog(upgrading, jsonl(
      codexMeta(ts - 500, 'upgrading', 'shared-root'),
      codexCount(ts + 100, 1000, { input_tokens: 18, cached_input_tokens: 5, output_tokens: 7 }),
    ) + jsonl({ type: 'ignored' }).repeat(4998));
    writeLog(codexFile('still-legacy'), jsonl(
      codexMeta(ts - 500, 'still-legacy', 'shared-root'),
      codexCount(ts - 5, 1000, { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 }),
    ));
    await engine.pollActive();
    expect(store.sumByTool(0, now).codex).toMatchObject({ total: 28, events: 1 });

    store.close();
    store = UsageStore.open(databaseFile);
    engine = createEngine(store);
    const record = codexRecord(ts - 200, 'upgrading', 'resp-upgraded', {
      input_tokens: 20, cached_input_tokens: 2, output_tokens: 3,
    });
    appendFileSync(upgrading, jsonl({
      ...record, payload: { ...record.payload, unused: '伪数据'.repeat(120_000) },
    }));

    const stats = await engine.pollActive();
    expect(stats).toMatchObject({ eventsInserted: 1, badLines: 0 });
    expect(store.sumByTool(0, now).codex).toMatchObject({ total: 35, events: 2 });
    expect(store.sessionsActiveSince(ts - 100).map((session) => session.sessionId)).toEqual(['still-legacy']);

    const full = UsageStore.open(':memory:');
    try {
      await createEngine(full).runBackfill();
      expect(full.sumByTool(0, now)).toEqual(store.sumByTool(0, now));
    } finally {
      full.close();
    }
  });

  it('从完整换行续读且跳过坏 JSON，修改时间滞后、缩短和重写开头时仍正确', async () => {
    const path = claudeFile('s-partial');
    const first = jsonl(claudeReply(ts, 's-partial', 'msg-first'));
    const prefix = first + '{"type":"assistant","broken":\n' + '{outside-the-filter\n';
    const next = Buffer.from(jsonl(
      claudeReply(ts + 100, 's-partial', 'msg-next', { content: '测试跨字节续读' }),
    ).replace(/\n$/, '\r\n'));
    const split = next.indexOf(Buffer.from('测')) + 1;
    writeLog(path, Buffer.concat([Buffer.from(prefix), next.subarray(0, split)]), staleMtime);

    expect(await engine.pollActive()).toMatchObject({ eventsInserted: 1, badLines: 1 });
    expect(store.getCursor(path)?.offset).toBe(Buffer.byteLength(prefix));
    expect(store.sumByTool(0, now).claude.total).toBe(35);

    appendFileSync(path, next.subarray(split));
    utimesSync(path, staleMtime, staleMtime);
    expect(await engine.pollActive()).toMatchObject({ eventsInserted: 1, bytesRead: next.length, badLines: 0 });
    expect(store.sumByTool(0, now).claude.total).toBe(70);
    expect(await engine.pollActive()).toMatchObject({ eventsInserted: 0, filesRead: 0 });

    writeLog(path, first, staleMtime);
    expect(await engine.pollActive()).toMatchObject({ filesRead: 1, eventsInserted: 0 });
    expect(store.getCursor(path)?.offset).toBe(Buffer.byteLength(first));
    writeLog(path, first.replace('msg-first', 'msg-other'), staleMtime);
    expect(await engine.pollActive()).toMatchObject({ filesRead: 1, eventsInserted: 1 });
    expect(store.sumByTool(0, now).claude).toMatchObject({ total: 105, events: 3 });
  });

  it('轮询补齐只有半行的新文件，且并行历史回填只计一次', async () => {
    const path = claudeFile('first-usage');
    const line = jsonl(claudeReply(ts, 'first-usage', 'msg-first-usage'));
    writeLog(path, line.slice(0, -1), staleMtime);
    expect((await engine.pollActive()).eventsInserted).toBe(0);

    appendFileSync(path, '\n');
    utimesSync(path, staleMtime, staleMtime);
    const [poll, backfill] = await Promise.all([engine.pollActive(), engine.runBackfill()]);
    expect(poll.eventsInserted + backfill.eventsInserted).toBe(1);
    expect(store.sumByTool(0, now).claude).toMatchObject({ total: 35, events: 1 });
  });

  it('快扫选近两天和热文件，回填其余历史后与全量导入一致', async () => {
    const hot = claudeFile('hot');
    writeLog(hot, jsonl(claudeReply(ts, 'hot', 'msg-hot-1')), staleMtime);
    await engine.pollActive();
    appendFileSync(hot, jsonl(claudeReply(ts + 50, 'hot', 'msg-hot-2')));
    utimesSync(hot, staleMtime, staleMtime);

    const recentMtime = new Date(recentSince + 60_000);
    writeLog(claudeFile('recent'), jsonl(claudeReply(ts, 'recent', 'msg-recent')), recentMtime);
    writeLog(claudeFile('old'), jsonl(claudeReply(oldTime, 'old', 'msg-old')), staleMtime);
    for (const [id, date, mtime, when] of [
      ['today', today, staleMtime, ts],
      ['yesterday', yesterday, staleMtime, recentSince + 10_000],
      ['recent-mtime', oldDate, recentMtime, oldTime],
      ['old-date', oldDate, staleMtime, oldTime],
    ] as const) {
      writeLog(codexFile(id, date), jsonl(
        codexMeta(when, id), codexRecord(when + 1, id, `resp-${id}`, { input_tokens: 20, output_tokens: 3 }),
      ), mtime);
    }

    expect(await engine.runFastPass()).toMatchObject({ filesScanned: 7, filesRead: 5, eventsInserted: 5 });
    expect(store.sumByTool(0, now).claude.events).toBe(3);
    expect(store.sumByTool(0, now).codex.events).toBe(3);

    const progress: { done: number; total: number }[] = [];
    expect(await engine.runBackfill((entry) => { progress.push(entry); }))
      .toMatchObject({ filesRead: 2, eventsInserted: 2 });
    expect(progress).toEqual([{ done: 1, total: 2 }, { done: 2, total: 2 }]);
    expect((await engine.pollActive()).eventsInserted).toBe(0);
    const sums = store.sumByTool(0, now);
    expect(sums.claude.total).toBe(140);
    expect(sums.codex.total).toBe(92);

    const full = UsageStore.open(':memory:');
    try {
      expect((await createEngine(full).runBackfill()).eventsInserted).toBe(8);
      expect(full.sumByTool(0, now)).toEqual(sums);
    } finally {
      full.close();
    }
  });
});