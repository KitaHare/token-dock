// 新版本提醒卡片（第 24 轮 R-045、R-046）：单独的不抢焦点的磨砂窗口，贴在悬浮栏齿轮那一端，宽同悬停卡。
// 文案和样子照定稿 design/24-update-notify/draft-2。三个按钮都交给主进程处理，点完卡片窗口就销毁：
// 「立即更新」关卡片、开始一键更新、打开设置看进度；「跳过此版本」三处标记都消失；「稍后」和 × 只关卡片、标记保留。
import { X } from 'lucide-react';
import { api, useReportSize } from './state';

export function NotifyCard({ version, appVersion }: { version: string | null; appVersion: string }) {
  const ref = useReportSize<HTMLDivElement>('notify', [version, appVersion]);
  if (!version) return null;
  return (
    <div className="notify glass" role="region" aria-labelledby="ntfTitle">
      <div className="notify-inner" ref={ref}>
        <div className="head">
          <span className="title" id="ntfTitle">发现新版本 {version}</span>
          <button className="icon-btn" aria-label="关闭，稍后提醒" title="稍后提醒" onClick={() => api.dismissUpdateNotify()}>
            <X className="icon" aria-hidden="true" />
          </button>
        </div>
        <p className="desc">TokenDock 当前 {appVersion}。点击「立即更新」在设置中查看进度，完成后自动重启。</p>
        <div className="acts">
          <button className="btn primary" onClick={() => api.acceptUpdateNotify()}>立即更新</button>
          <button className="btn" onClick={() => void api.skipUpdateVersion(version).catch(() => undefined)}>跳过此版本</button>
          <button className="btn" onClick={() => api.dismissUpdateNotify()}>稍后</button>
        </div>
      </div>
    </div>
  );
}
