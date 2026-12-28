import { open, stat } from 'node:fs/promises';
import { decompressedChunks, findCodexRollouts, localDateFolder, type CodexRollout } from '../ingest/codex-rollouts';
import type { QuotaReading, QuotaWindowReading } from '../types';
import { isPercentage, parseJson, parseTime, record } from './parse';
import { failed, type SourceResult } from './source-result';

const LOOKBACK_DAYS = 8;
const DAY_MS = 24 * 60 * 60 * 1_000;
const TAIL_BYTES = 4 * 1024 * 1024;
const RATE_LIMITS = Buffer.from('"rate_limits"');

function recentDateFolders(now: number): Set<string> {
  const folders = new Set<string>();
  const day = new Date(now);
  for (let offset = 0; offset < LOOKBACK_DAYS; offset += 1) {
    folders.add(localDateFolder(day));
    day.setDate(day.getDate() - 1);
  }
  return folders;
}

// 小条每 15 秒刷新一次；文件大小没变（日志只会追加）就沿用上次从这个文件读到的结果，不再读 4MB 尾巴。
// 大小用打开后的文件句柄取：正在写的文件，按路径取的修改时间和大小会滞后。
// 同一路径被等长的新文件替换时，大小不变但文件身份（ino）和修改时间会变，一起比（审查第 1 轮第 13 条）。
const tailCache = new Map<string, { key: string; latest: QuotaReading | null }>();

async function latestInFile({ path, compressed }: CodexRollout, newerThan = -Infinity): Promise<QuotaReading | null> {
  await using file = await open(path, 'r');
  const { size, ino, mtimeMs } = await file.stat();
  const key = `${size}:${ino}:${mtimeMs}`;
  const cached = tailCache.get(path);
  if (cached && cached.key === key) return cached.latest;
  // 压缩文件写完就不再变，里面的记录都不晚于修改时间：已经有更新的读数就不用解压
  if (compressed && mtimeMs <= newerThan) return null;

  let latest: QuotaReading | null = null;
  const consider = (line: string) => {
    const reading = parseReading(line);
    if (reading && (!latest || reading.seenAt > latest.seenAt)) latest = reading;
  };
  if (compressed) {
    // 压缩文件读不了尾巴，只能整个流式解压；它不再变化，每个文件只解一次，之后走上面的缓存。
    // 按字节找换行，不在块边界上切坏多字节字符；只解析带额度的行。
    const fragments: Buffer[] = [];
    const take = (line: Buffer) => {
      if (fragments.length > 0) {
        fragments.push(line);
        line = Buffer.concat(fragments);
        fragments.length = 0;
      }
      if (line.includes(RATE_LIMITS)) consider(line.toString('utf8'));
    };
    for await (const data of decompressedChunks(file)) {
      let lineStart = 0;
      for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10, lineStart)) {
        take(data.subarray(lineStart, newline));
        lineStart = newline + 1;
      }
      if (lineStart < data.length) fragments.push(data.subarray(lineStart));
    }
    if (fragments.length > 0) take(Buffer.alloc(0));
  } else {
    // 只解析带额度的行。起点可能在半行中间，JSON 解析会跳过不完整的行。
    const tail = await readTail(file, size);
    for (let found = tail.indexOf(RATE_LIMITS); found !== -1;) {
      const newline = tail.indexOf(10, found);
      const end = newline === -1 ? tail.length : newline;
      consider(tail.toString('utf8', tail.lastIndexOf(10, found) + 1, end));
      found = tail.indexOf(RATE_LIMITS, end);
    }
  }
  tailCache.set(path, { key, latest });
  return latest;
}

async function readTail(file: Awaited<ReturnType<typeof open>>, size: number): Promise<Buffer> {
  const length = Math.min(TAIL_BYTES, size);
  const start = size - length;
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

function planName(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]*$/i.test(value)) return null;
  switch (value.toLowerCase()) {
    case 'prolite': return 'Pro Lite';
    case 'promax': return 'Pro Max';
    default: return value.charAt(0).toUpperCase() + value.slice(1);
  }
}

function parseReading(line: string): QuotaReading | null {
  const event = record(parseJson(line));
  if (event?.type !== 'event_msg') return null;
  const payload = record(event.payload);
  if (payload?.type !== 'token_count') return null;

  const limits = record(payload.rate_limits);
  if (!limits || (limits.limit_id !== undefined && limits.limit_id !== 'codex')) return null;
  const seenAt = parseTime(event.timestamp);
  if (seenAt === null) return null;

  let fiveHour: QuotaWindowReading | null = null;
  let week: QuotaWindowReading | null = null;
  for (const value of [limits.primary, limits.secondary]) {
    const data = record(value);
    if (!data) continue;
    if (!isPercentage(data.used_percent)) return null; // 有窗口但数值坏了：整行不用，沿用上一条好的（审查第 1 轮第 1 条）
    const resetTime = typeof data.resets_at === 'number' ? new Date(data.resets_at * 1_000).getTime() : NaN;
    const window = { usedPercent: data.used_percent, resetsAt: Number.isFinite(resetTime) ? resetTime : null };
    if (data.window_minutes === 300) fiveHour = window;
    if (data.window_minutes === 10_080) week = window;
  }
  if (!fiveHour && !week) return null;

  return {
    provider: 'codex',
    fiveHour,
    week,
    plan: planName(limits.plan_type),
    seenAt,
  };
}

/** 导入器已经列好的会话日志；knownMtimeMs 是导入时记下的修改时间，还没导入过是 null。 */
export type KnownRollout = CodexRollout & { knownMtimeMs: number | null };

/**
 * known：导入器列好的文件（不给或给 null 就自己列一遍目录）。
 * 旧日期文件夹里的文件按导入时记下的修改时间筛，不再每 15 秒逐个查几百个文件；
 * 停过的旧会话接着写，导入器的冷检查（最多 45 秒）更新修改时间后这里就会读到。
 */
export async function readCodexQuota(codexRoots: string[], now: number, known?: KnownRollout[] | null): Promise<SourceResult<QuotaReading>> {
  const cutoff = now - LOOKBACK_DAYS * DAY_MS;
  let latest: QuotaReading | null = null;
  const recentFolders = recentDateFolders(now);
  const rollouts: KnownRollout[] = known
    ?? (await Promise.all(codexRoots.map((root) => findCodexRollouts(root)))).flat().map((rollout) => ({ ...rollout, knownMtimeMs: null }));
  // 先读普通日志：正在用的会话都在这里，读到了新的额度，多半就不用解压旧会话。
  // 普通日志的修改时间会滞后（见 tailCache 的说明），不能拿来跳过
  const plainFirst = [...rollouts].sort((a, b) => Number(a.compressed ?? false) - Number(b.compressed ?? false));
  for (const rollout of plainFirst) {
    try {
      if (!(rollout.dateFolder !== null && recentFolders.has(rollout.dateFolder))
        && (rollout.knownMtimeMs ?? (await stat(rollout.path)).mtimeMs) < cutoff) continue;

      const reading = await latestInFile(rollout, latest?.seenAt);
      if (reading && (!latest || reading.seenAt > latest.seenAt)) latest = reading;
    } catch {
      // 文件可能在扫描时被移到归档目录，继续读其他文件。
    }
  }

  return latest ? { reading: latest, status: { ok: true } } : failed('no-data');
}
