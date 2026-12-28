import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDockMetrics } from '../../../src/core/analytics/dock-metrics';
import { getActiveSessions } from '../../../src/core/analytics/sessions';
import { COLD_CHECK_INTERVAL_MS, IngestEngine, type IngestRoots } from '../../../src/core/ingest/engine';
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

  function createEngine(target: UsageStore, readNow = () => now): IngestEngine {
    return new IngestEngine({ store: target, roots, now: readNow, recentSince: () => recentSince });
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

  it.each(['runFastPass', 'runBackfill', 'pollActive'] as const)('%s 导入 Claude 子代理用量并归到父会话', async (pass) => {
    const parent = 'parent';
    const shared = claudeReply(now - 180_000, parent, 'msg-shared');
    const project = dirname(claudeFile(parent));
    const recentMtime = new Date(recentSince + 60_000);
    writeLog(claudeFile(parent), jsonl(shared), recentMtime);
    writeLog(join(project, parent, 'subagents', 'agent-no-session-id.jsonl'), jsonl(
      { ...shared, isSidechain: true },
      { ...claudeReply(ts, parent, 'msg-fallback'), sessionId: undefined, isSidechain: true },
    ), recentMtime);
    writeLog(join(project, 'different-folder', 'subagents', 'agent-with-session-id.jsonl'), jsonl(
      { ...claudeReply(ts + 1, parent, 'msg-explicit'), isSidechain: true },
    ), recentMtime);

    await engine[pass]();

    expect(store.sumByTool(todayStart, now).claude).toMatchObject({ total: 105, events: 3 });
    expect(getDockMetrics(store, { now, todayStart, monthStart }, { pricing: null, geminiIncluded: true }).activeSessions.byTool.claude).toBe(1);
    // 第二期（派活单 06 规则 7）：子代理单独一行、指向根会话；根会话那一行不被子代理改写
    const recent = store.sessionsActiveSince(now - 120_000);
    expect(recent).toHaveLength(2);
    expect(recent).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'agent-no-session-id', parentSessionId: parent, lastTs: ts }),
      expect.objectContaining({ sessionId: 'agent-with-session-id', parentSessionId: parent, lastTs: ts + 1 }),
    ]));
    expect(store.sessionsActiveSince(0).find((x) => x.sessionId === parent)).toMatchObject({ parentSessionId: null, lastTs: now - 180_000 });
  });

  it('Claude 标题去掉 Unicode 邮箱，纯隐私标题清空，中文标题按字符截断', async () => {
    const email = '名字@例子.中国';
    const plain = '修额度小条'.repeat(10);
    const path = claudeFile('unicode-title');
    writeLog(path, jsonl(
      claudeReply(ts, 'unicode-title', 'msg-unicode'),
      { type: 'custom-title', sessionId: 'unicode-title', customTitle: '本地测试 ' + email },
    ));
    writeLog(claudeFile('plain-title'), jsonl(
      claudeReply(ts, 'plain-title', 'msg-plain'),
      { type: 'custom-title', sessionId: 'plain-title', customTitle: plain },
    ));
    const titles = () => Object.fromEntries(store.sessionsActiveSince(ts).map((s) => [s.sessionId, s.title]));

    await engine.pollActive();
    expect(titles()).toEqual({ 'unicode-title': '本地测试 …', 'plain-title': plain.slice(0, 48) });

    appendFileSync(path, jsonl({ type: 'custom-title', sessionId: 'unicode-title', customTitle: email }));
    await engine.pollActive();
    expect(titles()['unicode-title']).toBeNull();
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
    expect(getDockMetrics(store, { now, todayStart, monthStart }, { pricing: null, geminiIncluded: true }).activeSessions.byTool.codex).toBe(2);

    const database = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      expect(database.prepare('SELECT sessionId FROM usage_events WHERE tool = ? AND key = ?')
        .get('codex', 'codex:resp-child')?.sessionId).toBe('modern');
    } finally {
      database.close();
    }
    expectPrivateValuesAbsent();
  });

  it('按线程去重 Codex 旧版累计事件，跳过子代理重放和归档副本', async () => {
    const parent = codexFile('legacy-parent');
    const child = codexFile('legacy-child');
    const parentLog = jsonl(
      codexMeta(ts - 500, 'legacy-parent'),
      codexCount(ts, 1000, { input_tokens: 90, output_tokens: 10 }),
    );
    const childStart = jsonl(
      codexMeta(ts - 500, 'legacy-child', 'legacy-parent'),
      codexCount(ts - 5, 900, { input_tokens: 90, output_tokens: 10 }),
    );
    writeLog(parent, parentLog);
    writeLog(child, childStart);

    await engine.pollActive();
    expect(store.sumByTool(todayStart, now).codex).toMatchObject({ total: 100, events: 1 });

    store.close();
    store = UsageStore.open(databaseFile);
    engine = createEngine(store);
    const childAppend = jsonl(
      codexCount(ts + 1, 900, { input_tokens: 90, output_tokens: 10 }),
      codexCount(ts + 2, 1000, { input_tokens: 70, output_tokens: 30 }),
      codexCount(ts + 3, 900, { input_tokens: 90, output_tokens: 10 }),
    );
    appendFileSync(child, childAppend);
    await engine.pollActive();
    expect(store.sumByTool(todayStart, now).codex).toMatchObject({ total: 200, events: 2 });
    expect(getDockMetrics(store, { now, todayStart, monthStart }, { pricing: null, geminiIncluded: true }).activeSessions.byTool.codex).toBe(1);

    writeLog(join(archived, basename(parent)), parentLog);
    writeLog(join(archived, basename(child)), childStart + childAppend);
    await engine.pollActive();
    expect(store.sumByTool(todayStart, now).codex).toMatchObject({ total: 200, events: 2 });
  });

  it('续读跨块正式记录时撤回该文件的旧版计数，保留其他来源的历史', async () => {
    const upgrading = codexFile('upgrading');
    writeLog(upgrading, jsonl(
      codexMeta(ts - 500, 'upgrading', 'shared-root'),
      codexCount(ts - 400, 975, { input_tokens: 10, output_tokens: 2 }),
      codexCount(ts + 100, 1000, { input_tokens: 18, cached_input_tokens: 5, output_tokens: 7 }),
    ) + jsonl({ type: 'ignored' }).repeat(4997));
    writeLog(codexFile('still-legacy'), jsonl(
      codexMeta(ts - 500, 'still-legacy', 'shared-root'),
      codexCount(ts - 400, 988, { input_tokens: 10, output_tokens: 2 }),
      codexCount(ts - 5, 1000, { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 }),
    ));
    await engine.pollActive();
    expect(store.sumByTool(0, now).codex).toMatchObject({ total: 37, events: 2 });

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

  it('最后一行没写完、文件也不再变时，不再反复重读和写库；补完后照常读入', async () => {
    const file = claudeFile('killed');
    const half = JSON.stringify(claudeReply(ts + 1, 'killed', 'msg-half'));
    writeLog(file, jsonl(claudeReply(ts, 'killed', 'msg-whole')) + half.slice(0, 60));
    expect(await engine.pollActive()).toMatchObject({ filesRead: 1, eventsInserted: 1 });
    for (let i = 0; i < 3; i += 1) expect(await engine.pollActive()).toMatchObject({ filesRead: 0, bytesRead: 0 });

    // 重启后不知道上次读到了文件尾，只多读一次
    const restarted = createEngine(store);
    expect((await restarted.pollActive()).filesRead).toBe(1);
    expect((await restarted.pollActive()).filesRead).toBe(0);

    appendFileSync(file, `${half.slice(60)}\n`);
    expect(await engine.pollActive()).toMatchObject({ filesRead: 1, eventsInserted: 1 });
  });

  it('时间早于 2000 年的坏记录不入库', async () => {
    writeLog(claudeFile('bad-clock'), jsonl(claudeReply(1_000, 'bad-clock', 'msg-1970'), claudeReply(ts, 'bad-clock', 'msg-good')));
    writeLog(codexFile('bad-clock'), jsonl(
      codexMeta(1_000, 'bad-clock'), codexTurn(1_000, 'gpt-fixture'),
      codexRecord(1_000, 'bad-clock', 'resp-1970', { input_tokens: 5, output_tokens: 5 }),
    ));
    expect((await engine.pollActive()).eventsInserted).toBe(1);
    expect(store.firstUsageTs(true)).toBe(ts);
  });

  it.each([['先读上级', ['a-main', 'b-agent', 'c-nested', 'd-deep']], ['先读下级', ['d-main', 'c-agent', 'b-nested', 'a-deep']]] as const)(
    'Codex 子代理再开的子代理也归到主会话（%s）', async (_name, [main, agent, nested, deep]) => {
      const usage = { input_tokens: 10, output_tokens: 5 };
      for (const [id, parent] of [[main, null], [agent, main], [nested, agent], [deep, nested]] as const) {
        writeLog(codexFile(id), jsonl(codexMeta(ts, id, parent), codexTurn(ts, 'gpt-fixture'), codexRecord(ts, id, `resp-${id}`, usage)));
      }
      await engine.pollActive();
      expect(Object.fromEntries(store.sessionsActiveSince(0).map((s) => [s.sessionId, s.parentSessionId])))
        .toEqual({ [main]: null, [agent]: main, [nested]: main, [deep]: main });
      expect(getActiveSessions(store, null, 'codex', now)).toMatchObject({
        total: 1, list: [{ sessionId: main, subagents: 3, totalTokens: 60 }],
      });

      // 旧版本存的是直接上级：开库时挪到主会话
      store.close();
      const db = new DatabaseSync(databaseFile);
      db.prepare('UPDATE sessions SET parentSessionId = ? WHERE sessionId = ?').run(agent, nested);
      db.prepare('UPDATE sessions SET parentSessionId = ? WHERE sessionId = ?').run(nested, deep);
      db.close();
      store = UsageStore.open(databaseFile);
      expect(getActiveSessions(store, null, 'codex', now)).toMatchObject({ total: 1, list: [{ totalTokens: 60 }] });
    },
  );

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

  it('冷文件恢复写入后在 60 秒轮询时更新今日用量、活跃会话和每秒 token', async () => {
    let clock = now;
    engine = createEngine(store, () => clock);
    const claude = claudeFile('idle-claude');
    const codex = codexFile('idle-codex', yesterday);
    const idleTs = now - 31 * 60_000;
    writeLog(claude, jsonl(claudeReply(idleTs, 'idle-claude', 'msg-idle')), staleMtime);
    writeLog(codex, jsonl(
      codexMeta(recentSince, 'idle-codex'),
      codexRecord(recentSince + 1000, 'idle-codex', 'resp-idle', { input_tokens: 70, output_tokens: 30 }),
    ), staleMtime);
    const metrics = () => getDockMetrics(store, { now: clock, todayStart, monthStart }, { pricing: null, geminiIncluded: true });

    await engine.pollActive();
    expect(metrics()).toMatchObject({ todayTokens: 35, activeSessions: { total: 0 }, tokensPerSecond: 0 });

    clock += 10_000;
    const resumedTs = clock;
    appendFileSync(claude, jsonl(claudeReply(resumedTs, 'idle-claude', 'msg-resumed', {
      usage: { input_tokens: 10, output_tokens: 60 },
    })));
    appendFileSync(codex, jsonl(
      codexRecord(resumedTs, 'idle-codex', 'resp-resumed', { input_tokens: 20, output_tokens: 60 }),
    ));
    utimesSync(claude, staleMtime, staleMtime);
    utimesSync(codex, staleMtime, staleMtime);

    clock = now + COLD_CHECK_INTERVAL_MS - 1;
    await engine.pollActive();
    expect(metrics()).toMatchObject({ todayTokens: 35, activeSessions: { total: 0 }, tokensPerSecond: 0 });

    clock = now + COLD_CHECK_INTERVAL_MS;
    await engine.pollActive();
    expect(metrics()).toMatchObject({ todayTokens: 185, activeSessions: { total: 2 }, tokensPerSecond: 2 });
    expect(store.sessionsActiveSince(now)).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'idle-claude', lastTs: resumedTs }),
      expect.objectContaining({ sessionId: 'idle-codex', lastTs: resumedTs }),
    ]));
  });

  it.each(['变小', '变大'])('冷文件%s且开头被改写后，轮询能导入新回复', async (change) => {
    let clock = now;
    engine = createEngine(store, () => clock);
    const path = claudeFile('idle-rewritten');
    const padding = jsonl({ type: 'ignored', padding: 'x'.repeat(256) });
    writeLog(path, jsonl(claudeReply(now - 31 * 60_000, 'idle-rewritten', 'msg-before'))
      + (change === '变小' ? padding : ''), staleMtime);
    await engine.pollActive();

    const rewrittenTs = now + 10_000;
    writeLog(path, jsonl(claudeReply(rewrittenTs, 'idle-rewritten', 'msg-after'))
      + (change === '变大' ? padding : ''), staleMtime);
    clock = now + 60_000;
    await engine.pollActive();

    expect(store.sumByTool(todayStart, clock).claude).toMatchObject({ total: 70, events: 2 });
    expect(store.sessionsActiveSince(now)).toEqual([
      expect.objectContaining({ sessionId: 'idle-rewritten', lastTs: rewrittenTs }),
    ]);
  });

  it('冷文件被等长的新内容改写（修改时间变了）时，冷检查也能导入（审查第 2 轮第 2 条）', async () => {
    let clock = now;
    engine = createEngine(store, () => clock);
    const path = claudeFile('idle-same-size');
    writeLog(path, jsonl(claudeReply(now - 31 * 60_000, 'idle-same-size', 'msg-before')), staleMtime);
    await engine.pollActive();
    const before = statSync(path).size;

    const rewrittenTs = now - 31 * 60_000 + 1000;
    writeLog(path, jsonl(claudeReply(rewrittenTs, 'idle-same-size', 'msg-after1')), new Date(+staleMtime + 5_000));
    expect(statSync(path).size).toBe(before);
    clock = now + COLD_CHECK_INTERVAL_MS;
    await engine.pollActive();

    expect(store.sumByTool(0, clock).claude).toMatchObject({ events: 2 });
  });

  it('冷检查间隔加上最慢的轮询节拍不超过 60 秒', async () => {
    const { POLL_IDLE_MS } = await import('../../../src/main/core-host/host');
    expect(COLD_CHECK_INTERVAL_MS + POLL_IDLE_MS).toBeLessThanOrEqual(60_000);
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

  describe('Codex 压缩过的旧会话（.jsonl.zst）', () => {
    function compress(file: string, mtime?: Date): string {
      const target = `${file}.zst`;
      writeLog(target, zstdCompressSync(readFileSync(file)), mtime);
      rmSync(file);
      return target;
    }

    it('新装时直接读压缩日志；读完一次后不再重读', async () => {
      const file = codexFile('packed');
      writeLog(file, jsonl(
        codexMeta(ts - 500, 'packed'), codexTurn(ts - 400, 'codex-fixture'),
        codexRecord(ts, 'packed', 'resp-packed', { input_tokens: 40, cached_input_tokens: 10, output_tokens: 5 }),
      ));
      compress(file);

      expect(await engine.pollActive()).toMatchObject({ filesRead: 1, eventsInserted: 1, badLines: 0 });
      expect(store.sumByTool(0, now).codex).toMatchObject({ total: 45, events: 1 });
      expect(await engine.pollActive()).toMatchObject({ filesRead: 0, eventsInserted: 0 });
      expectPrivateValuesAbsent();
    });

    it('已导入的会话被压缩、再移到归档，总数不变', async () => {
      // 旧版累计事件：去重靠「同一线程同一累计数」和来源名，压缩前后来源名必须一致
      const parent = codexFile('zst-parent');
      const child = codexFile('zst-child');
      writeLog(parent, jsonl(
        codexMeta(ts - 500, 'zst-parent'),
        codexCount(ts, 1000, { input_tokens: 90, output_tokens: 10 }),
      ));
      writeLog(child, jsonl(
        codexMeta(ts - 500, 'zst-child', 'zst-parent'),
        codexCount(ts - 5, 900, { input_tokens: 90, output_tokens: 10 }),
        codexCount(ts + 2, 1100, { input_tokens: 70, output_tokens: 30 }),
      ));
      const modern = codexFile('zst-modern');
      writeLog(modern, jsonl(
        codexMeta(ts - 500, 'zst-modern'),
        codexRecord(ts, 'zst-modern', 'resp-zst', { input_tokens: 20, output_tokens: 3 }),
      ));
      await engine.pollActive();
      const before = store.sumByTool(0, now).codex;
      expect(before).toMatchObject({ total: 223, events: 3 });

      const packed = [parent, child, modern].map((file) => compress(file));
      expect(await engine.pollActive()).toMatchObject({ filesRead: 3, eventsInserted: 0, badLines: 0 });
      expect(store.sumByTool(0, now).codex).toEqual(before);

      mkdirSync(archived, { recursive: true });
      for (const file of packed) renameSync(file, join(archived, basename(file)));
      await engine.pollActive();
      expect(store.sumByTool(0, now).codex).toEqual(before);
    });

    it('先有累计事件、后有正式记录的会话被压缩后，不会把撤回过的累计数又写回来', async () => {
      const file = codexFile('zst-upgrading');
      writeLog(file, jsonl(
        codexMeta(ts - 500, 'zst-upgrading', 'zst-root'),
        codexCount(ts - 400, 975, { input_tokens: 10, output_tokens: 2 }),
        codexCount(ts + 100, 1000, { input_tokens: 18, cached_input_tokens: 5, output_tokens: 7 }),
      ) + jsonl({ type: 'ignored' }).repeat(4997));
      await engine.pollActive();
      appendFileSync(file, jsonl(codexRecord(ts - 200, 'zst-upgrading', 'resp-zst-upgraded', {
        input_tokens: 20, cached_input_tokens: 2, output_tokens: 3,
      })));
      await engine.pollActive();
      const before = store.sumByTool(0, now).codex;
      expect(before).toMatchObject({ total: 23, events: 1 });

      // 压缩前后算同一来源：一开始就知道它有正式记录，前一批的累计数不会先写进去再删掉
      compress(file);
      expect(await engine.pollActive()).toMatchObject({ filesRead: 1, eventsInserted: 0, badLines: 0 });
      expect(store.sumByTool(0, now).codex).toEqual(before);
    });

    it('大文件分多批写入、最后一行没有换行也照样算；读到一半的从头再读', async () => {
      const file = codexFile('big');
      const lines = jsonl(codexMeta(ts - 500, 'big'))
        + jsonl({ type: 'ignored' }).repeat(12_000)
        + jsonl(codexRecord(ts, 'big', 'resp-big-1', { input_tokens: 10, output_tokens: 1 }))
        + JSON.stringify(codexRecord(ts + 1, 'big', 'resp-big-2', { input_tokens: 20, output_tokens: 2 }));
      writeLog(file, lines);
      const packed = compress(file);

      await engine.pollActive();
      expect(store.sumByTool(0, now).codex).toMatchObject({ total: 33, events: 2 });
      const { size } = statSync(packed);
      expect(store.getCursor(packed)).toMatchObject({ offset: size, size });

      // 模拟读到一半退出：位置留在 0，下次从头读，按键去重不多算
      store.setCursor({ ...store.getCursor(packed)!, offset: 0 });
      expect(await engine.pollActive()).toMatchObject({ filesRead: 1, eventsInserted: 0 });
      expect(store.sumByTool(0, now).codex).toMatchObject({ total: 33, events: 2 });
      expect(store.getCursor(packed)).toMatchObject({ offset: size });
    });

    it('压缩文件坏了不影响别的文件，也不记位置', async () => {
      writeLog(`${codexFile('broken')}.zst`, Buffer.from('not zstd at all'));
      writeLog(codexFile('fine'), jsonl(
        codexMeta(ts - 500, 'fine'),
        codexRecord(ts, 'fine', 'resp-fine', { input_tokens: 5, output_tokens: 1 }),
      ));
      expect(await engine.pollActive()).toMatchObject({ eventsInserted: 1, badLines: 1 });
      expect(store.getCursor(`${codexFile('broken')}.zst`)).toBeNull();
      expect(store.sumByTool(0, now).codex).toMatchObject({ total: 6, events: 1 });
    });
  });

  describe('平时轮询只看可能有新文件的地方', () => {
    it('新会话、新项目、正在写的会话的新子代理日志、Codex 当天的新会话，下一次轮询就读到', async () => {
      let clock = now;
      engine = createEngine(store, () => clock);
      const agents = join(roots.claudeProjects, 'fake-project', 'first', 'subagents');
      writeLog(claudeFile('first'), jsonl(claudeReply(ts, 'first', 'msg-first')));
      writeLog(join(agents, 'agent-a.jsonl'), jsonl(claudeReply(ts + 1, 'first', 'msg-agent-a')));
      expect((await engine.pollActive()).eventsInserted).toBe(2);

      clock += 3_000;
      writeLog(join(agents, 'agent-b.jsonl'), jsonl(claudeReply(ts + 2, 'first', 'msg-agent-b')));
      writeLog(claudeFile('second'), jsonl(claudeReply(ts + 3, 'second', 'msg-second')));
      writeLog(join(roots.claudeProjects, 'other-project', 'third.jsonl'), jsonl(claudeReply(ts + 4, 'third', 'msg-third')));
      writeLog(codexFile('new-codex'), jsonl(
        codexMeta(ts - 500, 'new-codex'),
        codexRecord(ts + 5, 'new-codex', 'resp-new', { input_tokens: 1, output_tokens: 1 }),
      ));
      expect(await engine.pollActive()).toMatchObject({ eventsInserted: 4, badLines: 0 });
    });

    it('旧日期文件夹里新出现的文件，等冷检查完整列一遍时读到', async () => {
      let clock = now;
      engine = createEngine(store, () => clock);
      await engine.pollActive();
      writeLog(codexFile('late', oldDate), jsonl(
        codexMeta(oldTime - 500, 'late'),
        codexRecord(oldTime, 'late', 'resp-late', { input_tokens: 1, output_tokens: 1 }),
      ), staleMtime);

      clock += 3_000;
      expect((await engine.pollActive()).eventsInserted).toBe(0);
      clock = now + COLD_CHECK_INTERVAL_MS;
      expect((await engine.pollActive()).eventsInserted).toBe(1);
    });

    it('一直没有用量的旧文件不再每次都读，接着写了以后冷检查时读到', async () => {
      let clock = now;
      engine = createEngine(store, () => clock);
      const path = claudeFile('no-usage');
      writeLog(path, jsonl({ type: 'ignored' }), staleMtime);
      await engine.pollActive();
      expect(store.getCursor(path)).toMatchObject({ lastEventTs: null });

      appendFileSync(path, jsonl(claudeReply(ts, 'no-usage', 'msg-late')));
      clock += 3_000;
      expect((await engine.pollActive()).eventsInserted).toBe(0);
      clock = now + COLD_CHECK_INTERVAL_MS;
      expect((await engine.pollActive()).eventsInserted).toBe(1);
    });

    it('列表里的文件已经被删了，不算读坏', async () => {
      let clock = now;
      engine = createEngine(store, () => clock);
      const path = codexFile('gone', oldDate);
      writeLog(path, jsonl(
        codexMeta(ts - 500, 'gone'),
        codexRecord(ts, 'gone', 'resp-gone', { input_tokens: 1, output_tokens: 1 }),
      ));
      await engine.pollActive();
      rmSync(path);
      clock += 3_000;
      expect(await engine.pollActive()).toMatchObject({ badLines: 0 });
    });

    it('读额度用的 Codex 文件列表带上导入时记下的修改时间，还没列过时是 null', async () => {
      expect(engine.codexRollouts()).toBeNull();
      const path = codexFile('quota', oldDate);
      writeLog(path, jsonl(codexMeta(oldTime - 500, 'quota')), staleMtime);
      await engine.pollActive();
      expect(engine.codexRollouts()).toEqual([{ path, dateFolder: oldDate.join('/'), compressed: false, knownMtimeMs: +staleMtime }]);
    });
  });
});
