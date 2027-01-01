// DeepSeek 官方 API 分时段计价（https://api-docs.deepseek.com/quick_start/pricing）：
// 高峰是 UTC 周一到周五的 1:00–4:00 和 6:00–10:00，其余时间是低谷，单价减半；从 UTC 2026-08-16 16:00 起实行。
// 价格表（LiteLLM）里记的是高峰价。只看模型和时间，不看用量是从哪个客户端、哪个通道来的。
// 中国法定节假日全天算低谷，日期每年另行公布，这里不处理：落在节假日高峰时段的用量会多算。

/** 低谷单价是价格表单价的几倍。 */
export const OFF_PEAK_RATE = 0.5;
const STARTED_AT = Date.UTC(2026, 7, 16, 16);
const PEAK_HOURS_UTC = [1, 2, 3, 6, 7, 8, 9];

/** 价格表条目是不是 DeepSeek 现在这一代按时段计价的模型（更早的 chat、r1、v3 停用时还没分时段）。 */
export function hasOffPeakRate(matchedKey: string): boolean {
  return /^(?:deepseek\/)?deepseek-(?:v4[^/]*|(?:flash|pro)(?:[-.][^/]*)?)$/i.test(matchedKey);
}

/** SQL 条件：ts（UTC 毫秒）落在低谷时段。1970-01-01 是周四，所以按天数加 4 再对 7 取余，0 是周日。 */
export function offPeakSql(ts: string): string {
  const peak = `(${ts} / 86400000 + 4) % 7 BETWEEN 1 AND 5 AND (${ts} / 3600000) % 24 IN (${PEAK_HOURS_UTC.join(', ')})`;
  return `(${ts} >= ${STARTED_AT} AND NOT (${peak}))`;
}
