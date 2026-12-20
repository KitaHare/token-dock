// 设置的校验：读进来的 settings.json 可能是旧版本、手改坏的，一律整理成合法的 Settings。主进程和测试共用。
import { DEEPSEEK_INTERVALS, DEFAULT_SETTINGS, PROVIDER_IDS, type DeepSeekInterval, type ProviderId, type Settings } from './contracts';
import { clampTransparency } from './glass';

function isProvider(v: unknown): v is ProviderId {
  return typeof v === 'string' && (PROVIDER_IDS as readonly string[]).includes(v);
}

export function sanitizeSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;

  const oldOrientation = r.orientation === 'top' || r.orientation === 'right' ? r.orientation : undefined;
  const orientation = oldOrientation ?? d.orientation;
  const edge = r.dockEdge;
  const dockEdge = edge === 'left' || edge === 'right' || edge === 'top' || edge === 'bottom' || edge === null
    ? edge
    : oldOrientation ?? d.dockEdge;
  const layer = r.layer === 'topmost' || r.layer === 'appbar' || r.layer === 'autohide' ? r.layer : d.layer;

  // 顺序：去重、去掉不认识的，缺的按默认顺序补在后面
  const seen = new Set<ProviderId>();
  for (const v of Array.isArray(r.order) ? r.order : []) if (isProvider(v)) seen.add(v);
  for (const id of d.order) seen.add(id);
  const order = [...seen];

  const shownRaw = (r.shown && typeof r.shown === 'object' ? r.shown : {}) as Record<string, unknown>;
  const shown = Object.fromEntries(PROVIDER_IDS.map((id) => [id, typeof shownRaw[id] === 'boolean' ? shownRaw[id] : d.shown[id]])) as Record<ProviderId, boolean>;
  // 至少显示一家
  if (!PROVIDER_IDS.some((id) => shown[id])) shown[order[0] ?? 'claude'] = true;

  const deepseekIntervalMinutes = (DEEPSEEK_INTERVALS as readonly unknown[]).includes(r.deepseekIntervalMinutes)
    ? (r.deepseekIntervalMinutes as DeepSeekInterval)
    : d.deepseekIntervalMinutes;

  return {
    orientation,
    dockEdge,
    dockPosition: sanitizeDockPosition(r.dockPosition),
    dockDisplayId: sanitizeDisplayId(r.dockDisplayId),
    layer,
    order,
    shown,
    deepseekIntervalMinutes,
    autostart: typeof r.autostart === 'boolean' ? r.autostart : d.autostart,
    glassTransparency: clampTransparency(r.glassTransparency),
    glassMode: r.glassMode === 'fallback' ? 'fallback' : 'auto',
    dashboardBounds: sanitizeBounds(r.dashboardBounds),
  };
}

function isDockCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 100_000;
}

function sanitizeDockPosition(value: unknown): Settings['dockPosition'] {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as Record<string, unknown>;
  return isDockCoordinate(x) && isDockCoordinate(y) ? { x, y } : null;
}

function sanitizeDisplayId(value: unknown): Settings['dockDisplayId'] {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/** 仪表盘的位置和大小：四个有限整数、宽高不小于最小尺寸 920×620（用户 1B），否则当没记过。 */
function sanitizeBounds(v: unknown): Settings['dashboardBounds'] {
  const b = v as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') return null;
  const n = (k: string) => (typeof b[k] === 'number' && Number.isFinite(b[k]) && Math.abs(b[k] as number) < 100_000 ? Math.round(b[k] as number) : null);
  const x = n('x'), y = n('y'), width = n('width'), height = n('height');
  if (x === null || y === null || width === null || height === null || width < 920 || height < 620) return null;
  return { x, y, width, height };
}

/** 合并一次改动：只认 patch 里合法的字段，结果再整理一遍。 */
export function applySettingsPatch(current: Settings, patch: Partial<Settings>): Settings {
  return sanitizeSettings({ ...current, ...patch, shown: { ...current.shown, ...(patch.shown ?? {}) } });
}
