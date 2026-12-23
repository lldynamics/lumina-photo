import { lazy, Suspense } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';

const PublicShareView = lazy(() =>
  import('./components/PublicShareView').then((m) => ({
    default: m.PublicShareView,
  })),
);

const MainAlbumApp = lazy(() =>
  import('./MainAlbumApp').then((m) => ({
    default: m.MainAlbumApp,
  })),
);

export function App() {
  const pathname = window.location.pathname;
  if (pathname === '/s' || pathname.startsWith('/s/')) {
    const match = pathname.match(/^\/s\/([^/]+)\/?$/);
    let token = '';
    try { if (match) token = decodeURIComponent(match[1]); } catch { /* incomplete URL */ }
    if (!token) {
      return <div role="alert" className="h-screen flex items-center justify-center p-6 text-sm">分享链接无效，请联系分享者重新发送完整链接。</div>;
    }
    return (
      <ErrorBoundary title="分享相册加载异常">
        <Suspense
          fallback={
            <div className="h-screen flex items-center justify-center bg-zinc-950 text-xs text-zinc-400">
              正在加载分享相册...
            </div>
          }
        >
          <PublicShareView token={token} />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return (
    <ErrorBoundary title="相册加载异常">
      <Suspense
        fallback={
          <div className="h-screen flex items-center justify-center bg-white dark:bg-[#0f1115] text-xs text-zinc-400">
            正在连接 Lumina 相册...
          </div>
        }
      >
        <MainAlbumApp />
      </Suspense>
    </ErrorBoundary>
  );
}

export default App;
