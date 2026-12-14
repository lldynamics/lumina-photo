import { useEffect } from 'react';
import { AdminLoginGate } from './components/AdminAuthModal';
import { AppMainContent } from './components/app/AppMainContent';
import { AppOverlays } from './components/app/AppOverlays';
import { MobileNav } from './components/MobileNav';
import { MobileSelectionBar } from './components/MobileSelectionBar';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { CatalogProvider, useCatalog } from './context/CatalogContext';
import { NavigationProvider } from './context/NavigationContext';
import { OverlayProvider } from './context/OverlayContext';
import { SelectionProvider, useSelection } from './context/SelectionContext';
import { sharedSmallThumbCache } from './lib/thumbCache';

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
  <div className="h-screen flex bg-white dark:bg-[#0f1115] text-zinc-900 dark:text-zinc-100 overflow-hidden">
    <Sidebar />
    <main className="flex-1 flex flex-col min-w-0 h-full">
      <TopBar />
      <DiskWarning />
      <AppMainContent />
    </main>
    <MobileBottomBar />
    <AppOverlays />
  </div>
);

const MainAlbumGate = () => {
  const catalog = useCatalog();
  const needsAuth = Boolean(catalog.authStatus?.authRequired && !catalog.authStatus.authenticated);

  useEffect(() => {
    if (needsAuth) sharedSmallThumbCache.clearAll();
  }, [needsAuth]);

  return (
    <>
      {!catalog.authChecked ? (
        <div className="h-screen flex items-center justify-center bg-white dark:bg-[#0f1115] text-xs text-zinc-400">
          正在连接 自己用的一个相册...
        </div>
      ) : needsAuth && catalog.authStatus ? (
        <AdminLoginGate
          authStatus={catalog.authStatus}
          onUnlocked={(st) => {
            sharedSmallThumbCache.clearAll();
            catalog.resetRealtimeState();
            catalog.setAuthStatus(st);
          }}
        />
      ) : (
        <NavigationProvider>
          <SelectionProvider>
            <OverlayProvider>
              <AppShell />
            </OverlayProvider>
          </SelectionProvider>
        </NavigationProvider>
      )}
      {catalog.toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-16 md:bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-medium shadow-xl"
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
