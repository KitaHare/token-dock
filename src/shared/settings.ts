// 设置的校验：读进来的 settings.json 可能是旧版本、手改坏的，一律整理成合法的 Settings。主进程和测试共用。
import { DEEPSEEK_INTERVALS, DEFAULT_SETTINGS, PROVIDER_IDS, type DeepSeekInterval, type ProviderId, type Settings } from './contracts';
import { clampTransparency } from './glass';

function isProvider(v: unknown): v is ProviderId {
  return typeof v === 'string' && (PROVIDER_IDS as readonly string[]).includes(v);
}

export function sanitizeSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;

  const orientation = r.orientation === 'top' || r.orientation === 'right' ? r.orientation : d.orientation;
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
    layer,
    order,
    shown,
    deepseekIntervalMinutes,
    autostart: typeof r.autostart === 'boolean' ? r.autostart : d.autostart,
    glassTransparency: clampTransparency(r.glassTransparency),
    glassMode: r.glassMode === 'fallback' ? 'fallback' : 'auto',
  };
}

/** 合并一次改动：只认 patch 里合法的字段，结果再整理一遍。 */
export function applySettingsPatch(current: Settings, patch: Partial<Settings>): Settings {
  return sanitizeSettings({ ...current, ...patch, shown: { ...current.shown, ...(patch.shown ?? {}) } });
}
