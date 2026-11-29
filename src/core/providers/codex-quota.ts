import { open, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { QuotaReading, QuotaWindowReading } from '../types';
import { isPercentage, parseJson, parseTime, record } from './parse';
import { failed, type SourceResult } from './source-result';

const LOOKBACK_DAYS = 8;
const DAY_MS = 24 * 60 * 60 * 1_000;
const TAIL_BYTES = 4 * 1024 * 1024;

function recentDirectories(root: string, now: number): Set<string> {
  const directories = new Set<string>();
  const day = new Date(now);
  for (let offset = 0; offset < LOOKBACK_DAYS; offset += 1) {
    const month = String(day.getMonth() + 1).padStart(2, '0');
    const date = String(day.getDate()).padStart(2, '0');
    directories.add(join(root, String(day.getFullYear()), month, date));
    day.setDate(day.getDate() - 1);
  }
  return directories;
}

async function* rolloutFiles(root: string): AsyncGenerator<string> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* rolloutFiles(path);
    if (entry.isFile() && /^rollout-.+\.jsonl$/.test(entry.name)) yield path;
  }
}

// 小条每 15 秒刷新一次；文件大小没变（日志只会追加）就沿用上次从这个文件读到的结果，不再读 4MB 尾巴。
// 大小用打开后的文件句柄取：正在写的文件，按路径取的修改时间和大小会滞后。
// 同一路径被等长的新文件替换时，大小不变但文件身份（ino）和修改时间会变，一起比（审查第 1 轮第 13 条）。
const tailCache = new Map<string, { key: string; latest: QuotaReading | null }>();

async function latestInFile(path: string): Promise<QuotaReading | null> {
  await using file = await open(path, 'r');
  const { size, ino, mtimeMs } = await file.stat();
  const key = `${size}:${ino}:${mtimeMs}`;
  const cached = tailCache.get(path);
  if (cached && cached.key === key) return cached.latest;

  let latest: QuotaReading | null = null;
  // 起点可能在半行中间。JSON 解析会跳过不完整的行。
  for (const line of (await readTail(file, size)).split('\n')) {
    const reading = parseReading(line);
    if (reading && (!latest || reading.seenAt > latest.seenAt)) latest = reading;
  }
  tailCache.set(path, { key, latest });
  return latest;
}

async function readTail(file: Awaited<ReturnType<typeof open>>, size: number): Promise<string> {
  const length = Math.min(TAIL_BYTES, size);
  const start = size - length;
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.toString('utf8', 0, offset);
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
    if (!data || !isPercentage(data.used_percent)) continue;
    const resetTime = typeof data.resets_at === 'number' ? new Date(data.resets_at * 1_000).getTime() : NaN;
    const window = { usedPercent: data.used_percent, resetsAt: Number.isFinite(resetTime) ? resetTime : null };
    if (data.window_minutes === 300) fiveHour = window;
    if (data.window_minutes === 10_080) week = window;
  }
  if (!fiveHour && !week) return null;

  const plan = limits.plan_type;
  return {
    provider: 'codex',
    fiveHour,
    week,
    plan: typeof plan === 'string' && /^[a-z][a-z0-9_-]*$/i.test(plan) ? plan.charAt(0).toUpperCase() + plan.slice(1) : null,
    seenAt,
  };
}

export interface CodexAppServerCache {
  read(force?: boolean): Promise<{ raw: unknown | null; at: number }>;
  invalidate(): void;
}

/**
 * 共享本机 codex app-server 的额度/重置卡查询：
 * - 成功和失败结果都记入冷却窗口（默认 2 分钟），防止失败后每 15 秒反复拉起子进程；
 * - 手动刷新先 invalidate()，本次刷新的额度和重置卡共享同一个新请求。
 */
export function createCodexAppServerCache(
  query: () => Promise<unknown | null>,
  ttlMs = 2 * 60_000,
  now: () => number = Date.now,
): CodexAppServerCache {
  let inFlight: Promise<{ raw: unknown | null; at: number }> | null = null;
  let cache: { raw: unknown | null; at: number } | null = null;
  return {
    invalidate() {
      cache = null;
    },
    read(force = false) {
      if (!force && !inFlight && cache && now() - cache.at < ttlMs) {
        return Promise.resolve(cache);
      }
      if (!inFlight) {
        inFlight = query()
          .catch(() => null)
          .then((raw) => {
            const entry = { raw, at: now() };
            cache = entry;
            return entry;
          })
          .finally(() => { inFlight = null; });
      }
      return inFlight;
    },
  };
}

/**
 * 解析本机 `codex app-server` 的 `account/rateLimits/read` 返回值里的 5 小时 / 周额度和套餐名。
 * 只读取 rateLimits / rateLimitsByLimitId.codex 的用量和重置时间，不触碰任何账号字段。
 */
export function parseCodexAppServerRateLimits(raw: unknown, now: number): QuotaReading | null {
  const root = record(raw);
  if (!root) return null;
  const byId = record(root.rateLimitsByLimitId);
  const limits = record(byId?.codex) ?? record(root.rateLimits);
  if (!limits) return null;
  const limitId = limits.limitId ?? limits.limit_id;
  if (limitId !== undefined && limitId !== null && limitId !== 'codex') return null;

  let fiveHour: QuotaWindowReading | null = null;
  let week: QuotaWindowReading | null = null;
  for (const value of [limits.primary, limits.secondary]) {
    const data = record(value);
    if (!data) continue;
    const used = data.usedPercent ?? data.used_percent;
    if (!isPercentage(used)) continue;
    const rawReset = data.resetsAt ?? data.resets_at;
    const resetTime = typeof rawReset === 'number' ? new Date(rawReset * 1_000).getTime() : NaN;
    const window = { usedPercent: used, resetsAt: Number.isFinite(resetTime) ? resetTime : null };
    const mins = data.windowDurationMins ?? data.window_minutes;
    if (mins === 300) fiveHour = window;
    if (mins === 10_080) week = window;
  }
  if (!fiveHour && !week) return null;

  const plan = limits.planType ?? limits.plan_type;
  return {
    provider: 'codex',
    fiveHour,
    week,
    plan: typeof plan === 'string' && /^[a-z][a-z0-9_-]*$/i.test(plan) ? plan.charAt(0).toUpperCase() + plan.slice(1) : null,
    seenAt: now,
  };
}

export async function readCodexQuota(
  codexRoots: string[],
  now: number,
  readLive?: (latestLogAt: number | null) => Promise<QuotaReading | null>,
): Promise<SourceResult<QuotaReading>> {
  const cutoff = now - LOOKBACK_DAYS * DAY_MS;
  let latest: QuotaReading | null = null;
  for (const root of codexRoots) {
    const datedDirectories = recentDirectories(root, now);
    for await (const path of rolloutFiles(root)) {
      try {
        if (!datedDirectories.has(dirname(path)) && (await stat(path)).mtimeMs < cutoff) continue;

        const reading = await latestInFile(path);
        if (reading && (!latest || reading.seenAt > latest.seenAt)) latest = reading;
      } catch {
        // 文件可能在扫描时被移到归档目录，继续读其他文件。
      }
    }
  }

  if (readLive) {
    try {
      const live = await readLive(latest?.seenAt ?? null);
      if (live && (!latest || live.seenAt >= latest.seenAt)) latest = live;
    } catch {
      // 本机 app-server 查询失败时回退到日志文件读数
    }
  }

  return latest ? { reading: latest, status: { ok: true } } : failed('no-data');
}
