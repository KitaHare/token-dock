// 界面入口：同一个页面，按 ?view= 画小条 / 悬停卡 / 细线 / 设置 / 仪表盘（第二期）。
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CARD_WIDTH, DOCK_HEIGHT, DOCK_WIDTH } from '@shared/layout';
import { Card } from './Card';
import { Dashboard } from './dashboard/Dashboard';
import { Dock } from './Dock';
import { SettingsView } from './SettingsView';
import { api, useAppState, useBodyClasses } from './state';
import './styles.css';

// 尺寸常量和主进程共用（src/shared/layout.ts）
const root = document.documentElement.style;
root.setProperty('--dock-w', `${DOCK_WIDTH}px`);
root.setProperty('--dock-h', `${DOCK_HEIGHT}px`);
root.setProperty('--card-w', `${CARD_WIDTH}px`);

function App() {
  const view = api.view;
  const state = useAppState();
  useBodyClasses(view, state.settings, state.glass);
  if (!state.ready) return null;
  if (view === 'dock') return <Dock snapshot={state.snapshot} settings={state.settings} hoverId={state.hover?.id ?? null} />;
  if (view === 'card') return <Card snapshot={state.snapshot} settings={state.settings} hover={state.hover} />;
  if (view === 'settings') return <SettingsView settings={state.settings} glass={state.glass} />;
  if (view === 'dashboard') return <Dashboard />;
  return <div className="edge-line" aria-hidden="true" />;
}

if (api.platform) document.documentElement.dataset.platform = api.platform;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
