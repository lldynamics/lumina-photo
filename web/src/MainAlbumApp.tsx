import { useEffect } from 'react';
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
import { NavigationProvider } from './context/NavigationContext';
import { OverlayProvider } from './context/OverlayContext';
import { SelectionProvider, useSelection } from './context/SelectionContext';
import { UploadQueueProvider } from './context/UploadQueueContext';
import { sharedSmallThumbCache } from './lib/thumbCache';
import { clearAllUploadReceipts } from './lib/uploadEngine';

const MobileBottomBar = () => {
  const { selectedIds } = useSelection();
  return selectedIds.size > 0 ? <MobileSelectionBar /> : <MobileNav />;
};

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

const AppShell = () => (
  <div className="album-shell h-dvh safe-inline flex bg-white dark:bg-[#0f1115] text-zinc-900 dark:text-zinc-100 overflow-hidden">
    <Sidebar />
    <main className="flex-1 flex flex-col min-w-0 h-full pb-[env(safe-area-inset-bottom)]">
      <TopBar />
      <DiskWarning />
      <AppMainContent />
      <MobileBottomBar />
    </main>
    <AlbumFileDrop />
    <UploadFloatingBar />
    <AppOverlays />
  </div>
);

const MainAlbumGate = () => {
  const catalog = useCatalog();
  const needsAuth = Boolean(catalog.authStatus?.authRequired && !catalog.authStatus.authenticated);

  useEffect(() => {
    if (needsAuth) {
      sharedSmallThumbCache.clearAll();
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
        <NavigationProvider>
          <SelectionProvider>
            <UploadQueueProvider>
              <OverlayProvider>
                <AppShell />
              </OverlayProvider>
            </UploadQueueProvider>
          </SelectionProvider>
        </NavigationProvider>
      )}
      {catalog.toast && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-[calc(6.75rem+env(safe-area-inset-bottom))] lg:bottom-6 left-1/2 -translate-x-1/2 z-50 max-w-[calc(100vw-2rem)] truncate px-4 py-2 rounded-full bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-medium shadow-xl"
        >
          {catalog.toast}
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
