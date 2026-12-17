// 第 18 轮 18-release-v050 B-5：「已是最新」要分清版本相同、本机更新、GitHub 上还没有正式版（contracts.ts 的 remoteVersion 约定）。
import { describe, expect, it, vi } from 'vitest';
import type { UpdateState } from '../../src/shared/contracts';

vi.stubGlobal('window', { tokendock: new Proxy({}, { get: () => () => () => undefined }) });
const { hintOf, barOf, failureText } = await import('../../src/renderer/src/UpdateRow');

const upToDate = (remoteVersion: string | null) =>
  ({ phase: 'up-to-date', currentVersion: '0.5.0', remoteVersion, targetVersion: null }) as unknown as UpdateState;

describe('检查更新：已是最新的三种说法', () => {
  it('GitHub 上还没有正式版', () => {
    expect(hintOf(upToDate(null))).toBe('已是最新版本（GitHub 上还没有正式版）。');
  });
  it('版本相同（带不带 v 都算）', () => {
    expect(hintOf(upToDate('v0.5.0'))).toBe('已是最新版本。');
  });
  it('本机比 GitHub 新', () => {
    expect(hintOf(upToDate('0.4.3'))).toBe('已是最新版本（当前版本高于 GitHub 最新版 0.4.3）。');
  });
});

describe('检查更新：进度条和失败时的读屏文字', () => {
  it('校验阶段进度条念「下载完成，正在校验」', () => {
    expect(barOf({ phase: 'verifying' } as unknown as UpdateState)).toEqual({ value: 100, text: '下载完成，正在校验' });
  });
  it('失败有原因念原因，没有原因念「更新未完成」', () => {
    expect(failureText({ message: '连不上 GitHub。' } as UpdateState)).toBe('连不上 GitHub。');
    expect(failureText({ message: null })).toBe('更新未完成');
  });
});
