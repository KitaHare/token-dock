// 界面上的时间说法：「3 分钟前更新」「2 小时 14 分钟后重置」「周六 01:00 重置」「下周一 05:12 重置」。
// 一律按本机时区（C-002 只在本机用）。主进程（写提示）和界面共用。

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 多久以前：「刚刚」「5 分钟前」「3 小时前」「9 天前」。 */
export function agoText(thenMs: number, nowMs: number): string {
  // 第 06 轮审查第 2 轮第 2 条：时间转不成数时不显示「NaN 天前」
  if (!Number.isFinite(thenMs) || !Number.isFinite(nowMs)) return '时间未知';
  const d = Math.max(0, nowMs - thenMs);
  if (d < MINUTE) return '刚刚';
  if (d < HOUR) return `${Math.floor(d / MINUTE)} 分钟前`;
  if (d < DAY) return `${Math.floor(d / HOUR)} 小时前`;
  return `${Math.floor(d / DAY)} 天前`;
}

/** 「1 分钟前更新」「刚刚更新」。 */
export function updatedText(thenMs: number, nowMs: number): string {
  if (!Number.isFinite(thenMs) || !Number.isFinite(nowMs)) return '更新时间未知';
  return `${agoText(thenMs, nowMs)}更新`;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本周一 00:00（本机时区）。 */
function weekStart(ms: number): number {
  const d = new Date(ms);
  const dow = (d.getDay() + 6) % 7; // 周一 = 0
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow).getTime();
}

/**
 * 重置时间：
 * - 24 小时内：「2 小时 14 分钟后重置」「38 分钟后重置」「不到 1 分钟后重置」
 * - 本周内：「周六 01:00 重置」；下周：「下周一 05:12 重置」；更远：「12月3日 05:12 重置」
 */
export function resetText(resetMs: number, nowMs: number): string {
  const d = resetMs - nowMs;
  if (d <= 0) return '已过重置时间';
  if (d < DAY) {
    const totalMin = Math.ceil(d / MINUTE);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h === 0) return totalMin <= 1 ? '不到 1 分钟后重置' : `${m} 分钟后重置`;
    return m === 0 ? `${h} 小时后重置` : `${h} 小时 ${m} 分钟后重置`;
  }
  const r = new Date(resetMs);
  const clock = `${pad(r.getHours())}:${pad(r.getMinutes())}`;
  const weeks = Math.round((weekStart(resetMs) - weekStart(nowMs)) / (7 * DAY));
  if (weeks === 0) return `${WEEKDAYS[r.getDay()]} ${clock} 重置`;
  if (weeks === 1) return `下${WEEKDAYS[r.getDay()]} ${clock} 重置`;
  return `${r.getMonth() + 1}月${r.getDate()}日 ${clock} 重置`;
}
