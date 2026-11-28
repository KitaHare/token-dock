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

export async function readClaudeQuota(claudeDirs: readonly string[]): Promise<SourceResult<QuotaReading>> {
  let emptyStatus: 'no-data' | 'bad-format' = 'no-data';
  let fiveHour: TimedWindow | null = null;
  let week: TimedWindow | null = null;
  for (const dir of claudeDirs) {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') emptyStatus = 'bad-format';
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !/^claude-.+\.json$/.test(entry.name)) continue;
      emptyStatus = 'bad-format';
      try {
        await using file = await open(join(dir, entry.name), 'r');
        const data = record(parseJson(await file.readFile('utf8')));
        const windows = record(data?.windows);
        if (!windows) continue;

        const { mtimeMs } = await file.stat();
        const nextFiveHour = readWindow(windows.five_hour, mtimeMs);
        const nextWeek = readWindow(windows.seven_day, mtimeMs);
        if (nextFiveHour && (!fiveHour || nextFiveHour.seenAt > fiveHour.seenAt)) fiveHour = nextFiveHour;
        if (nextWeek && (!week || nextWeek.seenAt > week.seenAt)) week = nextWeek;
      } catch {
        // 插件可能正在替换文件，继续找其他会话的读数。
      }
    }
  }

  if (!fiveHour && !week) return failed(emptyStatus);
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

/**
 * Claude 的套餐（R-017、C-008）：和旧 QuotaWidget 一样，只用文本匹配取 `~/.claude.json` 里的
 * `"organizationType": "claude_xxx"`，不做 JSON 解析——账号对象里的邮箱、账号 id 等都不碰。
 * claude_pro → Pro、claude_max（含 claude_max_20x 等）→ Max、claude_team → Team、claude_enterprise → Enterprise。
 */
const ORGANIZATION_TYPE = /"organizationType"\s*:\s*"claude_([a-z][a-z0-9_]{0,30})"/;
const PLAN_NAMES = new Map<string, string>([['pro', 'Pro'], ['max', 'Max'], ['team', 'Team'], ['enterprise', 'Enterprise'], ['free', 'Free']]);

/**
 * 只看第一段（claude_max_20x → max）：Max 的各种档位一律显示「Max」（N-010）。
 * 只认上面这几种；别的值（包括 constructor 这类对象自带的名字）首字母大写原样显示，结果一定是字符串或 null
 * （审查第 1 轮第 1、3 条）。
 */
export function parseClaudePlan(text: string): string | null {
  const m = ORGANIZATION_TYPE.exec(text);
  const first = m?.[1]?.split('_')[0];
  if (!first) return null;
  return PLAN_NAMES.get(first) ?? first.charAt(0).toUpperCase() + first.slice(1);
}

/** 读不到文件、没有套餐字段都返回 null。只把这一对键值交给正则。 */
export async function readClaudePlan(configFile: string): Promise<string | null> {
  try {
    await using file = await open(configFile, 'r');
    const text = await file.readFile('utf8');
    const field = '"organizationType"';
    const isJsonWhitespace = (char: string | undefined) => char === ' ' || char === '\t' || char === '\r' || char === '\n';
    for (let start = text.indexOf(field); start !== -1; start = text.indexOf(field, start + field.length)) {
      let valueStart = start + field.length;
      while (isJsonWhitespace(text[valueStart])) valueStart++;
      if (text[valueStart] !== ':') continue;
      valueStart++;
      while (isJsonWhitespace(text[valueStart])) valueStart++;
      if (text[valueStart] !== '"') continue;

      const value = text.slice(valueStart, valueStart + 120);
      const closing = value.indexOf('"', 1);
      if (closing === -1) continue;
      // 复制短字符串，避免 V8 的子串让正则状态继续引用整个配置。
      const fieldText = Buffer.from(field + ':' + value.slice(0, closing + 1), 'utf8').toString('utf8');
      const plan = parseClaudePlan(fieldText);
      if (plan !== null) return plan;
    }
    return null;
  } catch {
    return null;
  }
}
