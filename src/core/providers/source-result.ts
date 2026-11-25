import type { SourceErrorCode, SourceStatus } from '../types';

export interface SourceResult<T> { reading: T | null; status: SourceStatus; }

export function failed(code: SourceErrorCode, detail?: string): SourceResult<never> {
  return { reading: null, status: detail === undefined ? { ok: false, code } : { ok: false, code, detail } };
}
