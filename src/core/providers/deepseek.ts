import { NetError, type GuardedHttp } from '../net/guarded-fetch';
import type { BalanceReading } from '../types';
import { parseJson, record } from './parse';
import { failed, type SourceResult } from './source-result';

export interface DeepSeekDeps { http: GuardedHttp; getApiKey: () => string | null; }

function parseAmount(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(value)) return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function parseReading(text: string, now: number): BalanceReading | null {
  const entries = record(parseJson(text))?.balance_infos;
  if (!Array.isArray(entries)) return null;

  const item = record(entries.find((entry) => record(entry)?.currency === 'CNY') ?? entries[0]);
  const currency = item?.currency;
  if (!item || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;

  const amount = parseAmount(item.total_balance);
  if (amount === null) return null;
  return {
    provider: 'deepseek',
    amount,
    currency,
    granted: parseAmount(item.granted_balance),
    toppedUp: parseAmount(item.topped_up_balance),
    seenAt: now,
  };
}

export async function readDeepSeekBalance(deps: DeepSeekDeps, now: number): Promise<SourceResult<BalanceReading>> {
  let key: string | undefined;
  try {
    key = deps.getApiKey()?.trim();
  } catch {
    return failed('no-key');
  }
  if (!key) return failed('no-key');

  const guarded = deps.http;
  let text: string;
  try {
    ({ text } = await guarded.request({
      method: 'GET',
      url: 'https://api.deepseek.com/user/balance',
      headers: { Authorization: `Bearer ${key}` },
      timeoutMs: 15_000,
    }, 'api.deepseek.com'));
  } catch (error) {
    return failed(error instanceof NetError && error.code === 'http-error' ? 'http-error' : 'network');
  }

  const reading = parseReading(text, now);
  return reading ? { reading, status: { ok: true } } : failed('bad-format');
}
