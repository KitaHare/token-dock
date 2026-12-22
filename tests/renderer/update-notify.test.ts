// 第 24 轮 24-update-notify：新版本提醒的界面文案和可见结果（定稿 design/24-update-notify/draft-2、decisions-1.md）。
// 组件导入时会读 window.tokendock，这里放一个什么都不做的假的。
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type UpdateState } from '../../src/shared/contracts';

vi.stubGlobal('window', { tokendock: new Proxy({}, { get: () => () => () => undefined }) });
const { hintOf, showSkipped, canRestore, canSkip, restoreLabel, skipLabel, autoCheckHint, notifyHint, menuName } = await import('../../src/renderer/src/UpdateRow');
const { Dock, updateAnnounce } = await import('../../src/renderer/src/Dock');
const { NotifyCard } = await import('../../src/renderer/src/NotifyCard');

const state = (over: Partial<UpdateState>): UpdateState => ({
  supported: true, currentVersion: '0.7.0', phase: 'idle', targetVersion: null, remoteVersion: null, progress: null,
  errorCode: null, message: null, showDownloadPage: false, canRetry: false, cancelledAfterDownload: false,
  lastResult: null, openedForFailure: false, availableVersion: null, skippedVersion: null, ...over,
});

describe('设置「更新」一节的说明', () => {
  it('发现新版本：说清点「立即更新」才开始下载（decisions 第 7 条）', () => {
    expect(hintOf(state({ phase: 'available', targetVersion: '0.7.1', availableVersion: '0.7.1' })))
      .toBe('发现新版本 0.7.1。点击「立即更新」开始下载，完成后将自动重启。');
  });
  it('已跳过：自动检查开着、关着各一句（decisions 第 6.1、7 条）', () => {
    const s = state({ skippedVersion: '0.7.1' });
    expect(showSkipped(s)).toBe(true);
    expect(hintOf(s, true)).toBe('已跳过 0.7.1，有更高版本时再提醒。点击「检查更新」仍可直接更新。');
    expect(hintOf(s, false)).toBe('已跳过 0.7.1。自动检查已关闭，打开后有更高版本才会提醒。');
  });
  it('刚更新完、正在下载时不显示「已跳过」', () => {
    expect(showSkipped(state({ skippedVersion: '0.7.1', lastResult: { from: '0.6.0', to: '0.7.0', ok: true, code: null } }))).toBe(false);
    expect(showSkipped(state({ skippedVersion: '0.7.1', phase: 'downloading' }))).toBe(false);
  });
  it('取消、出错后也能「恢复提醒」，按钮带版本号；还有更高新版本、进行中、刚更新完不给（审查第 1 轮第 2 条）', () => {
    expect(canRestore(state({ skippedVersion: '0.7.2' }))).toBe(true);
    expect(restoreLabel(state({ skippedVersion: '0.7.2' }))).toBe('恢复提醒');
    for (const phase of ['cancelled', 'error'] as const) {
      const s = state({ phase, skippedVersion: '0.7.2' });
      expect(canRestore(s)).toBe(true);
      expect(showSkipped(s)).toBe(false);
      expect(restoreLabel(s)).toBe('恢复 0.7.2 的提醒');
    }
    expect(canRestore(state({ phase: 'error', skippedVersion: '0.7.2', availableVersion: '0.7.3' }))).toBe(false);
    expect(canRestore(state({ phase: 'downloading', skippedVersion: '0.7.2' }))).toBe(false);
    expect(canRestore(state({ phase: 'available', skippedVersion: '0.7.2', availableVersion: '0.7.3' }))).toBe(false);
    expect(canRestore(state({ skippedVersion: '0.7.2', lastResult: { from: '0.6.0', to: '0.7.0', ok: true, code: null } }))).toBe(false);
    expect(canRestore(state({}))).toBe(false);
  });
  it('「跳过此版本」：取消、出错的是另一个版本时不给（审查第 1 轮第 3 条）', () => {
    expect(canSkip(state({ phase: 'available', targetVersion: '0.7.2', availableVersion: '0.7.2' }))).toBe(true);
    expect(canSkip(state({ phase: 'error', targetVersion: '0.7.2', availableVersion: '0.7.2' }))).toBe(true);
    expect(canSkip(state({ phase: 'cancelled', availableVersion: '0.7.2' }))).toBe(true);
    expect(canSkip(state({ phase: 'error', targetVersion: '0.7.3', availableVersion: '0.7.2' }))).toBe(false);
    expect(canSkip(state({ phase: 'idle' }))).toBe(false);
    expect(canSkip(state({ phase: 'downloading', targetVersion: '0.7.2', availableVersion: '0.7.2' }))).toBe(false);
  });
  it('取消、出错布局的跳过按钮写明版本号，免得跳过中途换成的更高版本（审查第 2 轮第 1 条）', () => {
    expect(skipLabel(state({ phase: 'available', targetVersion: '0.7.2', availableVersion: '0.7.2' }))).toBe('跳过此版本');
    // 设置原来显示 0.7.2，手动更新时查到 0.7.3，下载校验文件时断网
    const s = state({ phase: 'error', targetVersion: '0.7.3', availableVersion: '0.7.3', message: '网络连接失败，请检查网络后重试。' });
    expect(canSkip(s)).toBe(true);
    expect(skipLabel(s)).toBe('跳过 0.7.3');
    expect(skipLabel(state({ phase: 'cancelled', availableVersion: '0.7.2' }))).toBe('跳过 0.7.2');
  });
  it('已是最新版本时也能撤回跳过（仓库撤回又重发被跳过的版本，审查第 2 轮第 2 条）', () => {
    const s = state({ phase: 'up-to-date', currentVersion: '0.7.1', remoteVersion: '0.7.1', skippedVersion: '0.7.2' });
    expect(canRestore(s)).toBe(true);
    expect(restoreLabel(s)).toBe('恢复 0.7.2 的提醒');
    expect(hintOf(s)).toBe('已是最新版本。');
    expect(canRestore(state({ phase: 'up-to-date', remoteVersion: '0.7.0' }))).toBe(false);
  });
  it('平时还是第 13 轮那句', () => {
    expect(hintOf(state({}))).toBe('点击「检查更新」以从 GitHub 获取最新正式版，下载完成后将自动重启。');
  });
  it('两个开关的说明，macOS 把「托盘菜单」换成「菜单栏菜单」', () => {
    expect(autoCheckHint(true)).toBe('启动后和每 24 小时查一次 GitHub 上的最新版本号，不会自动下载。');
    expect(autoCheckHint(false)).toBe('不再自动查版本，只在点击「检查更新」时联网检查。');
    expect(notifyHint(true, 'win32')).toBe('在悬浮栏旁弹出提醒卡片；关掉后只在设置按钮和托盘菜单上标出。');
    expect(notifyHint(true, 'darwin')).toBe('在悬浮栏旁弹出提醒卡片；关掉后只在设置按钮和菜单栏菜单上标出。');
    expect(notifyHint(false, 'win32')).toBe('需要先打开「自动检查更新」。');
    expect(menuName('darwin')).toBe('菜单栏菜单');
  });
});

describe('悬浮栏齿轮的小圆点（R-044）', () => {
  const dock = (updateAvailable: string | null) =>
    renderToStaticMarkup(createElement(Dock, { snapshot: null, settings: DEFAULT_SETTINGS, hoverId: null, updateAvailable }));
  it('有新版本：圆点、提示和读屏都带版本号', () => {
    const html = dock('0.7.1');
    expect(html).toContain('class="icon-btn has-dot"');
    expect(html).toContain('class="update-dot"');
    expect(html).toContain('aria-label="打开设置（发现新版本 0.7.1）"');
    expect(html).toContain('title="打开设置（发现新版本 0.7.1）"');
  });
  it('没有新版本：和以前一样', () => {
    const html = dock(null);
    expect(html).not.toContain('update-dot');
    expect(html).toContain('aria-label="打开设置"');
  });
  it('悬浮栏读屏播报（decisions 第 6.2 条）', () => {
    expect(updateAnnounce('0.7.1', 'win32')).toBe('TokenDock 发现新版本 0.7.1，可在设置或托盘菜单中更新');
    expect(updateAnnounce('0.7.1', 'darwin')).toBe('TokenDock 发现新版本 0.7.1，可在设置或菜单栏菜单中更新');
  });
});

describe('提醒卡片（R-045）', () => {
  it('标题、说明和三个按钮照定稿', () => {
    const html = renderToStaticMarkup(createElement(NotifyCard, { version: '0.7.1', appVersion: '0.7.0' }));
    expect(html).toContain('发现新版本 0.7.1');
    expect(html).toContain('TokenDock 当前 0.7.0。点击「立即更新」在设置中查看进度，完成后自动重启。');
    expect(html).toContain('aria-label="关闭，稍后提醒"');
    const buttons = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]).filter(Boolean);
    expect(buttons).toEqual(['立即更新', '跳过此版本', '稍后']);
  });
  it('没有版本时什么都不画', () => {
    expect(renderToStaticMarkup(createElement(NotifyCard, { version: null, appVersion: '0.7.0' }))).toBe('');
  });
});
