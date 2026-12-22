import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseVersion } from '../../core/update/release';

export interface CheckRecord {
  lastCheckedAt: number | null;
  latestVersion: string | null;
}

export function readCheckRecord(dataDir: string): CheckRecord {
  const empty = { lastCheckedAt: null, latestVersion: null };
  try {
    const { lastCheckedAt, latestVersion } = JSON.parse(readFileSync(join(dataDir, 'update-check.json'), 'utf8'));
    if (lastCheckedAt !== null && (!Number.isSafeInteger(lastCheckedAt) || lastCheckedAt < 0)) return empty;
    if (latestVersion === null) return { lastCheckedAt, latestVersion };
    const version = typeof latestVersion === 'string' && parseVersion(latestVersion);
    return version ? { lastCheckedAt, latestVersion: version.join('.') } : empty;
  } catch {
    return empty;
  }
}

// 主进程初始化日志时已创建数据目录。一次只写这两个字段，不保存原始响应。
export function writeCheckRecord(dataDir: string, { lastCheckedAt, latestVersion }: CheckRecord): void {
  const file = join(dataDir, 'update-check.json');
  writeFileSync(file + '.tmp', JSON.stringify({ lastCheckedAt, latestVersion }), 'utf8');
  renameSync(file + '.tmp', file);
}
