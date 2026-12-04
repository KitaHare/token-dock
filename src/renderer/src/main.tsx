// 界面入口：细线（edge）只画一根 6px 边线，不加载 React、全量样式和主界面代码；其余视图动态进入 app.tsx。
const api = window.tokendock;

function mountEdge(): void {
  const style = document.createElement('style');
  style.textContent = [
    'html,body{margin:0;padding:0;background:transparent;overflow:hidden;user-select:none}',
    '.edge-line{position:fixed;background:rgba(16,20,28,0.85);border:1px solid rgba(255,255,255,0.7);box-shadow:inset 0 0 0 1px rgba(0,0,0,0.25)}',
    '.orient-right .edge-line{top:0;bottom:0;right:0;width:6px;border-radius:3px 0 0 3px;border-right:0}',
    '.orient-top .edge-line{left:0;right:0;top:0;height:6px;border-radius:0 0 3px 3px;border-top:0}',
  ].join('');
  document.head.append(style);
  const line = document.createElement('div');
  line.className = 'edge-line';
  line.setAttribute('aria-hidden', 'true');
  document.body.append(line);
  const applyOrient = (orientation: string) => {
    document.body.className = `view-edge orient-${orientation}`;
  };
  void api.getInitial().then((init) => applyOrient(init.settings.orientation));
  api.onSettingsChanged((settings) => applyOrient(settings.orientation));
}

if (api.view === 'edge') {
  mountEdge();
} else {
  void import('./app');
}
