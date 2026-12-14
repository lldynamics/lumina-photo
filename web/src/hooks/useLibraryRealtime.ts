import { galleryReadUrl } from '../lib/gallerySession';
import { ResourceRefresh } from '../lib/resourceRefresh';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import { useCallback, useEffect, useRef, useState } from 'react';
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

export function useLibraryRealtime(onDataReload: () => void) {
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const [libraries, setLibraries] = useState<Library[]>([]);
  const [librariesLoaded, setLibrariesLoaded] = useState(false);
  const [folderTrees, setFolderTrees] = useState<LibraryFolderTree[]>([]);
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [albums, setAlbums] = useState<AlbumNode[]>([]);
  const [smartAlbums, setSmartAlbums] = useState<SmartAlbum[]>([]);
  const [tags, setTags] = useState<TagItem[]>([]);
  const [memories, setMemories] = useState<MemoryYearGroup[]>([]);
  const [memoriesFallback, setMemoriesFallback] = useState(false);
  const [scan, setScan] = useState<ScanProgressEvent>(IDLE_SCAN);
  const [diskLevel, setDiskLevel] = useState<DiskLevel>('unknown');
  const diskEvent = useRef(0);
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);

  const [requests] = useState(() => new ResourceRefresh<CatalogResource>());
  const scanEvent = useRef(0);
  const aiEvent = useRef(0);
  const checked = authChecked && (!authStatus || authStatus.authenticated);
  const user = authStatus?.currentUser;
  const scope = JSON.stringify([user?.id, user?.role, user?.allowedLibraryIds]);
  const previousScope = useRef(scope);
  useEffect(() => () => requests.cancelAll(), [requests]);

  const onDataReloadRef = useRef(onDataReload);
  onDataReloadRef.current = onDataReload;

  // Initial auth handshake
  useEffect(() => {
    api
      .getAuthStatus()
      .then((st) => {
        setAuthStatus(st);
        setAuthChecked(true);
      })
      .catch(() => {
        setAuthChecked(true);
      });
  }, []);

  const resetRealtimeState = useCallback(() => {
    requests.cancelAll();
    setLibraries([]);
    setLibrariesLoaded(false);
    setFolderTrees([]);
    setStats(null);
    setAlbums([]);
    setSmartAlbums([]);
    setTags([]);
    setMemories([]);
    setMemoriesFallback(false);
    setScan(IDLE_SCAN);
    setDiskLevel('unknown');
    setAiStatus(null);
  }, [requests]);

  const loseAccess = useCallback((status?: AuthStatusResponse) => {
    sharedSmallThumbCache.clearAll();
    resetRealtimeState();
    setAuthStatus(prev => status ?? (prev ? { ...prev, authenticated: false, authRequired: true } : {
      authRequired: true, authenticated: false, hasPasscode: true, isLoopback: false,
      requireOnLoopback: false, envManaged: false,
    }));
  }, [resetRealtimeState]);

  const onRefreshError = useCallback((error: unknown) => {
    if (error instanceof ApiHttpError && error.status === 401) loseAccess();
  }, [loseAccess]);

  const onStreamError = useCallback((stream: EventSource, isClosed: () => boolean) => {
    if (isClosed() || stream.readyState !== EventSource.CLOSED) return;
    void api.getAuthStatus().then((status) => {
      if (!isClosed() && !status.authenticated) loseAccess(status);
    }).catch(() => {});
  }, [loseAccess]);

  const onAccessChanged = useCallback(() => {
    requests.cancelAll();
    sharedSmallThumbCache.clearAll();
    window.location.reload();
  }, [requests]);

  const refreshResource = useCallback((resource: CatalogResource) => {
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
        return requests.load(resource, api.getFolderAlbumTree, value => setFolderTrees(value.libraries), onRefreshError);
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
    }
  }, [requests, onRefreshError]);

  const refreshCatalog = useCallback((change: CatalogChange, options?: CatalogRefreshOptions) => {
    if (options?.invalidatePending) requests.cancelAll();
    for (const resource of options?.updated ?? []) requests.cancel(resource);
    requests.enqueue(catalogResources(change, options), refreshResource);
  }, [requests, refreshResource]);

  useEffect(() => {
    if (!checked) return;
    if (previousScope.current !== scope) {
      previousScope.current = scope;
      sharedSmallThumbCache.clearAll();
      resetRealtimeState();
    }
    refreshCatalog('initial');
    return () => requests.cancelAll();
  }, [checked, scope, refreshCatalog, requests, resetRealtimeState]);

  useEffect(() => {
    if (!checked) return;
    let openedOnce = false;
    let closedByCleanup = false;
    let previousStatus: ScanProgressEvent['status'] = 'idle';
    const es = new EventSource(galleryReadUrl('/api/system/events'));
    es.onopen = () => {
      if (openedOnce) {
        refreshCatalog('all');
      }
      openedOnce = true;
    };
    es.onerror = () => onStreamError(es, () => closedByCleanup);
    es.addEventListener('access-changed', onAccessChanged);
    es.addEventListener('disk', ev => {
      if (closedByCleanup) return;
      try {
        const level = JSON.parse(ev.data);
        if (level === 'ok' || level === 'warning' || level === 'blocked' || level === 'unknown') {
          diskEvent.current++;
          setDiskLevel(level);
        }
      } catch { /* Ignore malformed events. */ }
    });
    es.addEventListener('ingest', () => {
      refreshCatalog('files');
    });
    es.addEventListener('progress', (ev) => {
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
      }
    });
    return () => {
      closedByCleanup = true;
      es.close();
    };
  }, [checked, scope, refreshCatalog, onAccessChanged, onStreamError]);

  useEffect(() => {
    if (!checked) return;
    let openedOnce = false;
    let closedByCleanup = false;
    let previousAiRunning = false;
    const es = new EventSource(galleryReadUrl('/api/ai/events'));
    es.onopen = () => {
      if (openedOnce) {
        refreshResource('ai');
      }
      openedOnce = true;
    };
    es.onerror = () => onStreamError(es, () => closedByCleanup);
    es.addEventListener('access-changed', onAccessChanged);
    es.addEventListener('status', (ev) => {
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
      }
    });
    return () => {
      closedByCleanup = true;
      es.close();
    };
  }, [checked, scope, refreshCatalog, refreshResource, onAccessChanged, onStreamError]);

  return {
    authStatus,
    setAuthStatus,
    authChecked,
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
    scan,
    aiStatus,
    setAiStatus,
    refreshCatalog,
    resetRealtimeState,
  };
}
