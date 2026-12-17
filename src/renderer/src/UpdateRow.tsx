// 设置「常规」页最下面的「检查更新」一行（第 13 轮 13-self-update，R-035 至 R-038）。
// 只有点「检查更新」才会联网，流程全在主进程里跑（关掉设置也会继续）；这里只按 UpdateState 显示。
// 文案和布局照定稿 design/13-self-update/draft-2：平时右边一个按钮；出错、下载后取消时右边不放按钮，
// 「重试」「打开下载页面」并排放在说明下面。当前平台不支持自动更新时（supported 为 false）整行不显示。
import { useEffect, useRef, useState } from 'react';
import type { UpdateState } from '@shared/contracts';
import { api } from './state';

const PAGE_FAILED = '无法自动打开浏览器，请手动访问 github.com/weit0529/token-dock/releases 下载。';
const CANCEL_GUARD_MS = 600;
const IDLE_HINT = '点击「检查更新」以从 GitHub 获取最新正式版，下载完成后将自动重启。';

const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
const pct = (done: number, total: number) => (total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0);
/** 两组版本号相同才算「已是最新」里的版本相同；其余（远端更旧）说本机更新 */
const sameVersion = (a: string, b: string) => a.replace(/^v/, '') === b.replace(/^v/, '');

/** 说明文字：数字部分包在 .num 里（等宽，进度跳动时不抖） */
export function hintOf(s: UpdateState): React.ReactNode {
  const target = s.targetVersion ?? '';
  switch (s.phase) {
    case 'idle':
      return s.lastResult?.ok ? `已从 ${s.lastResult.from} 更新到 ${s.lastResult.to}。` : IDLE_HINT;
    case 'checking':
      return '正在检查 GitHub 最新版本…';
    case 'up-to-date':
      if (!s.remoteVersion) return '已是最新版本（GitHub 上还没有正式版）。';
      return sameVersion(s.remoteVersion, s.currentVersion) ? '已是最新版本。' : `已是最新版本（当前版本高于 GitHub 最新版 ${s.remoteVersion}）。`;
    case 'downloading': {
      const p = s.progress;
      const nums = p ? `${mb(p.receivedBytes)} MB / ${mb(p.totalBytes)} MB（${pct(p.receivedBytes, p.totalBytes)}%）` : '';
      return <>正在下载 {target}：<span className="num">{nums}</span>。关闭设置窗口不影响下载，完成后将自动重启。</>;
    }
    case 'verifying':
      return `正在校验 ${target} 安装包…`;
    case 'extracting':
      return <>正在解压 {target}（<span className="num">{s.progress ? pct(s.progress.receivedBytes, s.progress.totalBytes) : 0}%</span>）…</>;
    case 'applying':
      return `正在关闭并重启 TokenDock 以应用 ${target}…`;
    case 'cancelled':
      return s.cancelledAfterDownload ? '已取消更新，临时文件已清理。' : '已取消更新。';
    case 'error':
      return s.message ?? '更新未完成，请重试或前往下载页面手动更新。';
  }
}

/** 进度条：下载、校验、解压时显示，text 给读屏（aria-valuetext） */
export function barOf(s: UpdateState): { value: number; text: string } | null {
  if (s.phase === 'downloading' && s.progress) {
    const v = pct(s.progress.receivedBytes, s.progress.totalBytes);
    return { value: v, text: `${v}%，已下载 ${mb(s.progress.receivedBytes)} MB，共 ${mb(s.progress.totalBytes)} MB` };
  }
  if (s.phase === 'verifying') return { value: 100, text: '下载完成，正在校验' };
  if (s.phase === 'extracting') {
    // 刚进解压还没有进度时按 0% 显示，进度条不消失再出现
    const v = s.progress ? pct(s.progress.receivedBytes, s.progress.totalBytes) : 0;
    return { value: v, text: `解压 ${v}%` };
  }
  return null;
}

/** 更新失败时念的话：主进程给了原因就念原因，没有才用兜底 */
export const failureText = (s: Pick<UpdateState, 'message'>): string => s.message ?? '更新未完成';

/** 切进这个阶段时读屏念一次的话（说明文字本身不挂 aria-live，下载进度不会被反复念） */
function announceOf(s: UpdateState): string {
  switch (s.phase) {
    case 'checking': return '正在检查更新';
    case 'up-to-date': return '已是最新版本';
    case 'downloading': return `发现新版本 ${s.targetVersion ?? ''}，开始下载，完成后将自动重启`;
    case 'verifying': return '下载完成，正在校验文件';
    case 'extracting': return '正在解压';
    case 'applying': return '正在重启以应用新版本';
    case 'cancelled': return '已取消更新';
    case 'error': return failureText(s);
    default: return '';
  }
}

export function UpdateRow({ onLive }: { onLive: (text: string) => void }) {
  const [s, setS] = useState<UpdateState | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [pageFailed, setPageFailed] = useState(false);
  const rowRef = useRef<HTMLElement | null>(null);
  const lastPhase = useRef<string>('');
  const lastMilestone = useRef(0);
  const startedAt = useRef(0);

  useEffect(() => {
    let alive = true;
    void api.getUpdateState().then((v) => { if (alive) setS(v); }, () => undefined);
    const off = api.onUpdateState((v) => setS(v));
    return () => { alive = false; off(); };
  }, []);

  // 阶段变了：清掉「正在取消…」「没能打开浏览器」，读屏念一次；下载中只在 25%、50%、75% 念进度
  useEffect(() => {
    if (!s) return;
    if (s.phase !== lastPhase.current) {
      const first = lastPhase.current === '';
      lastPhase.current = s.phase;
      lastMilestone.current = 0;
      setCancelling(false);
      setPageFailed(false);
      // 刚打开设置时不念平时的状态；更新失败自动打开时要念出原因（下面单独处理）
      if (!first) onLive(announceOf(s));
    } else if (s.phase === 'downloading' && s.progress) {
      const m = Math.floor(pct(s.progress.receivedBytes, s.progress.totalBytes) / 25) * 25;
      if (m > lastMilestone.current && m < 100) {
        lastMilestone.current = m;
        onLive(`已下载 ${m}%`);
      }
    }
  }, [s, onLive]);

  // 更新失败后自动打开的设置：把这一行滚进可见区，焦点放到第一个按钮，念出原因
  useEffect(() => {
    if (!s?.openedForFailure) return;
    const row = rowRef.current;
    row?.scrollIntoView({ block: 'nearest' });
    row?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    onLive(failureText(s));
    // 只在 openedForFailure 变成 true 时做一次
  }, [s?.openedForFailure]);

  // 右边按钮消失（转成出错布局）时，焦点挪到说明下面的第一个按钮，不掉到页面上
  const rightRef = useRef<HTMLButtonElement | null>(null);
  const hadFocus = useRef(false);
  useEffect(() => {
    if (hadFocus.current && !rightRef.current) {
      rowRef.current?.querySelector<HTMLButtonElement>('.more button')?.focus();
    }
    hadFocus.current = !!rightRef.current && document.activeElement === rightRef.current;
  });

  if (!s || !s.supported) return null;

  const busy = s.phase === 'checking' || s.phase === 'downloading' || s.phase === 'verifying' || s.phase === 'extracting';
  const errorLayout = s.phase === 'error' || (s.phase === 'cancelled' && s.cancelledAfterDownload);

  // 「检查更新」和「取消」在同一个位置：离上一次点击不到 0.6 秒的点击算连点、不算取消，
  // 每次被忽略的点击都重新计时，所以一串连点不会把刚开始的检查取消掉；停一下再点「取消」才生效
  const cancel = () => {
    const now = Date.now();
    const previous = startedAt.current;
    startedAt.current = now;
    if (now - previous < CANCEL_GUARD_MS) return;
    setCancelling(true);
    void api.cancelUpdate().then(setS, () => setCancelling(false));
  };
  const start = () => {
    startedAt.current = Date.now();
    void api.startUpdate().then(setS, () => undefined);
  };
  let right: { label: string; disabled?: boolean; onClick?: () => void } | null = null;
  if (busy) right = cancelling ? { label: '正在取消…', disabled: true } : { label: '取消', onClick: cancel };
  else if (s.phase === 'applying') right = { label: '正在重启…', disabled: true };
  else if (!errorLayout) right = { label: '检查更新', onClick: start };

  const retry = errorLayout && (s.phase === 'cancelled' || s.canRetry);
  // 检查阶段取消：右边仍是「检查更新」，下面照样给「打开下载页面」（R-037，审查第 1 轮第 8 条）
  const more = errorLayout || (s.phase === 'cancelled' && s.showDownloadPage);
  const openPage = () => void api.openReleasePage().then((r) => setPageFailed(!r.ok), () => setPageFailed(true));

  const bar = barOf(s);

  return (
    <section className="upd" ref={rowRef}>
      <div className="line">
        <span>TokenDock {s.currentVersion}<span className="hint">{pageFailed ? PAGE_FAILED : hintOf(s)}</span></span>
        {right && (
          <button ref={rightRef} className="btn small" disabled={right.disabled} onClick={right.onClick}>{right.label}</button>
        )}
      </div>
      {bar && (
        <div className="meter" role="progressbar" aria-label="更新进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={bar.value} aria-valuetext={bar.text}>
          <i style={{ width: `${bar.value}%` }} />
        </div>
      )}
      {more && (
        <div className="more">
          {retry && <button className="btn small" onClick={() => void api.startUpdate().then(setS, () => undefined)}>重试</button>}
          <button className="btn small" aria-label="打开下载页面（用浏览器打开）" onClick={openPage}>打开下载页面</button>
        </div>
      )}
    </section>
  );
}
