import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOptionalSnapshot, useSignalStore, useSnapshot } from '../hooks/useSignalStore';
import { useLibraryRealtime } from '../hooks/useLibraryRealtime';
import { api } from '../lib/api';
import { hasUnlockedFolders } from '../lib/folderTree';
import { getUserPermissions } from '../lib/permissions';
import {
  loadMapPreferences, loadUserPreferences, normalizeUserPreferences,
  resolveTheme, resolveThemeColor, resolveThemeIsDark, saveMapPreferences, saveUserPreferences,
  type UserPreferences,
} from '../lib/preferences';
import { createAppContext } from './createAppContext';
import { enqueueToast, pauseToast, type ToastAction, type ToastState } from '../lib/toastQueue';

function useCatalogController() {
  const [sharedPreferences, setSharedPreferences] = useState<UserPreferences>(() => loadUserPreferences());
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(
    () => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false,
  );

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  const resolvedTheme = resolveTheme(sharedPreferences.themeMode, systemPrefersDark);
  const darkMode = resolveThemeIsDark(sharedPreferences.themeMode, systemPrefersDark);
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', darkMode);
    root.dataset.theme = resolvedTheme;
    root.dataset.tileStyle = sharedPreferences.tileStyle;
    const themeColor = resolveThemeColor(resolvedTheme);
    document.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.setAttribute('content', themeColor));
  }, [darkMode, resolvedTheme, sharedPreferences.tileStyle]);

  const [reloadToken, setReloadToken] = useState(0);
  const triggerReload = useCallback(() => setReloadToken((t) => t + 1), []);
  const realtime = useLibraryRealtime(triggerReload);
  const { authStatus, setFolderTrees, setAlbums, setTags, tagSpacesSupported, refreshCatalog, privacyRefreshNonce, isCurrent } = realtime;

  const privateSession = useMemo(
    () => realtime.folderScope !== realtime.authScope || hasUnlockedFolders(realtime.folderTrees),
    [realtime.folderScope, realtime.authScope, realtime.folderTrees],
  );

  const mapUser = authStatus?.authenticated ? authStatus.currentUser : null;
  const mapOwner = mapUser ? JSON.stringify([mapUser.id, mapUser.username]) : null;
  const savedMapPreferences = useMemo(() => loadMapPreferences(mapOwner), [mapOwner]);
  const [mapOverride, setMapOverride] = useState<{
    owner: string; prefs: ReturnType<typeof loadMapPreferences>;
  } | null>(null);

  const preferences = useMemo<UserPreferences>(
    () => ({
      ...sharedPreferences,
      ...(mapOverride && mapOverride.owner === mapOwner ? mapOverride.prefs : savedMapPreferences),
    }),
    [sharedPreferences, mapOverride, mapOwner, savedMapPreferences],
  );

  const toastStore = useSignalStore<ToastState[]>([]);
  const setToasts = toastStore.set;
  const toastSeqRef = useRef(0);
  const privacyWriteStore = useSignalStore<number | null>(null);
  // Each privacy mutation replaces the entire unlock state. Claim the current
  // generation synchronously, including across different dialogs in this tab.
  const privacyWrite = useCallback(async <T,>(request: () => Promise<T>, apply: (value: T) => void) => {
    if (!isCurrent() || privacyWriteStore.getSnapshot() === privacyRefreshNonce) return;
    privacyWriteStore.set(privacyRefreshNonce);
    try {
      const value = await request();
      if (isCurrent()) apply(value);
    } catch (error) {
      if (isCurrent()) throw error;
    } finally {
      if (privacyWriteStore.getSnapshot() === privacyRefreshNonce) privacyWriteStore.set(null);
    }
  }, [isCurrent, privacyRefreshNonce, privacyWriteStore]);
  const nextNotice = useRef<{ scope: string; generation: number; message: string } | null>(null);
  const { authScope, bumpPrivacyRefresh } = realtime;
  const completePrivacyRefresh = useCallback((message: string, notifyOtherTabs = true) => {
    if (!isCurrent()) return;
    nextNotice.current = { scope: authScope, generation: privacyRefreshNonce + 1, message };
    bumpPrivacyRefresh(notifyOtherTabs);
  }, [isCurrent, authScope, privacyRefreshNonce, bumpPrivacyRefresh]);
  React.useLayoutEffect(() => {
    // Clear previous items and actions. Only a generic confirmation for the
    // immediately following generation of this same account may survive.
    const notice = nextNotice.current;
    nextNotice.current = null;
    setToasts(notice && notice.scope === authScope && notice.generation === privacyRefreshNonce && isCurrent()
      ? [{ id: ++toastSeqRef.current, message: notice.message, expiresAt: performance.now() + 3500 }]
      : []);
  }, [authScope, privacyRefreshNonce, isCurrent, setToasts]);
  // Expiration continues while the stack is hidden behind an overlay.
  useEffect(() => {
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      const deadline = Math.min(...toastStore.getSnapshot().map(item => item.pausedAt === undefined ? item.expiresAt : Infinity));
      if (!Number.isFinite(deadline)) return;
      timer = window.setTimeout(() => {
        const now = performance.now();
        setToasts(queue => queue.filter(item => item.pausedAt !== undefined || item.expiresAt > now));
      }, Math.max(0, deadline - performance.now()));
    };
    const stop = toastStore.subscribe(schedule);
    schedule();
    return () => { stop(); window.clearTimeout(timer); };
  }, [toastStore, setToasts]);

  const perms = getUserPermissions(authStatus);
  const latestRef = useRef({ mapOwner, savedMapPreferences, darkMode, themeMode: sharedPreferences.themeMode });
  latestRef.current = { mapOwner, savedMapPreferences, darkMode, themeMode: sharedPreferences.themeMode };

  const actions = useMemo(() => {
    const showToast = (msg: string, options?: { action?: ToastAction; durationMs?: number }) => {
      if (!isCurrent()) return;
      const duration = options?.durationMs ?? (options?.action ? 5500 : 3500);
      const next = { id: ++toastSeqRef.current, message: msg, action: options?.action, expiresAt: performance.now() + duration };
      setToasts(queue => enqueueToast(queue, next));
    };

    const updatePreferences = (patch: Partial<UserPreferences>) => {
      const { mapBasemap, mapCustomTileUrl, ...sharedPatch } = patch;
      const { mapOwner: owner, savedMapPreferences: saved } = latestRef.current;
      if (owner && (mapBasemap !== undefined || mapCustomTileUrl !== undefined)) {
        setMapOverride((current) => {
          const base = current?.owner === owner ? current.prefs : saved;
          const next = normalizeUserPreferences({
            mapBasemap: mapBasemap ?? base.mapBasemap,
            mapCustomTileUrl: mapCustomTileUrl ?? base.mapCustomTileUrl,
          });
          const prefs = { mapBasemap: next.mapBasemap, mapCustomTileUrl: next.mapCustomTileUrl };
          saveMapPreferences(owner, prefs);
          return { owner, prefs };
        });
      }
      if (Object.keys(sharedPatch).length) {
        setSharedPreferences((prev) => {
          const next = normalizeUserPreferences({ ...prev, ...sharedPatch });
          saveUserPreferences(next);
          return next;
        });
      }
    };

    let lastLightMode: 'light' | 'paper' = 'light';
    let lastDarkMode: 'dark' | 'oled' = 'dark';
    const rememberVariant = (mode: UserPreferences['themeMode']) => {
      if (mode === 'light' || mode === 'paper') lastLightMode = mode;
      else if (mode === 'dark' || mode === 'oled') lastDarkMode = mode;
    };
    const initialMode = latestRef.current.themeMode;
    rememberVariant(initialMode);

    return {
      triggerReload,
      // Opening a tool clears passive notices only. Actions require an explicit id.
      dismissToast: (id?: number) => setToasts(queue => queue.filter(item => id === undefined ? item.action : item.id !== id)),
      setToastPaused: (id: number, pause: boolean) => {
        const now = performance.now();
        setToasts(queue => pauseToast(queue, id, pause, now));
      },
      showToast,
      updatePreferences: (patch: Partial<UserPreferences>) => {
        if (patch.themeMode) rememberVariant(patch.themeMode);
        updatePreferences(patch);
      },
      toggleDarkMode: () => {
        const currentMode = latestRef.current.themeMode;
        rememberVariant(currentMode);
        updatePreferences({ themeMode: latestRef.current.darkMode ? lastLightMode : lastDarkMode });
      },
      createFolderAlbum: async (libraryId: number, parentPath: string, name: string) => {
        try {
          const res = await api.createFolderAlbum(libraryId, parentPath, name);
          if (!isCurrent()) return null;
          setFolderTrees(res.libraries);
          showToast(`已创建相册文件夹「${res.folderPath}」`);
          return res.folderPath;
        } catch (err) { showToast((err as Error).message); return null; }
      },
      createAlbum: async (name: string, parentId?: number | null) => {
        try { const res = await api.createAlbum(name, parentId); setAlbums(res.albums); showToast(`已创建精选集「${name}」`); }
        catch (err) { showToast((err as Error).message); }
      },
      renameAlbum: async (albumId: number, name: string) => {
        try { const res = await api.updateAlbum(albumId, { name }); setAlbums(res.albums); showToast(`已重命名为「${name}」`); }
        catch (err) { showToast((err as Error).message); }
      },
      createTag: async (path: string, space: 'shared' | 'personal' = 'shared') => {
        if (!isCurrent()) return false;
        if (space === 'personal' && !tagSpacesSupported) {
          showToast('当前服务不支持个人标签，请刷新后重试');
          return false;
        }
        try {
          const { tags } = await api.createTag(path, undefined, tagSpacesSupported ? space : undefined);
          if (!isCurrent()) return false;
          setTags(tags);
          refreshCatalog('tags', { updated: ['tags'], timeline: false });
          return true;
        } catch (err) { showToast((err as Error).message); return false; }
      },
      setFolderCover: async (libraryId: number, folderPath: string, mediaId: number) => {
        try {
          setFolderTrees((await api.setFolderAlbumCover(libraryId, folderPath, mediaId)).libraries);
          showToast('已将该照片设为相册文件夹封面');
        } catch (err) { showToast((err as Error).message); }
      },
      scanAll: async () => {
        try {
          await api.scanAll();
          showToast('已开始增量扫描所有目录');
        } catch (err) {
          showToast((err as Error).message || '启动增量扫描失败');
        }
      },
    };
  }, [triggerReload, setFolderTrees, setAlbums, setTags, tagSpacesSupported, refreshCatalog, setToasts, isCurrent]);

  return useMemo(() => ({
    ...realtime, ...actions, privateSession, privacyWrite, privacyWriteStore, completePrivacyRefresh,
    reloadToken, privacyRefreshNonce, preferences, darkMode, toastStore,
    userRole: perms.userRole, canEdit: perms.canEdit, isAdmin: perms.isGlobalAdmin, canShareAlbum: perms.canShareAlbum,
  }), [realtime, actions, privateSession, privacyWrite, privacyWriteStore, completePrivacyRefresh, reloadToken, privacyRefreshNonce, preferences, darkMode, toastStore, perms.userRole, perms.canEdit, perms.isGlobalAdmin, perms.canShareAlbum]);
}

const [CatalogCtx, useCatalog] = createAppContext<ReturnType<typeof useCatalogController>>('useCatalog');
export { useCatalog };

export function useFolderPrivacyWrite() {
  const { privacyWrite, privacyWriteStore, privacyRefreshNonce } = useCatalog();
  return { run: privacyWrite, busy: useSnapshot(privacyWriteStore) === privacyRefreshNonce };
}

export function useScanProgress() {
  return useSnapshot(useCatalog().scanStore);
}

export function useAiStatus(enabled = true) {
  return useOptionalSnapshot(useCatalog().aiStore, enabled);
}

export function useToasts() {
  return useSnapshot(useCatalog().toastStore);
}

export const CatalogProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CatalogCtx.Provider value={useCatalogController()}>{children}</CatalogCtx.Provider>
);
