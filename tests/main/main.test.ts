import { mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cardRect, edgeWindowRect, floatingDockRect, inHotZone, inSafeZone, toPx } from '../../src/main/geometry';
import { afterApply, decideGlass, windowsBuildOf, type GlassEnv } from '../../src/main/glass-policy';
import { SettingsStore, WRITE_DEBOUNCE_MS } from '../../src/main/settings-store';

describe('磨砂判断（第 02 轮 PLAN.md 2.2）', () => {
  const ok: GlassEnv = { forced: false, windowsBuild: 26200, highContrast: false, transparencyEnabled: true, energySaver: false };
  it('条件都满足时用磨砂', () => {
    expect(decideGlass(ok)).toEqual({ mode: 'frosted' });
  });
  it('每种原因各走退路，应急项优先', () => {
    expect(decideGlass({ ...ok, forced: true, highContrast: true })).toEqual({ mode: 'fallback', reason: 'forced' });
    expect(decideGlass({ ...ok, windowsBuild: 15063 })).toEqual({ mode: 'fallback', reason: 'unsupported' });
    expect(decideGlass({ ...ok, highContrast: true })).toEqual({ mode: 'fallback', reason: 'high-contrast' });
    expect(decideGlass({ ...ok, transparencyEnabled: false })).toEqual({ mode: 'fallback', reason: 'transparency-off' });
    expect(decideGlass({ ...ok, energySaver: true })).toEqual({ mode: 'fallback', reason: 'transparency-off' });
  });
  it('接口返回失败就走退路', () => {
    expect(afterApply({ mode: 'frosted' }, false)).toEqual({ mode: 'fallback', reason: 'api-failed' });
    expect(afterApply({ mode: 'frosted' }, true)).toEqual({ mode: 'frosted' });
    expect(afterApply({ mode: 'fallback', reason: 'forced' }, true)).toEqual({ mode: 'fallback', reason: 'forced' });
  });
  it('从系统版本号取 build', () => {
    expect(windowsBuildOf('10.0.26200')).toBe(26200);
    expect(windowsBuildOf('garbage')).toBe(0);
  });
});

describe('窗口几何', () => {
  const bounds = { x: 0, y: 0, width: 1560, height: 1040 };
  const wa = { x: 0, y: 0, width: 1560, height: 992 };
  it('浮空：竖条离右边 8、垂直居中；横条离顶 8、水平居中', () => {
    expect(floatingDockRect('right', wa, { width: 88, height: 500 })).toEqual({ x: 1464, y: 246, width: 88, height: 500 });
    expect(floatingDockRect('top', wa, { width: 800, height: 56 })).toEqual({ x: 380, y: 8, width: 800, height: 56 });
  });
  it('悬停卡在小条左边、对着那一家居中，不出工作区', () => {
    const dock = { x: 1464, y: 246, width: 88, height: 500 };
    expect(cardRect('right', dock, { x: 4, y: 100, width: 80, height: 70 }, { width: 288, height: 200 }, wa)).toEqual({ x: 1168, y: 281, width: 288, height: 200 });
    // 太靠上时贴着工作区上沿 8
    expect(cardRect('right', dock, { x: 4, y: -240, width: 80, height: 10 }, { width: 288, height: 200 }, wa).y).toBe(8);
    // 横条：放在下面 8
    const top = { x: 380, y: 8, width: 800, height: 56 };
    expect(cardRect('top', top, { x: 100, y: 4, width: 120, height: 48 }, { width: 288, height: 200 }, wa)).toEqual({ x: 396, y: 72, width: 288, height: 200 });
  });
  it('屏幕矮、卡片放不下时只给能用的高度（卡片里面滚动）：不出工作区，横条时不压住小条', () => {
    // 1080p 开 200% 缩放一类的矮屏：工作区 960 × 492
    const short = { x: 0, y: 0, width: 960, height: 492 };
    const tall = { width: 288, height: 458 };
    const topDock = { x: 80, y: 8, width: 800, height: 56 };
    const t = cardRect('top', topDock, { x: 600, y: 4, width: 120, height: 48 }, tall, short);
    expect(t).toEqual({ x: 596, y: 72, width: 288, height: 412 });
    expect(t.y).toBeGreaterThanOrEqual(topDock.y + topDock.height);
    expect(t.y + t.height).toBeLessThanOrEqual(short.y + short.height - 8);
    // 竖条：更矮的工作区 410，卡片 394 高、贴上沿 8
    const shorter = { x: 0, y: 0, width: 768, height: 410 };
    const r = cardRect('right', { x: 672, y: 5, width: 88, height: 400 }, { x: 4, y: 300, width: 80, height: 70 }, tall, shorter);
    expect(r).toEqual({ x: 376, y: 8, width: 288, height: 394 });
    // 同一边还有别的停靠栏、工作区上沿低于小条底边：从工作区上沿算能用多高
    const below = { x: 0, y: 96, width: 960, height: 444 };
    const b = cardRect('top', { x: 80, y: 0, width: 800, height: 56 }, { x: 600, y: 4, width: 120, height: 48 }, tall, below);
    expect(b).toEqual({ x: 596, y: 104, width: 288, height: 428 });
    expect(b.y + b.height).toBeLessThanOrEqual(below.y + below.height - 8);
    // 放得下时不动
    expect(cardRect('top', topDock, { x: 600, y: 4, width: 120, height: 48 }, { width: 288, height: 412 }, short).height).toBe(412);
  });
  it('细线窗口至少 30 × 36（Windows 限制），线贴屏幕边', () => {
    expect(edgeWindowRect('right', bounds, wa)).toEqual({ x: 1530, y: 436, width: 30, height: 120 });
    expect(edgeWindowRect('top', bounds, wa)).toEqual({ x: 720, y: 0, width: 120, height: 36 });
  });
  it('只有细线那一段是热区，屏幕角不触发', () => {
    expect(inHotZone('right', { x: 1559, y: 496 }, bounds, wa)).toBe(true);
    expect(inHotZone('right', { x: 1559, y: 5 }, bounds, wa)).toBe(false);
    expect(inHotZone('right', { x: 1540, y: 496 }, bounds, wa)).toBe(false);
    expect(inHotZone('top', { x: 780, y: 0 }, bounds, wa)).toBe(true);
    expect(inHotZone('top', { x: 5, y: 0 }, bounds, wa)).toBe(false);
  });
  it('安全区：小条到屏幕边的空隙、悬停卡、卡和小条之间的空隙', () => {
    const dock = { x: 1464, y: 246, width: 88, height: 500 };
    const card = { x: 1168, y: 281, width: 288, height: 200 };
    expect(inSafeZone('right', { x: 1556, y: 300 }, dock, bounds, null)).toBe(true); // 8px 空隙
    expect(inSafeZone('right', { x: 1460, y: 300 }, dock, bounds, card)).toBe(true); // 卡和小条之间
    expect(inSafeZone('right', { x: 1200, y: 300 }, dock, bounds, card)).toBe(true); // 卡上
    expect(inSafeZone('right', { x: 1200, y: 300 }, dock, bounds, null)).toBe(false);
    expect(inSafeZone('right', { x: 1500, y: 100 }, dock, bounds, card)).toBe(false);
  });
  it('换成实际像素时宽高往上取整，窗口不会比内容小', () => {
    expect(toPx({ x: 1464, y: 246, width: 88, height: 588.25 }, 2)).toEqual({ x: 2928, y: 492, width: 176, height: 1177 });
    expect(toPx({ x: 10, y: 10, width: 100, height: 100 }, 1.5)).toEqual({ x: 15, y: 15, width: 150, height: 150 });
  });
});

describe('设置读写', () => {
  afterEach(() => vi.useRealTimers());

  it('改动立即生效，写盘防抖，flush 强制写；写的是整理过的值', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-settings-'));
    const file = join(dir.path, 'settings.json');
    vi.useFakeTimers();
    const store = new SettingsStore(file);
    expect(store.get().glassTransparency).toBe(80);
    store.update({ glassTransparency: 63 });
    expect(store.get().glassTransparency).toBe(65);
    await expect(readFile(file, 'utf8')).rejects.toThrow();
    vi.advanceTimersByTime(WRITE_DEBOUNCE_MS + 1);
    expect(JSON.parse(await readFile(file, 'utf8')).glassTransparency).toBe(65);
    store.update({ layer: 'autohide' });
    store.flush();
    expect(JSON.parse(await readFile(file, 'utf8')).layer).toBe('autohide');
    // 写临时文件再改名，不留临时文件
    expect(await readdir(dir.path)).toEqual(['settings.json']);
  });

  it('读到坏文件时用默认设置并报告', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-settings-'));
    const file = join(dir.path, 'settings.json');
    await writeFile(file, '{oops');
    const errors: string[] = [];
    const store = new SettingsStore(file, (e) => errors.push(e));
    expect(store.get().layer).toBe('topmost');
    expect(errors).toHaveLength(1);
  });
});
