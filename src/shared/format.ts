// 界面上的数字写法：185.7M、1.37B、¥42.50。主进程和界面共用。

/** token 数缩写：小于 1000 原样；之后 K、M、B，保留一位小数、去掉结尾的 .0（185.7M、9.7B、68M），和参考图一致。 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (Math.round(n) < 1000) return String(Math.round(n));
  const units: Array<[number, string]> = [
    [1e3, 'K'],
    [1e6, 'M'],
    [1e9, 'B'],
  ];
  // 按四舍五入后的数选单位：999,960 是 1M，不是 1000K
  const [base, unit] = units.find(([size]) => Number((n / size).toFixed(1)) < 1000) ?? units.at(-1)!;
  return `${trimZeros((n / base).toFixed(1))}${unit}`;
}

/** 金额：两位小数，人民币前面加 ¥，美元加 $，其他币种写在后面。 */
export function formatMoney(amount: number, currency: string): string {
  if (!Number.isFinite(amount)) return '—';
  const v = amount.toFixed(2);
  if (currency === 'CNY') return `¥${v}`;
  if (currency === 'USD') return `$${v}`;
  return `${v} ${currency}`;
}

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

/** 百分比：四舍五入成整数加「%」（R-014）；空或坏数字给「—」。 */
export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(value)}%`;
}

// ---------------- 第二期 ----------------

/** 美元费用（R-010）：两位小数加千分位（$1,234.56）；大于 0 但不到 1 美分写 <$0.01；没有单价（null）写「—」。 */
export function formatUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v < 0) return '—';
  if (v > 0 && v < 0.01) return '<$0.01';
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 仪表盘的大数字：满 1000 美元不带小数（$7,254），不满照 formatUsd。 */
export function formatUsdShort(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v < 0) return '—';
  if (v >= 1000) return '$' + Math.round(v).toLocaleString('en-US');
  return formatUsd(v);
}

/** 还剩多久（重置卡过期时间，R-021）：5天18小时、18小时、40分钟；不到 1 分钟写「不到1分钟」。 */
export function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '已过期';
  const min = Math.floor(ms / 60_000);
  if (min < 1) return '不到1分钟';
  if (min < 60) return `${min}分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}小时`;
  return `${Math.floor(h / 24)}天${h % 24}小时`;
}
