import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeZstdFrames, DshSessionsIngest, nextZstdFrameEnd } from '../../../src/core/ingest/dsh';
import { UsageStore } from '../../../src/core/storage/usage-store';
import { makeTempDirectory, removeTempDirectory } from '../../fixtures/usage/fixtures';

function frame(lines: unknown[]): Buffer {
  return zstdCompressSync(Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8'));
}

describe('DSH 会话日志导入（多帧 zstd + 增量续读）', () => {
  let dir: string;
  let store: UsageStore;

  beforeEach(() => {
    dir = makeTempDirectory();
    store = UsageStore.open(join(dir, 'usage.db'));
  });

  afterEach(() => {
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
    const f1 = frame([{ type: 'session', version: 4, id: 'session-root-1', createdAt: t0 }]);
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

  it('skippable 帧与坏魔数处理安全', () => {
    const skippable = Buffer.alloc(12);
    skippable.writeUInt32LE(0x184d2a50, 0);
    skippable.writeUInt32LE(4, 4);
    const data = frame([{ ok: true }]);
    const combined = Buffer.concat([skippable, data]);
    expect(nextZstdFrameEnd(combined, 0)).toBe(12);
    expect(decodeZstdFrames(combined)).toEqual({ consumed: combined.length, text: '{"ok":true}\n' });
    expect(nextZstdFrameEnd(Buffer.from([1, 2, 3, 4]), 0)).toBe(-2);
  });
});
