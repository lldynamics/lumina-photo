import { debugFallback } from './lib/debug';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => debugFallback('main.registerWorker'));
  });
}

// Recover cleanly once if a lazy-loaded chunk became stale after an in-place server upgrade
window.addEventListener('vite:preloadError', (event) => {
  const key = 'lumina_chunk_reload_at';
  const last = Number(sessionStorage.getItem(key) || '0');
  if (!Number.isFinite(last) || Date.now() - last > 15_000) {
    event.preventDefault();
    sessionStorage.setItem(key, String(Date.now()));
    window.location.reload();
  }
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary title="Lumina 相册 界面遇到意外错误">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
