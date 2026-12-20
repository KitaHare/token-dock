// 自定义日期区间栏（趋势 / 百分比共用）：快捷选择近 3 天、昨天、本周、本月，或任选起止日期。
import { useState } from 'react';
import type { CustomDateRange } from '@shared/contracts';
import {
  MAX_CUSTOM_RANGE_DAYS, countRangeDays, formatLocalDate, isValidDateString, presetCustomRange, sanitizeCustomRange,
  type CustomRangePreset,
} from '@shared/date-range';
import { shiftDateString } from './shared';

const PRESETS: Array<[CustomRangePreset, string]> = [
  ['3d', '近 3 天'],
  ['yesterday', '昨天'],
  ['thisWeek', '本周'],
  ['thisMonth', '本月'],
];
const MIN_DATE = '2000-01-01';

export function DateRangeBar({ value, onChange }: {
  value: CustomDateRange;
  onChange: (next: CustomDateRange) => void;
}) {
  // 超过最长天数时不提交、保留上一次的合法区间，并在天数处提示
  const [tooLong, setTooLong] = useState(false);
  // 渲染时的今天只用于输入框上限和快捷项高亮；点击、改日期时按当时的本机日期重算（跨过午夜也不差一天）
  const today = formatLocalDate(new Date());
  const days = countRangeDays(value.from, value.to);
  const fromMin = [MIN_DATE, shiftDateString(value.to, 1 - MAX_CUSTOM_RANGE_DAYS)].sort()[1]!;
  const toMax = [today, shiftDateString(value.from, MAX_CUSTOM_RANGE_DAYS - 1)].sort()[0]!;

  function commit(next: CustomDateRange) {
    const valid = sanitizeCustomRange(next.from, next.to);
    setTooLong(!valid);
    if (valid && (valid.from !== value.from || valid.to !== value.to)) onChange(valid);
  }

  function pickFrom(raw: string) {
    if (!isValidDateString(raw)) return;
    const now = formatLocalDate(new Date());
    const from = raw > now ? now : raw;
    const to = value.to > now ? now : value.to;
    commit({ from, to: from > to ? from : to });
  }

  function pickTo(raw: string) {
    if (!isValidDateString(raw)) return;
    const now = formatLocalDate(new Date());
    const to = raw > now ? now : raw;
    commit({ from: to < value.from ? to : value.from, to });
  }

  return (
    <div className="cbar" role="group" aria-label="自定义日期范围">
      <div className="cpresets">
        {PRESETS.map(([id, label]) => {
          const p = presetCustomRange(id);
          const active = value.from === p.from && value.to === p.to;
          return (
            <button
              key={id}
              type="button"
              className={`cpreset${active ? ' on' : ''}`}
              aria-pressed={active}
              onClick={() => commit(presetCustomRange(id))}
            >
              {label}
            </button>
          );
        })}
      </div>
      <span className="grow" />
      <label className="cdate">
        <span className="sr-only">开始日期</span>
        <input
          type="date"
          aria-label="开始日期"
          value={value.from}
          min={fromMin}
          max={today}
          onChange={(e) => pickFrom(e.target.value)}
        />
      </label>
      <span className="csep" aria-hidden="true">至</span>
      <label className="cdate">
        <span className="sr-only">结束日期</span>
        <input
          type="date"
          aria-label="结束日期"
          value={value.to}
          min={MIN_DATE}
          max={toMax}
          onChange={(e) => pickTo(e.target.value)}
        />
      </label>
      <span className={`cdays num${tooLong ? ' warn' : ''}`} role="status">{tooLong ? `最长 ${MAX_CUSTOM_RANGE_DAYS} 天` : `共 ${days} 天`}</span>
    </div>
  );
}
