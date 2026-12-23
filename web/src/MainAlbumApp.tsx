import { useEffect, useRef } from 'react';
import { Minimize2 } from 'lucide-react';
import { ConfirmationProvider } from './components/shared/Confirmation';
import { AdminLoginGate } from './components/AdminAuthModal';
import { AppMainContent } from './components/app/AppMainContent';
import { AlbumFileDrop } from './components/app/AlbumFileDrop';
import { AppOverlays } from './components/app/AppOverlays';
import { MobileNav } from './components/MobileNav';
import { MobileSelectionBar } from './components/MobileSelectionBar';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { UploadFloatingBar } from './components/UploadFloatingBar';
import { CatalogProvider, useCatalog } from './context/CatalogContext';
import { NavigationProvider, useNavigation } from './context/NavigationContext';
import { OverlayProvider, useOverlay } from './context/OverlayContext';
import { SelectionProvider, useSelection } from './context/SelectionContext';
import { UploadQueueProvider } from './context/UploadQueueContext';
import { sharedSmallThumbCache } from './lib/thumbCache';
import { clearRecentFolders } from './lib/mobileOrganize';
import { clearAllUploadReceipts } from './lib/uploadReceipts';

const DiskWarning = () => {
  const { diskLevel } = useCatalog();
  if (diskLevel !== 'warning' && diskLevel !== 'blocked') return null;
  const blocked = diskLevel === 'blocked';
  return (
    <div role={blocked ? 'alert' : 'status'} className={`shrink-0 px-4 py-2 text-sm ${blocked
      ? 'bg-red-100 text-red-950 dark:bg-red-950 dark:text-red-100'
      : 'bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-100'}`}>
      {blocked
        ? '服务器磁盘空间不足，写入已暂停。请释放空间至至少 1.25 GiB，恢复后重试未完成的操作。'
        : '服务器磁盘可用空间不足 2 GiB。请及时释放空间，低于 1 GiB 将暂停写入。'}
    </div>
  );
};

const AppShell = () => {
  const { selectedIds, mobileSelectMode } = useSelection();
  const { scrollToTopToken, immersive, setImmersive, showOnboarding, activeFolderLockState } = useNavigation();
  const { anyOverlayOpen } = useOverlay();
  const mainRef = useRef<HTMLElement>(null);
  const hasSelection = selectedIds.size > 0;
  const wallOnly = immersive && !hasSelection && !mobileSelectMode && !showOnboarding && !activeFolderLockState;
  useEffect(() => {
    if (!wallOnly || anyOverlayOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) setImmersive(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wallOnly, anyOverlayOpen, setImmersive]);

  useEffect(() => {
    if (scrollToTopToken <= 0 || !mainRef.current) return;
    const explicit = mainRef.current.querySelector<HTMLElement>('[data-scroll-container]');
    if (explicit) {
      explicit.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    for (const el of mainRef.current.querySelectorAll<HTMLElement>('*')) {
      if (el.scrollTop > 0) {
        el.scrollTo({ top: 0, behavior: 'smooth' });
        break;
      }
    }
  }, [scrollToTopToken]);

  return (
    <div className="album-shell h-dvh safe-inline flex bg-white dark:bg-[#0f1115] text-zinc-900 dark:text-zinc-100 overflow-hidden">
      {!wallOnly && <Sidebar />}
      <main
        ref={mainRef}
        className={`flex-1 flex flex-col min-w-0 h-full ${hasSelection ? 'lg:pb-[env(safe-area-inset-bottom)]' : 'md:pb-[env(safe-area-inset-bottom)]'}`}
      >
        {wallOnly ? (
          <button type="button" onClick={() => setImmersive(false)} title="退出沉浸浏览 (Esc)" aria-label="退出沉浸浏览"
            className="group fixed z-30 top-[max(0.75rem,env(safe-area-inset-top))] right-[max(1.25rem,env(safe-area-inset-right))] min-h-11 min-w-11 px-3 flex items-center justify-center gap-2 rounded-full shadow-md text-white bg-zinc-900/70 hover:bg-zinc-900 focus-visible:ring-2 focus-visible:ring-blue-500">
            <Minimize2 className="size-4" /><span className="text-xs hidden group-hover:inline group-focus-visible:inline">退出沉浸</span>
          </button>
        ) : <TopBar />}
        <DiskWarning />
        <AppMainContent />
        {hasSelection ? <MobileSelectionBar /> : !wallOnly && <MobileNav />}
      </main>
      <AlbumFileDrop />
      <UploadFloatingBar />
      <AppOverlays />
    </div>
  );
};

const MainAlbumGate = () => {
  const catalog = useCatalog();
  const needsAuth = Boolean(catalog.authStatus?.authRequired && !catalog.authStatus.authenticated);

  useEffect(() => {
    if (needsAuth) {
      clearRecentFolders();
      void sharedSmallThumbCache.clearAll();
      clearAllUploadReceipts();
    }
  }, [needsAuth]);

  return (
    <>
      {!catalog.authChecked ? (
        <div className="h-dvh flex items-center justify-center bg-white dark:bg-[#0f1115] text-xs text-zinc-400">
          正在连接 自己用的一个相册...
        </div>
      ) : catalog.authStatus === null ? (
        <div className="h-dvh flex flex-col items-center justify-center gap-3 p-6 text-center bg-white dark:bg-[#0f1115] text-zinc-700 dark:text-zinc-200">
          <div className="text-sm font-semibold">暂时无法连接到相册服务</div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-sm">
            {catalog.authError || '请检查网络连接或确认相册服务已启动，恢复联网后将自动重连。'}
          </p>
          <button
            type="button"
            onClick={() => void catalog.retryAuth()}
            className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium shadow-sm transition-colors"
          >
            重新连接
          </button>
        </div>
      ) : needsAuth && catalog.authStatus ? (
        <AdminLoginGate
          authStatus={catalog.authStatus}
          onUnlocked={(st) => {
            sharedSmallThumbCache.clearAll();
            clearAllUploadReceipts();
            catalog.resetRealtimeState();
            catalog.setAuthStatus(st);
          }}
        />
      ) : (
        <ConfirmationProvider key={catalog.authScope}>
          <NavigationProvider>
            <SelectionProvider>
              <UploadQueueProvider>
                <OverlayProvider>
                  <AppShell />
                </OverlayProvider>
              </UploadQueueProvider>
            </SelectionProvider>
          </NavigationProvider>
        </ConfirmationProvider>
      )}
      {catalog.toastState && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed top-[calc(4rem+env(safe-area-inset-top))] lg:top-auto lg:bottom-6 inset-x-3 lg:inset-x-auto lg:left-1/2 lg:-translate-x-1/2 z-60 flex justify-center"
        >
          <div
            className={`${catalog.toastState.action ? 'pointer-events-auto' : 'pointer-events-none'} flex items-center gap-2.5 max-w-[min(30rem,calc(100vw-1.5rem))] px-4 py-2.5 rounded-2xl bg-zinc-900/95 text-white dark:bg-zinc-100/95 dark:text-zinc-900 backdrop-blur-md text-xs font-medium shadow-xl leading-snug`}
          >
            <span className="line-clamp-2 break-words">{catalog.toastState.message}</span>
            {catalog.toastState.action && (
              <button
                type="button"
                onClick={() => {
                  const run = catalog.toastState?.action?.onClick;
                  catalog.dismissToast();
                  run?.();
                }}
                className="shrink-0 min-h-8 px-2.5 py-1 -my-1 rounded-lg bg-white/15 dark:bg-black/10 hover:bg-white/25 dark:hover:bg-black/20 text-blue-300 dark:text-blue-600 font-semibold transition-colors"
              >
                {catalog.toastState.action.label}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
};

export function MainAlbumApp() {
  return (
    <CatalogProvider>
      <MainAlbumGate />
    </CatalogProvider>
  );
}

export default MainAlbumApp;
