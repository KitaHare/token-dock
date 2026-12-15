// 界面入口：细线 / 吸附预览框（edge）不加载 React、全量样式和主界面代码；其余视图动态进入 app.tsx。
import type { EdgeWindowMode, Settings } from '@shared/contracts';

const api = window.tokendock;

function mountEdge(): void {
  const style = document.createElement('style');
  const fallback = ':not(.edge-left,.edge-right,.edge-top,.edge-bottom)';
  style.textContent = [
    'html,body{margin:0;padding:0;background:transparent;overflow:hidden;user-select:none}',
    '.edge-line{position:fixed;box-sizing:border-box;background:rgba(16,20,28,0.85);border:1px solid rgba(255,255,255,0.7);box-shadow:inset 0 0 0 1px rgba(0,0,0,0.25);animation:edgeFade 140ms ease-out}',
    '@keyframes edgeFade{from{opacity:0}to{opacity:1}}',
    '@keyframes snapPreviewIn{from{opacity:0;transform:scale(0.96)}to{opacity:1;transform:scale(1)}}',
    `.edge-right .edge-line,.orient-right${fallback} .edge-line{top:0;bottom:0;right:0;width:6px;border-radius:3px 0 0 3px;border-right:0}`,
    '.edge-left .edge-line{top:0;bottom:0;left:0;width:6px;border-radius:0 3px 3px 0;border-left:0}',
    `.edge-top .edge-line,.orient-top${fallback} .edge-line{left:0;right:0;top:0;height:6px;border-radius:0 0 3px 3px;border-top:0}`,
    '.edge-bottom .edge-line{left:0;right:0;bottom:0;height:6px;border-radius:3px 3px 0 0;border-bottom:0}',
    '.snap-preview{display:none;position:fixed;inset:0;box-sizing:border-box;border-radius:8px;background:rgba(79,127,224,0.22);border:1.5px solid rgba(143,179,255,0.85);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.22)}',
    'body.edge-preview .edge-line{display:none}',
    'body.edge-preview .snap-preview{display:block;animation:snapPreviewIn 140ms cubic-bezier(0.2,0.8,0.2,1)}',
    '@media (prefers-reduced-motion:reduce){.edge-line,body.edge-preview .snap-preview{animation:none}}',
  ].join('');
  document.head.append(style);
  const line = document.createElement('div');
  line.className = 'edge-line';
  line.setAttribute('aria-hidden', 'true');
  const preview = document.createElement('div');
  preview.className = 'snap-preview';
  preview.setAttribute('aria-hidden', 'true');
  document.body.append(line, preview);

  let mode: EdgeWindowMode = new URLSearchParams(location.search).get('mode') === 'preview' ? 'preview' : 'line';
  let edgeClass = 'orient-right edge-right';
  const syncBody = () => {
    document.body.className = `view-edge ${edgeClass}${mode === 'preview' ? ' edge-preview' : ''}`;
  };
  const applyEdge = (settings: Pick<Settings, 'orientation' | 'dockEdge'>) => {
    edgeClass = `orient-${settings.orientation} edge-${settings.dockEdge ?? settings.orientation}`;
    syncBody();
  };
  syncBody();
  void api.getInitial().then((init) => applyEdge(init.settings));
  api.onSettingsChanged(applyEdge);
  api.onEdgeMode((next) => {
    mode = next;
    syncBody();
  });
}

if (api.view === 'edge') {
  mountEdge();
} else {
  void import('./app');
}
