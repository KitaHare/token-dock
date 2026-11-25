import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

function App() {
  return <div style={{ color: '#f3f5f8', font: '13px "Segoe UI", sans-serif', padding: 12 }}>TokenDock</div>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
