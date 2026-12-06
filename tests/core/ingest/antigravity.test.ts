import { mkdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveSessions, runningRoots } from '../../../src/core/analytics/sessions';
import {
  ANTIGRAVITY_COLD_CHECK_MS,
  ANTIGRAVITY_HOT_WINDOW_MS,
  AntigravityIngest,
  PENDING_WAIT_MS,
} from '../../../src/core/ingest/antigravity';
import { AntigravitySummaries } from '../../../src/core/ingest/antigravity-summaries';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';
import { fakePricing } from '../analytics/fixtures';

const start = Date.UTC(2026, 10, 25, 22);
const model = 'gemini/gemini-4-neon:preview';
const modelId = 1532;
const email = 'someone@example.com';
const privateContent = '这是一段合成的中文对话';

function varint(value: number): Buffer {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value % 128) + 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function uintField(field: number, value: number): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function bytesField(field: number, value: string | Buffer[]): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.concat(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

function stepMetadata(secondsAfterStart: number, tokens?: Record<number, number>, otherFields: Buffer[] = []): Buffer {
  const timestamp = bytesField(1, [uintField(1, start / 1000 + secondsAfterStart), ...otherFields]);
  const fields = [timestamp, ...otherFields];
  if (tokens) {
    const encodedTokens = Object.entries(tokens).map(([field, count]) => uintField(Number(field), count));
    fields.push(bytesField(9, [...encodedTokens, ...otherFields]));
  }
  return Buffer.concat(fields);
}

function generationMetadata(id: number, name: string, otherFields: Buffer[] = []): Buffer {
  const tokens = bytesField(4, [uintField(1, id), ...otherFields]);
  return Buffer.concat([bytesField(1, [tokens, bytesField(19, name), ...otherFields]), ...otherFields]);
}

function insertStep(db: DatabaseSync, idx: number | bigint, metadata: Buffer, type = 15, status = 3): void {
  const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)');
  if (typeof idx === 'bigint') stmt.setReadBigInts(true);
  stmt.run(idx, type, status, metadata);
}

function insertModel(db: DatabaseSync, id: number, name: string, otherFields?: Buffer[]): void {
  db.prepare('INSERT INTO gen_metadata (data) VALUES (?)').run(generationMetadata(id, name, otherFields));
}

function stamp(path: string): { size: number; mtimeMs: number } {
  const { size, mtimeMs } = statSync(path);
  return { size, mtimeMs };
}

function quoteIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

describe('AntigravityIngest', () => {
  let directory: string;
  let conversations: string;
  let usagePath: string;
  let store: UsageStore;
  let ingest: AntigravityIngest;
  let writers: DatabaseSync[];
  let logs: string[];
  let clock: number;

  function sourcePath(name: string): string {
    return join(conversations, `${name}.db`);
  }

  function openWriter(name: string): DatabaseSync {
    const db = new DatabaseSync(sourcePath(name));
    writers.push(db);
    return db;
  }

  function createConversation(name: string, exclusive = false): DatabaseSync {
    const db = openWriter(name);
    if (exclusive) db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
    `);
    return db;
  }

  function readUsage<T>(inspect: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(usagePath, { readOnly: true });
    try {
      return inspect(db);
    } finally {
      db.close();
    }
  }

  function sums() {
    return store.sumByTool(start, start + 60_000).antigravity;
  }

  beforeEach(() => {
    directory = makeTempDirectory();
    conversations = join(directory, 'conversations');
    mkdirSync(conversations);
    usagePath = join(directory, 'usage.db');
    store = UsageStore.open(usagePath);
    writers = [];
    logs = [];
    clock = start + 13_000;
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock, log: (line) => logs.push(line) });
  });

  afterEach(() => {
    for (const db of writers) if (db.isOpen) db.close();
    store.close();
    removeTempDirectory(directory);
  });

  it('映射用量、模型和会话，按最后导入的步骤更新游标', async () => {
    const db = createConversation('conversation');
    const path = sourcePath('conversation');
    insertModel(db, modelId, model);
    insertModel(db, 1319, 'invalid model name');
    insertStep(db, 0, stepMetadata(10, { 1: modelId, 2: 27, 3: 70, 5: 500, 9: 19, 10: 51 }));
    insertStep(db, 1, stepMetadata(2, { 1: 9999, 2: 0, 3: 7 }));
    insertStep(db, 2, stepMetadata(6, { 1: 1319, 2: 3, 3: 2 }));
    insertStep(db, 3, stepMetadata(11, { 1: modelId, 2: 300, 3: 100 }), 14);
    insertStep(db, 4, stepMetadata(12, { 1: modelId, 3: 100 }));
    insertStep(db, 5, stepMetadata(13));
    const fingerprint = { db: stamp(path), wal: stamp(`${path}-wal`) };

    expect(await ingest.poll()).toEqual({ inserted: 3, opened: 1, skipped: 0, activityChanged: true });
    const rows = readUsage((usage) => usage.prepare(`
      SELECT tool, key, sessionId, ts, model, uncachedInput, output, cacheRead, reasoning, cacheWrite5m, cacheWrite1h
      FROM usage_events ORDER BY key
    `).all());
    expect(rows).toEqual([
      {
        tool: 'antigravity', key: 'antigravity:conversation:0', sessionId: 'conversation', ts: start + 10_000,
        model, uncachedInput: 27, output: 70, cacheRead: 500, reasoning: 19, cacheWrite5m: 0, cacheWrite1h: 0,
      },
      {
        tool: 'antigravity', key: 'antigravity:conversation:1', sessionId: 'conversation', ts: start + 2_000,
        model: 'gemini-model-9999', uncachedInput: 0, output: 7, cacheRead: 0, reasoning: 0, cacheWrite5m: 0, cacheWrite1h: 0,
      },
      {
        tool: 'antigravity', key: 'antigravity:conversation:2', sessionId: 'conversation', ts: start + 6_000,
        model: 'gemini-model-1319', uncachedInput: 3, output: 2, cacheRead: 0, reasoning: 0, cacheWrite5m: 0, cacheWrite1h: 0,
      },
    ]);
    expect(sums()).toMatchObject({ events: 3, total: 609, reasoning: 19 });
    expect(store.sessionsActiveSince(start)).toEqual([{
      tool: 'antigravity', sessionId: 'conversation', parentSessionId: null, title: null,
      firstTs: start + 2_000, lastTs: start + 13_000, lastModel: model, contextTokens: 527, contextLimit: null,
    }]);
    const cursor = store.getCursor(path);
    expect(cursor).toMatchObject({
      path, tool: 'antigravity', offset: 2, ...fingerprint.db,
      lastEventTs: start + 10_000, headHash: expect.stringMatching(/^[0-9a-f]+$/),
    });
    expect(JSON.parse(cursor?.state ?? '{}')).toEqual({ ...fingerprint, maxIdx: '5' });
  });

  describe('用量里没有模型编号（编辑器经 ACP 调用）', () => {
    // gen_metadata 不带编号，名字靠第 20 号字段里的 last_step_index 对到下一步的用量行上
    function insertByomModel(db: DatabaseSync, lastStepIndex: string, name: string): void {
      const entry = (key: string, value: string) => bytesField(20, [bytesField(1, key), bytesField(2, value)]);
      const generation = [bytesField(4, [uintField(2, 1)]), bytesField(19, name), entry('model_enum', 'MODEL_X'), entry('last_step_index', lastStepIndex)];
      db.prepare('INSERT INTO gen_metadata (data) VALUES (?)').run(bytesField(1, generation));
    }

    function models() {
      return readUsage((usage) => usage.prepare('SELECT key, model FROM usage_events ORDER BY key').all());
    }

    it('按步骤序号配上模型名，同一个库里换过模型也分得开', async () => {
      const db = createConversation('acp');
      insertByomModel(db, '0', 'gemini-4-neon');
      insertByomModel(db, '2', 'gemini-3.8-flash');
      insertByomModel(db, 'abc', 'gemini-4-carbon');
      insertStep(db, 1, stepMetadata(1, { 2: 10, 3: 1 }));
      insertStep(db, 3, stepMetadata(2, { 2: 20, 3: 2 }));

      expect(await ingest.poll()).toMatchObject({ inserted: 2, skipped: 0 });
      expect(models()).toEqual([
        { key: 'antigravity:acp:1', model: 'gemini-4-neon' },
        { key: 'antigravity:acp:3', model: 'gemini-3.8-flash' },
      ]);
    });

    it('名字还没写进来的新用量先等着，配上后再导入；早就配不上的按占位名导入', async () => {
      const db = createConversation('acp');
      insertByomModel(db, '9', 'gemini-4-carbon');
      insertStep(db, 0, stepMetadata(-PENDING_WAIT_MS / 1000, { 2: 5, 3: 1 }));
      insertStep(db, 2, stepMetadata(5, { 2: 10, 3: 1 }));

      expect(await ingest.poll()).toMatchObject({ inserted: 1 });
      expect(models()).toEqual([{ key: 'antigravity:acp:0', model: 'gemini-model-0' }]);

      clock += 6_000;
      insertByomModel(db, '1', 'gemini-4-neon');
      expect(await ingest.poll()).toMatchObject({ inserted: 1 });
      expect(models()).toEqual([
        { key: 'antigravity:acp:0', model: 'gemini-model-0' },
        { key: 'antigravity:acp:2', model: 'gemini-4-neon' },
      ]);
    });

    it('带编号的用量照旧按编号配名字，不看步骤序号', async () => {
      const db = createConversation('desktop');
      insertModel(db, modelId, model);
      insertByomModel(db, '0', 'gemini-4-carbon');
      insertStep(db, 1, stepMetadata(1, { 1: modelId, 2: 10, 3: 1 }));

      await ingest.poll();
      expect(models()).toEqual([{ key: 'antigravity:desktop:1', model }]);
    });

    it('库里没有按步骤记名字的行时，没有编号的用量照旧立即按占位名导入', async () => {
      const db = createConversation('plain');
      insertStep(db, 0, stepMetadata(5, { 2: 10, 3: 1 }));

      expect(await ingest.poll()).toMatchObject({ inserted: 1 });
      expect(models()).toEqual([{ key: 'antigravity:plain:0', model: 'gemini-model-0' }]);
    });
  });

  it('空的库文件不算出错、不记日志，写进内容后照常读', async () => {
    writeFileSync(sourcePath('empty'), '');
    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 0, skipped: 0, activityChanged: false });
    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 0, skipped: 0, activityChanged: false });
    expect(logs).toEqual([]);

    clock += 6_000;
    const db = createConversation('empty');
    insertModel(db, modelId, model);
    insertStep(db, 0, stepMetadata(1, { 1: modelId, 2: 10, 3: 1 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
  });

  it('给多个对话库目录时都读，不存在的目录跳过', async () => {
    const acp = join(directory, 'acp-conversations');
    mkdirSync(acp);
    const desktop = createConversation('desktop');
    insertModel(desktop, modelId, model);
    insertStep(desktop, 0, stepMetadata(1, { 1: modelId, 2: 10, 3: 1 }));
    const other = new DatabaseSync(join(acp, 'acp.db'));
    writers.push(other);
    other.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
    `);
    insertModel(other, modelId, model);
    insertStep(other, 0, stepMetadata(2, { 1: modelId, 2: 20, 3: 2 }));

    const both = new AntigravityIngest({ store, dir: [conversations, join(directory, 'missing'), acp], now: () => clock });
    expect(await both.poll()).toEqual({ inserted: 2, opened: 2, skipped: 0, activityChanged: true });
    expect(store.sessionsActiveSince(start).map(({ sessionId }) => sessionId).sort()).toEqual(['acp', 'desktop']);

    // 一个目录都列不出来时不推进轮询时间（和只给一个目录时一样）
    const none = new AntigravityIngest({ store, dir: [join(directory, 'missing')], now: () => clock });
    expect(await none.poll()).toEqual({ inserted: 0, opened: 0, skipped: 0, activityChanged: false });
  });

  it('steps 没有 status 列时仍导入用量，并用最后一步的记录时间', async () => {
    const db = createConversation('without-status');
    db.exec('ALTER TABLE steps DROP COLUMN status');
    const insert = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
    insert.run(0, 15, stepMetadata(1, { 1: modelId, 2: 9, 3: 1 }));
    insert.run(1, 14, stepMetadata(2));

    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0, activityChanged: true });
    expect(sums()).toMatchObject({ events: 1, total: 10 });
    expect(store.sessionLastTs('antigravity', 'without-status')).toBe(start + 2_000);
  });

  it('steps 没有 status 和 step_type 列时仍跟踪步骤动静', async () => {
    const db = createConversation('without-step-type');
    db.exec('ALTER TABLE steps DROP COLUMN status; ALTER TABLE steps DROP COLUMN step_type');
    const insert = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');
    insert.run(0, stepMetadata(1));

    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0, activityChanged: false });
    expect(store.sessionLastTs('antigravity', 'without-step-type')).toBe(start + 1_000);
    clock += 6_000;
    insert.run(1, stepMetadata(16));
    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0, activityChanged: true });
    expect(store.sessionLastTs('antigravity', 'without-step-type')).toBe(clock);
  });

  it('后来新增的模型编号也能配上名字（模型名表按库缓存，只补读新行；主控审派活单 05 时加）', async () => {
    const db = createConversation('later-model');
    insertModel(db, modelId, model);
    insertStep(db, 0, stepMetadata(1, { 1: modelId, 2: 10, 3: 1 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });

    insertModel(db, 1318, 'gemini-3.8-flash-n');
    insertStep(db, 1, stepMetadata(2, { 1: 1318, 2: 20, 3: 2 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
    const models = readUsage((usage) => usage.prepare("SELECT key, model FROM usage_events WHERE tool = 'antigravity' ORDER BY key").all());
    expect(models).toEqual([
      { key: 'antigravity:later-model:0', model },
      { key: 'antigravity:later-model:1', model: 'gemini-3.8-flash-n' },
    ]);
  });

  it('中间一行还在生成、后面几行先有了用量：游标停在它前面，它补上用量后照样导入（审查第 1 轮第 3 条）', async () => {
    const db = createConversation('pending');
    insertModel(db, modelId, model);
    insertStep(db, 0, stepMetadata(1, { 1: modelId, 2: 10, 3: 1 }));
    insertStep(db, 1, stepMetadata(2)); // 还在生成
    for (let i = 2; i <= 7; i++) insertStep(db, i, stepMetadata(i + 1, { 1: modelId, 2: 1, 3: 1 }));
    await ingest.poll();
    expect(store.getCursor(sourcePath('pending'))?.offset).toBe(0);
    expect(sums()).toMatchObject({ events: 7, total: 11 + 6 * 2 });

    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(stepMetadata(2, { 1: modelId, 2: 20, 3: 5 }));
    await ingest.poll();
    expect(sums()).toMatchObject({ events: 8, total: 11 + 6 * 2 + 25 });
    expect(store.getCursor(sourcePath('pending'))?.offset).toBe(7);
  });

  it('没带用量的行等了 30 分钟（按后面的行的时间）还没用量，就不再等', async () => {
    const db = createConversation('abandoned');
    insertModel(db, modelId, model);
    insertStep(db, 0, stepMetadata(1)); // 中途取消、永远不会有用量
    insertStep(db, 1, stepMetadata(5, { 1: modelId, 2: 1, 3: 1 }));
    await ingest.poll();
    expect(store.getCursor(sourcePath('abandoned'))?.offset).toBe(-1);
    insertStep(db, 2, stepMetadata(1 + PENDING_WAIT_MS / 1000, { 1: modelId, 2: 1, 3: 1 }));
    await ingest.poll();
    expect(store.getCursor(sourcePath('abandoned'))?.offset).toBe(2);
  });

  it('较早的待补行超时后，游标仍保留后面还在等待的行', async () => {
    const db = createConversation('multiple-pending');
    const path = sourcePath('multiple-pending');
    const totals = () => store.sumByTool(start, start + 91 * 60_000).antigravity;
    // 第 1 行的时间最新，但它的行号在两条待补行之前。
    insertStep(db, 1, stepMetadata(90 * 60, { 1: modelId, 2: 9, 3: 1 }));
    insertStep(db, 2, stepMetadata(60));
    insertStep(db, 8, stepMetadata(31 * 60));
    insertStep(db, 12, stepMetadata(32 * 60, { 1: modelId, 2: 10, 3: 1 }));

    expect(await ingest.poll()).toMatchObject({ inserted: 2, skipped: 0 });
    expect(store.getCursor(path)?.offset).toBe(7);
    expect(totals()).toMatchObject({ events: 2, total: 21 });

    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 8').run(stepMetadata(31 * 60, { 1: modelId, 2: 9, 3: 2 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
    expect(totals()).toMatchObject({ events: 3, total: 32 });
    expect(store.getCursor(path)?.offset).toBe(12);
  });

  it('模型名比用量晚到：先记成占位名，配上名字后改成真名，会话的模型也改（审查第 1 轮第 4 条）', async () => {
    const db = createConversation('late-name');
    insertStep(db, 0, stepMetadata(1, { 1: 1318, 2: 10, 3: 1 }));
    await ingest.poll();
    const modelOf = () => readUsage((usage) => usage.prepare("SELECT model FROM usage_events WHERE key = 'antigravity:late-name:0'").get());
    expect(modelOf()).toEqual({ model: 'gemini-model-1318' });

    insertModel(db, 1318, 'gemini-3.8-flash-n');
    await ingest.poll();
    expect(modelOf()).toEqual({ model: 'gemini-3.8-flash-n' });
    expect(store.sessionsActiveSince(start)[0]?.lastModel).toBe('gemini-3.8-flash-n');
  });

  it('补写模型名的事务失败后，下一轮仍会改正用量和会话的模型名', async () => {
    const db = createConversation('retry-name');
    // 会话的最新用量在行号较小的第 1 行。
    insertStep(db, 1, stepMetadata(10, { 1: modelId, 2: 10, 3: 1 }));
    insertStep(db, 5, stepMetadata(5, { 1: modelId, 2: 20, 3: 1 }));
    const models = () => readUsage((usage) => usage.prepare(
      "SELECT model FROM usage_events WHERE tool = 'antigravity' AND sessionId = 'retry-name' ORDER BY key",
    ).all().map((row) => row.model));
    const placeholder = `gemini-model-${modelId}`;

    expect(await ingest.poll()).toMatchObject({ inserted: 2, skipped: 0 });
    expect(models()).toEqual([placeholder, placeholder]);
    expect(store.sessionsActiveSince(start)[0]?.lastModel).toBe(placeholder);

    insertModel(db, modelId, model);
    const setCursor = vi.spyOn(store, 'setCursor').mockImplementationOnce(() => {
      throw new Error('Synthetic cursor failure');
    });
    try {
      expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 1, activityChanged: false });
    } finally {
      setCursor.mockRestore();
    }
    expect(models()).toEqual([placeholder, placeholder]);
    expect(store.sessionsActiveSince(start)[0]?.lastModel).toBe(placeholder);

    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0, activityChanged: false });
    expect(models()).toEqual([model, model]);
    expect(store.sessionsActiveSince(start)[0]?.lastModel).toBe(model);
  });

  it('识别 WAL 的变化并忽略 SHM，尾部重读会补全用量且不重复计数', async () => {
    const db = createConversation('active');
    const path = sourcePath('active');
    insertModel(db, modelId, model);
    insertStep(db, 10, stepMetadata(10, { 1: modelId, 2: 10, 3: 5 }));
    insertStep(db, 11, stepMetadata(11, { 1: modelId, 3: 3 }));
    insertStep(db, 12, stepMetadata(12, { 1: modelId, 2: 10, 3: 5 }));
    const polls = await Promise.all([ingest.poll(), ingest.poll()]);
    expect(polls).toEqual([
      { inserted: 2, opened: 1, skipped: 0, activityChanged: true },
      { inserted: 0, opened: 0, skipped: 0, activityChanged: false },
    ]);
    expect(await new AntigravityIngest({ store, dir: conversations }).poll()).toEqual({
      inserted: 0, opened: 0, skipped: 0, activityChanged: false,
    });

    const mainBefore = stamp(path);
    const walPath = `${path}-wal`;
    const walBefore = stamp(walPath);
    insertStep(db, 13, stepMetadata(13, { 1: modelId, 2: 20, 3: 5 }));
    expect(stamp(path)).toEqual(mainBefore);
    expect(stamp(walPath).size).toBeGreaterThan(walBefore.size);
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0, activityChanged: true });
    expect(sums()).toMatchObject({ events: 3, total: 55 });

    const beforeReread = sums();
    const shmPath = `${path}-shm`;
    const shm = statSync(shmPath);
    const walAfter = stamp(walPath);
    utimesSync(shmPath, shm.atimeMs / 1000, (shm.mtimeMs - 60_000) / 1000);
    expect(stamp(path)).toEqual(mainBefore);
    expect(stamp(walPath)).toEqual(walAfter);
    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 0, skipped: 0, activityChanged: false });
    expect(sums()).toEqual(beforeReread);

    const update = db.prepare('UPDATE steps SET metadata = ? WHERE idx = ?');
    update.run(stepMetadata(11, { 1: modelId, 2: 7, 3: 3, 5: 5, 9: 1 }), 11);
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0, activityChanged: true });
    expect(sums()).toMatchObject({ events: 4, total: 70 });

    update.run(stepMetadata(13, { 1: modelId, 2: 20, 3: 8 }), 13);
    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0, activityChanged: false });
    expect(sums()).toMatchObject({ events: 4, total: 73 });
    expect(store.sessionsActiveSince(start)).toMatchObject([{
      firstTs: start + 10_000, lastTs: start + 13_000, lastModel: model, contextTokens: 20,
    }]);
    expect(store.getCursor(path)).toMatchObject({ offset: 13, lastEventTs: start + 13_000 });
  });

  it('跳过被写事务独占的 WAL 库，解锁后重试', async () => {
    const db = createConversation('locked', true);
    db.exec('BEGIN EXCLUSIVE');
    insertModel(db, modelId, model);
    insertStep(db, 1, stepMetadata(1, { 1: modelId, 2: 9, 3: 1 }));

    expect(await ingest.poll()).toMatchObject({ inserted: 0, skipped: 1 });
    expect(store.getCursor(sourcePath('locked'))).toBeNull();
    expect(sums().events).toBe(0);

    db.exec('COMMIT');
    db.close();
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0, activityChanged: true });
    expect(sums()).toMatchObject({ events: 1, total: 10 });
  });

  it('启动时锁住的库重试仍按记录时间追平，之后出现的新库计入实时输出', async () => {
    clock = start + 600_000;
    const db = createConversation('locked-at-startup', true);
    insertStep(db, 0, stepMetadata(420, { 2: 1, 3: 18_000 }));
    db.exec('BEGIN EXCLUSIVE');
    expect(await ingest.poll()).toMatchObject({ inserted: 0, skipped: 1 });

    clock += 6_000;
    db.exec('COMMIT');
    db.close();
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
    expect(ingest.recentOutput(clock)).toBe(0);
    expect(store.sessionLastTs('antigravity', 'locked-at-startup')).toBe(start + 420_000);

    const newDb = createConversation('new-after-startup');
    clock += 6_000;
    insertStep(newDb, 0, stepMetadata(606, { 2: 1, 3: 600 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
    expect(ingest.recentOutput(clock)).toBe(600);
  });

  it('唤醒追平的写库事务失败后继续追平，同时计入新出现的库的实时输出', async () => {
    const db = createConversation('wake-retry');
    insertStep(db, 0, stepMetadata(1), 14);
    await ingest.poll();

    clock = start + 600_000;
    insertStep(db, 1, stepMetadata(420, { 2: 1, 3: 18_000 }));
    const setCursor = vi.spyOn(store, 'setCursor').mockImplementationOnce(() => {
      throw new Error('Synthetic cursor failure');
    });
    try {
      expect(await ingest.poll()).toMatchObject({ inserted: 0, skipped: 1 });
    } finally {
      setCursor.mockRestore();
    }
    expect(store.sessionLastTs('antigravity', 'wake-retry')).toBe(start + 1_000);

    const newDb = createConversation('new-after-wake');
    clock += 6_000;
    insertStep(newDb, 0, stepMetadata(600, { 2: 1, 3: 600 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 2, skipped: 0 });
    expect(ingest.recentOutput(clock)).toBe(600);
    expect(store.sessionLastTs('antigravity', 'wake-retry')).toBe(start + 420_000);

    clock += 6_000;
    insertStep(db, 2, stepMetadata(606, { 2: 1, 3: 200 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
    expect(ingest.recentOutput(clock)).toBe(800);
    expect(Object.fromEntries(ingest.recentOutputBySession(clock))).toEqual({ 'new-after-wake': 600, 'wake-retry': 200 });
    expect(store.sessionLastTs('antigravity', 'wake-retry')).toBe(clock);
  });

  it('用量库所有文本列和日志都不含其他 protobuf 字段里的内容', async () => {
    const db = createConversation('privacy');
    const otherFields = [bytesField(41, email), bytesField(42, privateContent)];
    insertModel(db, modelId, model, otherFields);
    insertStep(db, 1, stepMetadata(1, { 1: modelId, 2: 9, 3: 1 }, otherFields));

    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0, activityChanged: true });
    expect(store.sessionsActiveSince(start)[0]?.lastModel).toBe(model);
    const text = readUsage((usage) => usage.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
      .flatMap(({ name }) => {
        const table = String(name);
        const columns = usage.prepare("SELECT name FROM pragma_table_info(?) WHERE type = 'TEXT'").all(table);
        if (columns.length === 0) return [];
        const projection = columns.map((column) => quoteIdentifier(String(column.name))).join(', ');
        return usage.prepare(`SELECT ${projection} FROM ${quoteIdentifier(table)}`).all().flatMap((row) => Object.values(row));
      }));
    expect(logs.length).toBeGreaterThan(0);
    for (const value of [...text, ...logs]) {
      if (typeof value !== 'string') continue;
      expect(value).not.toContain(email);
      expect(value).not.toContain(privateContent);
    }
  });

  it('孤立坏行与坏库，继续导入其他有效记录', async () => {
    const db = createConversation('healthy');
    const badWire = Buffer.from([0x4a, 0x80]);
    db.prepare('INSERT INTO gen_metadata (data) VALUES (?)').run(badWire);
    insertModel(db, modelId, model);
    insertStep(db, 1, Buffer.concat([stepMetadata(1), bytesField(9, [badWire])]));
    insertStep(db, 2, stepMetadata(2, { 1: modelId, 2: 18, 3: 2 }));
    insertStep(db, 3, badWire);
    const missingTable = openWriter('missing-table');
    missingTable.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
    const damaged = sourcePath('damaged');
    writeFileSync(damaged, Buffer.alloc(4096, 0xff));

    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 2 });
    expect(sums()).toMatchObject({ events: 1, total: 20 });
    expect(store.getCursor(sourcePath('healthy'))).toMatchObject({ offset: 2 });
    expect(store.getCursor(sourcePath('missing-table'))).toBeNull();
    expect(store.getCursor(damaged)).toBeNull();
  });

  it('跳过范围外的步骤和用量时间，有效记录照常导入', async () => {
    const invalidDateSeconds = (8_640_000_000_001_000 - start) / 1000;
    const before2000Seconds = (Date.UTC(2000, 0, 1) - start) / 1000 - 1;
    const tomorrowSeconds = (clock - start + 86_400_000) / 1000;
    const badOnly = createConversation('no-valid-time');
    insertStep(badOnly, 0, stepMetadata(invalidDateSeconds), 14, 1);
    const db = createConversation('mixed-times');
    insertStep(db, 0, stepMetadata(before2000Seconds), 14);
    insertStep(db, 1, stepMetadata(5, { 2: 12, 3: 8 }));
    insertStep(db, 2, stepMetadata(before2000Seconds, { 2: 100, 3: 800 }));
    insertStep(db, 3, stepMetadata(tomorrowSeconds + 1, { 2: 100, 3: 800 }));
    insertStep(db, 4, stepMetadata(invalidDateSeconds, { 2: 100, 3: 800 }));
    insertStep(db, 5, stepMetadata(tomorrowSeconds + 1), 14, 8);

    expect(await ingest.poll()).toMatchObject({ opened: 2, inserted: 1, skipped: 0 });
    expect(sums()).toMatchObject({ events: 1, total: 20 });
    expect(store.sessionLastTs('antigravity', 'no-valid-time')).toBeNull();
    expect(store.rootSessionDetails('antigravity', 'no-valid-time').firstTs).toBeNull();
    expect(store.rootSessionDetails('antigravity', 'mixed-times').firstTs).toBe(start + 5_000);
    expect(runningRoots(store, 'antigravity', clock)).toEqual([
      { sessionId: 'mixed-times', lastActiveAt: start + 5_000 },
    ]);
  });

  it('历史时间越界的会话在重开用量库后有新步骤时，重新进入卡片', async () => {
    const db = createConversation('recovered');
    clock = start + 600_000;
    insertStep(db, 0, stepMetadata(420), 14);
    await ingest.poll();
    {
      using usage = new DatabaseSync(usagePath);
      usage.prepare("UPDATE sessions SET firstTs = ?, lastTs = ? WHERE tool = 'antigravity' AND sessionId = ?")
        .run(946_684_799_999, 8_640_000_000_001_000, 'recovered');
    }
    store.close();
    store = UsageStore.open(usagePath);
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    expect((await ingest.poll()).opened).toBe(0);
    expect(runningRoots(store, 'antigravity', clock)).toEqual([]);

    clock += 6_000;
    insertStep(db, 1, stepMetadata(605), 14, 9);
    const result = await ingest.poll();
    expect(getActiveSessions(store, null, 'antigravity', clock)).toMatchObject({
      total: 1,
      list: [{ sessionId: 'recovered', lastActiveAt: new Date(clock).toISOString() }],
    });
    expect(result).toMatchObject({ activityChanged: true, inserted: 0 });
  });

  it.each([
    { kind: '永久越界', cursorTs: 8_640_000_000_001_000, invalid: true },
    { kind: '合法但在三天后', cursorTs: start + 600_000 + 3 * 86_400_000, invalid: false },
  ])('游标时间$kind，重开后实时用量仍能恢复卡片和上下文', async ({ cursorTs, invalid }) => {
    const sessionId = 'recovered-cursor';
    const path = sourcePath(sessionId);
    const db = createConversation(sessionId);
    clock = start + 600_000;
    insertStep(db, 0, stepMetadata(420, { 2: 100, 3: 10 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1 });
    {
      using usage = new DatabaseSync(usagePath);
      usage.prepare('UPDATE file_cursors SET lastEventTs = ? WHERE path = ?').run(cursorTs, path);
      if (invalid) {
        usage.prepare("UPDATE sessions SET lastTs = ? WHERE tool = 'antigravity' AND sessionId = ?").run(cursorTs, sessionId);
      }
    }

    store.close();
    store = UsageStore.open(usagePath);
    expect.soft(store.getCursor(path)?.lastEventTs).toBe(invalid ? null : cursorTs);
    expect.soft(store.sessionLastTs('antigravity', sessionId)).toBe(invalid ? null : start + 420_000);
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    await ingest.poll();

    clock = start + 780_000;
    insertStep(db, 1, stepMetadata(640, { 2: 400, 3: 600 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
    expect.soft(store.sessionLastTs('antigravity', sessionId)).toBe(start + 640_000);
    expect.soft(ingest.recentOutput(clock)).toBe(0);

    clock = start + 786_000;
    insertStep(db, 2, stepMetadata(785, { 2: 900, 3: 700, 5: 100 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, skipped: 0 });
    const pricing = fakePricing({ contextLimit: () => 2_000 });
    expect(getActiveSessions(store, pricing, 'antigravity', clock)).toMatchObject({
      total: 1,
      list: [{ sessionId, lastActiveAt: new Date(clock).toISOString(), contextPercent: 50 }],
    });
  });

  it('活动中的子会话摘要消失时，子和孙的用量仍只算在顶层一次', async () => {
    const file = join(directory, 'conversation_summaries.db');
    const db = new DatabaseSync(file);
    writers.push(db);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, status TEXT
      );
      INSERT INTO conversation_summaries VALUES
        ('root', '顶层', '', 'RUNNING'),
        ('child', '子', 'root', 'RUNNING'),
        ('grandchild', '孙', 'child', 'RUNNING');
    `);
    insertStep(createConversation('child'), 0, stepMetadata(10, { 2: 5, 3: 100 }));
    insertStep(createConversation('grandchild'), 0, stepMetadata(11, { 2: 5, 3: 200 }));
    const summaries = new AntigravitySummaries({ store, file });
    const grouped = () => getActiveSessions(store, null, 'antigravity', clock);
    const expected = {
      total: 1,
      list: [{ sessionId: 'root', title: '顶层', subagents: 2, totalTokens: 310 }],
    };
    await summaries.sync();
    expect(await ingest.poll()).toMatchObject({ opened: 2, inserted: 2, skipped: 0 });
    expect(grouped()).toMatchObject(expected);

    db.exec("DELETE FROM conversation_summaries WHERE conversation_id = 'child'");
    await summaries.sync();
    expect(grouped()).toMatchObject(expected);

    db.exec("UPDATE conversation_summaries SET title = '改名的孙' WHERE conversation_id = 'grandchild'");
    expect(await summaries.sync()).toMatchObject({ updated: 1 });
    expect(grouped()).toMatchObject(expected);
    expect(store.sessionsActiveSince(start).find(({ sessionId }) => sessionId === 'child'))
      .toMatchObject({ title: '子', parentSessionId: 'root' });
  });

  it('游标写入失败时回滚用量和会话，下一次轮询可重试', async () => {
    const db = createConversation('retry');
    const path = sourcePath('retry');
    insertStep(db, 1, stepMetadata(1, { 1: modelId, 2: 9, 3: 1 }));
    await ingest.poll();
    const cursor = store.getCursor(path);
    const sessions = store.sessionsActiveSince(start);
    const totals = sums();
    insertStep(db, 2, stepMetadata(2, { 1: modelId, 2: 18, 3: 2 }));
    const setCursor = vi.spyOn(store, 'setCursor').mockImplementationOnce(() => {
      throw new Error('Synthetic cursor failure');
    });

    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 1, activityChanged: false });
    setCursor.mockRestore();
    expect(store.getCursor(path)).toEqual(cursor);
    expect(store.sessionsActiveSince(start)).toEqual(sessions);
    expect(sums()).toEqual(totals);
    expect(ingest.recentOutput(clock)).toBe(0);
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0, activityChanged: true });
    expect(sums()).toMatchObject({ events: 2, total: 30 });
    expect(ingest.recentOutput(clock)).toBe(2);
  });

  it('源库移除后轮询正常，已导入的用量仍可查询', async () => {
    const db = createConversation('removed');
    insertStep(db, 1, stepMetadata(1, { 1: modelId, 2: 9, 3: 1 }));
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0, activityChanged: true });
    db.close();
    unlinkSync(sourcePath('removed'));

    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 0, skipped: 0, activityChanged: false });
    expect(sums()).toMatchObject({ events: 1, total: 10 });
  });

  it('没有摘要状态时，一次 WAL 变化也能续期进行中步骤，已结束步骤不会续期', async () => {
    const db = createConversation('activity');
    insertStep(db, 1, stepMetadata(3, { 1: modelId, 2: 70, 3: 1, 5: 30 }));
    await ingest.poll();

    clock = start + 20_000;
    insertStep(db, 2, stepMetadata(16), 14, 9);
    let result = await ingest.poll();
    expect(store.sessionsActiveSince(start)[0]?.lastTs).toBe(clock);
    expect(result).toMatchObject({ inserted: 0, opened: 1, activityChanged: true });

    clock = start + 26_000;
    insertStep(db, 3, stepMetadata(21), 14, 8);
    await ingest.poll();
    const tick = db.prepare('UPDATE steps SET metadata = ? WHERE idx = 3');
    clock = start + 91_000;
    tick.run(stepMetadata(21, undefined, [bytesField(41, 'tick')]));
    expect(await ingest.poll()).toMatchObject({ inserted: 0, opened: 1, activityChanged: true });
    expect(store.sessionLastTs('antigravity', 'activity')).toBe(clock);

    const lastActiveAt = clock;
    clock += 6_000;
    db.exec('UPDATE steps SET status = 3');
    result = await ingest.poll();
    expect(store.sessionsActiveSince(start)[0]).toMatchObject({ lastTs: lastActiveAt, contextTokens: 100 });
    expect(result).toMatchObject({ inserted: 0, opened: 1, activityChanged: false });
  });

  it('新对话的库刚建好还没有步骤：之后的第一步（等确认、没有用量）也算新的一步（Gemini 复核 2.1）', async () => {
    await ingest.poll(); // 追平：目录里还没有库
    clock += 6_000;
    const db = createConversation('fresh-empty');
    expect((await ingest.poll()).opened).toBe(1); // 空表
    clock += 6_000;
    insertStep(db, 0, stepMetadata(30), 14, 9);
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: true });
    expect(runningRoots(store, 'antigravity', clock)).toHaveLength(1);
  });

  it('启动时读不了对话目录：下一次读到时仍按追平处理，旧回复不进速率（Gemini 复核 2.2）', async () => {
    rmSync(conversations, { recursive: true, force: true });
    clock = start + 600_000;
    expect(await ingest.poll()).toMatchObject({ opened: 0 });
    mkdirSync(conversations);
    const db = createConversation('backlog');
    insertStep(db, 0, stepMetadata(420, { 1: modelId, 2: 10, 3: 18_000 })); // 3 分钟前开始、已写完
    clock += 6_000;
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 1 });
    expect(ingest.recentOutput(clock)).toBe(0);
    expect(store.sessionLastTs('antigravity', 'backlog')).toBe(start + 420_000);
  });

  it.each([
    { firstAttempt: 600_000, firstStep: 602 },
    { firstAttempt: 600_750, firstStep: 600 },
  ])('启动时目录尚未创建：只计入启动秒及之后新库的输出（$firstAttempt，首步 $firstStep 秒）', async ({ firstAttempt, firstStep }) => {
    conversations = join(directory, 'late-conversations');
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    clock = start + firstAttempt;
    expect(await ingest.poll()).toMatchObject({ opened: 0, inserted: 0 });
    mkdirSync(conversations);
    insertStep(createConversation('backlog'), 0, stepMetadata(420, { 2: 1, 3: 18_000 }));
    insertStep(createConversation('new-reply'), 0, stepMetadata(firstStep, { 2: 1, 3: 600 }));

    clock = start + 606_000;
    expect(await ingest.poll()).toMatchObject({ opened: 2, inserted: 2, skipped: 0 });
    expect(ingest.recentOutput(clock)).toBe(600);
    expect(store.sessionLastTs('antigravity', 'backlog')).toBe(start + 420_000);
    expect(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId: 'new-reply', lastActiveAt: clock }]);
  });

  it('睡眠期间新建的库唤醒后仍按记录时间追平，输出不进速率', async () => {
    await ingest.poll();
    clock = start + 200_000;
    insertStep(createConversation('created-during-sleep'), 0, stepMetadata(20, { 2: 1, 3: 600 }));

    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 1, skipped: 0 });
    expect(ingest.recentOutput(clock)).toBe(0);
    expect(store.sessionLastTs('antigravity', 'created-during-sleep')).toBe(start + 20_000);
  });

  it('启动时目录尚未创建，三分钟后唤醒时旧回复只按记录时间追平', async () => {
    conversations = join(directory, 'late-conversations');
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    clock = start;
    expect(await ingest.poll()).toMatchObject({ opened: 0, inserted: 0 });
    clock = start + 10_000;
    mkdirSync(conversations);
    insertStep(createConversation('older-reply'), 0, stepMetadata(2, { 2: 1, 3: 600 }));

    clock = start + 180_000;
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 1, skipped: 0 });
    expect.soft(ingest.recentOutput(clock)).toBe(0);
    expect.soft(runningRoots(store, 'antigravity', clock)).toEqual([]);
    expect(store.sessionLastTs('antigravity', 'older-reply')).toBe(start + 2_000);
  });

  it('第 180 秒唤醒时仍读不到目录，第 186 秒读到的旧回复仍按唤醒追平', async () => {
    conversations = join(directory, 'late-conversations');
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    clock = start;
    expect(await ingest.poll()).toMatchObject({ opened: 0, inserted: 0 });

    clock = start + 180_000;
    expect(await ingest.poll()).toMatchObject({ opened: 0, inserted: 0 });
    mkdirSync(conversations);
    insertStep(createConversation('older-reply'), 0, stepMetadata(2, { 2: 1, 3: 600 }));

    clock = start + 186_000;
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 1 });
    expect.soft(ingest.recentOutput(clock)).toBe(0);
    expect.soft(runningRoots(store, 'antigravity', clock)).toEqual([]);
    expect(store.sessionLastTs('antigravity', 'older-reply')).toBe(start + 2_000);
  });

  it('并行调用工具时最后一步先结束、前面的还在跑：照样算运行中；30 分钟前开始、残留的「进行中」不算', async () => {
    const db = createConversation('parallel');
    insertStep(db, 1, stepMetadata(3, { 1: modelId, 2: 70, 3: 1, 5: 30 }));
    // 慢工具（第 2 步，状态 1）还在跑，快工具（第 3 步）已经结束
    clock = start + 20_000;
    insertStep(db, 2, stepMetadata(15), 132, 1);
    insertStep(db, 3, stepMetadata(16), 132, 3);
    await ingest.poll();
    const tick = db.prepare('UPDATE steps SET metadata = ? WHERE idx = 2');
    clock += 6_000;
    tick.run(stepMetadata(15, undefined, [bytesField(41, 'first tick')]));
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: true });
    expect(store.sessionLastTs('antigravity', 'parallel')).toBe(clock);

    // 31 分钟后，文件变化也不能让残留的进行中状态重新计为活动。
    const lastActiveAt = clock;
    clock += 31 * 60_000;
    await ingest.poll(); // 隔了 2 分钟以上，这一次按追平处理
    for (const marker of ['first touch', 'second touch']) {
      clock += 5_000;
      tick.run(stepMetadata(15, undefined, [bytesField(41, marker)]));
      expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: false });
      expect(store.sessionLastTs('antigravity', 'parallel')).toBe(lastActiveAt);
    }
  });

  it('子会话摘要为 IDLE 时，间隔 45 秒的两次指纹变化都不算活动', async () => {
    const path = sourcePath('stale-progress');
    const db = createConversation('stale-progress');
    store.writeSessionParent('antigravity', 'stale-progress', 'root');
    ingest = new AntigravityIngest({
      store, dir: conversations, now: () => clock, conversationIdle: (id) => id === 'stale-progress',
    });
    clock = start + 600_000;
    insertStep(db, 0, stepMetadata(180), 132, 1); // 7 分钟前中断
    insertStep(db, 1, stepMetadata(420), 132, 3); // 3 分钟前已结束
    await ingest.poll();
    const touch = () => {
      const { atime, mtimeMs } = statSync(path);
      utimesSync(path, atime, new Date(mtimeMs - 60_000));
    };

    clock += 6_000;
    touch();
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: false });
    expect(runningRoots(store, 'antigravity', clock)).toEqual([]);

    clock += 44_000;
    expect((await ingest.poll()).opened).toBe(0);
    clock += 1_000;
    touch();
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: false });
    expect(runningRoots(store, 'antigravity', clock)).toEqual([]);
  });

  it('摘要为 RUNNING 时，每隔 75 秒的进度更新让生成中的会话持续活跃超过 3 分钟', async () => {
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock, conversationIdle: () => false });
    const db = createConversation('generating');
    insertStep(db, 0, stepMetadata(1), 15, 8);
    await ingest.poll();
    const tick = db.prepare('UPDATE steps SET metadata = ? WHERE idx = 0');

    for (const marker of ['first progress', 'second progress', 'third progress']) {
      clock += 75_000;
      expect(runningRoots(store, 'antigravity', clock)).toHaveLength(1);
      tick.run(stepMetadata(1, undefined, [bytesField(41, marker)]));
      expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: true });
      expect(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId: 'generating', lastActiveAt: clock }]);
    }
  });

  describe('已读到 IDLE 的摘要失联', () => {
    const sessionId = 'generating';
    const missingTable = 'ALTER TABLE conversation_summaries RENAME TO unavailable';
    let summaryDb: DatabaseSync;
    let summaries: AntigravitySummaries;
    let conversation: DatabaseSync;

    beforeEach(async () => {
      const file = join(directory, 'conversation_summaries.db');
      summaryDb = new DatabaseSync(file);
      writers.push(summaryDb);
      summaryDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, status TEXT
        );
        INSERT INTO conversation_summaries VALUES ('generating', '生成中会话', NULL, 'IDLE');
      `);
      summaries = new AntigravitySummaries({ store, file });
      ingest = new AntigravityIngest({
        store, dir: conversations, now: () => clock, conversationIdle: (id) => summaries.isIdle(id),
      });
      clock = start + 600_000;
      conversation = createConversation(sessionId);
      insertStep(conversation, 0, stepMetadata(420), 14);
      expect(await summaries.sync()).toEqual({ opened: true, updated: 1 });
      expect(summaries.isIdle(sessionId)).toBe(true);
      await ingest.poll();
      expect(runningRoots(store, 'antigravity', clock)).toEqual([]);
    });

    async function startStep() {
      clock += 6_000;
      insertStep(conversation, 1, stepMetadata(605), 14, 8);
      expect(await ingest.poll()).toMatchObject({ activityChanged: true, inserted: 0 });
      expect(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId, lastActiveAt: clock }]);
    }

    function updateProgress(marker: string) {
      conversation.prepare('UPDATE steps SET metadata = ? WHERE idx = 1')
        .run(stepMetadata(605, undefined, [bytesField(41, marker)]));
    }

    it.each([
      { loss: '摘要行消失', sql: "DELETE FROM conversation_summaries WHERE conversation_id = 'generating'" },
      { loss: '摘要读取失败', sql: missingTable },
    ])('$loss 后，每隔 75 秒更新同一步的进度仍能连续续期', async ({ sql }) => {
      summaryDb.exec(sql);
      expect(await summaries.sync()).toEqual({ opened: true, updated: 0 });
      expect.soft(summaries.isIdle(sessionId)).toBeUndefined();
      await startStep();

      for (const marker of ['first progress', 'second progress', 'third progress']) {
        clock += 75_000;
        expect.soft(runningRoots(store, 'antigravity', clock)).toHaveLength(1);
        updateProgress(marker);
        await summaries.sync();
        await ingest.poll();
        expect.soft(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId, lastActiveAt: clock }]);
      }
    });

    it('摘要恢复并再次读到 IDLE 后，同一步的进度停止续期', async () => {
      summaryDb.exec(missingTable);
      await summaries.sync();
      await startStep();
      clock += 75_000;
      updateProgress('while unavailable');
      await ingest.poll();
      const lastActiveAt = clock;
      expect.soft(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId, lastActiveAt }]);

      summaryDb.exec('ALTER TABLE unavailable RENAME TO conversation_summaries');
      expect(await summaries.sync()).toEqual({ opened: true, updated: 0 });
      expect(summaries.isIdle(sessionId)).toBe(true);
      clock += 75_000;
      updateProgress('after recovery');
      expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: false });
      expect.soft(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId, lastActiveAt }]);

      clock += 46_000;
      expect(runningRoots(store, 'antigravity', clock)).toEqual([]);
    });
  });

  it('摘要为 IDLE 时，新增步骤和原步骤的新用量仍分别计为活动', async () => {
    ingest = new AntigravityIngest({ store, dir: conversations, now: () => clock, conversationIdle: () => true });
    const db = createConversation('idle-with-new-activity');
    clock = start + 600_000;
    insertStep(db, 0, stepMetadata(420), 15, 8);
    await ingest.poll();
    expect(runningRoots(store, 'antigravity', clock)).toEqual([]);

    clock += 6_000;
    insertStep(db, 1, stepMetadata(605), 14, 9);
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 0, activityChanged: true });
    expect(store.sessionLastTs('antigravity', 'idle-with-new-activity')).toBe(clock);

    clock += 6_000;
    db.prepare('UPDATE steps SET metadata = ?, status = 3 WHERE idx = 0').run(stepMetadata(420, { 2: 2, 3: 600 }));
    expect(await ingest.poll()).toMatchObject({ opened: 1, inserted: 1, activityChanged: true });
    expect(store.sessionLastTs('antigravity', 'idle-with-new-activity')).toBe(clock);
  });

  it('重启按指纹跳过后，第一条新增步骤在等待确认时也算活动', async () => {
    const db = createConversation('restart-waiting');
    const lastIdx = 9_007_199_254_740_992n;
    insertStep(db, 0, stepMetadata(3, { 2: 1, 3: 1 }));
    insertStep(db, lastIdx, stepMetadata(4), 14);
    expect((await ingest.poll()).inserted).toBe(1);

    const restarted = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    clock = start + 600_000;
    expect((await restarted.poll()).opened).toBe(0);
    expect(runningRoots(store, 'antigravity', clock)).toEqual([]);

    clock += 6_000;
    insertStep(db, lastIdx + 1n, stepMetadata(605), 14, 9);
    expect(await restarted.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0, activityChanged: true });
    expect(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId: 'restart-waiting', lastActiveAt: clock }]);
  });

  it.each([
    { format: '只有 db 与 wal', opened: 0, active: false },
    { format: '带 shm 的旧格式', opened: 1, active: true },
    { format: '无法解析', opened: 1, active: true },
  ])('$format 的游标在首次重启读取时安全兼容', async ({ format, opened, active }) => {
    const db = createConversation('legacy-cursor');
    const path = sourcePath('legacy-cursor');
    insertStep(db, 1, stepMetadata(3), 14);
    await ingest.poll();
    const cursor = store.getCursor(path)!;
    const fingerprint = { db: stamp(path), wal: stamp(`${path}-wal`) };
    const legacyState = {
      '只有 db 与 wal': JSON.stringify(fingerprint),
      '带 shm 的旧格式': JSON.stringify({ ...fingerprint, shm: stamp(`${path}-shm`) }),
      '无法解析': '{invalid',
    }[format]!;
    store.setCursor({ ...cursor, state: legacyState });

    const restarted = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    clock = start + 600_000;
    expect(await restarted.poll()).toMatchObject({ opened, inserted: 0, skipped: 0, activityChanged: false });
    clock += 6_000;
    insertStep(db, 2, stepMetadata(605), 14, 9);
    expect(await restarted.poll()).toMatchObject({ opened: 1, inserted: 0, skipped: 0, activityChanged: active });
  });

  it('启动时按游标跳过的旧对话，只合并 WAL 不算运行中，新增步骤后才算', async () => {
    const db = createConversation('old-touched');
    insertStep(db, 1, stepMetadata(3, { 1: modelId, 2: 70, 3: 1, 5: 30 }));
    await ingest.poll();
    clock = start + 6_000;
    await ingest.poll();
    const recordedTs = store.sessionsActiveSince(start)[0]?.lastTs;

    // TokenDock 重启：新的导入器，游标还在、文件没变，第一次轮询（追平）跳过它
    const restarted = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    clock = start + 600_000;
    expect((await restarted.poll()).opened).toBe(0);

    // Antigravity 碰了一下这个旧对话（合并 WAL 之类），没有新步骤、全部已结束
    clock = start + 606_000;
    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(stepMetadata(3, { 1: modelId, 2: 70, 3: 1, 5: 30 }, [bytesField(41, 'touch')]));
    const touched = await restarted.poll();
    expect(touched).toMatchObject({ opened: 1, inserted: 0, activityChanged: false });
    expect(store.sessionsActiveSince(start)[0]?.lastTs).toBe(recordedTs);
    expect(runningRoots(store, 'antigravity', clock)).toEqual([]);

    // 用户在这个旧对话里接着问：最后一步在生成中（状态 8）
    clock = start + 612_000;
    insertStep(db, 2, stepMetadata(610), 15, 8);
    expect((await restarted.poll()).activityChanged).toBe(true);
    expect(runningRoots(store, 'antigravity', clock)).toHaveLength(1);
  });

  it('仅数据库或 WAL 的变化才会重开对话库', async () => {
    const db = createConversation('fingerprint');
    insertStep(db, 0, stepMetadata(1), 14);
    expect((await ingest.poll()).opened).toBe(1);
    expect((await ingest.poll()).opened).toBe(0);

    const shmPath = `${sourcePath('fingerprint')}-shm`;
    const shm = statSync(shmPath);
    utimesSync(shmPath, shm.atime, new Date(shm.mtimeMs - 60_000));
    expect((await ingest.poll()).opened).toBe(0);

    insertStep(db, 1, stepMetadata(2), 14);
    expect((await ingest.poll()).opened).toBe(1);
  });

  it('启动和唤醒只用记录时间，取最后一步与最新用量较晚的一笔', async () => {
    clock = start + 300_000;
    const db = createConversation('catch-up');
    insertStep(db, 0, stepMetadata(2), 14);
    insertStep(db, 1, stepMetadata(20, { 1: modelId, 2: 1, 3: 1 }));
    insertStep(db, 2, stepMetadata(19), 14, 8);
    await ingest.poll();
    expect(store.sessionsActiveSince(start)[0]).toMatchObject({ firstTs: start + 2_000, lastTs: start + 20_000 });
    expect(runningRoots(store, 'antigravity', clock)).toEqual([]);

    clock += 120_001;
    insertStep(db, 3, stepMetadata(350), 14, 8);
    const result = await ingest.poll();
    expect(store.sessionsActiveSince(start)[0]?.lastTs).toBe(start + 350_000);
    expect(result.activityChanged).toBe(false);
  });

  it('新对话只有步骤时也进入运行列表，从第一步开始计时', async () => {
    await ingest.poll();
    clock = start + 19_000;
    const db = createConversation('no-reply');
    insertStep(db, 0, stepMetadata(15), 14);
    insertStep(db, 1, stepMetadata(17), 15, 8);
    const result = await ingest.poll();
    expect(runningRoots(store, 'antigravity', clock)).toEqual([{ sessionId: 'no-reply', lastActiveAt: clock }]);
    expect(store.sessionsActiveSince(start)[0]).toMatchObject({
      firstTs: start + 15_000, lastTs: clock, title: null, lastModel: null, contextTokens: null,
    });
    expect(getActiveSessions(store, null, 'antigravity', clock)).toMatchObject({
      total: 1, list: [{ sessionId: 'no-reply', modelsCount: 0, primaryModel: 'unknown', totalTokens: 0, contextPercent: null }],
    });
    expect(result).toMatchObject({ inserted: 0, activityChanged: true });
  });

  it.each([
    { seconds: 180, output: 18_000, samples: [[0, 6000], [30, 3000], [60, 0]] },
    { seconds: 6, output: 600, samples: [[0, 600], [57, 300], [60, 0]] },
  ])('将 $seconds 秒生成的输出按时间摊开', async ({ seconds, output, samples }) => {
    const seenAt = start + 600_000;
    clock = seenAt - 6_000;
    const db = createConversation('output');
    await ingest.poll();
    clock = seenAt;
    insertStep(db, 0, stepMetadata(600 - seconds, { 1: modelId, 2: 1, 3: output, 9: 100 }));
    await ingest.poll();
    expect(ingest.recentOutput(seenAt - 1)).toBe(0);
    for (const [delay, tokens] of samples) expect(ingest.recentOutput(seenAt + delay! * 1_000)).toBe(tokens);
  });

  it('输出排除启动、唤醒、过旧、过早到达和重复合并的用量，并累加实时插入', async () => {
    const db = createConversation('output-filters');
    clock = start + 1_000_000;
    insertStep(db, 0, stepMetadata(999, { 2: 1, 3: 800 }));
    await ingest.poll();
    expect(ingest.recentOutput(clock)).toBe(0);

    clock += 121_000;
    insertStep(db, 1, stepMetadata(1120, { 2: 1, 3: 800 }));
    expect((await ingest.poll()).inserted).toBe(1);
    expect(ingest.recentOutput(clock)).toBe(0);

    clock += 6_000;
    insertStep(db, 2, stepMetadata(526, { 2: 1, 3: 800 })); // 早于 10 分钟
    insertStep(db, 3, stepMetadata(1188, { 2: 1, 3: 800 })); // 晚于 1 分钟
    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(stepMetadata(1120, { 2: 1, 3: 1000 }));
    expect((await ingest.poll()).inserted).toBe(2);
    expect(ingest.recentOutput(clock)).toBe(0);

    clock += 6_000;
    insertStep(db, 4, stepMetadata(533, { 2: 1, 3: 2000 })); // 恰好早 10 分钟，60 秒内占十分之一
    insertStep(db, 5, stepMetadata(1133, { 2: 1, 3: 600 }));
    insertStep(db, 6, stepMetadata(1193, { 2: 1, 3: 300 })); // 恰好晚 1 分钟，在看到时整笔计入
    expect((await ingest.poll()).inserted).toBe(3);
    expect(ingest.recentOutput(clock)).toBe(1100);
    expect(ingest.recentOutput(clock, 30_000)).toBe(1000);
    expect(ingest.recentOutput(clock + 60_000)).toBe(0);
  });

  it('冷对话库在常规轮询间跳过 stat，新文件立刻发现，强制或冷抽查时立刻拾起续写', async () => {
    const db = createConversation('cold-one');
    insertModel(db, modelId, model);
    insertStep(db, 0, stepMetadata(5, { 1: modelId, 2: 10, 3: 5 }));
    expect(await ingest.poll()).toMatchObject({ inserted: 1, opened: 1 });

    // 把文件修改时间调到热窗口之前，先提交一次旧 mtime 游标，再新建实例模拟重启后已入库的冷对话
    const oldSec = (clock - ANTIGRAVITY_HOT_WINDOW_MS - 60_000) / 1000;
    const dbPath = sourcePath('cold-one');
    utimesSync(dbPath, oldSec, oldSec);
    utimesSync(`${dbPath}-wal`, oldSec, oldSec);
    await ingest.poll();
    // 让 clock 比 lastEventTs 晚过热窗口，重启扫描命中游标并识别为冷文件
    clock += ANTIGRAVITY_HOT_WINDOW_MS + 60_000;
    const coldIngest = new AntigravityIngest({ store, dir: conversations, now: () => clock, log: (line) => logs.push(line) });
    expect(await coldIngest.poll()).toEqual({ inserted: 0, opened: 0, skipped: 0, activityChanged: false });

    // 在冷抽查间隔内续写旧库，同时新建一个新对话库
    clock += 6_000;
    insertStep(db, 1, stepMetadata(6, { 1: modelId, 2: 20, 3: 10 }));
    const fresh = createConversation('brand-new');
    insertModel(fresh, modelId, model);
    insertStep(fresh, 0, stepMetadata(7, { 1: modelId, 2: 30, 3: 15 }));

    // 常规轮询立刻导入新库，跳过冷库
    expect(await coldIngest.poll()).toMatchObject({ inserted: 1, opened: 1 });

    // force 轮询立刻拾起冷库续写，并将其提升回热分层
    clock += 6_000;
    expect(await coldIngest.poll({ force: true })).toMatchObject({ inserted: 1, opened: 1 });

    // 提升回热分层后，6 秒后的常规轮询继续立刻拾起
    clock += 6_000;
    insertStep(db, 2, stepMetadata(8, { 1: modelId, 2: 40, 3: 20 }));
    expect(await coldIngest.poll()).toMatchObject({ inserted: 1, opened: 1 });

    // 再次进入冷态后，到达冷抽查间隔自动拾起
    const oldSec2 = (clock - ANTIGRAVITY_HOT_WINDOW_MS - 60_000) / 1000;
    utimesSync(dbPath, oldSec2, oldSec2);
    utimesSync(`${dbPath}-wal`, oldSec2, oldSec2);
    clock += ANTIGRAVITY_HOT_WINDOW_MS + 60_000;
    const coldIngest2 = new AntigravityIngest({ store, dir: conversations, now: () => clock });
    await coldIngest2.poll();
    clock += ANTIGRAVITY_COLD_CHECK_MS;
    insertStep(db, 3, stepMetadata(9, { 1: modelId, 2: 50, 3: 25 }));
    expect(await coldIngest2.poll()).toMatchObject({ inserted: 1, opened: 1 });
  });
});
