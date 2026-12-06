import { expect, it, vi } from 'vitest';
import { RELEASE_PAGE_URL } from '../../../src/core/update/release';
import { openReleasePage } from '../../../src/main/update/open-release-page';

const { openExternal } = vi.hoisted(() => ({ openExternal: vi.fn<(url: string) => Promise<void>>() }));
vi.mock('electron', () => ({ shell: { openExternal } }));

it('只用固定的 Release 页地址打开浏览器', async () => {
  openExternal.mockResolvedValueOnce(undefined);
  await expect(openReleasePage()).resolves.toBe(true);
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(RELEASE_PAGE_URL);
});

it('浏览器打开失败时返回 false', async () => {
  openExternal.mockRejectedValueOnce(new Error('synthetic'));
  await expect(openReleasePage()).resolves.toBe(false);
});
