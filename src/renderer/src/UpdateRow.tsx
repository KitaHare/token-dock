// 设置「常规」页最下面的「更新」一节（第 13 轮 13-self-update，R-035 至 R-038；第 24 轮 R-043 至 R-046）。
// 一键更新的流程全在主进程里跑（关掉设置也会继续）；这里只按 UpdateState 显示。
// 文案和布局照定稿 design/13-self-update/draft-2：平时右边一个按钮；出错、下载后取消时右边不放按钮，
// 「重试」「打开下载页面」并排放在说明下面。当前平台不支持自动更新时（supported 为 false）整节不显示。
// 第 24 轮（design/24-update-notify/draft-2、decisions-1.md）：加小标题「更新」和两个开关（自动检查、提醒）；
// 自动检查查到新版本时版本行写「发现新版本」、主按钮「立即更新」、下面「跳过此版本」；跳过后显示「已跳过」和「恢复提醒」；
// 取消、出错布局里还有没跳过的新版本时多一个「跳过 x.y.z」。打开设置时「更新」一节怎么处理（reveal）由设置页传进来。
import { useEffect, useRef, useState } from 'react';
import type { Settings, UpdateReveal, UpdateState } from '@shared/contracts';
import { api } from './state';

const PAGE_FAILED = '无法自动打开浏览器，请手动访问 github.com/weit0529/token-dock/releases 下载。';
const CANCEL_GUARD_MS = 600;
const IDLE_HINT = '点击「检查更新」以从 GitHub 获取最新正式版，下载完成后将自动重启。';

const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
const pct = (done: number, total: number) => (total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0);
/** 两组版本号相同才算「已是最新」里的版本相同；其余（远端更旧）说本机更新 */
const sameVersion = (a: string, b: string) => a.replace(/^v/, '') === b.replace(/^v/, '');

/** 托盘菜单在 macOS 上叫「菜单栏菜单」（decisions-1.md 第 6.2、7 条） */
export const menuName = (platform: string | undefined): string => (platform === 'darwin' ? '菜单栏菜单' : '托盘菜单');
export const autoCheckHint = (auto: boolean): string =>
  auto ? '启动后和每 24 小时查一次 GitHub 上的最新版本号，不会自动下载。' : '不再自动查版本，只在点击「检查更新」时联网检查。';
export const notifyHint = (auto: boolean, platform: string | undefined): string =>
  auto ? `在悬浮栏旁弹出提醒卡片；关掉后只在设置按钮和${menuName(platform)}上标出。` : '需要先打开「自动检查更新」。';

/** 已跳过、平时（idle）且不是刚更新完：显示「已跳过 x.y.z」和「恢复提醒」 */
export const showSkipped = (s: UpdateState): boolean => s.phase === 'idle' && !!s.skippedVersion && !s.lastResult?.ok;

/**
 * 「恢复提醒」：平时、已是最新、取消、出错后都能撤回跳过（R-046，审查第 1 轮第 2 条、第 2 轮第 2 条）；还有更高的新版本时不给。
 * 启动时会清掉不高于当前版本的跳过记录，所以「已是最新」时还留着的一定是更高的版本（比如仓库撤回后又重发）
 */
export const canRestore = (s: UpdateState): boolean =>
  (s.phase === 'idle' || s.phase === 'up-to-date' || s.phase === 'cancelled' || s.phase === 'error') &&
  !!s.skippedVersion && !s.availableVersion && !s.lastResult?.ok;
/**
 * 「跳过此版本」：「发现新版本」、取消、出错布局都给（decisions-1.md 第 3 条）。取消、出错的是另一个版本时不给，
 * 免得说明写的是 0.7.3 出错、按钮却跳过 0.7.2（审查第 1 轮第 3 条）
 */
export const canSkip = (s: UpdateState): boolean => !!s.availableVersion && (s.phase === 'available' ||
  ((s.phase === 'cancelled' || s.phase === 'error') && (!s.targetVersion || s.targetVersion === s.availableVersion)));
/**
 * 「发现新版本」的说明里写了版本号，按钮叫「跳过此版本」；取消、出错时说明写的是原因，
 * 而且手动更新可能中途换成了更高的版本，按钮自己带上版本号，免得跳过用户没看到的版本（审查第 2 轮第 1 条）
 */
export const skipLabel = (s: UpdateState): string => (s.phase === 'available' ? '跳过此版本' : `跳过 ${s.availableVersion ?? ''}`);
/** 平时说明里已经写了「已跳过 x.y.z」；别的布局说明写的是原因或结果，按钮自己带上版本号 */
export const restoreLabel = (s: UpdateState): string => (s.phase === 'idle' ? '恢复提醒' : `恢复 ${s.skippedVersion ?? ''} 的提醒`);

/** 说明文字：数字部分包在 .num 里（等宽，进度跳动时不抖）；auto = 自动检查开着没有 */
export function hintOf(s: UpdateState, auto = true): React.ReactNode {
  const target = s.targetVersion ?? '';
  switch (s.phase) {
    case 'idle':
      if (s.lastResult?.ok) return `已从 ${s.lastResult.from} 更新到 ${s.lastResult.to}。`;
      if (showSkipped(s)) {
        return auto
          ? `已跳过 ${s.skippedVersion}，有更高版本时再提醒。点击「检查更新」仍可直接更新。`
          : `已跳过 ${s.skippedVersion}。自动检查已关闭，打开后有更高版本才会提醒。`;
      }
      return IDLE_HINT;
    case 'available':
      return `发现新版本 ${s.availableVersion ?? target}。点击「立即更新」开始下载，完成后将自动重启。`;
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

type FocusTarget = 'primary' | 'restore' | 'right';

export function UpdateRow({ onLive, settings, onUpdate, platform, reveal, onRevealHandled }: {
  onLive: (text: string) => void;
  settings: Pick<Settings, 'autoCheckUpdates' | 'notifyOnUpdate'>;
  onUpdate: (patch: Partial<Settings>) => void;
  platform: string | undefined;
  /** 打开设置时「更新」一节怎么处理；处理完调 onRevealHandled 清掉 */
  reveal: UpdateReveal | null;
  onRevealHandled: () => void;
}) {
  const [s, setS] = useState<UpdateState | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [pageFailed, setPageFailed] = useState(false);
  /** 阶段或说明每变一次加一：打开浏览器的结果回来得晚，就不再盖住新的说明 */
  const shown = useRef(0);
  const rowRef = useRef<HTMLElement | null>(null);
  const lastPhase = useRef<string>('');
  const lastMessage = useRef<string | null>(null);
  const lastMilestone = useRef(0);
  const startedAt = useRef(0);
  /** 从提醒卡片「立即更新」进来：检查阶段不念，开始下载时念「开始下载 x.y.z，完成后将自动重启」 */
  const accepted = useRef(false);
  /** 跳过、恢复之后下一次画完要把焦点放到哪个按钮（decisions-1.md 第 6.3 条） */
  const focusNext = useRef<FocusTarget | null>(null);
  const auto = settings.autoCheckUpdates;
  // 在画的时候就记下（不等 effect）：主进程先发 reveal 再开始更新，下面「阶段变了」的 effect 才不会先念「正在检查更新」
  if (reveal === 'accepted') accepted.current = true;

  useEffect(() => {
    let alive = true;
    void api.getUpdateState().then((v) => { if (alive) setS(v); }, () => undefined);
    const off = api.onUpdateState((v) => setS(v));
    return () => { alive = false; off(); };
  }, []);

  // 同一阶段里说明换了（比如安装包补齐）：「没能打开浏览器」让位给新说明
  useEffect(() => {
    if (!s || s.message === lastMessage.current) return;
    lastMessage.current = s.message;
    shown.current++;
    setPageFailed(false);
  }, [s]);

  // 阶段变了：清掉「正在取消…」「没能打开浏览器」，读屏念一次；下载中只在 25%、50%、75% 念进度
  useEffect(() => {
    if (!s) return;
    if (s.phase !== lastPhase.current) {
      const first = lastPhase.current === '';
      lastPhase.current = s.phase;
      lastMilestone.current = 0;
      setCancelling(false);
      shown.current++;
      setPageFailed(false);
      // 刚打开设置时不念平时的状态；更新失败自动打开时要念出原因（下面单独处理）
      if (accepted.current && (s.phase === 'checking' || s.phase === 'downloading')) {
        // 从出错布局进来：「重试」那一排随检查开始卸掉，焦点掉回页面时接到「取消」上（第 24 轮复判第三节第 2 条）
        if (document.activeElement === document.body) rightRef.current?.focus();
        if (s.phase === 'downloading') {
          accepted.current = false;
          onLive(`开始下载 ${s.targetVersion ?? ''}，完成后将自动重启`);
        }
      } else {
        accepted.current = false;
        if (!first) onLive(announceOf(s));
      }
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

  // 打开设置时的处理（decisions-1.md 第 3、4、6.3 条）：等这一节画出来再做，做完清掉
  useEffect(() => {
    if (!reveal || !s) return;
    onRevealHandled();
    const row = rowRef.current;
    if (!row || !s.supported) return;
    row.scrollIntoView({ block: 'nearest' });
    if (reveal === 'scroll') return;
    if (reveal === 'accepted') {
      // 主进程随后开始一键更新：焦点放右边按钮（立即更新 → 取消是同一个按钮）；读屏等开始下载、知道版本号时再念
      if (s.phase === 'downloading') {
        accepted.current = false;
        onLive(`开始下载 ${s.targetVersion ?? ''}，完成后将自动重启`);
      }
      (rightRef.current ?? firstButton(row))?.focus();
      return;
    }
    firstButton(row)?.focus();
  }, [reveal, s]);

  // 跳过、恢复之后：按钮换了，焦点挪到对应的新按钮上
  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    // 出错布局没有右边按钮：落到说明下面第一个按钮
    const row = rowRef.current;
    (row?.querySelector<HTMLButtonElement>(`button[data-k="${target}"]`) ?? row?.querySelector<HTMLButtonElement>('.more button'))?.focus();
  });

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

  const skip = () => {
    const v = s.availableVersion;
    if (!v) return;
    void api.skipUpdateVersion(v).then((next) => {
      setS(next);
      if (next.skippedVersion !== v) return;
      focusNext.current = 'restore';
      onLive(`已跳过 ${v}`);
    }, () => undefined);
  };
  const unskip = () => {
    const v = s.skippedVersion;
    void api.unskipUpdateVersion().then((next) => {
      setS(next);
      if (next.skippedVersion) return;
      focusNext.current = next.phase === 'available' ? 'primary' : 'right';
      onLive(auto ? `已恢复 ${v} 的提醒` : `已恢复 ${v} 的提醒，打开自动检查后生效`);
    }, () => undefined);
  };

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
  const available = s.phase === 'available';
  let right: { label: string; disabled?: boolean; onClick?: () => void; primary?: boolean } | null = null;
  if (busy) right = cancelling ? { label: '正在取消…', disabled: true } : { label: '取消', onClick: cancel };
  else if (s.phase === 'applying') right = { label: '正在重启…', disabled: true };
  else if (available) right = { label: '立即更新', onClick: start, primary: true };
  else if (!errorLayout) right = { label: '检查更新', onClick: start };

  const retry = errorLayout && (s.phase === 'cancelled' || s.canRetry);
  // 检查阶段取消：右边仍是「检查更新」，下面照样给「打开下载页面」（R-037，审查第 1 轮第 8 条）
  const pageBtn = errorLayout || (s.phase === 'cancelled' && s.showDownloadPage);
  const skipBtn = canSkip(s);
  const restoreBtn = canRestore(s);
  const openPage = () => {
    const at = shown.current;
    const done = (ok: boolean) => { if (at === shown.current) setPageFailed(!ok); };
    void api.openReleasePage().then((r) => done(r.ok), () => done(false));
  };

  const bar = barOf(s);

  return (
    <section className="upd" ref={rowRef} aria-labelledby="updTitle">
      <h2 id="updTitle">更新</h2>
      <div className="line">
        <span>TokenDock {s.currentVersion}<span className="hint" id="updHint">{pageFailed ? PAGE_FAILED : hintOf(s, auto)}</span></span>
        {right && (
          <button
            ref={rightRef}
            className={`btn small${right.primary ? ' primary' : ''}`}
            data-k={right.primary ? 'primary' : 'right'}
            aria-describedby={right.primary ? 'updHint' : undefined}
            disabled={right.disabled}
            onClick={right.onClick}
          >{right.label}</button>
        )}
      </div>
      {bar && (
        <div className="meter" role="progressbar" aria-label="更新进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={bar.value} aria-valuetext={bar.text}>
          <i style={{ width: `${bar.value}%` }} />
        </div>
      )}
      {(pageBtn || skipBtn || restoreBtn) && (
        <div className="more">
          {retry && <button className="btn small" onClick={() => void api.startUpdate().then(setS, () => undefined)}>重试</button>}
          {pageBtn && <button className="btn small" aria-label="打开下载页面（用浏览器打开）" onClick={openPage}>打开下载页面</button>}
          {skipBtn && <button className="btn small" onClick={skip}>{skipLabel(s)}</button>}
          {restoreBtn && <button className="btn small" data-k="restore" onClick={unskip}>{restoreLabel(s)}</button>}
        </div>
      )}
      <div className="line sw">
        <span id="autoLbl">自动检查更新</span>
        <button
          className={`switch${auto ? ' on' : ''}`}
          role="switch"
          aria-checked={auto}
          aria-labelledby="autoLbl"
          aria-describedby="autoHint"
          onClick={() => onUpdate({ autoCheckUpdates: !auto })}
        ><i /></button>
      </div>
      <div className="hint" id="autoHint">{autoCheckHint(auto)}</div>
      <div className={`line sw${auto ? '' : ' disabled'}`}>
        <span id="ntfLbl">发现新版本时提醒</span>
        <button
          className={`switch${settings.notifyOnUpdate ? ' on' : ''}`}
          role="switch"
          aria-checked={settings.notifyOnUpdate}
          aria-labelledby="ntfLbl"
          aria-describedby="ntfHint"
          disabled={!auto}
          onClick={() => onUpdate({ notifyOnUpdate: !settings.notifyOnUpdate })}
        ><i /></button>
      </div>
      <div className="hint" id="ntfHint">{notifyHint(auto, platform)}</div>
    </section>
  );
}

/** 「更新」一节第一个能点的按钮（「立即更新」「重试」或「检查更新」；开关在最后，轮不到） */
function firstButton(row: HTMLElement): HTMLButtonElement | null {
  return row.querySelector<HTMLButtonElement>('button:not(:disabled)');
}
