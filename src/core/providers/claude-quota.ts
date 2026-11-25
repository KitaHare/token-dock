import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { QuotaReading, QuotaWindowReading } from '../types';
import { isPercentage, parseJson, parseTime, record } from './parse';
import { failed, type SourceResult } from './source-result';

interface TimedWindow {
  reading: QuotaWindowReading;
  seenAt: number;
}

function readWindow(value: unknown, mtimeMs: number): TimedWindow | null {
  const data = record(value);
  if (!data || !isPercentage(data.percentUsed)) return null;

  // 文件修改时间带小数毫秒，库里的 seenAt 是整数列（审查第 1 轮第 4 条）
  const seenAt = data.seenAt == null ? Math.floor(mtimeMs) : parseTime(data.seenAt);
  if (seenAt === null) return null;
  return { reading: { usedPercent: data.percentUsed, resetsAt: parseTime(data.resetsAt) }, seenAt };
}

export async function readClaudeQuota(claudeDir: string): Promise<SourceResult<QuotaReading>> {
  let entries: Dirent[];
  try {
    entries = await readdir(claudeDir, { withFileTypes: true });
  } catch (error) {
    return failed((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no-data' : 'bad-format');
  }

  const files = entries.filter((entry) => entry.isFile() && /^claude-.+\.json$/.test(entry.name));
  if (files.length === 0) return failed('no-data');

  let fiveHour: TimedWindow | null = null;
  let week: TimedWindow | null = null;
  for (const { name } of files) {
    try {
      await using file = await open(join(claudeDir, name), 'r');
      const data = record(parseJson(await file.readFile('utf8')));
      const windows = record(data?.windows);
      if (!windows) continue;

      const { mtimeMs } = await file.stat();
      const nextFiveHour = readWindow(windows.five_hour, mtimeMs);
      const nextWeek = readWindow(windows.seven_day, mtimeMs);
      if (nextFiveHour && (!fiveHour || nextFiveHour.seenAt > fiveHour.seenAt)) fiveHour = nextFiveHour;
      if (nextWeek && (!week || nextWeek.seenAt > week.seenAt)) week = nextWeek;
    } catch {
      // mod 可能正在替换文件，继续找其他会话的读数。
    }
  }

  if (!fiveHour && !week) return failed('bad-format');
  return {
    reading: {
      provider: 'claude',
      fiveHour: fiveHour ? { ...fiveHour.reading, seenAt: fiveHour.seenAt } : null,
      week: week ? { ...week.reading, seenAt: week.seenAt } : null,
      plan: null,
      seenAt: Math.max(fiveHour?.seenAt ?? -Infinity, week?.seenAt ?? -Infinity),
    },
    status: { ok: true },
  };
}
