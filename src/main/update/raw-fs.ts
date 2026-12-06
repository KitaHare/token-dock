import { rmSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';

// 更新目录里的 .asar 要作为普通文件写入、检查和删除。
const originalFs = process.versions.electron
  ? createRequire(import.meta.url)('original-fs') as typeof import('node:fs')
  : undefined;

export const rawFs = originalFs?.promises ?? fsPromises;
export const rawRmSync = originalFs?.rmSync ?? rmSync;
