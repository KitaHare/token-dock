// 界面上的数字写法：185.7M、1.37B、¥42.50。主进程和界面共用。

/** token 数缩写：小于 1000 原样；之后 K、M、B，保留一位小数、去掉结尾的 .0（185.7M、9.7B、68M），和参考图一致。 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return String(Math.round(n));
  const units: Array<[number, string]> = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [base, unit] of units) {
    if (n >= base) {
      return `${trimZeros((n / base).toFixed(1))}${unit}`;
    }
  }
  return String(n);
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
