import { mkdir, mkdtempDisposable, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { readCodexQuota } from '../../../src/core/providers/codex-quota';

const now = new Date(2026, 10, 25, 12).getTime();
const hourMs = 60 * 60 * 1_000;
const fiveHourReset = 1795558470;
const weekReset = 1795704879;

function logLine(ts: number, used: number, fields: Record<string, unknown> = {}, type = 'token_count') {
  return JSON.stringify({
    timestamp: new Date(ts).toISOString(),
    type: 'event_msg',
    payload: {
      type,
      info: { total_token_usage: { total_tokens: 19615 } },
      rate_limits: {
        primary: { used_percent: 43, window_minutes: 10080, resets_at: weekReset },
        secondary: { used_percent: used, window_minutes: 300, resets_at: fiveHourReset },
        ...fields,
      },
    },
  });
}

it('用事件时间选择较新额度，即使活动文件的修改时间早于扫描范围', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const sessions = join(dir.path, 'sessions');
  const recent = join(sessions, '2026', '11', '24');
  const archives = join(dir.path, 'archived_sessions');
  await mkdir(recent, { recursive: true });
  await mkdir(archives);
  const liveFile = join(recent, 'rollout-active.jsonl');
  const archived = join(archives, 'rollout-closed.jsonl');
  const seenAt = now - 3 * hourMs;
  await writeFile(liveFile, [
    logLine(seenAt, 2.5, { limit_id: 'codex', plan_type: 'plus' }),
    logLine(now - 6 * hourMs, 88, { limit_id: 'codex', plan_type: 'plus' }),
    logLine(now - hourMs, 100, { limit_id: 'another-model', plan_type: 'plus' }),
    logLine(now, 99, { limit_id: 'codex' }, 'not-a-token-count'),
  ].join('\n'));
  const stale = new Date(now - 10 * 24 * hourMs);
  await utimes(liveFile, stale, stale);
  await writeFile(archived, logLine(now - 4 * hourMs, 50, { limit_id: 'codex' }));
  await utimes(archived, new Date(now), new Date(now));

  await expect(readCodexQuota([sessions, archives], now)).resolves.toEqual({
    reading: {
      provider: 'codex',
      fiveHour: { usedPercent: 2.5, resetsAt: fiveHourReset * 1_000 },
      week: { usedPercent: 43, resetsAt: weekReset * 1_000 },
      plan: 'Plus',
      seenAt,
    },
    status: { ok: true },
  });
});

it('Codex Pro Lite 日志只有一周：primary 是周额度，secondary 为空', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const file = join(dir.path, 'rollout-prolite.jsonl');
  const timestamp = '2026-12-16T07:22:00.000Z';
  await writeFile(file, JSON.stringify({
    timestamp, type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex', limit_name: null,
        primary: { used_percent: 14.0, window_minutes: 10080, resets_at: 1798003198 },
        secondary: null,
        credits: { has_credits: false, unlimited: false, balance: '0' },
        individual_limit: null, spend_control_reached: null, plan_type: 'prolite', rate_limit_reached_type: null,
      },
    },
  }));
  await utimes(file, new Date(timestamp), new Date(timestamp));
  const { reading } = await readCodexQuota([dir.path], Date.parse(timestamp));
  expect(reading).toEqual({
    provider: 'codex', plan: 'Pro Lite', seenAt: Date.parse(timestamp),
    fiveHour: null, week: { usedPercent: 14, resetsAt: 1798003198 * 1_000 },
  });
});

it.each([
  ['promax', 'Pro Max'], ['ProLite', 'Pro Lite'], ['PROMAX', 'Pro Max'],
  ['plus', 'Plus'], ['pro', 'Pro'], ['team_v2-B', 'Team_v2-B'],
])('Codex 套餐名 %s 显示为 %s', async (plan, expected) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const file = join(dir.path, 'rollout-plan.jsonl');
  await writeFile(file, logLine(now, 5, { plan_type: plan }));
  await utimes(file, new Date(now), new Date(now));
  expect((await readCodexQuota([dir.path], now)).reading?.plan).toBe(expected);
});

it('有 5 小时窗口但数值坏了：整行不用，沿用上一条好的读数', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const file = join(dir.path, 'rollout-bad.jsonl');
  const bad = logLine(now, 0, { secondary: { used_percent: null, window_minutes: 300, resets_at: fiveHourReset } });
  await writeFile(file, `${logLine(now - 60_000, 5)}\n${bad}\n`);
  await utimes(file, new Date(now), new Date(now));
  expect((await readCodexQuota([dir.path], now)).reading).toMatchObject({ seenAt: now - 60_000, fiveHour: { usedPercent: 5 } });
});

it('扫描近期写过的归档文件，并读取没有 limit_id 的老事件', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const archive = join(dir.path, '2026', '10', '15');
  await mkdir(archive, { recursive: true });
  const file = join(archive, 'rollout-saved.jsonl');
  await writeFile(file, logLine(now, 5));
  await utimes(file, new Date(now - hourMs), new Date(now - hourMs));

  await expect(readCodexQuota([dir.path], now)).resolves.toMatchObject({
    reading: { fiveHour: { usedPercent: 5 }, plan: null, seenAt: now },
    status: { ok: true },
  });
});

it('只从最后 4 MiB 找完整事件，并跳过正在追加的半行', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const file = join(dir.path, 'rollout-large.jsonl');
  const seenAt = now - hourMs;
  await writeFile(file, [
    logLine(now, 99, { limit_id: 'codex' }),
    'x'.repeat(4 * 1024 * 1024),
    logLine(seenAt, 12, { limit_id: 'codex', plan_type: 'fake-account@example.invalid' }),
    '{"timestamp":',
  ].join('\n'));
  await utimes(file, new Date(now), new Date(now));

  const result = await readCodexQuota([dir.path], now);
  expect(result).toMatchObject({
    reading: { fiveHour: { usedPercent: 12 }, plan: null, seenAt },
    status: { ok: true },
  });
  expect(JSON.stringify(result)).not.toContain('fake-account@example.invalid');
});

it('只有不适用的日志或其他限额时返回 no-data', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const otherLimit = join(dir.path, 'rollout-other.jsonl');
  await writeFile(otherLimit, logLine(now, 44, { limit_id: 'model-only' }));
  await utimes(otherLimit, new Date(now), new Date(now));
  const old = join(dir.path, 'rollout-old.jsonl');
  await writeFile(old, logLine(now, 55, { limit_id: 'codex' }));
  const stale = new Date(now - 10 * 24 * hourMs);
  await utimes(old, stale, stale);
  await writeFile(join(dir.path, 'session-other.jsonl'), logLine(now, 10));

  await expect(readCodexQuota([join(dir.path, 'missing'), dir.path], now)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'no-data' },
  });
});

it('同一个文件再次读取时，追加了新事件就用新的，没变化就沿用上次结果', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const day = join(dir.path, 'sessions', '2026', '11', '25');
  await mkdir(day, { recursive: true });
  const file = join(day, 'rollout-live.jsonl');
  await writeFile(file, `${logLine(now - hourMs, 10)}\n`);

  const first = await readCodexQuota([join(dir.path, 'sessions')], now);
  expect(first.reading?.fiveHour?.usedPercent).toBe(10);

  // 文件大小没变：结果不变
  const again = await readCodexQuota([join(dir.path, 'sessions')], now);
  expect(again.reading).toEqual(first.reading);

  // 追加一条更新的事件：读到新的
  await writeFile(file, `${logLine(now - hourMs, 10)}\n${logLine(now - 1000, 35)}\n`);
  const appended = await readCodexQuota([join(dir.path, 'sessions')], now);
  expect(appended.reading?.fiveHour?.usedPercent).toBe(35);
  expect(appended.reading?.seenAt).toBe(now - 1000);
});

it('读 Codex 压缩过的会话（.jsonl.zst），和普通日志一起按事件时间挑最新的；坏的压缩文件跳过', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const sessions = join(dir.path, 'sessions');
  const day = join(sessions, '2026', '11', '23');
  await mkdir(day, { recursive: true });
  await writeFile(join(day, 'rollout-plain.jsonl'), `${logLine(now - 5 * hourMs, 20)}\n`);
  // 很长的一行跨好几个解压块；最后一行没有换行
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: '长'.repeat(300_000) } });
  await writeFile(join(day, 'rollout-packed.jsonl.zst'), zstdCompressSync(Buffer.from(
    [logLine(now - 6 * hourMs, 70), filler, logLine(now - 2 * hourMs, 64, { limit_id: 'codex' })].join('\n'),
  )));
  await writeFile(join(day, 'rollout-broken.jsonl.zst'), 'not zstd');

  const result = await readCodexQuota([sessions], now);
  expect(result.reading?.fiveHour?.usedPercent).toBe(64);
  expect(result.reading?.seenAt).toBe(now - 2 * hourMs);
});

it('给了导入器列好的文件时不再列目录；旧文件按导入时记下的修改时间筛，没导入过的才去查', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const old = join(dir.path, '2026', '10', '15');
  await mkdir(old, { recursive: true });
  const known = join(old, 'rollout-known.jsonl');
  const fresh = join(old, 'rollout-fresh.jsonl');
  const unlisted = join(old, 'rollout-unlisted.jsonl');
  await writeFile(known, logLine(now, 7));
  await writeFile(fresh, logLine(now - hourMs, 9));
  await writeFile(unlisted, logLine(now + 1, 11));
  await utimes(fresh, new Date(now - hourMs), new Date(now - hourMs));
  const rollout = (path: string, knownMtimeMs: number | null) => ({ path, dateFolder: '2026/10/15', compressed: false, knownMtimeMs });

  // known 实际刚改过，但导入时记下的修改时间早于 8 天前：按记下的算，不读；fresh 没导入过，查修改时间后读到
  await expect(readCodexQuota([dir.path], now, [
    rollout(known, now - 9 * 24 * hourMs),
    rollout(fresh, null),
  ])).resolves.toMatchObject({ reading: { fiveHour: { usedPercent: 9 } }, status: { ok: true } });
  // 列表还没准备好（null）时照旧自己列目录，三个都看得到
  await expect(readCodexQuota([dir.path], now, null)).resolves.toMatchObject({ reading: { fiveHour: { usedPercent: 11 } } });
});

it('普通日志里已有更新的额度时不解压更早的压缩会话；压缩会话更晚写完就照常读', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-codex-'));
  const day = join(dir.path, '2026', '11', '24');
  await mkdir(day, { recursive: true });
  const packed = join(day, 'rollout-a-packed.jsonl.zst');
  // 内容故意比修改时间新，用来看出有没有解压
  await writeFile(packed, zstdCompressSync(Buffer.from(logLine(now, 88))));
  await writeFile(join(day, 'rollout-b-plain.jsonl'), logLine(now - hourMs, 20));
  const read = async () => (await readCodexQuota([dir.path], now)).reading?.fiveHour?.usedPercent;

  await utimes(packed, new Date(now - 2 * hourMs), new Date(now - 2 * hourMs));
  expect(await read()).toBe(20);
  await utimes(packed, new Date(now), new Date(now));
  expect(await read()).toBe(88);
});
