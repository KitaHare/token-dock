import { mkdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityIngest, PENDING_WAIT_MS } from '../../../src/core/ingest/antigravity';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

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

function insertStep(db: DatabaseSync, idx: number, metadata: Buffer, type = 15): void {
  db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(idx, type, metadata);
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
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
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
    ingest = new AntigravityIngest({ store, dir: conversations, log: (line) => logs.push(line) });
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
    const fingerprint = { db: stamp(path), wal: stamp(`${path}-wal`), shm: stamp(`${path}-shm`) };

    expect(await ingest.poll()).toEqual({ inserted: 3, opened: 1, skipped: 0 });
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
      firstTs: start + 2_000, lastTs: start + 10_000, lastModel: model, contextTokens: 527, contextLimit: null,
    }]);
    const cursor = store.getCursor(path);
    expect(cursor).toMatchObject({
      path, tool: 'antigravity', offset: 2, ...fingerprint.db,
      lastEventTs: start + 10_000, headHash: expect.stringMatching(/^[0-9a-f]+$/),
    });
    expect(JSON.parse(cursor?.state ?? '{}')).toEqual(fingerprint);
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
      expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 1 });
    } finally {
      setCursor.mockRestore();
    }
    expect(models()).toEqual([placeholder, placeholder]);
    expect(store.sessionsActiveSince(start)[0]?.lastModel).toBe(placeholder);

    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0 });
    expect(models()).toEqual([model, model]);
    expect(store.sessionsActiveSince(start)[0]?.lastModel).toBe(model);
  });

  it('识别 WAL 和 SHM 的变化，尾部重读会补全用量且不重复计数', async () => {
    const db = createConversation('active');
    const path = sourcePath('active');
    insertModel(db, modelId, model);
    insertStep(db, 10, stepMetadata(10, { 1: modelId, 2: 10, 3: 5 }));
    insertStep(db, 11, stepMetadata(11, { 1: modelId, 3: 3 }));
    insertStep(db, 12, stepMetadata(12, { 1: modelId, 2: 10, 3: 5 }));
    const polls = await Promise.all([ingest.poll(), ingest.poll()]);
    expect(polls).toEqual([{ inserted: 2, opened: 1, skipped: 0 }, { inserted: 0, opened: 0, skipped: 0 }]);
    expect(await new AntigravityIngest({ store, dir: conversations }).poll()).toEqual({
      inserted: 0, opened: 0, skipped: 0,
    });

    const mainBefore = stamp(path);
    const walPath = `${path}-wal`;
    const walBefore = stamp(walPath);
    insertStep(db, 13, stepMetadata(13, { 1: modelId, 2: 20, 3: 5 }));
    expect(stamp(path)).toEqual(mainBefore);
    expect(stamp(walPath).size).toBeGreaterThan(walBefore.size);
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0 });
    expect(sums()).toMatchObject({ events: 3, total: 55 });

    const beforeReread = sums();
    const shmPath = `${path}-shm`;
    const shm = statSync(shmPath);
    const walAfter = stamp(walPath);
    utimesSync(shmPath, shm.atimeMs / 1000, (shm.mtimeMs - 60_000) / 1000);
    expect(stamp(path)).toEqual(mainBefore);
    expect(stamp(walPath)).toEqual(walAfter);
    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0 });
    expect(sums()).toEqual(beforeReread);

    const update = db.prepare('UPDATE steps SET metadata = ? WHERE idx = ?');
    update.run(stepMetadata(11, { 1: modelId, 2: 7, 3: 3, 5: 5, 9: 1 }), 11);
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0 });
    expect(sums()).toMatchObject({ events: 4, total: 70 });

    update.run(stepMetadata(13, { 1: modelId, 2: 20, 3: 8 }), 13);
    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 0 });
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
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0 });
    expect(sums()).toMatchObject({ events: 1, total: 10 });
  });

  it('用量库所有文本列和日志都不含其他 protobuf 字段里的内容', async () => {
    const db = createConversation('privacy');
    const otherFields = [bytesField(41, email), bytesField(42, privateContent)];
    insertModel(db, modelId, model, otherFields);
    insertStep(db, 1, stepMetadata(1, { 1: modelId, 2: 9, 3: 1 }, otherFields));

    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0 });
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

    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 1, skipped: 1 });
    setCursor.mockRestore();
    expect(store.getCursor(path)).toEqual(cursor);
    expect(store.sessionsActiveSince(start)).toEqual(sessions);
    expect(sums()).toEqual(totals);
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0 });
    expect(sums()).toMatchObject({ events: 2, total: 30 });
  });

  it('源库移除后轮询正常，已导入的用量仍可查询', async () => {
    const db = createConversation('removed');
    insertStep(db, 1, stepMetadata(1, { 1: modelId, 2: 9, 3: 1 }));
    expect(await ingest.poll()).toEqual({ inserted: 1, opened: 1, skipped: 0 });
    db.close();
    unlinkSync(sourcePath('removed'));

    expect(await ingest.poll()).toEqual({ inserted: 0, opened: 0, skipped: 0 });
    expect(sums()).toMatchObject({ events: 1, total: 10 });
  });
});
