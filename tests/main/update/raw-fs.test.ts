import { rmSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { expect, it } from 'vitest';
import { rawFs, rawRmSync } from '../../../src/main/update/raw-fs';

it('普通 Node 直接使用 Node 的文件系统', () => {
  expect(process.versions.electron).toBeUndefined();
  expect(rawFs).toBe(fsPromises);
  expect(rawRmSync).toBe(rmSync);
});
