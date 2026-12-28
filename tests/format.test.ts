import { describe, expect, it } from 'vitest';
import { formatMoney, formatTokens } from '@shared/format';

describe('formatTokens', () => {
  it('按参考图的写法缩写：一位小数，去掉结尾的 .0', () => {
    expect(formatTokens(185_700_000)).toBe('185.7M');
    expect(formatTokens(9_700_000_000)).toBe('9.7B');
    expect(formatTokens(1_370_000_000)).toBe('1.4B');
    expect(formatTokens(41_234_567)).toBe('41.2M');
    expect(formatTokens(91_100)).toBe('91.1K');
    expect(formatTokens(68_000_000)).toBe('68M');
  });
  it('四舍五入后满 1000 就进到下一个单位', () => {
    expect(formatTokens(999_949)).toBe('999.9K');
    expect(formatTokens(999_950)).toBe('1M');
    expect(formatTokens(999_960_000)).toBe('1B');
    expect(formatTokens(999.6)).toBe('1K');
    expect(formatTokens(1_234_000_000_000)).toBe('1234B');
  });
  it('小于 1000 原样显示', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
  });
  it('坏数字显示破折号', () => {
    expect(formatTokens(Number.NaN)).toBe('—');
    expect(formatTokens(-1)).toBe('—');
  });
});

describe('formatMoney', () => {
  it('人民币、美元、其他币种', () => {
    expect(formatMoney(42.5, 'CNY')).toBe('¥42.50');
    expect(formatMoney(3.2, 'USD')).toBe('$3.20');
    expect(formatMoney(1, 'EUR')).toBe('1.00 EUR');
  });
});
