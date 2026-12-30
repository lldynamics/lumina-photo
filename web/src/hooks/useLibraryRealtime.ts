import { debugFallback } from '../lib/debug';
import { clearSessionProof, galleryReadUrl, sessionProof, watchSessionProof } from '../lib/gallerySession';
import { clearRecentFolders, clearSharedTargetCache } from '../lib/mobileOrganize';
import { ResourceRefresh } from '../lib/resourceRefresh';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import { clearAllUploadReceipts } from '../lib/uploadReceipts';
import { SCOPE_KEY } from '../lib/uploadRecovery';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSignalStore } from './useSignalStore';
import { api, ApiHttpError } from '../lib/api';
import { catalogResources, type CatalogChange, type CatalogRefreshOptions, type CatalogResource } from '../lib/catalogRefresh';
import type {
  AiStatusResponse,
  AlbumNode,
  AuthStatusResponse,
  DiskLevel,
  Library,
  LibraryFolderTree,
  LibraryStats,
  MemoryYearGroup,
  ScanProgressEvent,
  SmartAlbum,
  TagItem,
} from '../lib/types';

export const IDLE_SCAN: ScanProgressEvent = {
  status: 'idle',
  libraryId: null,
  libraryName: null,
  scannedFiles: 0,
  newFiles: 0,
  updatedFiles: 0,
  removedFiles: 0,
  thumbnailsDone: 0,
  thumbnailsTotal: 0,
  currentFile: null,
};

function hasAnyUnlockedLockedFolder(trees: LibraryFolderTree[]): boolean {
  const visit = (nodes: LibraryFolderTree['children']): boolean => {
    for (const node of nodes) {
      if ((node.isLocked || node.effectiveLocked) && node.isUnlocked) return true;
      if (node.children.length > 0 && visit(node.children)) return true;
    }
    return false;
  };
  for (const lib of trees) {
    if (lib.isLocked && lib.isUnlocked) return true;
    if (lib.children.length > 0 && visit(lib.children)) return true;
  }
  return false;
}

function authScope(status: AuthStatusResponse | null): string {
  const user = status?.currentUser;
  if (!user && status?.authenticated) return 'legacy-admin';
  return JSON.stringify([user?.id, user?.role, user?.allowedLibraryIds?.slice().sort((a, b) => a - b)]);
}

export function useLibraryRealtime(onDataReload: () => void) {
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [libraries, setLibraries] = useState<Library[]>([]);
  const [librariesLoaded, setLibrariesLoaded] = useState(false);
  const [folderTrees, setFolderTrees] = useState<LibraryFolderTree[]>([]);
  const [folderScope, setFolderScope] = useState<string | null>(null);
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [albums, setAlbums] = useState<AlbumNode[]>([]);
  const [smartAlbums, setSmartAlbums] = useState<SmartAlbum[]>([]);
  const [tags, setTags] = useState<TagItem[]>([]);
  const [memories, setMemories] = useState<MemoryYearGroup[]>([]);
  const [memoriesFallback, setMemoriesFallback] = useState(false);
  const scanStore = useSignalStore<ScanProgressEvent>(IDLE_SCAN);
  const setScan = scanStore.set;
  const [diskLevel, setDiskLevel] = useState<DiskLevel>('unknown');
  const diskEvent = useRef(0);
  const aiStore = useSignalStore<AiStatusResponse | null>(null);
  const setAiStatus = aiStore.set;
  const systemReconnectRef = useRef<((force?: boolean) => boolean) | null>(null);
  const aiReconnectRef = useRef<((force?: boolean) => boolean) | null>(null);

  const [requests] = useState(() => new ResourceRefresh<CatalogResource>());
  const scanEvent = useRef(0);
  const aiEvent = useRef(0);
  const checked = authChecked && authStatus !== null && (!authStatus.authRequired || authStatus.authenticated);
  const scope = authScope(authStatus);
  const previousScope = useRef<string | null>(null);
  const changingAccess = useRef(false);
  const checkedInitialUploadScope = useRef(false);
  useEffect(() => () => requests.cancelAll(), [requests]);

  const onDataReloadRef = useRef(onDataReload);
  onDataReloadRef.current = onDataReload;

  const checkAuthStatus = useCallback(async () => {
    const proof = sessionProof();
    try {
      const st = await api.getAuthStatus();
      if (st.authRequired && !st.authenticated && proof === sessionProof()) {
        clearSessionProof();
      }
      setAuthStatus(st);
      setAuthError(null);
      setAuthChecked(true);
      return st;
    } catch (err) {
      setAuthError((err as Error).message || '无法连接到相册服务');
      setAuthChecked(true);
      return null;
    }
  }, []);

  // Initial auth handshake
  useEffect(() => {
    void checkAuthStatus();
  }, [checkAuthStatus]);

  // Retry auth handshake automatically when PWA wakes up or regains network while offline.
  useEffect(() => {
    if (authStatus !== null) return;
    const retry = () => {
      if (document.visibilityState === 'hidden') return;
      void checkAuthStatus();
    };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [authStatus, checkAuthStatus]);

  const resetRealtimeState = useCallback(() => {
    requests.cancelAll();
    setLibraries([]);
    setLibrariesLoaded(false);
    setFolderTrees([]);
    setFolderScope(null);
    sharedSmallThumbCache.setPersistenceAllowed(false);
    setStats(null);
    setAlbums([]);
    setSmartAlbums([]);
    setTags([]);
    setMemories([]);
    setMemoriesFallback(false);
    setScan(IDLE_SCAN);
    setDiskLevel('unknown');
    setAiStatus(null);
  }, [requests, setScan, setAiStatus]);

  const loseAccess = useCallback((status?: AuthStatusResponse, expectedProof?: string | null) => {
    if (expectedProof === undefined || expectedProof === sessionProof()) {
      clearSessionProof();
    }
    clearRecentFolders();
    void clearSharedTargetCache();
    void sharedSmallThumbCache.clearAll();
    clearAllUploadReceipts();
    resetRealtimeState();
    setAuthStatus(prev => status ?? (prev ? { ...prev, authenticated: false, authRequired: true, currentUser: null } : {
      authRequired: true, authenticated: false, hasPasscode: true, isLoopback: false,
      requireOnLoopback: false, envManaged: false,
    }));
  }, [resetRealtimeState]);

  const makeRefreshErrorHandler = useCallback(
    (proofAtStart: string | null) => (error: unknown) => {
      if (error instanceof ApiHttpError && error.status === 401 && proofAtStart === sessionProof()) {
        loseAccess(undefined, proofAtStart);
      }
    },
    [loseAccess],
  );

  const transitionToAuthenticatedScope = useCallback((status: AuthStatusResponse) => {
    resetRealtimeState();
    clearRecentFolders();
    clearAllUploadReceipts();
    void clearSharedTargetCache();
    sharedSmallThumbCache.setScope(authScope(status));
    setAuthStatus(status);
  }, [resetRealtimeState]);

  const handleSseAccessChanged = useCallback(
    (isClosed: () => boolean, reconnect: () => void) => {
      if (isClosed() || changingAccess.current) return;
      const proof = sessionProof();
      void api
        .getAuthStatus()
        .then((status) => {
          if (isClosed() || changingAccess.current || proof !== sessionProof()) return;
          if (!status.authenticated) {
            loseAccess(status, proof);
            return;
          }
          if (authScope(status) === scope) {
            setAuthStatus(status);
            reconnect();
            return;
          }
          transitionToAuthenticatedScope(status);
        })
        .catch(() => {
          if (!isClosed() && !changingAccess.current) reconnect();
        });
    },
    [loseAccess, scope, transitionToAuthenticatedScope],
  );

  const verifyAuthAndMaybeRetry = useCallback(
    (isClosed: () => boolean, scheduleRetry: () => void) => {
      if (isClosed()) return;
      const proof = sessionProof();
      void api
        .getAuthStatus()
        .then((status) => {
          if (isClosed() || changingAccess.current || proof !== sessionProof()) return;
          if (!status.authenticated) {
            loseAccess(status, proof);
            return;
          }
          if (authScope(status) !== scope) {
            transitionToAuthenticatedScope(status);
            return;
          }
          scheduleRetry();
        })
        .catch(() => {
          if (!isClosed()) scheduleRetry();
        });
    },
    [loseAccess, scope, transitionToAuthenticatedScope],
  );

  useEffect(() => {
    if (!checked) return;
    let disposed = false;
    const reconnect = () => {
      systemReconnectRef.current?.(true);
      aiReconnectRef.current?.(true);
    };
    const stop = watchSessionProof(reconnect, () => {
      verifyAuthAndMaybeRetry(() => disposed, reconnect);
    });
    return () => { disposed = true; stop(); };
  }, [checked, loseAccess, verifyAuthAndMaybeRetry]);

  const refreshResource = useCallback((resource: CatalogResource) => {
    const onRefreshError = makeRefreshErrorHandler(sessionProof());
    switch (resource) {
      case 'stats': {
        const scanAtStart = scanEvent.current;
        const diskAtStart = diskEvent.current;
        return requests.load(resource, api.getSystemInfo, value => {
          setStats(value.stats);
          if (diskEvent.current === diskAtStart) setDiskLevel(value.diskLevel);
          if (scanEvent.current === scanAtStart) setScan(value.scan);
        }, onRefreshError);
      }
      case 'libraries':
        return requests.load(resource, api.getLibraries, value => {
          setLibraries(value.libraries);
          setLibrariesLoaded(true);
        }, onRefreshError);
      case 'folders':
        return requests.load(resource, api.getFolderAlbumTree, value => {
          setFolderTrees(value.libraries);
          setFolderScope(scope);
        }, onRefreshError);
      case 'albums':
        return requests.load(resource, api.getAlbums, value => setAlbums(value.albums), onRefreshError);
      case 'smartAlbums':
        return requests.load(resource, api.getSmartAlbums, value => setSmartAlbums(value.smartAlbums), onRefreshError);
      case 'tags':
        return requests.load(resource, api.getTags, value => setTags(value.tags), onRefreshError);
      case 'memories':
        return requests.load(resource, api.getMemories, value => {
          setMemories(value.memories);
          setMemoriesFallback(Boolean(value.isNearbyFallback));
        }, onRefreshError);
      case 'ai': {
        const aiAtStart = aiEvent.current;
        return requests.load(resource, api.getAiStatus, value => {
          if (aiEvent.current === aiAtStart) setAiStatus(value);
        }, onRefreshError);
      }
      case 'timeline':
        onDataReloadRef.current();
        return undefined;
    }
  }, [requests, makeRefreshErrorHandler, scope, setScan, setAiStatus]);

  const refreshCatalog = useCallback((change: CatalogChange, options?: CatalogRefreshOptions) => {
    if (options?.invalidatePending) requests.cancelAll();
    for (const resource of options?.updated ?? []) requests.cancel(resource);
    requests.enqueue(catalogResources(change, options), refreshResource);
  }, [requests, refreshResource]);

  useEffect(() => {
    if (!checked) {
      if (!changingAccess.current) sharedSmallThumbCache.setScope(null);
      return;
    }
    if (!checkedInitialUploadScope.current || previousScope.current !== scope) {
      let resumed = false;
      try {
        resumed = !checkedInitialUploadScope.current && localStorage.getItem(SCOPE_KEY) === scope;
        localStorage.setItem(SCOPE_KEY, scope);
      } catch { /* default to clearing old receipts */ debugFallback('useLibraryRealtime.clearReceipts'); }
      if (!resumed) {
        clearAllUploadReceipts();
        clearRecentFolders();
      }
      checkedInitialUploadScope.current = true;
    }
    if (previousScope.current !== null && previousScope.current !== scope) resetRealtimeState();
    previousScope.current = scope;
    sharedSmallThumbCache.setScope(scope);
    refreshCatalog('initial');
    return () => requests.cancelAll();
  }, [checked, scope, refreshCatalog, requests, resetRealtimeState]);

  useEffect(() => {
    sharedSmallThumbCache.setPersistenceAllowed(checked && folderScope === scope && !hasAnyUnlockedLockedFolder(folderTrees));
  }, [checked, scope, folderScope, folderTrees]);

  // Mobile browsers suspend EventSource connections in background; reconnect closed streams and coalesce wake refreshes.
  useEffect(() => {
    if (!checked) return;
    let hiddenAt = 0;
    let lastWakeRefreshAt = 0;
    const handleWake = (reason: 'online' | 'visible') => {
      const now = Date.now();
      const hiddenDuration = hiddenAt > 0 ? now - hiddenAt : 0;
      hiddenAt = 0;
      const reconnectedSystem = systemReconnectRef.current?.(false) ?? false;
      const reconnectedAi = aiReconnectRef.current?.(false) ?? false;
      const shouldRefreshCatalog =
        reason === 'online' || reconnectedSystem || reconnectedAi || hiddenDuration >= 60_000;
      if (!shouldRefreshCatalog) return;
      if (now - lastWakeRefreshAt < 2000) return;
      lastWakeRefreshAt = now;
      refreshCatalog('all');
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (hiddenAt === 0) hiddenAt = Date.now();
      } else if (document.visibilityState === 'visible') {
        handleWake('visible');
      }
    };
    const onOnline = () => handleWake('online');
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
    };
  }, [checked, refreshCatalog]);

  useEffect(() => {
    if (!checked) return;
    let openedOnce = false;
    let closedByCleanup = false;
    let previousStatus: ScanProgressEvent['status'] = 'idle';
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let es: EventSource | null = null;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (closedByCleanup || retryTimer !== null) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const delay = Math.min(30_000, 2000 * Math.pow(2, retryAttempt)) + Math.floor(Math.random() * 500);
      retryAttempt = Math.min(retryAttempt + 1, 5);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (closedByCleanup || document.visibilityState === 'hidden') return;
        connect();
      }, delay);
    };

    const connect = () => {
      if (closedByCleanup) return;
      clearRetryTimer();
      if (es) {
        es.close();
        es = null;
      }
      const nextEs = new EventSource(galleryReadUrl('/api/system/events'));
      es = nextEs;
      nextEs.onopen = () => {
        if (closedByCleanup || es !== nextEs) return;
        retryAttempt = 0;
        if (openedOnce) {
          refreshCatalog('all');
        }
        openedOnce = true;
      };
      nextEs.onerror = () => {
        if (closedByCleanup || es !== nextEs) return;
        if (nextEs.readyState === EventSource.CLOSED) {
          verifyAuthAndMaybeRetry(() => closedByCleanup || es !== nextEs, scheduleReconnect);
        }
      };
      nextEs.addEventListener('access-changed', () => {
        if (closedByCleanup || es !== nextEs) return;
        handleSseAccessChanged(() => closedByCleanup || es !== nextEs, connect);
      });
      nextEs.addEventListener('disk', (ev) => {
        if (closedByCleanup || es !== nextEs) return;
        try {
          const level = JSON.parse(ev.data);
          if (level === 'ok' || level === 'warning' || level === 'blocked' || level === 'unknown') {
            diskEvent.current++;
            setDiskLevel(level);
          }
        } catch {
          /* Ignore malformed events. */
          debugFallback('useLibraryRealtime.parseDiskEvent');
        }
      });
      nextEs.addEventListener('ingest', () => {
        if (closedByCleanup || es !== nextEs) return;
        refreshCatalog('files');
      });
      nextEs.addEventListener('progress', (ev) => {
        if (closedByCleanup || es !== nextEs) return;
        try {
          const data = JSON.parse((ev as MessageEvent).data) as ScanProgressEvent;
          scanEvent.current++;
          setScan(data);
          const prev = previousStatus;
          previousStatus = data.status;

          if (prev === 'scanning' && data.status !== 'scanning') {
            refreshCatalog('all');
          } else if (prev === 'thumbnails' && data.status === 'idle') {
            refreshCatalog('thumbnails');
          }
        } catch {
          // ignore parse errors
          debugFallback('useLibraryRealtime.parseScanEvent');
        }
      });
    };

    systemReconnectRef.current = (force = false) => {
      if (closedByCleanup) return false;
      if (!force && es && es.readyState !== EventSource.CLOSED) return false;
      retryAttempt = 0;
      connect();
      return true;
    };

    connect();
    return () => {
      closedByCleanup = true;
      systemReconnectRef.current = null;
      clearRetryTimer();
      if (es) {
        es.close();
        es = null;
      }
    };
  }, [checked, scope, refreshCatalog, handleSseAccessChanged, verifyAuthAndMaybeRetry, setScan]);

  useEffect(() => {
    if (!checked) return;
    let openedOnce = false;
    let closedByCleanup = false;
    let previousAiRunning = false;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let es: EventSource | null = null;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (closedByCleanup || retryTimer !== null) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const delay = Math.min(30_000, 2000 * Math.pow(2, retryAttempt)) + Math.floor(Math.random() * 500);
      retryAttempt = Math.min(retryAttempt + 1, 5);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (closedByCleanup || document.visibilityState === 'hidden') return;
        connect();
      }, delay);
    };

    const connect = () => {
      if (closedByCleanup) return;
      clearRetryTimer();
      if (es) {
        es.close();
        es = null;
      }
      const nextEs = new EventSource(galleryReadUrl('/api/ai/events'));
      es = nextEs;
      nextEs.onopen = () => {
        if (closedByCleanup || es !== nextEs) return;
        retryAttempt = 0;
        if (openedOnce) {
          refreshResource('ai');
        }
        openedOnce = true;
      };
      nextEs.onerror = () => {
        if (closedByCleanup || es !== nextEs) return;
        if (nextEs.readyState === EventSource.CLOSED) {
          verifyAuthAndMaybeRetry(() => closedByCleanup || es !== nextEs, scheduleReconnect);
        }
      };
      nextEs.addEventListener('access-changed', () => {
        if (closedByCleanup || es !== nextEs) return;
        handleSseAccessChanged(() => closedByCleanup || es !== nextEs, connect);
      });
      nextEs.addEventListener('status', (ev) => {
        if (closedByCleanup || es !== nextEs) return;
        try {
          const next = JSON.parse((ev as MessageEvent).data) as AiStatusResponse;
          aiEvent.current++;
          setAiStatus(next);
          const nowRunning =
            next.tasks.clip.running ||
            next.tasks.face.running ||
            next.tasks.ocr.running;
          if (previousAiRunning && !nowRunning) {
            refreshCatalog('people', { updated: ['ai'] });
          }
          previousAiRunning = nowRunning;
        } catch {
          // ignore parse errors
          debugFallback('useLibraryRealtime.parseAIEvent');
        }
      });
    };

    aiReconnectRef.current = (force = false) => {
      if (closedByCleanup) return false;
      if (!force && es && es.readyState !== EventSource.CLOSED) return false;
      retryAttempt = 0;
      connect();
      return true;
    };

    connect();
    return () => {
      closedByCleanup = true;
      aiReconnectRef.current = null;
      clearRetryTimer();
      if (es) {
        es.close();
        es = null;
      }
    };
  }, [checked, scope, refreshCatalog, refreshResource, handleSseAccessChanged, verifyAuthAndMaybeRetry, setAiStatus]);

  return useMemo(() => ({
    authScope: scope,
    authStatus,
    setAuthStatus,
    authChecked,
    authError,
    retryAuth: checkAuthStatus,
    libraries,
    librariesLoaded,
    folderTrees,
    setFolderTrees,
    stats,
    setStats,
    albums,
    setAlbums,
    smartAlbums,
    setSmartAlbums,
    tags,
    setTags,
    memories,
    memoriesFallback,
    diskLevel,
    scanStore,
    aiStore,
    setAiStatus,
    refreshCatalog,
    resetRealtimeState,
  }), [
    scope, authStatus, authChecked, authError, checkAuthStatus, libraries, librariesLoaded, folderTrees, stats,
    albums, smartAlbums, tags, memories, memoriesFallback, diskLevel, scanStore, aiStore, setAiStatus,
    refreshCatalog, resetRealtimeState,
  ]);
}
