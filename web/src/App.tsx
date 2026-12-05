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
  const shareMatch = window.location.pathname.match(/^\/s\/([^/]+)/);
  if (shareMatch) {
    return (
      <ErrorBoundary title="分享相册加载异常">
        <Suspense
          fallback={
            <div className="h-screen flex items-center justify-center bg-zinc-950 text-xs text-zinc-400">
              正在加载分享相册...
            </div>
          }
        >
          <PublicShareView token={decodeURIComponent(shareMatch[1])} />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return (
    <ErrorBoundary title="相册加载异常">
      <Suspense
        fallback={
          <div className="h-screen flex items-center justify-center bg-white dark:bg-[#0f1115] text-xs text-zinc-400">
            正在连接 自己用的一个相册...
          </div>
        }
      >
        <MainAlbumApp />
      </Suspense>
    </ErrorBoundary>
  );
}

export default App;
