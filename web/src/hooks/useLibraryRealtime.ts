import { ResourceRefresh } from '../lib/resourceRefresh';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiHttpError } from '../lib/api';
import type {
  AiStatusResponse,
  AlbumNode,
  AuthStatusResponse,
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
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);

  const [requests] = useState(() => new ResourceRefresh());
  const scanEvent = useRef(0);
  const aiEvent = useRef(0);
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
    setAiStatus(null);
  }, [requests]);

  const onRefreshError = useCallback((error: unknown) => {
    if (!(error instanceof ApiHttpError) || error.status !== 401) return;
    resetRealtimeState();
    setAuthStatus(prev => prev ? { ...prev, authenticated: false, authRequired: true } : {
      authRequired: true, authenticated: false, hasPasscode: true, isLoopback: false,
      requireOnLoopback: false, envManaged: false,
    });
  }, [resetRealtimeState]);

  const refreshLightweightStatsAndTags = useCallback(async () => {
    const scanAtStart = scanEvent.current;
    await Promise.all([
      requests.load('stats', api.getSystemInfo, value => {
        setStats(value.stats);
        if (scanEvent.current === scanAtStart) setScan(value.scan);
      }, onRefreshError),
      requests.load('albums', api.getAlbums, value => setAlbums(value.albums), onRefreshError),
      requests.load('smartAlbums', api.getSmartAlbums, value => setSmartAlbums(value.smartAlbums), onRefreshError),
      requests.load('tags', api.getTags, value => setTags(value.tags), onRefreshError),
      requests.load('memories', api.getMemories, value => {
        setMemories(value.memories);
        setMemoriesFallback(Boolean(value.isNearbyFallback));
      }, onRefreshError),
    ]);
  }, [requests, onRefreshError]);

  const refreshMetadata = useCallback(async () => {
    const aiAtStart = aiEvent.current;
    await Promise.all([
      refreshLightweightStatsAndTags(),
      requests.load('libraries', api.getLibraries, value => {
        setLibraries(value.libraries);
        setLibrariesLoaded(true);
      }, onRefreshError),
      requests.load('folders', api.getFolderAlbumTree, value => setFolderTrees(value.libraries), onRefreshError),
      requests.load('ai', api.getAiStatus, value => {
        if (aiEvent.current === aiAtStart) setAiStatus(value);
      }, onRefreshError),
    ]);
  }, [requests, onRefreshError, refreshLightweightStatsAndTags]);

  useEffect(() => {
    if (!authChecked) return;
    if (authStatus && !authStatus.authenticated) return;
    void refreshMetadata();
  }, [authChecked, authStatus?.authenticated, refreshMetadata]);

  const prevStatusRef = useRef<string>('idle');
  useEffect(() => {
    if (!authChecked || (authStatus && !authStatus.authenticated)) return;
    let openedOnce = false;
    let closedByCleanup = false;
    const es = new EventSource('/api/system/events');
    es.onopen = () => {
      if (openedOnce) {
        void refreshMetadata();
        onDataReloadRef.current();
      }
      openedOnce = true;
    };
    es.onerror = () => {
      if (closedByCleanup) return;
      if (es.readyState === EventSource.CLOSED) {
        api
          .getAuthStatus()
          .then((st) => {
            if (!st.authenticated) {
              sharedSmallThumbCache.clearAll();
              resetRealtimeState();
              setAuthStatus(st);
            }
          })
          .catch(() => {});
      }
    };
    es.addEventListener('access-changed', () => {
      sharedSmallThumbCache.clearAll();
      window.location.reload();
    });
    es.addEventListener('ingest', () => {
      void refreshMetadata();
      onDataReloadRef.current();
    });
    es.addEventListener('progress', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as ScanProgressEvent;
        scanEvent.current++;
        setScan(data);
        const prev = prevStatusRef.current;
        prevStatusRef.current = data.status;

        if (
          (prev !== 'idle' && data.status === 'idle') ||
          (prev === 'scanning' && data.status === 'thumbnails')
        ) {
          void refreshMetadata();
          onDataReloadRef.current();
        }
      } catch {
        // ignore parse errors
      }
    });
    return () => {
      closedByCleanup = true;
      es.close();
    };
  }, [authChecked, authStatus?.authenticated, refreshMetadata, resetRealtimeState]);

  const prevAiRunningRef = useRef(false);
  useEffect(() => {
    if (!authChecked || (authStatus && !authStatus.authenticated)) return;
    let openedOnce = false;
    let closedByCleanup = false;
    const es = new EventSource('/api/ai/events');
    es.onopen = () => {
      if (openedOnce) {
        api.getAiStatus().then((st) => setAiStatus(st)).catch(() => {});
      }
      openedOnce = true;
    };
    es.onerror = () => {
      if (closedByCleanup) return;
      if (es.readyState === EventSource.CLOSED) {
        api
          .getAuthStatus()
          .then((st) => {
            if (!st.authenticated) {
              sharedSmallThumbCache.clearAll();
              resetRealtimeState();
              setAuthStatus(st);
            }
          })
          .catch(() => {});
      }
    };
    es.addEventListener('access-changed', () => {
      sharedSmallThumbCache.clearAll();
      window.location.reload();
    });
    es.addEventListener('status', (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data) as AiStatusResponse;
        aiEvent.current++;
        setAiStatus(next);
        const nowRunning =
          next.tasks.clip.running ||
          next.tasks.face.running ||
          next.tasks.ocr.running;
        if (prevAiRunningRef.current && !nowRunning) {
          onDataReloadRef.current();
        }
        prevAiRunningRef.current = nowRunning;
      } catch {
        // ignore parse errors
      }
    });
    return () => {
      closedByCleanup = true;
      es.close();
    };
  }, [authChecked, authStatus?.authenticated, resetRealtimeState]);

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
    scan,
    aiStatus,
    setAiStatus,
    refreshMetadata,
    refreshLightweightStatsAndTags,
    resetRealtimeState,
  };
}
