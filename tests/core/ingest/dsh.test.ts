import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DshSessionsIngest, nextZstdFrameEnd } from '../../../src/core/ingest/dsh';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

function frame(lines: unknown[]): Buffer {
  return zstdCompressSync(Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8'));
}

const ts = Date.UTC(2026, 11, 26);

function message(n: number) {
  return {
    type: 'assistant/message', time: ts + n,
    data: { message: { id: 'msg-' + n }, model: 'model-' + n, usage: { inputTokens: 70 } },
  };
}

function skippable(length: number): Buffer {
  const bytes = Buffer.alloc(length);
  bytes.writeUInt32LE(0x184d2a50, 0);
  bytes.writeUInt32LE(length - 8, 4);
  return bytes;
}

describe('DSH 会话日志导入（多帧 zstd + 增量续读）', () => {
  let dir: string;
  let store: UsageStore;

  beforeEach(() => {
    dir = makeTempDirectory();
    store = UsageStore.open(join(dir, 'usage.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    removeTempDirectory(dir);
  });

  it('目录不存在时安全返回 0 笔', async () => {
    const ingest = new DshSessionsIngest({ store, dir: join(dir, 'missing-sessions') });
    await expect(ingest.poll()).resolves.toEqual({ inserted: 0, activityChanged: false });
  });

  it('正确解压拼接多帧 zstd，并在追加新帧和遇到尾部半帧时精确增量续读', async () => {
    const sessionsDir = join(dir, 'sessions');
    const sessionFolder = join(sessionsDir, '--workspace-a--', 'session-root-1');
    await mkdir(sessionFolder, { recursive: true });
    const file = join(sessionFolder, 'session.v4.jsonl.zstd');

    const t0 = Date.UTC(2026, 11, 26, 10, 0, 0);
    const f1 = Buffer.concat([skippable(5000), frame([
      { type: 'session', version: 4, id: 'session-root-1', createdAt: t0 },
      { type: 'request/context', data: { contextWindow: 5000 } },
    ])]);
    const f2 = frame([
      { type: 'session/title', seq: 2, time: t0 + 1000, data: { title: '分析 DSH 架构' } },
      {
        type: 'assistant/message',
        seq: 3,
        time: t0 + 2000,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'm1', source: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } },
          usage: { inputTokens: 1_200, cacheReadTokens: 8_000, outputTokens: 150, totalTokens: 9_350 },
        },
      },
    ]);
    await writeFile(file, Buffer.concat([f1, f2]));

    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir: sessionsDir, log: (l) => logs.push(l) });
    expect(await ingest.poll()).toEqual({ inserted: 1, activityChanged: true });
    expect(logs).toEqual(['DSH：新记 1 笔用量']);
    const cursor = store.getCursor(file)!;
    expect(cursor.offset).toBeGreaterThan(4096);
    expect(cursor.offset).toBe(f1.length + f2.length);
    // 仅在游标里改变上下文上限，若重读 f1，哪怕保留了会话状态也会被覆盖回 5000。
    expect(store.rootSessionDetails('dsh', 'session-root-1').contextLimit).toBe(5000);
    store.setCursor({ ...cursor, state: JSON.stringify({ ...JSON.parse(cursor.state!), contextLimit: 123456 }) });

    // 未变化时不重复写入
    expect(await ingest.poll()).toEqual({ inserted: 0, activityChanged: false });

    // 追加一个完整帧 + 一个写到一半的半帧
    const f3 = frame([{
      type: 'assistant/message',
      seq: 4,
      time: t0 + 5000,
      data: {
        turn: 1,
        step: 2,
        message: { id: 'm2', source: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } },
        usage: { inputTokens: 300, cacheReadTokens: 10_000, cacheWriteTokens: 40, outputTokens: 250 },
      },
    }]);
    const f4 = frame([{
      type: 'assistant/message',
      seq: 5,
      time: t0 + 8000,
      data: {
        turn: 1,
        step: 3,
        message: { id: 'm3', source: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } },
        usage: { inputTokens: 100, cacheReadTokens: 12_000, outputTokens: 50 },
      },
    }]);
    const split = Math.floor(f4.length / 2);
    await appendFile(file, Buffer.concat([f3, f4.subarray(0, split)]));

    // 完整帧 f3 被导入，半帧 f4 留在游标后面等待写完
    expect(await ingest.poll()).toEqual({ inserted: 1, activityChanged: true });
    expect(store.getCursor(file)?.offset).toBe(cursor.offset + f3.length);
    expect(store.rootSessionDetails('dsh', 'session-root-1').contextLimit).toBe(123456);
    expect(logs).toEqual(['DSH：新记 1 笔用量', 'DSH：新记 1 笔用量']);
    expect(store.sumByTool(0, t0 + 60_000).dsh).toEqual({
      uncachedInput: 1_500,
      cacheWrite5m: 40,
      cacheWrite1h: 0,
      cacheRead: 18_000,
      output: 400,
      reasoning: 0,
      total: 19_940,
      events: 2,
    });

    // 补齐 f4 的剩余字节，下轮立刻补读且不重复记前面
    await appendFile(file, f4.subarray(split));
    expect(await ingest.poll()).toEqual({ inserted: 1, activityChanged: true });
    expect(store.getCursor(file)?.offset).toBe(cursor.offset + f3.length + f4.length);
    expect(store.sumByTool(0, t0 + 60_000).dsh).toEqual({
      uncachedInput: 1_600,
      cacheWrite5m: 40,
      cacheWrite1h: 0,
      cacheRead: 30_000,
      output: 450,
      reasoning: 0,
      total: 32_090,
      events: 3,
    });

    const details = store.rootSessionDetails('dsh', 'session-root-1');
    expect(details).toMatchObject({
      title: '分析 DSH 架构',
      firstTs: t0,
      lastModel: 'deepseek/deepseek-v4.1-flash',
      contextTokens: 12_100,
      subagents: 0,
    });
    expect(store.modelChannels()).toEqual([
      { tool: 'dsh', model: 'deepseek/deepseek-v4.1-flash', channel: 'commandcode' },
    ]);
  });

  it.each(['等五分钟', '文件变化'])('一个文件写库失败不影响下一个，%s 后才重试，日志只有错误类型', async (retry) => {
    const first = join(dir, 'session.v1.jsonl.zstd');
    const second = join(dir, 'session.v2.jsonl.zstd');
    await writeFile(first, frame([message(1)]));
    await writeFile(second, frame([message(2)]));
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, log: (line) => logs.push(line) });
    const now = vi.spyOn(Date, 'now').mockReturnValue(ts);
    const setCursor = store.setCursor.bind(store);
    vi.spyOn(store, 'setCursor').mockImplementationOnce((cursor) => {
      setCursor(cursor);
      throw new RangeError(first + ' private-content');
    });

    expect(await ingest.poll()).toEqual({ inserted: 1, activityChanged: true });
    expect(store.getCursor(first)).toBeNull();
    expect(store.getCursor(second)?.offset).toBe(frame([message(2)]).length);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 1, total: 70 });
    expect(logs).toEqual(['DSH：RangeError', 'DSH：新记 1 笔用量']);
    now.mockReturnValue(ts + 299_999);
    expect(await ingest.poll()).toEqual({ inserted: 0, activityChanged: false });
    expect(store.getCursor(first)).toBeNull();

    if (retry === '文件变化') await appendFile(first, frame([message(3)]));
    else now.mockReturnValue(ts + 300_000);
    const additional = retry === '文件变化' ? 2 : 1;
    expect((await ingest.poll()).inserted).toBe(additional);
    expect(store.sumByTool(0, ts + 100).dsh.events).toBe(1 + additional);
    expect(logs).toHaveLength(3);
  });

  it.each(['压缩字节', '解压字节', '未压缩行'])('按%s分段，第二段回滚不影响第一段的用量、会话和游标', async (mode) => {
    const plain = mode === '未压缩行';
    const file = join(dir, plain ? 'session.jsonl' : 'session.jsonl.zst');
    const chunks = [1, 2, 3].map((n) => {
      const text = Buffer.from(JSON.stringify(message(n)) + '\n');
      return plain ? text : zstdCompressSync(text);
    });
    const bytes = Buffer.concat(chunks);
    await writeFile(file, bytes);
    const limits = mode === '压缩字节' ? { compressedBytes: chunks[0]!.length }
      : { decodedBytes: Buffer.byteLength(JSON.stringify(message(1))) + 1 };
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, limits, log: (line) => logs.push(line) });
    const setCursor = store.setCursor.bind(store);
    vi.spyOn(store, 'setCursor').mockImplementationOnce(setCursor).mockImplementationOnce((cursor) => {
      setCursor(cursor);
      throw new Error('synthetic failure');
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(ts);
    expect(await ingest.poll()).toEqual({ inserted: 1, activityChanged: true });
    const cursor = store.getCursor(file)!;
    expect(cursor.offset).toBe(chunks[0]!.length);
    expect(cursor.lastEventTs).toBe(ts + 1);
    expect(JSON.parse(cursor.state!).tailHash).toBe(createHash('sha256').update(chunks[0]!).digest('hex'));
    const id = store.activeSessionRoots('dsh', ts)[0]!.sessionId;
    expect(store.rootSessionDetails('dsh', id).lastModel).toBe('model-1');
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 1, total: 70 });
    expect(logs).toEqual(['DSH：Error', 'DSH：新记 1 笔用量']);
    expect((await ingest.poll()).inserted).toBe(0);
    now.mockReturnValue(ts + 300_000);
    expect((await ingest.poll()).inserted).toBe(2);
    expect(store.rootSessionDetails('dsh', id).lastModel).toBe('model-3');
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 3, total: 210 });
    expect(store.getCursor(file)?.offset).toBe(bytes.length);
  });

  it.each(['坏魔数', '半帧', '未完成的块', '非法块', '解压失败', '无校验和的 raw 块'])('中间有%s仍能恢复后续帧，继续增量追加', async (kind) => {
    const file = join(dir, 'session.jsonl.zstd');
    const a = frame([message(1)]);
    const b = frame([message(2)]);
    const c = frame([message(3)]);
    const damaged = frame([message(99)]);
    const header = [0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x01];
    const bad = kind === '半帧' ? damaged.subarray(0, Math.floor(damaged.length / 2))
      : kind === '未完成的块' ? Buffer.from([...header, 1, 0x80, 0])
      : kind === '非法块' ? Buffer.from([...header, 7, 0, 0])
      : kind === '解压失败' ? Buffer.from([...header, 13, 0, 0, 0])
      : kind === '无校验和的 raw 块' ? zstdCompressSync(Buffer.from('{"a":123456789}')).subarray(0, 11)
      : Buffer.from([1, 2, 3, 4]);
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, log: (line) => logs.push(line) });
    await writeFile(file, Buffer.concat([a, bad, b]));
    expect((await ingest.poll()).inserted).toBe(2);
    expect(store.getCursor(file)?.offset).toBe(a.length + bad.length + b.length);
    await appendFile(file, c);
    expect((await ingest.poll()).inserted).toBe(1);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 3, total: 210 });
    expect(logs).toEqual(['DSH：ZstdFrameError', 'DSH：新记 2 笔用量', 'DSH：新记 1 笔用量']);
  });

  it.each([1, 2, 3])('raw 块只缺最后 %i 字节，下一帧的魔数跨过错误的帧尾仍可恢复', async (missing) => {
    const file = join(dir, 'session.jsonl.zstd');
    const short = zstdCompressSync(Buffer.from('{"a":123456789}')).subarray(0, -missing);
    const bytes = Buffer.concat([frame([message(1)]), short, frame([message(2)])]);
    const logs: string[] = [];
    await writeFile(file, bytes);
    const ingest = new DshSessionsIngest({ store, dir, log: (line) => logs.push(line) });
    expect((await ingest.poll()).inserted).toBe(2);
    expect(store.getCursor(file)?.offset).toBe(bytes.length);
    expect(logs).toEqual(['DSH：ZstdFrameError', 'DSH：新记 2 笔用量']);
  });

  it('限制每轮搜索量，跨轮接着查找，只接受以 { 开始或空的候选帧，坏处只报一次', async () => {
    const file = join(dir, 'session.jsonl.zstd');
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, limits: { searchBytes: 64 }, log: (line) => logs.push(line) });
    const falseMatch = zstdCompressSync(Buffer.from(' \n' + JSON.stringify(message(99)) + '\n'));
    const contents = Buffer.concat([
      frame([message(1)]), Buffer.alloc(140), falseMatch, zstdCompressSync(Buffer.alloc(0)), frame([message(2)]),
    ]);
    await writeFile(file, contents);
    expect((await ingest.poll()).inserted).toBe(1);
    for (let i = 0; i < 5; i++) await ingest.poll();
    expect(store.getCursor(file)?.offset).toBe(contents.length);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 2, total: 140 });
    expect(logs).toEqual(['DSH：ZstdFrameError', 'DSH：新记 1 笔用量', 'DSH：新记 1 笔用量']);
  });

  it('坏数据里有伪半帧且文件每轮都在追加，受限搜索仍能前进', async () => {
    const file = join(dir, 'session.jsonl.zstd');
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, limits: { searchBytes: 16 }, log: (line) => logs.push(line) });
    const fake = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 1, 1, 0x80, 0]);
    await writeFile(file, Buffer.concat([frame([message(1)]), Buffer.alloc(4), fake, Buffer.alloc(40), frame([message(2)])]));
    expect((await ingest.poll()).inserted).toBe(1);
    for (let n = 3; n <= 7; n++) {
      await appendFile(file, frame([message(n)]));
      await ingest.poll();
    }
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 7, total: 490 });
    expect(logs.filter((line) => line.includes('ZstdFrameError'))).toHaveLength(1);
  });

  it.each([[0, 0], [400, 0], [400, 9]])('尾部 %i 字节坏数据记过后被改写（前面仍坏 %i 字节），新帧不漏', async (junk, still) => {
    const file = join(dir, 'session.jsonl.zstd');
    const [a, b, c] = [1, 2, 3].map((n) => frame([message(n)])) as [Buffer, Buffer, Buffer];
    const ingest = new DshSessionsIngest({ store, dir });
    await writeFile(file, Buffer.concat([skippable(5000), a, Buffer.alloc(junk || b.length)]));
    await ingest.poll();
    await writeFile(file, Buffer.concat([skippable(5000), a, Buffer.alloc(still), b, c, skippable(500)]));
    await ingest.poll();
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 3, total: 210 });
  });

  it('垃圾之后的半帧等补齐，不因文件变化重复报同一处损坏', async () => {
    const file = join(dir, 'session.jsonl.zstd');
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, log: (line) => logs.push(line) });
    const b = frame([message(2)]);
    await writeFile(file, Buffer.concat([frame([message(1)]), Buffer.alloc(5), b.subarray(0, 2)]));
    expect((await ingest.poll()).inserted).toBe(1);
    await appendFile(file, b.subarray(2, 10));
    expect((await ingest.poll()).inserted).toBe(0);
    await appendFile(file, b.subarray(10));
    expect((await ingest.poll()).inserted).toBe(1);
    expect(logs).toEqual(['DSH：ZstdFrameError', 'DSH：新记 1 笔用量', 'DSH：新记 1 笔用量']);
  });

  it.each(['等长替换', '替换后变长', '截断后重新长大'])('超过 9 KB 且头部不变，%s 后重读并重置会话状态', async (kind) => {
    const file = join(dir, 'session.jsonl.zstd');
    const common = Buffer.concat([skippable(10_000), frame([message(1)])]);
    const old = frame([{ type: 'request/context', data: { contextWindow: 5000 } }, message(2)]);
    const before = Buffer.concat([common, old, skippable(512 - old.length)]);
    const next = frame([message(3)]);
    const tail = Buffer.concat([next, skippable((kind === '等长替换' ? 512 : 700) - next.length)]);
    const after = Buffer.concat([common, tail]);
    expect(before.length).toBeGreaterThan(9 * 1024);
    expect(before.subarray(0, 4096)).toEqual(after.subarray(0, 4096));
    expect(after.length === before.length).toBe(kind === '等长替换');
    await writeFile(file, before);
    await utimes(file, new Date(ts), new Date(ts));
    const ingest = new DshSessionsIngest({ store, dir });
    expect((await ingest.poll()).inserted).toBe(2);
    const saved = JSON.parse(store.getCursor(file)!.state!);
    expect(saved.tailHash).toBe(createHash('sha256').update(before.subarray(-4096)).digest('hex'));
    expect(saved.contextLimit).toBe(5000);

    if (kind === '截断后重新长大') {
      await truncate(file, common.length);
      await appendFile(file, tail);
    } else {
      await writeFile(file, after);
    }
    await utimes(file, new Date(ts + 5000), new Date(ts + 5000));
    expect((await ingest.poll()).inserted).toBe(1);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 3, total: 210 });
    expect(store.getCursor(file)?.offset).toBe(after.length);
    expect(JSON.parse(store.getCursor(file)!.state!).contextLimit).toBeNull();
  });

  it('游标缺少指纹时即使文件信息没变也从头读；只改开头也能发现', async () => {
    const file = join(dir, 'session.jsonl.zstd');
    const makeFile = (n: number) => {
      const first = frame([message(n)]);
      return Buffer.concat([first, skippable(10_000 - first.length), frame([message(3)])]);
    };
    await writeFile(file, makeFile(1));
    await utimes(file, new Date(ts), new Date(ts));
    const ingest = new DshSessionsIngest({ store, dir });
    expect((await ingest.poll()).inserted).toBe(2);
    const cursor = store.getCursor(file)!;
    const { tailHash, ...old } = JSON.parse(cursor.state!);
    store.setCursor({ ...cursor, state: JSON.stringify(old) });
    expect((await ingest.poll()).inserted).toBe(0);
    expect(JSON.parse(store.getCursor(file)!.state!).tailHash).toBe(tailHash);
    await writeFile(file, makeFile(2));
    await utimes(file, new Date(ts + 5000), new Date(ts + 5000));
    expect((await ingest.poll()).inserted).toBe(1);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 3, total: 210 });
  });

  it('完整帧里的半行跨两轮、跨 UTF-8 字符，只重读半行所在帧，游标不含正文', async () => {
    const file = join(dir, 'session.jsonl.zstd');
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, limits: { compressedBytes: 1 }, log: (line) => logs.push(line) });
    const start = frame([{ type: 'session', id: 'split', createdAt: ts }]);
    const bytes = Buffer.from(JSON.stringify({ content: 'private-content界', ...message(2) }) + '\n');
    const cut = bytes.indexOf('界') + 1;
    const first = zstdCompressSync(Buffer.concat([Buffer.from(JSON.stringify(message(1)) + '\n'), bytes.subarray(0, cut)]));
    const second = zstdCompressSync(Buffer.concat([bytes.subarray(cut), Buffer.from(JSON.stringify(message(3)) + '\n')]));
    await writeFile(file, Buffer.concat([start, first]));
    expect((await ingest.poll()).inserted).toBe(1);
    const cursor = store.getCursor(file)!;
    expect(cursor.offset).toBe(start.length);
    expect(cursor.state).not.toContain('private-content');
    expect(cursor.state).not.toContain('assistant/message');
    expect(JSON.parse(cursor.state!).lastModel).toBeNull();
    expect(store.rootSessionDetails('dsh', 'split').lastModel).toBe('model-1');
    // 文件未变时不应再提交相同的半行。
    const trap = vi.spyOn(store, 'setCursor').mockImplementation(() => { throw new Error('unexpected reread'); });
    expect(await ingest.poll()).toEqual({ inserted: 0, activityChanged: false });
    trap.mockRestore();
    expect(logs).toEqual(['DSH：新记 1 笔用量']);

    await appendFile(file, second);
    expect((await ingest.poll()).inserted).toBe(2);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 3, total: 210 });
    expect(store.getCursor(file)?.offset).toBe(start.length + first.length + second.length);
    expect(store.getCursor(file)?.state).not.toContain('private-content');
    expect((await ingest.poll()).inserted).toBe(0);
  });

  it.each(['.jsonl.zstd', '.jsonl'])('%s 尾部没有换行，完整 JSON 仍入库，未完的行等补齐再读', async (ext) => {
    const file = join(dir, 'session' + ext);
    const encode = (text: string) => ext === '.jsonl' ? Buffer.from(text) : zstdCompressSync(Buffer.from(text));
    const ingest = new DshSessionsIngest({ store, dir });
    const first = encode(JSON.stringify(message(1)));
    await writeFile(file, first);
    expect((await ingest.poll()).inserted).toBe(1);
    expect(store.getCursor(file)?.offset).toBe(first.length);
    const text = JSON.stringify(message(2));
    const rest = encode('\n' + text.slice(0, 23));
    await appendFile(file, rest);
    expect((await ingest.poll()).inserted).toBe(0);
    expect(store.getCursor(file)?.offset).toBe(first.length + (ext === '.jsonl' ? 1 : 0));
    const last = encode(text.slice(23));
    await appendFile(file, last);
    expect((await ingest.poll()).inserted).toBe(1);
    expect(store.getCursor(file)?.offset).toBe(first.length + rest.length + last.length);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 2, total: 140 });
  });

  it.each(['.jsonl.zstd', '.jsonl'])('%s 超长行跨段后丢弃至换行，恰好到上限的下一行正常入库', async (ext) => {
    const file = join(dir, 'session' + ext);
    const encode = (text: string) => ext === '.jsonl' ? Buffer.from(text) : zstdCompressSync(Buffer.from(text));
    const good = JSON.stringify(message(1));
    const bytes = Buffer.concat([encode(' '.repeat(good.length)), encode(JSON.stringify(message(9)) + '\n' + good + '\n')]);
    await writeFile(file, bytes);
    const ingest = new DshSessionsIngest({ store, dir, limits: { lineBytes: Buffer.byteLength(good), decodedBytes: 60 } });
    expect((await ingest.poll()).inserted).toBe(1);
    expect(store.sumByKeyPrefix('dsh', 'dsh:msg-1:').total).toBe(70);
    expect(store.sumByTool(0, ts + 100).dsh.events).toBe(1);
    expect(store.getCursor(file)?.offset).toBe(bytes.length);
  });

  it('单帧跨读取窗口，紧随其后的下一帧不漏记', async () => {
    const file = join(dir, 'session.jsonl.zstd');
    const big = frame([{ content: randomBytes(1100 * 1024).toString('base64') }, message(1)]);
    expect(big.length).toBeGreaterThan(1024 * 1024);
    const bytes = Buffer.concat([big, frame([message(2)])]);
    await writeFile(file, bytes);
    const ingest = new DshSessionsIngest({ store, dir });
    expect((await ingest.poll()).inserted).toBe(2);
    expect(store.getCursor(file)?.offset).toBe(bytes.length);
  });

  it('单帧输出超过上限时跳过，后面的帧继续导入', async () => {
    const file = join(dir, 'session.jsonl.zstd');
    const bytes = Buffer.concat([frame([message(1)]), frame([message(9), { note: 'x'.repeat(500) }]), frame([message(2)])]);
    await writeFile(file, bytes);
    const logs: string[] = [];
    const ingest = new DshSessionsIngest({ store, dir, limits: { frameBytes: 200, searchBytes: 1 }, log: (line) => logs.push(line) });
    expect((await ingest.poll()).inserted).toBe(2);
    expect(store.sumByTool(0, ts + 100).dsh).toMatchObject({ events: 2, total: 140 });
    expect(store.getCursor(file)?.offset).toBe(bytes.length);
    expect(logs).toEqual(['DSH：ZstdFrameError', 'DSH：新记 2 笔用量']);
  });

  it('兼容未压缩 .jsonl 并把子代理会话归并到父会话', async () => {
    const sessionsDir = join(dir, 'sessions');
    const parentDir = join(sessionsDir, '--ws--', 'session-parent');
    const childDir = join(sessionsDir, '--ws--', 'session-child');
    await mkdir(parentDir, { recursive: true });
    await mkdir(childDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 26, 12, 0, 0);
    await writeFile(join(parentDir, 'session.v4.jsonl'), [
      JSON.stringify({ type: 'session', version: 4, id: 'session-parent', createdAt: t0 }),
      JSON.stringify({
        type: 'assistant/message', seq: 1, time: t0 + 1000,
        data: { message: { source: { model: 'deepseek/deepseek-v4.1-flash' } }, usage: { inputTokens: 500, outputTokens: 100 } },
      }),
    ].join('\n') + '\n');
    await writeFile(join(childDir, 'session.v4.jsonl'), [
      JSON.stringify({ type: 'session', version: 4, id: 'session-child', parentSession: 'session-parent', origin: 'subagent', delegationDepth: 1, createdAt: t0 + 2000 }),
      JSON.stringify({
        type: 'assistant/message', seq: 1, time: t0 + 3000,
        data: { message: { source: { model: 'deepseek/deepseek-v4.1-flash' } }, usage: { inputTokens: 200, outputTokens: 50 } },
      }),
    ].join('\n') + '\n');

    const ingest = new DshSessionsIngest({ store, dir: sessionsDir });
    expect(await ingest.poll()).toEqual({ inserted: 2, activityChanged: true });
    expect(store.sessionModelTotals('dsh', 'session-parent')).toEqual([
      { model: 'deepseek/deepseek-v4.1-flash', tokens: 850 },
    ]);
    expect(store.rootSessionDetails('dsh', 'session-parent').subagents).toBe(1);
  });

  it('分叉会话带着原会话历史的副本：同一条消息只记一次，也不算子代理', async () => {
    const sessionsDir = join(dir, 'sessions');
    const t0 = Date.UTC(2026, 11, 26, 12, 0, 0);
    const reply = (id: string, seq: number, time: number, inputTokens: number) => ({
      type: 'assistant/message', seq, time,
      data: { message: { id, source: { model: 'deepseek/deepseek-v4.1-flash' } }, usage: { inputTokens, outputTokens: 10 } },
    });
    const history = [reply('m1', 3, t0 + 1000, 100), reply('m2', 7, t0 + 2000, 200)];
    // 文件夹名让分叉的排在前面，确认先建的先读
    const original = join(sessionsDir, '--ws--', 'z-original');
    const fork = join(sessionsDir, '--ws--', 'a-fork');
    await mkdir(original, { recursive: true });
    await writeFile(join(original, 'session.v4.jsonl.zstd'), frame([
      { type: 'session', version: 4, id: 'original', createdAt: t0, isSeeded: false }, ...history,
    ]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await mkdir(fork, { recursive: true });
    await writeFile(join(fork, 'session.v4.jsonl.zstd'), Buffer.concat([
      frame([{ type: 'session', version: 4, id: 'fork', createdAt: t0 + 60_000, isSeeded: true, parentSession: 'original' }]),
      frame(history),
      frame([{ type: 'session/end-seed', seq: 8, time: t0 + 60_000, data: {} }, reply('m3', 9, t0 + 61_000, 400)]),
    ]));

    expect(await new DshSessionsIngest({ store, dir: sessionsDir }).poll()).toEqual({ inserted: 3, activityChanged: true });
    expect(store.sumByTool(0, t0 + 90_000).dsh).toMatchObject({ events: 3, uncachedInput: 700, output: 30 });
    expect(store.sessionModelTotals('dsh', 'original')).toEqual([{ model: 'deepseek/deepseek-v4.1-flash', tokens: 320 }]);
    expect(store.sessionModelTotals('dsh', 'fork')).toEqual([{ model: 'deepseek/deepseek-v4.1-flash', tokens: 410 }]);
    expect(store.rootSessionDetails('dsh', 'original').subagents).toBe(0);
    expect(store.rootSessionDetails('dsh', 'fork').firstTs).toBe(t0 + 60_000);
  });

  it('子代理再派的子代理也并到最上层会话；上下文上限取日志里的 contextWindow', async () => {
    const t0 = Date.UTC(2026, 11, 26, 12, 0, 0);
    const chain: [string, string | null][] = [['z-root', null], ['m-child', 'z-root'], ['a-grandchild', 'm-child']];
    for (const [id, parentSession] of chain) {
      const folder = join(dir, 'sessions', '--ws--', id);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'session.v4.jsonl.zstd'), frame([
        { type: 'session', version: 4, id, createdAt: t0, ...(parentSession ? { parentSession, origin: 'subagent' } : {}) },
        { type: 'request/context', seq: 1, time: t0, data: { provider: 'p', model: 'x/y', contextWindow: 1_000_000 } },
        { type: 'assistant/message', seq: 2, time: t0 + 1000, data: { message: { id: `m-${id}`, source: { model: 'x/y' } }, usage: { inputTokens: 100, outputTokens: 0 } } },
      ]));
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await new DshSessionsIngest({ store, dir: join(dir, 'sessions') }).poll();
    expect(store.sessionModelTotals('dsh', 'z-root')).toEqual([{ model: 'x/y', tokens: 300 }]);
    expect(store.rootSessionDetails('dsh', 'z-root')).toMatchObject({ subagents: 2, contextLimit: 1_000_000 });
    expect(store.activeSessionRoots('dsh', t0).map(({ sessionId }) => sessionId)).toEqual(['z-root']);
  });

  it('skippable 帧与坏魔数处理安全', async () => {
    const combined = Buffer.concat([skippable(12), frame([message(1)])]);
    expect(nextZstdFrameEnd(combined, 0)).toBe(12);
    const file = join(dir, 'session.jsonl.zstd');
    await writeFile(file, combined);
    expect((await new DshSessionsIngest({ store, dir }).poll()).inserted).toBe(1);
    expect(store.getCursor(file)?.offset).toBe(combined.length);
    expect(nextZstdFrameEnd(Buffer.from([1, 2, 3, 4]), 0)).toBe(-2);
  });
});
