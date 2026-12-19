// 自定义日期区间栏（趋势 / 百分比共用）：快捷选择近 3 天、昨天、本周、本月，或任选起止日期。
import type { CustomDateRange } from '@shared/contracts';
import { countRangeDays, formatLocalDate, isValidDateString, presetCustomRange, type CustomRangePreset } from '@shared/date-range';

const PRESETS: Array<[CustomRangePreset, string]> = [
  ['3d', '近 3 天'],
  ['yesterday', '昨天'],
  ['thisWeek', '本周'],
  ['thisMonth', '本月'],
];

export function DateRangeBar({ value, onChange }: {
  value: CustomDateRange;
  onChange: (next: CustomDateRange) => void;
}) {
  const today = formatLocalDate(new Date());
  const days = countRangeDays(value.from, value.to);

  function pickFrom(raw: string) {
    if (!isValidDateString(raw)) return;
    const from = raw > today ? today : raw;
    const to = from > value.to ? from : value.to;
    if (from !== value.from || to !== value.to) onChange({ from, to });
  }

  function pickTo(raw: string) {
    if (!isValidDateString(raw)) return;
    const to = raw > today ? today : raw;
    const from = to < value.from ? to : value.from;
    if (from !== value.from || to !== value.to) onChange({ from, to });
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
              onClick={() => onChange(p)}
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
          min="2000-01-01"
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
          min="2000-01-01"
          max={today}
          onChange={(e) => pickTo(e.target.value)}
        />
      </label>
      <span className="cdays num">共 {days} 天</span>
    </div>
  );
}
