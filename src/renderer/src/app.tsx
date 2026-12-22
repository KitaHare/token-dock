// 主界面入口（dock / card / settings / dashboard / notify）：按 ?view= 懒加载对应视图，
// 常驻的 dock / card 窗口不再加载仪表盘和设置页代码。
import { StrictMode, Suspense, lazy, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { CARD_WIDTH, DOCK_HEIGHT, DOCK_WIDTH } from '@shared/layout';
import { api, useAppState, useBodyClasses } from './state';
import './styles.css';

function cached<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): () => Promise<{ default: T }> {
  let pending: Promise<{ default: T }> | null = null;
  return () => (pending ??= load());
}

const loadDock = cached(() => import('./Dock').then((m) => ({ default: m.Dock })));
const loadCard = cached(() => import('./Card').then((m) => ({ default: m.Card })));
const loadSettings = cached(() => import('./SettingsView').then((m) => ({ default: m.SettingsView })));
const loadDashboard = cached(() => import('./dashboard/Dashboard').then((m) => ({ default: m.Dashboard })));
const loadNotify = cached(() => import('./NotifyCard').then((m) => ({ default: m.NotifyCard })));

const Dock = lazy(loadDock);
const Card = lazy(loadCard);
const SettingsView = lazy(loadSettings);
const Dashboard = lazy(loadDashboard);
const NotifyCard = lazy(loadNotify);

// 与 getInitial 并行预热当前窗口所需的单个代码块，避免首帧多等一拍
if (api.view === 'dock') void loadDock();
else if (api.view === 'card') void loadCard();
else if (api.view === 'settings') void loadSettings();
else if (api.view === 'dashboard') void loadDashboard();
else if (api.view === 'notify') void loadNotify();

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
  return (
    <Suspense fallback={null}>
      {view === 'dock' && <Dock snapshot={state.snapshot} settings={state.settings} hoverId={state.hover?.id ?? null} updateAvailable={state.updateAvailable} />}
      {view === 'card' && <Card snapshot={state.snapshot} settings={state.settings} hover={state.hover} />}
      {view === 'settings' && <SettingsView settings={state.settings} glass={state.glass} />}
      {view === 'dashboard' && <Dashboard initialPrefs={state.settings.dashboardPrefs} />}
      {view === 'notify' && <NotifyCard version={state.updateAvailable} appVersion={state.appVersion} />}
    </Suspense>
  );
}

if (api.platform) document.documentElement.dataset.platform = api.platform;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
