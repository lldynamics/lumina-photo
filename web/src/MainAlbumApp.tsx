import { intersectToolbarFilter } from './lib/timelineFilter';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { FolderPlus } from 'lucide-react';
import { AdminLoginGate } from './components/AdminAuthModal';
import { ContextMenu } from './components/ContextMenu';
import { ErrorBoundary } from './components/ErrorBoundary';
import type { ExportTarget } from './components/ExportModal';
import { FolderAlbumHeader } from './components/FolderAlbumHeader';
import {
  FolderPrivacyModal,
  type FolderPrivacyTarget,
} from './components/FolderPrivacyModal';
import { LockedFolderGate } from './components/LockedFolderGate';
import { MobileNav } from './components/MobileNav';
import { MobileSelectionBar } from './components/MobileSelectionBar';
import type { SettingsTab } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import {
  VirtualTimeline,
  type TimelineInlineMutation,
  type TimelineRevealRequest,
} from './components/VirtualTimeline';
import { sharedSmallThumbCache } from './lib/thumbCache';
import type { ViewportAnchor } from './lib/timelineLayoutEngine';
import { useLibraryRealtime } from './hooks/useLibraryRealtime';
import { useNavHistory } from './hooks/useNavHistory';
import { useSemanticSearch, type SemanticSearchTarget } from './hooks/useSemanticSearch';
import {
  buildContextMenuView,
  type AppContextMenuState,
  type AppFolderPickerState,
  type AppShareTarget,
} from './lib/buildContextMenu';
import { getUserPermissions } from './lib/permissions';
import {
  loadMapPreferences,
  loadUserPreferences,
  normalizeUserPreferences,
  resolveThemeIsDark,
  saveMapPreferences,
  saveUserPreferences,
  type UserPreferences,
} from './lib/preferences';

const BatchDateModal = lazy(() =>
  import('./components/BatchDateModal').then((m) => ({
    default: m.BatchDateModal,
  })),
);
const CompareModal = lazy(() =>
  import('./components/CompareModal').then((m) => ({
    default: m.CompareModal,
  })),
);
const DuplicatesView = lazy(() =>
  import('./components/DuplicatesView').then((m) => ({
    default: m.DuplicatesView,
  })),
);
const ExportModal = lazy(() =>
  import('./components/ExportModal').then((m) => ({ default: m.ExportModal })),
);
const FolderPickerModal = lazy(() =>
  import('./components/FolderPickerModal').then((m) => ({
    default: m.FolderPickerModal,
  })),
);
const ImportModal = lazy(() =>
  import('./components/ImportModal').then((m) => ({ default: m.ImportModal })),
);
const Lightbox = lazy(() =>
  import('./components/Lightbox').then((m) => ({ default: m.Lightbox })),
);
const MapView = lazy(() =>
  import('./components/MapView').then((m) => ({ default: m.MapView })),
);
const MobileTriageModal = lazy(() =>
  import('./components/MobileTriageModal').then((m) => ({
    default: m.MobileTriageModal,
  })),
);
const PeopleView = lazy(() =>
  import('./components/PeopleView').then((m) => ({ default: m.PeopleView })),
);
const SemanticSearchView = lazy(() =>
  import('./components/SemanticSearchView').then((m) => ({
    default: m.SemanticSearchView,
  })),
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({
    default: m.SettingsModal,
  })),
);
const ShareModal = lazy(() =>
  import('./components/ShareModal').then((m) => ({ default: m.ShareModal })),
);
const SmartAlbumModal = lazy(() =>
  import('./components/SmartAlbumModal').then((m) => ({
    default: m.SmartAlbumModal,
  })),
);
const StorageView = lazy(() =>
  import('./components/StorageView').then((m) => ({ default: m.StorageView })),
);
const TrashView = lazy(() =>
  import('./components/TrashView').then((m) => ({ default: m.TrashView })),
);
import { api } from './lib/api';
import { findFolderNode } from './lib/folderTree';
import { formatBytes, formatTrashRestoreResult } from './lib/format';
import { recordRecentFolderKey } from './lib/mobileOrganize';
import type {
  ActiveFolderSelection,
  AlbumNode,
  BatchActionType,
  BatchActionResult,
  GridDensity,
  MediaFilterParams,
  MediaItem,
  MediaType,
  NavSection,
  SemanticSearchResponse,
  SmartAlbum,
  TimelineBucket,
} from './lib/types';

function findAlbumById(nodes: AlbumNode[], id: number): AlbumNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const hit = findAlbumById(n.children, id);
    if (hit) return hit;
  }
  return null;
}

export function MainAlbumApp() {
  const [sharedPreferences, setSharedPreferences] = useState<UserPreferences>(() =>
    loadUserPreferences(),
  );
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(
    () => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false,
  );

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) =>
      setSystemPrefersDark(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  const darkMode = resolveThemeIsDark(
    sharedPreferences.themeMode,
    systemPrefersDark,
  );

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', darkMode ? '#0f1115' : '#ffffff');
    }
  }, [darkMode]);

  const [reloadToken, setReloadToken] = useState(0);
  const triggerReload = useCallback(() => setReloadToken((t) => t + 1), []);

  const {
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
  } = useLibraryRealtime(triggerReload);

  const mapUser = authStatus?.authenticated ? authStatus.currentUser : null;
  const mapOwner = mapUser ? JSON.stringify([mapUser.id, mapUser.username]) : null;
  const savedMapPreferences = useMemo(() => loadMapPreferences(mapOwner), [mapOwner]);
  const [mapOverride, setMapOverride] = useState<{
    owner: string; prefs: ReturnType<typeof loadMapPreferences>;
  } | null>(null);
  const preferences = { ...sharedPreferences,
    ...(mapOverride && mapOverride.owner === mapOwner ? mapOverride.prefs : savedMapPreferences) };
  const updatePreferences = useCallback((patch: Partial<UserPreferences>) => {
    const { mapBasemap, mapCustomTileUrl, ...sharedPatch } = patch;
    if (mapOwner && (mapBasemap !== undefined || mapCustomTileUrl !== undefined)) {
      setMapOverride(current => {
        const base = current?.owner === mapOwner ? current.prefs : savedMapPreferences;
        const next = normalizeUserPreferences({
          mapBasemap: mapBasemap ?? base.mapBasemap,
          mapCustomTileUrl: mapCustomTileUrl ?? base.mapCustomTileUrl,
        });
        const prefs = { mapBasemap: next.mapBasemap, mapCustomTileUrl: next.mapCustomTileUrl };
        saveMapPreferences(mapOwner, prefs);
        return { owner: mapOwner, prefs };
      });
    }
    if (Object.keys(sharedPatch).length) {
      setSharedPreferences(prev => {
        const next = normalizeUserPreferences({ ...prev, ...sharedPatch });
        saveUserPreferences(next);
        return next;
      });
    }
  }, [mapOwner, savedMapPreferences]);

  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [folderPrivacyTarget, setFolderPrivacyTarget] =
    useState<FolderPrivacyTarget | null>(null);
  const [privacyRefreshNonce, setPrivacyRefreshNonce] = useState(0);
  const openSettings = useCallback(
    (tab: SettingsTab = 'ai') => setSettingsTab(tab),
    [],
  );

  const { userRole, canEdit, isGlobalAdmin: isAdmin, canShareAlbum } =
    getUserPermissions(authStatus);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [section, setSection] = useState<NavSection>('all');
  const [activeFolder, setActiveFolder] =
    useState<ActiveFolderSelection | null>(null);
  const [includeSubfolders, setIncludeSubfolders] = useState(true);
  const [activeAlbumId, setActiveAlbumId] = useState<number | null>(null);
  const [activeSmartAlbumId, setActiveSmartAlbumId] = useState<number | null>(
    null,
  );
  const [activeTagPath, setActiveTagPath] = useState<string | null>(null);
  const [activePersonId, setActivePersonId] = useState<number | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [searchMode, setSearchMode] = useState<'keyword' | 'semantic'>('keyword');
  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaType | undefined>(
    undefined,
  );
  const [minRating, setMinRating] = useState(0);
  const [screenshotsOnly, setScreenshotsOnly] = useState(false);
  const [density, setDensity] = useState<GridDensity>('standard');

  const [totalCount, setTotalCount] = useState(0);
  const [inlineMutation, setInlineMutation] =
    useState<TimelineInlineMutation | null>(null);
  const mutationSeqRef = useRef(0);

  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const lastClickedIdRef = useRef<number | null>(null);
  const loadedItemMapRef = useRef<Map<number, MediaItem>>(new Map());
  const applySemanticResults = useCallback((result: SemanticSearchResponse) => {
    setTotalCount(result.items.length);
    loadedItemMapRef.current = new Map(result.items.map(({ media }) => [media.id, media]));
  }, []);
  const {
    search: {
      query: semanticQuery,
      source: semanticSourceItem,
      result: semanticResult,
      loading: semanticLoading,
      error: semanticError,
    },
    run: loadSemanticSearch,
    reset: resetSemanticSearch,
    patchMedia: patchSemanticMedia,
    removeMedia: removeSemanticMedia,
  } = useSemanticSearch(applySemanticResults);

  const [lightboxId, setLightboxId] = useState<number | null>(null);
  const lightboxIdRef = useRef<number | null>(null);
  lightboxIdRef.current = lightboxId;
  const [lightboxItems, setLightboxItems] = useState<MediaItem[]>([]);
  const [lightboxBoundaryEnabled, setLightboxBoundaryEnabled] = useState(true);
  const [lightboxInitialCrop, setLightboxInitialCrop] = useState(false);
  const [revealMedia, setRevealMedia] = useState<TimelineRevealRequest | null>(null);
  const revealSeqRef = useRef(0);
  const activeNavEntryIdRef = useRef(1);
  const savedAnchorsByEntryRef = useRef<Map<number, ViewportAnchor>>(new Map());
  const [restoredAnchor, setRestoredAnchor] = useState<ViewportAnchor | null>(null);

  const handleTimelineAnchorChange = useCallback((anchor: ViewportAnchor | null) => {
    if (!anchor) return;
    const map = savedAnchorsByEntryRef.current;
    map.set(activeNavEntryIdRef.current, anchor);
    if (map.size > 64) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }, []);

  const triggerRevealFromLightbox = useCallback((closingId: number | null) => {
    if (closingId === null) return;
    revealSeqRef.current += 1;
    setRevealMedia({ id: closingId, seq: revealSeqRef.current });
  }, []);
  const timelineBucketsRef = useRef<{
    buckets: TimelineBucket[];
    filter: MediaFilterParams;
    prefetching: Set<string>;
  }>({ buckets: [], filter: {}, prefetching: new Set() });
  const viewExport = useRef<Pick<ExportTarget, 'scope' | 'mediaIds' | 'filter'> | null>(null);
  const rememberExportIds = useCallback((ids: number[] | null) => {
    viewExport.current = ids ? { scope: 'selection', mediaIds: [...new Set(ids)] } : null;
  }, []);
  const rememberMapFilter = useCallback((filter: MediaFilterParams | null) => {
    viewExport.current = filter ? { scope: 'filter', filter } : null;
  }, []);

  const [importOpen, setImportOpen] = useState(false);
  const [triageOpen, setTriageOpen] = useState(false);
  const [importDefaultTarget, setImportDefaultTarget] =
    useState<ActiveFolderSelection | null>(null);
  const [exportTarget, setExportTarget] = useState<ExportTarget | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [shareTarget, setShareTarget] = useState<AppShareTarget | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [purgeTarget, setPurgeTarget] = useState<
    number[] | 'all_trashed' | null
  >(null);
  const [compareItems, setCompareItems] = useState<MediaItem[] | null>(null);
  const [batchDateState, setBatchDateState] = useState<{
    mediaIds: number[];
    sampleItem: MediaItem | null;
  } | null>(null);
  const [smartAlbumModalState, setSmartAlbumModalState] = useState<{
    editing: SmartAlbum | null;
    initialFilter?: MediaFilterParams;
  } | null>(null);

  const [contextMenu, setContextMenu] = useState<AppContextMenuState | null>(
    null,
  );
  const [folderPickerState, setFolderPickerState] =
    useState<AppFolderPickerState | null>(null);

  const [sidebarCreateTrigger, setSidebarCreateTrigger] = useState<{
    libraryId: number;
    parentPath: string;
    nonce: number;
  } | null>(null);

  const [sidebarRenameTrigger, setSidebarRenameTrigger] = useState<{
    libraryId: number;
    folderPath: string;
    currentName: string;
    nonce: number;
  } | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
      toastTimerRef.current = null;
    }, 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const openLightbox = useCallback(
    (
      item: MediaItem,
      list: MediaItem[],
      opts?: { boundary?: boolean; crop?: boolean },
    ) => {
      setLightboxItems(list);
      setLightboxBoundaryEnabled(opts?.boundary ?? true);
      setLightboxInitialCrop(Boolean(opts?.crop));
      setLightboxId(item.id);
    },
    [],
  );

  const clearSensitiveClientState = useCallback((fullReset = false) => {
    sharedSmallThumbCache.clearAll();
    savedAnchorsByEntryRef.current.clear();
    setRestoredAnchor(null);
    setRevealMedia(null);
    setSelectedIds(new Set());
    lastClickedIdRef.current = null;
    viewExport.current = null;
    loadedItemMapRef.current.clear();
    setLightboxId(null);
    setLightboxItems([]);
    setLightboxInitialCrop(false);
    setCompareItems(null);
    setBatchDateState(null);
    setExportOpen(false);
    setTriageOpen(false);
    setExportTarget(null);
    setShareOpen(false);
    setShareTarget(null);
    setFolderPickerState(null);
    setContextMenu(null);
    setPurgeTarget(null);
    timelineBucketsRef.current = {
      buckets: [],
      filter: {},
      prefetching: new Set(),
    };
    resetSemanticSearch();
    if (fullReset) {
      setActiveFolder(null);
      setActiveAlbumId(null);
      setActivePersonId(null);
      setActiveSmartAlbumId(null);
      setActiveTagPath(null);
      setSearchInput('');
      setDebouncedSearch('');
      setSearchMode('keyword');
      setSection('all');
    }
  }, [resetSemanticSearch]);

  useEffect(() => {
    if (authStatus && authStatus.authRequired && !authStatus.authenticated) {
      clearSensitiveClientState(true);
    }
  }, [authStatus?.authRequired, authStatus?.authenticated, clearSensitiveClientState]);

  useNavHistory({
    section,
    activeFolder,
    activeAlbumId,
    activeSmartAlbumId,
    activePersonId,
    activeTagPath,
    lightboxOpen: lightboxId !== null,
    onEntryChange: (entryId, isPopRestore) => {
      activeNavEntryIdRef.current = entryId;
      if (isPopRestore) {
        setRestoredAnchor(savedAnchorsByEntryRef.current.get(entryId) ?? null);
      } else {
        setRestoredAnchor(null);
      }
    },
    onRestoreState: (st) => {
      if (st.closeLightbox) {
        const closingId = lightboxIdRef.current;
        setLightboxId(null);
        triggerRevealFromLightbox(closingId);
      }
      if (st.section) setSection(st.section);
      setActiveFolder(st.activeFolder);
      setActiveAlbumId(st.activeAlbumId);
      setActiveSmartAlbumId(st.activeSmartAlbumId);
      setActivePersonId(st.activePersonId);
      setActiveTagPath(st.activeTagPath);
    },
  });

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput.trim()), 250);
    return () => clearTimeout(t);
  }, [searchInput]);

  const runSemanticSearch = useCallback((target: SemanticSearchTarget) => {
    setSection('semantic');
    setSearchMode('semantic');
    setTotalCount(0);
    setSelectedIds(new Set());
    loadedItemMapRef.current.clear();
    return loadSemanticSearch(target);
  }, [loadSemanticSearch]);

  const refreshAfterPrivacyChange = useCallback(() => {
    clearSensitiveClientState(false);
    if (section === 'semantic' && semanticQuery) void runSemanticSearch({ query: semanticQuery });
    else if (section === 'semantic') setTotalCount(0);
  }, [section, semanticQuery, runSemanticSearch, clearSensitiveClientState]);

  const handleJumpToPerson = useCallback((personId: number) => {
    setSection('people');
    setActivePersonId(personId);
    setActiveFolder(null);
    setActiveAlbumId(null);
    setActiveSmartAlbumId(null);
    setActiveTagPath(null);
  }, []);

  useEffect(() => {
    setSelectedIds(new Set());
    lastClickedIdRef.current = null;
  }, [
    section,
    activeFolder?.libraryId,
    activeFolder?.folderPath,
    includeSubfolders,
    activeAlbumId,
    activePersonId,
    activeSmartAlbumId,
    activeTagPath,
    mediaTypeFilter,
    minRating,
    screenshotsOnly,
    debouncedSearch,
    searchMode,
  ]);

  const activeSmartAlbum = useMemo(
    () => smartAlbums.find((s) => s.id === activeSmartAlbumId) ?? null,
    [smartAlbums, activeSmartAlbumId],
  );

  const baseFilter = useMemo<MediaFilterParams>(() => {
    const f = intersectToolbarFilter(
      section === 'smartAlbum' ? activeSmartAlbum?.filter : undefined,
      { mediaType: mediaTypeFilter || undefined, minRating, screenshotsOnly,
        search: searchMode === 'keyword' ? debouncedSearch : '' },
    );

    if (section === 'inbox') f.inboxOnly = true;
    else if (section === 'favorites') f.favoriteOnly = true;
    else if (section === 'folderAlbum' && activeFolder) {
      f.libraryId = activeFolder.libraryId;
      f.folderPath = activeFolder.folderPath;
      f.includeSubfolders = includeSubfolders;
    } else if (section === 'album' && activeAlbumId !== null) {
      f.albumId = activeAlbumId;
      f.includeSubAlbums = true;
    } else if (section === 'people' && activePersonId !== null) {
      f.personId = activePersonId;
    } else if (section === 'tag' && activeTagPath !== null) {
      f.tagPath = activeTagPath;
    } else if (section === 'trash') {
      f.trashedOnly = true;
    }

    return f;
  }, [
    mediaTypeFilter,
    minRating,
    screenshotsOnly,
    debouncedSearch,
    searchMode,
    section,
    activeFolder,
    includeSubfolders,
    activeAlbumId,
    activePersonId,
    activeSmartAlbum,
    activeTagPath,
  ]);

  const currentFolderInfo = useMemo(() => {
    if (section !== 'folderAlbum' || !activeFolder) return null;
    return findFolderNode(
      folderTrees,
      activeFolder.libraryId,
      activeFolder.folderPath,
    );
  }, [section, activeFolder, folderTrees]);

  const currentAlbumNode = useMemo(() => {
    if (section !== 'album' || activeAlbumId === null) return null;
    return findAlbumById(albums, activeAlbumId);
  }, [section, activeAlbumId, albums]);

  const sectionTitle = useMemo(() => {
    switch (section) {
      case 'all':
        return '全部照片与视频';
      case 'inbox':
        return '待整理收件箱';
      case 'favorites':
        return '我的收藏';
      case 'folderAlbum': {
        if (!activeFolder) return '相册目录';
        if (!activeFolder.folderPath) {
          return currentFolderInfo?.libraryName ?? '图库根目录';
        }
        return (
          activeFolder.folderPath.split('/').pop() ?? activeFolder.folderPath
        );
      }
      case 'duplicates':
        return '重复与相似挑片';
      case 'map':
        return '足迹地图';
      case 'people':
        return '人物相册';
      case 'semantic':
        return 'AI 语义搜图';
      case 'storage':
        return '空间与大文件';
      case 'trash':
        return '回收站';
      case 'album':
        return currentAlbumNode ? `精选集 · ${currentAlbumNode.name}` : '虚拟精选集';
      case 'smartAlbum':
        return activeSmartAlbum?.name ?? '动态智能相册';
      case 'tag':
        return activeTagPath ? `#${activeTagPath}` : '标签';
      default:
        return '全部照片与视频';
    }
  }, [
    section,
    activeFolder,
    currentFolderInfo,
    currentAlbumNode,
    activeSmartAlbum,
    activeTagPath,
  ]);

  const handleToggleSelect = useCallback(
    (id: number, shiftKey: boolean, orderedIds: number[]) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastClickedIdRef.current !== null) {
          const startIdx = orderedIds.indexOf(lastClickedIdRef.current);
          const endIdx = orderedIds.indexOf(id);
          if (startIdx !== -1 && endIdx !== -1) {
            const [lo, hi] =
              startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
            for (let i = lo; i <= hi; i++) {
              next.add(orderedIds[i]);
            }
            lastClickedIdRef.current = id;
            return next;
          }
        }
        if (next.has(id)) next.delete(id);
        else next.add(id);
        lastClickedIdRef.current = id;
        return next;
      });
    },
    [],
  );

  const handleSelectMultiple = useCallback(
    (ids: number[], selected: boolean) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          if (selected) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    },
    [],
  );

  const rememberTimeline = useCallback((buckets: TimelineBucket[], filter: MediaFilterParams) => {
    timelineBucketsRef.current = { buckets, filter, prefetching: new Set() };
  }, []);

  // Seamless cross-bucket Lightbox prefetching when stepping near loaded boundaries
  const handleLightboxNearBoundary = useCallback(
    (direction: 'prev' | 'next') => {
      const { buckets, filter, prefetching } = timelineBucketsRef.current;
      if (buckets.length === 0 || lightboxItems.length === 0) return;

      const edgeItem =
        direction === 'prev'
          ? lightboxItems[0]
          : lightboxItems[lightboxItems.length - 1];
      if (!edgeItem) return;

      const isDayBucket = /^\d{4}-\d{2}-\d{2}$/.test(buckets[0].bucket);
      const edgeBucketKey = isDayBucket ? edgeItem.dayBucket : edgeItem.monthBucket;
      const curBucketIdx = buckets.findIndex(
        (b) => b.bucket === edgeBucketKey,
      );
      if (curBucketIdx === -1) return;

      const context = timelineBucketsRef.current;
      const key = `${direction}/${edgeItem.id}`;
      if (prefetching.has(key)) return;
      prefetching.add(key);
      const load = async () => {
        let page = await api.getBucketMedia(edgeBucketKey, filter, undefined, {
          direction, cursor: `${edgeItem.takenAtTs}:${edgeItem.id}`,
        });
        if (!page.items.length) {
          const adjacent = buckets[curBucketIdx + (direction === 'prev' ? -1 : 1)];
          if (!adjacent) return;
          page = await api.getBucketMedia(adjacent.bucket, filter, undefined, { direction });
        }
        if (timelineBucketsRef.current !== context || !page.items.length) return;
        setLightboxItems(prev => {
          const edge = direction === 'prev' ? prev[0] : prev[prev.length - 1];
          if (edge?.id !== edgeItem.id) return prev;
          const seen = new Set(prev.map(it => it.id));
          const fresh = page.items.filter(it => !seen.has(it.id));
          return direction === 'prev' ? [...fresh, ...prev] : [...prev, ...fresh];
        });
      };
      void load().catch(() => {}).finally(() => prefetching.delete(key));
    },
    [lightboxItems],
  );

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleOpenTimelineLightbox = useCallback(
    (item: MediaItem, list: MediaItem[]) => {
      openLightbox(item, list, { boundary: true });
    },
    [openLightbox],
  );

  const handleGranularityChange = useCallback(
    (timelineGranularity: UserPreferences['timelineGranularity']) => {
      updatePreferences({ timelineGranularity });
    },
    [updatePreferences],
  );

  const handleLoadedItemsChange = useCallback((items: MediaItem[]) => {
    const map = new Map<number, MediaItem>();
    for (const it of items) map.set(it.id, it);
    loadedItemMapRef.current = map;
  }, []);

  const openCompareForIds = useCallback(
    async (ids: number[]) => {
      const targetSlice = ids.slice(0, 4);
      const list: MediaItem[] = [];
      for (const id of targetSlice) {
        let it = loadedItemMapRef.current.get(id);
        if (!it) {
          try {
            it = await api.getMediaDetail(id);
            loadedItemMapRef.current.set(id, it);
          } catch {
            // ignore missing or locked item
          }
        }
        if (it && it.mediaType === 'photo') list.push(it);
      }
      if (list.length < 2) {
        showToast('请至少选择 2 张照片进行并排对比');
        return;
      }
      setCompareItems(list);
    },
    [showToast],
  );

  const openBatchDateForIds = useCallback(
    (ids: number[], fallbackSample?: MediaItem) => {
      if (ids.length === 0) return;
      const sample =
        fallbackSample ?? loadedItemMapRef.current.get(ids[0]) ?? null;
      setBatchDateState({ mediaIds: ids, sampleItem: sample });
    },
    [],
  );

  const showTrashRestoreResult = useCallback((result: BatchActionResult) => {
    if (result.restoreIssues?.length) {
      const restored = new Set(result.restoredIds);
      setSelectedIds(current => new Set([...current].filter(id => !restored.has(id))));
    } else {
      setSelectedIds(new Set());
    }
    showToast(formatTrashRestoreResult(result));
  }, [showToast]);

  const runBatchOnIds = useCallback(
    async (
      ids: number[],
      action: BatchActionType,
      extra?: { rating?: number; albumId?: number; tagPath?: string },
    ) => {
      if (ids.length === 0) return;
      try {
        const res = await api.batchMedia({
          mediaIds: ids,
          action,
          ...extra,
        });
        setStats(res.stats);
        if (action === 'restore') showTrashRestoreResult(res);
        else setSelectedIds(new Set());
        setReloadToken((t) => t + 1);
        void refreshMetadata();

        if (action === 'trash') showToast(`已将 ${res.affected} 项移入回收站`);
        else if (action === 'favorite') showToast(`已收藏 ${ids.length} 项`);
        else if (action === 'unfavorite') showToast('已取消收藏');
        else if (action === 'rate')
          showToast(extra?.rating ? `已设为 ${extra.rating} 星` : '已清除评分');
        else if (action === 'addTag') showToast('已批量添加标签');
        else if (action === 'removeTag') showToast('已批量移除标签');
        else if (action === 'addToAlbum') showToast('已加入虚拟精选集');
        else if (action === 'removeFromAlbum') showToast('已从虚拟精选集移除');
        else if (action === 'markOrganized')
          showToast(`已将 ${ids.length} 项标记为已整理`);
        else if (action === 'unmarkOrganized')
          showToast(`已将 ${ids.length} 项移回待整理`);
      } catch (err) {
        showToast((err as Error).message || '批量操作失败');
      }
    },
    [refreshMetadata, showToast, showTrashRestoreResult],
  );

  const handleBatchAction = async (
    action: BatchActionType,
    extra?: { rating?: number; albumId?: number; tagPath?: string },
  ) => {
    await runBatchOnIds(Array.from(selectedIds), action, extra);
  };

  const handleMoveMediaToFolder = useCallback(
    async (
      mediaIds: number[],
      targetLibraryId: number,
      targetFolderPath: string,
      mode: 'move' | 'copy' = 'move',
      rethrowOnError = false,
    ) => {
      try {
        const res = await api.moveMediaToFolder(
          mediaIds,
          targetLibraryId,
          targetFolderPath,
          mode,
        );
        setFolderTrees(res.libraries);
        setStats(res.stats);
        setReloadToken((t) => t + 1);
        const destLabel = targetFolderPath || '图库根目录';
        const okCount = mode === 'move' ? res.movedCount : res.copiedCount;
        if (okCount > 0) {
          recordRecentFolderKey(targetLibraryId, targetFolderPath);
        }
        const actionVerb = mode === 'move' ? '移动到' : '复制到';
        if (res.errors && res.errors.length > 0) {
          if (okCount === 0) {
            const errMsg = `未能${actionVerb}「${destLabel}」：${res.errors[0]}`;
            showToast(errMsg);
            if (rethrowOnError) throw new Error(errMsg);
            return;
          }
          setSelectedIds(new Set());
          showToast(
            `已将 ${okCount} 项${actionVerb}「${destLabel}」，${res.errors.length} 项失败：${res.errors[0]}`,
          );
          return;
        }
        setSelectedIds(new Set());
        if (mode === 'move') {
          showToast(`已将 ${res.movedCount} 项移动到「${destLabel}」`);
        } else {
          showToast(`已复制 ${res.copiedCount} 项到「${destLabel}」`);
        }
      } catch (err) {
        showToast((err as Error).message);
        if (rethrowOnError) throw err;
      }
    },
    [showToast],
  );

  const handleCreateFolderAlbum = async (
    libraryId: number,
    parentPath: string,
    name: string,
  ): Promise<string | null> => {
    try {
      const res = await api.createFolderAlbum(libraryId, parentPath, name);
      setFolderTrees(res.libraries);
      showToast(`已创建相册文件夹「${res.folderPath}」`);
      return res.folderPath;
    } catch (err) {
      showToast((err as Error).message);
      return null;
    }
  };

  const handleMoveFolderAlbum = async (
    srcLibraryId: number,
    srcFolderPath: string,
    targetLibraryId: number,
    targetParentPath: string,
    rethrowOnError = false,
  ) => {
    try {
      const res = await api.moveFolderAlbum(
        srcLibraryId,
        srcFolderPath,
        targetLibraryId,
        targetParentPath,
      );
      setFolderTrees(res.libraries);
      if (
        section === 'folderAlbum' &&
        activeFolder?.libraryId === srcLibraryId &&
        (activeFolder.folderPath === srcFolderPath ||
          activeFolder.folderPath.startsWith(`${srcFolderPath}/`))
      ) {
        const suffix = activeFolder.folderPath.slice(srcFolderPath.length);
        setActiveFolder({
          libraryId: res.libraryId,
          folderPath: `${res.folderPath}${suffix}`,
        });
      }
      setReloadToken((t) => t + 1);
      showToast(`已将文件夹移动到「${res.folderPath}」`);
    } catch (err) {
      showToast((err as Error).message);
      if (rethrowOnError) throw err;
    }
  };

  const handleRenameFolderAlbum = async (
    libraryId: number,
    folderPath: string,
    newName: string,
  ) => {
    try {
      const res = await api.renameFolderAlbum(libraryId, folderPath, newName);
      setFolderTrees(res.libraries);
      if (
        section === 'folderAlbum' &&
        activeFolder?.libraryId === libraryId &&
        (activeFolder.folderPath === folderPath ||
          activeFolder.folderPath.startsWith(`${folderPath}/`))
      ) {
        const suffix = activeFolder.folderPath.slice(folderPath.length);
        setActiveFolder({ libraryId, folderPath: `${res.folderPath}${suffix}` });
      }
      setReloadToken((t) => t + 1);
      showToast(`已重命名为「${newName}」`);
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleDeleteFolderAlbum = async (
    libraryId: number,
    folderPath: string,
  ) => {
    try {
      const res = await api.deleteFolderAlbum(
        libraryId,
        folderPath,
        'empty_only',
      );
      setFolderTrees(res.libraries);
      setStats(res.stats);
      if (!res.removedDir) {
        showToast(
          '该文件夹内仍包含非相册文件（如文档或附属文件），为保护数据未删除物理目录',
        );
        return;
      }
      if (
        section === 'folderAlbum' &&
        activeFolder?.libraryId === libraryId &&
        (activeFolder.folderPath === folderPath ||
          activeFolder.folderPath.startsWith(`${folderPath}/`))
      ) {
        setActiveFolder({ libraryId, folderPath: '' });
      }
      showToast('已删除空相册文件夹');
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes('非相册文件') || msg.includes('已加密')) {
        showToast(msg);
        return;
      }
      if (
        confirm(
          `${msg}\n\n确认将该相册文件夹里的照片移入软件回收站吗？（原文件可在回收站恢复）`,
        )
      ) {
        try {
          const res = await api.deleteFolderAlbum(
            libraryId,
            folderPath,
            'trash_contents',
          );
          setFolderTrees(res.libraries);
          setStats(res.stats);
          setSelectedIds(new Set());
          setReloadToken((t) => t + 1);
          if (
            section === 'folderAlbum' &&
            activeFolder?.libraryId === libraryId &&
            (activeFolder.folderPath === folderPath ||
              activeFolder.folderPath.startsWith(`${folderPath}/`))
          ) {
            setActiveFolder({ libraryId, folderPath: '' });
          }
          showToast(`已将 ${res.trashedMediaCount} 项移入回收站`);
        } catch (innerErr) {
          showToast((innerErr as Error).message);
        }
      }
    }
  };

  const handlePurgeConfirm = async (target: number[] | 'all_trashed') => {
    const res = await api.purgeMedia({ mediaIds: target, confirm: true });
    setPurgeTarget(null);
    setSelectedIds(new Set());
    setReloadToken((t) => t + 1);
    void refreshMetadata();
    if (res.errors.length > 0) {
      showToast(
        `已移入系统废纸篓 ${res.purgedCount} 项，部分异常: ${res.errors[0]}`,
      );
    } else {
      showToast(
        `已将 ${res.purgedCount} 个文件移入系统废纸篓，释放 ${formatBytes(res.freedBytes)}`,
      );
    }
  };

  const openExportForCurrentView = () => {
    if (section === 'semantic') {
      const ids = semanticResult?.items.map(({ media }) => media.id) ?? [];
      if (!ids.length || semanticLoading) return showToast('请先取得搜索结果');
      setExportTarget({ scope: 'selection', mediaIds: ids, label: `搜索结果（${ids.length} 项）`, defaultZipName: '搜索结果' });
    } else if (['duplicates', 'map', 'storage'].includes(section)) {
      const target = viewExport.current;
      if (!target) return showToast('请等待当前视图加载完成');
      const count = target.mediaIds?.length ?? totalCount;
      if (!count) return showToast('当前视图没有可导出的照片');
      setExportTarget({ ...target, label: `${sectionTitle}（${count} 项）`, expectedCount: count, defaultZipName: sectionTitle });
    } else if (section === 'people' && activePersonId === null) {
      return showToast('请先打开需要导出的人物相册');
    } else {
      setExportTarget({
        label: `${sectionTitle}（当前筛选结果，共 ${totalCount} 项）`,
        scope: 'filter',
        filter: baseFilter,
        expectedCount: totalCount,
        defaultZipName: sectionTitle || '自己用的一个相册导出',
      });
    }
    setExportOpen(true);
  };

  const handleContextMenuTile = useCallback(
    (e: React.MouseEvent, item: MediaItem, orderedItems: MediaItem[]) => {
      const targetIds =
        selectedIds.has(item.id) && selectedIds.size > 1
          ? Array.from(selectedIds)
          : [item.id];
      setContextMenu({
        kind: 'media',
        x: e.clientX,
        y: e.clientY,
        item,
        targetIds,
        orderedItems,
      });
    },
    [selectedIds],
  );

  const handleContextMenuFolder = useCallback(
    (
      e: React.MouseEvent,
      target: {
        libraryId: number;
        folderPath: string;
        name: string;
        isRoot: boolean;
      },
    ) => {
      let isEffectiveLocked = false;
      let isUnlocked = false;
      if (target.isRoot || !target.folderPath) {
        const lib = folderTrees.find((t) => t.libraryId === target.libraryId);
        isEffectiveLocked = Boolean(lib?.isLocked);
        isUnlocked = Boolean(lib?.isUnlocked);
      } else {
        const found = findFolderNode(
          folderTrees,
          target.libraryId,
          target.folderPath,
        );
        isEffectiveLocked = Boolean(found?.node?.effectiveLocked);
        isUnlocked = Boolean(found?.node?.isUnlocked);
      }
      setContextMenu({
        kind: 'folder',
        x: e.clientX,
        y: e.clientY,
        ...target,
        isEffectiveLocked,
        isUnlocked,
      });
    },
    [folderTrees],
  );

  const openFolderPrivacy = useCallback(
    (libraryId: number, folderPath: string) => {
      const lib = folderTrees.find((t) => t.libraryId === libraryId);
      const libraryName = lib?.libraryName ?? `图库 #${libraryId}`;
      if (!folderPath) {
        setFolderPrivacyTarget({
          libraryId,
          libraryName,
          folderPath: '',
          folderName: libraryName,
          isExcluded: Boolean(lib?.isExcluded),
          isLocked: Boolean(lib?.isLocked),
          isUnlocked: Boolean(lib?.isUnlocked),
        });
        return;
      }
      const found = findFolderNode(folderTrees, libraryId, folderPath);
      setFolderPrivacyTarget({
        libraryId,
        libraryName,
        folderPath,
        folderName:
          found?.node?.name ??
          folderPath.split('/').pop() ??
          libraryName,
        isExcluded: Boolean(found?.node?.isExcluded),
        isLocked: Boolean(found?.node?.isLocked),
        isUnlocked: Boolean(found?.node?.isUnlocked),
      });
    },
    [folderTrees],
  );

  const handleLockFolder = useCallback(
    async (libraryId: number, folderPath: string) => {
      try {
        const res = await api.lockFolder({ libraryId, folderPath });
        refreshAfterPrivacyChange();
        setFolderTrees(res.libraries);
        setPrivacyRefreshNonce((n) => n + 1);
        setReloadToken((t) => t + 1);
        void refreshMetadata();
        showToast('已立即重新上锁该隐私文件夹');
      } catch (err) {
        showToast((err as Error).message || '上锁失败');
      }
    },
    [refreshAfterPrivacyChange, setFolderTrees, refreshMetadata, showToast],
  );

  const isViewingLockedFolder = useMemo(() => {
    if (section !== 'folderAlbum' || !activeFolder) return false;
    const lib = folderTrees.find((t) => t.libraryId === activeFolder.libraryId);
    if (!activeFolder.folderPath) return Boolean(lib?.isLocked);
    return Boolean(lib?.isLocked || currentFolderInfo?.node?.effectiveLocked);
  }, [section, activeFolder, folderTrees, currentFolderInfo]);

  const contextMenuView = useMemo(
    () =>
      buildContextMenuView({
        contextMenu,
        section,
        canEdit,
        isAdmin,
        isSelectionInLockedFolder: isViewingLockedFolder,
        onCloseMenu: () => setContextMenu(null),
        onOpenExport: (target) => {
          setExportTarget(target);
          setExportOpen(true);
        },
        onOpenShare: (target) => {
          setShareTarget(target);
          setShareOpen(true);
        },
        onOpenImport: (target) => {
          setImportDefaultTarget(target);
          setImportOpen(true);
        },
        onTriggerSidebarCreate: (libraryId, parentPath) =>
          setSidebarCreateTrigger({ libraryId, parentPath, nonce: Date.now() }),
        onTriggerSidebarRename: (libraryId, folderPath, currentName) =>
          setSidebarRenameTrigger({
            libraryId,
            folderPath,
            currentName,
            nonce: Date.now(),
          }),
        onOpenFolderPicker: setFolderPickerState,
        onOpenFolderPrivacy: openFolderPrivacy,
        onSelectFolderAlbum: (libraryId, folderPath) => {
          setSection('folderAlbum');
          setActiveFolder({ libraryId, folderPath });
          setActiveAlbumId(null);
          setActivePersonId(null);
          setActiveSmartAlbumId(null);
          setActiveTagPath(null);
        },
        onDeleteFolderAlbum: (libraryId, folderPath) =>
          void handleDeleteFolderAlbum(libraryId, folderPath),
        onRunBatch: runBatchOnIds,
        onRequestPurge: setPurgeTarget,
        onOpenLightbox: (item, orderedItems) => {
          openLightbox(item, orderedItems, {
            boundary: !['storage', 'semantic', 'duplicates'].includes(section),
          });
        },
        onOpenLightboxCrop: (item, orderedItems) => {
          openLightbox(item, orderedItems, {
            boundary: !['storage', 'semantic', 'duplicates'].includes(section),
            crop: true,
          });
        },
        onOpenCompare: (ids) => void openCompareForIds(ids),
        onOpenBatchDate: openBatchDateForIds,
        onPatchRotated: (media) => {
          loadedItemMapRef.current.set(media.id, media);
          patchSemanticMedia(media);
          mutationSeqRef.current += 1;
          setInlineMutation({
            seq: mutationSeqRef.current,
            type: 'patch',
            id: media.id,
            patch: {
              width: media.width,
              height: media.height,
              mtimeMs: media.mtimeMs,
              thumbhash: media.thumbhash,
              fileSize: media.fileSize,
            },
          });
          void refreshLightweightStatsAndTags();
        },
        onNotify: showToast,
      }),
    [
      contextMenu,
      section,
      canEdit,
      isAdmin,
      isViewingLockedFolder,
      openLightbox,
      runBatchOnIds,
      openBatchDateForIds,
      openCompareForIds,
      openFolderPrivacy,
      patchSemanticMedia,
      refreshLightweightStatsAndTags,
      showToast,
    ],
  );

  const activeFolderLockState = useMemo(() => {
    if (section !== 'folderAlbum' || !activeFolder) return null;
    const lib = folderTrees.find((t) => t.libraryId === activeFolder.libraryId);
    if (!lib) return null;
    if (!activeFolder.folderPath) {
      if (lib.isLocked && !lib.isUnlocked) {
        return {
          libraryId: lib.libraryId,
          libraryName: lib.libraryName,
          folderPath: '',
          lockedByPath: '',
        };
      }
      return null;
    }
    if (lib.isLocked && !lib.isUnlocked) {
      return {
        libraryId: lib.libraryId,
        libraryName: lib.libraryName,
        folderPath: activeFolder.folderPath,
        lockedByPath: '',
      };
    }
    const found = findFolderNode(
      folderTrees,
      activeFolder.libraryId,
      activeFolder.folderPath,
    );
    if (found?.node?.effectiveLocked && !found.node.isUnlocked) {
      return {
        libraryId: activeFolder.libraryId,
        libraryName: lib.libraryName,
        folderPath: activeFolder.folderPath,
        lockedByPath: found.node.lockedByPath ?? activeFolder.folderPath,
      };
    }
    return null;
  }, [section, activeFolder, folderTrees]);

  const showOnboarding =
    librariesLoaded &&
    libraries.length === 0 &&
    section !== 'trash' &&
    section !== 'duplicates' &&
    section !== 'map' &&
    section !== 'storage' &&
    section !== 'people' &&
    section !== 'semantic';

  const anyOverlayOpen =
    lightboxId !== null ||
    triageOpen ||
    settingsTab !== null ||
    folderPrivacyTarget !== null ||
    importOpen ||
    exportOpen ||
    shareOpen ||
    compareItems !== null ||
    batchDateState !== null ||
    smartAlbumModalState !== null ||
    folderPickerState !== null ||
    purgeTarget !== null;

  const folderAlbumHeaderSlot = (
    <FolderAlbumHeader
      section={section}
      sectionTitle={sectionTitle}
      debouncedSearch={debouncedSearch}
      memories={memories}
      memoriesFallback={memoriesFallback}
      currentAlbumNode={currentAlbumNode}
      activeFolder={activeFolder}
      folderTrees={folderTrees}
      currentFolderNode={currentFolderInfo?.node ?? null}
      canEdit={canEdit}
      isAdmin={isAdmin}
      canShareAlbum={canShareAlbum}
      onSelectFolder={setActiveFolder}
      onOpenLightbox={(item, list) => {
        openLightbox(item, list, { boundary: false });
      }}
      onOpenInboxTriage={() => setTriageOpen(true)}
      inboxCount={stats?.inboxCount ?? 0}
      onExportCurrent={openExportForCurrentView}
      onShareAlbum={(albumId, name) => {
        setShareTarget({ shareType: 'album', albumId, defaultTitle: name });
        setShareOpen(true);
      }}
      onShareFolder={(libraryId, folderPath, title) => {
        setShareTarget({
          shareType: 'folder',
          libraryId,
          folderPath,
          defaultTitle: title,
        });
        setShareOpen(true);
      }}
      onOpenFolderPrivacy={openFolderPrivacy}
      onLockFolder={(libId, fp) => void handleLockFolder(libId, fp)}
      onCreateFolderAlbum={handleCreateFolderAlbum}
      onMoveMediaToFolder={handleMoveMediaToFolder}
      onContextMenuFolder={handleContextMenuFolder}
    />
  );

  if (!authChecked) {
    return (
      <div className="h-screen flex items-center justify-center bg-white dark:bg-[#0f1115] text-xs text-zinc-400">
        正在连接 自己用的一个相册...
      </div>
    );
  }

  if (authStatus && authStatus.authRequired && !authStatus.authenticated) {
    return (
      <AdminLoginGate
        authStatus={authStatus}
        onUnlocked={(st) => {
          clearSensitiveClientState(true);
          resetRealtimeState();
          setAuthStatus(st);
        }}
      />
    );
  }

  const handleLogout = async () => {
    try {
      const res = await api.logoutAdmin();
      clearSensitiveClientState(true);
      resetRealtimeState();
      setAuthStatus(res.status);
      setSettingsTab(null);
      showToast('已退出登录');
    } catch {
      // ignore
    }
  };

  return (
    <div className="h-screen flex bg-white dark:bg-[#0f1115] text-zinc-900 dark:text-zinc-100 overflow-hidden">
      <Sidebar
        openMobile={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        section={section}
        activeFolder={activeFolder}
        activeAlbumId={activeAlbumId}
        activeSmartAlbumId={activeSmartAlbumId}
        activeTagPath={activeTagPath}
        stats={stats}
        folderTrees={folderTrees}
        albums={albums}
        smartAlbums={smartAlbums}
        tags={tags}
        scan={scan}
        aiStatus={aiStatus}
        authStatus={authStatus}
        darkMode={darkMode}
        onToggleDark={() =>
          updatePreferences({ themeMode: darkMode ? 'light' : 'dark' })
        }
        onSelectSection={(s) => {
          setSection(s);
          setActiveFolder(null);
          setActiveAlbumId(null);
          setActivePersonId(null);
          setActiveSmartAlbumId(null);
          setActiveTagPath(null);
        }}
        onSelectSmartAlbum={(id) => {
          setSection('smartAlbum');
          setActiveSmartAlbumId(id);
          setActiveFolder(null);
          setActiveAlbumId(null);
          setActivePersonId(null);
          setActiveTagPath(null);
        }}
        onCreateSmartAlbum={() => setSmartAlbumModalState({ editing: null })}
        onEditSmartAlbum={(sa) => setSmartAlbumModalState({ editing: sa })}
        onDeleteSmartAlbum={async (id) => {
          try {
            const res = await api.deleteSmartAlbum(id);
            setSmartAlbums(res.smartAlbums);
            if (section === 'smartAlbum' && activeSmartAlbumId === id) {
              setSection('all');
              setActiveSmartAlbumId(null);
            }
            showToast('已删除智能相册');
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onSelectFolderAlbum={(libraryId, folderPath) => {
          setSection('folderAlbum');
          setActiveFolder({ libraryId, folderPath });
          setActiveAlbumId(null);
          setActivePersonId(null);
          setActiveSmartAlbumId(null);
          setActiveTagPath(null);
        }}
        onCreateFolderAlbum={handleCreateFolderAlbum}
        onRenameFolderAlbum={handleRenameFolderAlbum}
        onMoveFolderAlbum={handleMoveFolderAlbum}
        onDeleteFolderAlbum={handleDeleteFolderAlbum}
        onMoveMediaToFolder={(ids, libId, fp) =>
          handleMoveMediaToFolder(ids, libId, fp, 'move')
        }
        onShareFolderAlbum={(libraryId, folderPath, title) => {
          setShareTarget({
            shareType: 'folder',
            libraryId,
            folderPath,
            defaultTitle: title,
          });
          setShareOpen(true);
        }}
        onExportFolderAlbum={(libraryId, folderPath, title) => {
          setExportTarget({
            label: `相册文件夹：${folderPath || title}`,
            scope: 'folder',
            libraryId,
            folderPath,
            includeSubfolders: true,
            defaultZipName: title,
          });
          setExportOpen(true);
        }}
        onContextMenuFolder={handleContextMenuFolder}
        externalCreateTarget={sidebarCreateTrigger}
        externalRenameTarget={sidebarRenameTrigger}
        onSelectAlbum={(albumId) => {
          setSection('album');
          setActiveAlbumId(albumId);
          setActiveFolder(null);
          setActivePersonId(null);
          setActiveSmartAlbumId(null);
          setActiveTagPath(null);
        }}
        onCreateAlbum={async (name, parentId) => {
          try {
            const res = await api.createAlbum(name, parentId);
            setAlbums(res.albums);
            showToast(`已创建精选集「${name}」`);
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onRenameAlbum={async (albumId, name) => {
          try {
            const res = await api.updateAlbum(albumId, { name });
            setAlbums(res.albums);
            showToast(`已重命名为「${name}」`);
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onDeleteAlbum={async (albumId) => {
          if (!confirm('确认删除此虚拟精选集吗？（不会删除硬盘上的任何照片文件）')) {
            return;
          }
          try {
            const res = await api.deleteAlbum(albumId);
            setAlbums(res.albums);
            if (section === 'album' && activeAlbumId === albumId) {
              setSection('all');
              setActiveAlbumId(null);
            }
            void refreshLightweightStatsAndTags();
            showToast('已删除虚拟精选集');
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onAddMediaToAlbum={async (albumId, mediaIds) => {
          try {
            const res = await api.addAlbumMedia(albumId, mediaIds);
            setAlbums(res.albums);
            setSelectedIds(new Set());
            void refreshLightweightStatsAndTags();
            showToast(`已将 ${mediaIds.length} 项加入精选集`);
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onShareAlbum={(albumId, title) => {
          setShareTarget({
            shareType: 'album',
            albumId,
            defaultTitle: title,
          });
          setShareOpen(true);
        }}
        onSelectTag={(p) => {
          setSection('tag');
          setActiveTagPath(p);
          setActiveFolder(null);
          setActiveAlbumId(null);
          setActivePersonId(null);
          setActiveSmartAlbumId(null);
        }}
        onCreateTag={async (p) => {
          try {
            const res = await api.createTag(p);
            setTags(res.tags);
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onRenameTag={async (id, newPath) => {
          try {
            const prevTag = tags.find((t) => t.id === id);
            const cleanNew = newPath.trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
            const res = await api.updateTag(id, { path: cleanNew });
            setTags(res.tags);
            if (section === 'tag' && activeTagPath && prevTag) {
              if (activeTagPath === prevTag.path) {
                setActiveTagPath(cleanNew);
              } else if (activeTagPath.startsWith(`${prevTag.path}/`)) {
                setActiveTagPath(`${cleanNew}${activeTagPath.slice(prevTag.path.length)}`);
              }
            }
            showToast(`标签已更新为 #${cleanNew}`);
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onDeleteTag={async (id) => {
          try {
            const prevTag = tags.find((t) => t.id === id);
            const res = await api.deleteTag(id);
            setTags(res.tags);
            if (
              section === 'tag' &&
              activeTagPath &&
              prevTag &&
              (activeTagPath === prevTag.path ||
                activeTagPath.startsWith(`${prevTag.path}/`))
            ) {
              setSection('all');
              setActiveTagPath(null);
            }
            void refreshLightweightStatsAndTags();
            showToast('已删除标签');
          } catch (err) {
            showToast((err as Error).message);
          }
        }}
        onOpenImport={() => setImportOpen(true)}
        onOpenExport={openExportForCurrentView}
        onOpenSettings={(tab) => openSettings(tab ?? (isAdmin ? 'ai' : 'appearance'))}
        onOpenFolderPrivacy={openFolderPrivacy}
        onLogout={() => void handleLogout()}
      />

      <main className="flex-1 flex flex-col min-w-0 h-full">
        <TopBar
          title={sectionTitle}
          totalCount={totalCount}
          section={section}
          activeFolder={activeFolder}
          includeSubfolders={includeSubfolders}
          onToggleIncludeSubfolders={() => setIncludeSubfolders((v) => !v)}
          search={searchInput}
          onSearchChange={setSearchInput}
          searchMode={searchMode}
          onSearchModeChange={(nextMode) => {
            setSearchMode(nextMode);
            if (nextMode === 'semantic') {
              setSection('semantic');
              if (searchInput.trim()) {
                void runSemanticSearch({ query: searchInput });
              }
            } else if (section === 'semantic') {
              setSection('all');
            }
          }}
          onRunSemanticSearch={(query) => void runSemanticSearch({ query })}
          mediaTypeFilter={mediaTypeFilter}
          onMediaTypeChange={setMediaTypeFilter}
          minRating={minRating}
          onMinRatingChange={setMinRating}
          screenshotsOnly={screenshotsOnly}
          onScreenshotsOnlyChange={setScreenshotsOnly}
          density={density}
          onDensityChange={setDensity}
          selectedCount={selectedIds.size}
          onClearSelection={() => setSelectedIds(new Set())}
          onBatchAction={handleBatchAction}
          onMoveSelectionToFolder={(libId, fp, mode) =>
            handleMoveMediaToFolder(Array.from(selectedIds), libId, fp, mode)
          }
          onCreateFolderAndMoveSelection={async (
            libId,
            parentPath,
            newName,
            mode,
          ) => {
            try {
              const created = await api.createFolderAlbum(
                libId,
                parentPath,
                newName,
              );
              setFolderTrees(created.libraries);
              await handleMoveMediaToFolder(
                Array.from(selectedIds),
                created.libraryId,
                created.folderPath,
                mode,
              );
            } catch (err) {
              showToast((err as Error).message || '新建并移动失败');
            }
          }}
          onShareSelection={() => {
            setShareTarget({
              shareType: 'selection',
              mediaIds: Array.from(selectedIds),
              defaultTitle: `精选照片分享 (${selectedIds.size}项)`,
            });
            setShareOpen(true);
          }}
          onExportSelection={() => {
            const ids = Array.from(selectedIds);
            setExportTarget({
              label: `已选中的 ${ids.length} 项照片/视频`,
              scope: 'selection',
              mediaIds: ids,
              defaultZipName: `精选导出_${ids.length}项`,
            });
            setExportOpen(true);
          }}
          onCompareSelection={() =>
            void openCompareForIds(Array.from(selectedIds))
          }
          onBatchDateSelection={() =>
            openBatchDateForIds(Array.from(selectedIds))
          }
          onSaveSmartAlbum={() =>
            setSmartAlbumModalState({
              editing: null,
              initialFilter: baseFilter,
            })
          }
          onOpenImport={() => setImportOpen(true)}
          onOpenInboxTriage={() => setTriageOpen(true)}
          onOpenExportCurrent={openExportForCurrentView}
          onRequestPurgeSelected={() => setPurgeTarget(Array.from(selectedIds))}
          onScanAll={() => {
            void api.scanAll();
            showToast('已开始增量扫描所有目录');
          }}
          onOpenMobileSidebar={() => setMobileMenuOpen(true)}
          folderTrees={folderTrees}
          albums={albums}
          tags={tags}
          userRole={userRole}
          isAdmin={isAdmin}
          isSelectionInLockedFolder={isViewingLockedFolder}
        />

        <ErrorBoundary
          compact
          key={section}
          title="当前视图渲染出错"
          onReset={() => setReloadToken((t) => t + 1)}
        >
        {showOnboarding ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <img
              src="/icon.svg?v=2"
              alt="自己用的一个相册"
              className="w-20 h-20 rounded-3xl shadow-lg mb-5"
            />
            {isAdmin ? (
              <>
                <h2 className="text-xl font-bold">
                  欢迎使用「自己用的一个相册」
                </h2>
                <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-2 max-w-md leading-relaxed">
                  选择电脑或外接硬盘里的照片文件夹后，左侧会自动按真实文件夹建立树状相册；导入自动查重、拖拽或按钮移动照片直接同步硬盘目录，也支持跨目录虚拟精选集与一键打包导出。
                </p>
                <button
                  type="button"
                  onClick={() => openSettings('libraries')}
                  className="mt-6 px-6 py-3 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium shadow-md flex items-center gap-2 transition-colors"
                >
                  <FolderPlus className="w-4 h-4" />
                  添加第一个本地照片文件夹
                </button>
              </>
            ) : (
              <>
                <h2 className="text-xl font-bold">当前账号暂无可访问的相册图库</h2>
                <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-2 max-w-md leading-relaxed">
                  请联系相册管理员添加本地照片目录，或在「安全与成员」中为当前账号开启对应的图库目录访问权限。
                </p>
              </>
            )}
          </div>
        ) : section === 'map' ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                正在加载地图视图...
              </div>
            }
          >
            <MapView
              onExportFilter={rememberMapFilter}
              onBucketsLoaded={rememberTimeline}
              baseFilter={baseFilter}
              density={density}
              reloadToken={reloadToken}
              inlineMutation={inlineMutation}
              selectedIds={selectedIds}
              keyboardSelectionEnabled={!anyOverlayOpen}
              basemap={preferences.mapBasemap}
              customTileUrl={preferences.mapCustomTileUrl}
              onChangeBasemap={(mode) =>
                updatePreferences({ mapBasemap: mode })
              }
              onOpenMapSettings={() => openSettings('appearance')}
              onToggleSelect={handleToggleSelect}
              onSelectMultiple={handleSelectMultiple}
              onReplaceSelection={setSelectedIds}
              onClearSelection={() => setSelectedIds(new Set())}
              onLoadedItemsChange={handleLoadedItemsChange}
              onOpenLightbox={(item, list) => {
                openLightbox(item, list, { boundary: true });
              }}
              onContextMenuTile={handleContextMenuTile}
              onTotalCountChange={setTotalCount}
            />
          </Suspense>
        ) : section === 'people' ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                正在加载人物相册...
              </div>
            }
          >
            <PeopleView
              onBucketsLoaded={rememberTimeline}
              aiStatus={aiStatus}
              activePersonId={activePersonId}
              onSelectPerson={setActivePersonId}
              baseFilter={baseFilter}
              density={density}
              reloadToken={reloadToken}
              inlineMutation={inlineMutation}
              selectedIds={selectedIds}
              keyboardSelectionEnabled={!anyOverlayOpen}
              onToggleSelect={handleToggleSelect}
              onSelectMultiple={handleSelectMultiple}
              onReplaceSelection={setSelectedIds}
              onClearSelection={() => setSelectedIds(new Set())}
              onLoadedItemsChange={handleLoadedItemsChange}
              onOpenLightbox={(item, list) => {
                openLightbox(item, list, { boundary: true });
              }}
              onContextMenuTile={handleContextMenuTile}
              onTotalCountChange={setTotalCount}
              onOpenAiModal={() => openSettings('ai')}
              onNotify={showToast}
              onRefreshAiStatus={() => {
                void api
                  .getAiStatus()
                  .then(setAiStatus)
                  .catch(() => undefined);
              }}
              readOnly={!canEdit}
              isAdmin={isAdmin}
            />
          </Suspense>
        ) : section === 'semantic' ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                正在加载语义搜图...
              </div>
            }
          >
            <SemanticSearchView
              query={semanticQuery}
              similarSourceItem={semanticSourceItem}
              result={semanticResult}
              loading={semanticLoading}
              error={semanticError}
              aiStatus={aiStatus}
              selectedIds={selectedIds}
              onToggleSelect={handleToggleSelect}
              onQuickQuery={(query) => {
                setSearchInput(query);
                void runSemanticSearch({ query });
              }}
              onOpenLightbox={(item, list) => {
                openLightbox(item, list, { boundary: false });
              }}
              onContextMenuTile={handleContextMenuTile}
              onOpenAiModal={() => openSettings('ai')}
              onClear={() => {
                setSearchMode('keyword');
                setSection('all');
              }}
            />
          </Suspense>
        ) : section === 'storage' ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                正在加载空间分析...
              </div>
            }
          >
            <StorageView
              onExportIds={rememberExportIds}
              reloadToken={reloadToken}
              onTrashIds={async (ids) => {
                try {
                  await api.batchMedia({ mediaIds: ids, action: 'trash' });
                  setReloadToken((t) => t + 1);
                  void refreshMetadata();
                  showToast(`已将 ${ids.length} 个大文件移入回收站`);
                } catch (err) {
                  showToast((err as Error).message || '移入回收站失败');
                  throw err;
                }
              }}
              onOpenLightbox={(item, list) => {
                openLightbox(item, list, { boundary: false });
              }}
              onTotalCountChange={setTotalCount}
              readOnly={!canEdit}
              isAdmin={isAdmin}
              onNotify={showToast}
              onReloadRequest={() => {
                setReloadToken((t) => t + 1);
                void refreshMetadata();
              }}
            />
          </Suspense>
        ) : section === 'trash' ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                正在加载回收站...
              </div>
            }
          >
            <TrashView
              onBucketsLoaded={rememberTimeline}
              stats={stats}
              baseFilter={baseFilter}
              density={density}
              reloadToken={reloadToken}
              inlineMutation={inlineMutation}
              selectedIds={selectedIds}
              keyboardSelectionEnabled={!anyOverlayOpen}
              onToggleSelect={handleToggleSelect}
              onSelectMultiple={handleSelectMultiple}
              onReplaceSelection={setSelectedIds}
              onClearSelection={() => setSelectedIds(new Set())}
              onLoadedItemsChange={handleLoadedItemsChange}
              onOpenLightbox={(item, list) => {
                openLightbox(item, list, { boundary: true });
              }}
              onContextMenuTile={handleContextMenuTile}
              onTotalCountChange={setTotalCount}
              onRestoreAll={async () => {
                const res = await api.batchMedia({
                  mediaIds: 'all_trashed',
                  action: 'restore',
                });
                setStats(res.stats);
                setReloadToken((t) => t + 1);
                void refreshMetadata();
                showTrashRestoreResult(res);
              }}
              onPurgeConfirm={handlePurgeConfirm}
              purgeTarget={purgeTarget}
              onSetPurgeTarget={setPurgeTarget}
              userRole={userRole}
              isAdmin={isAdmin}
            />
          </Suspense>
        ) : section === 'duplicates' ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
                正在加载重复查重...
              </div>
            }
          >
            <DuplicatesView
              onExportIds={rememberExportIds}
              reloadToken={reloadToken}
              onTrashIds={async (ids) => {
                try {
                  await api.batchMedia({ mediaIds: ids, action: 'trash' });
                  setReloadToken((t) => t + 1);
                  void refreshMetadata();
                  showToast(`已将 ${ids.length} 个项目移入回收站`);
                } catch (err) {
                  showToast((err as Error).message || '移入回收站失败');
                  throw err;
                }
              }}
              onOpenLightbox={(item, list) => {
                openLightbox(item, list, { boundary: false });
              }}
              onCompareItems={(items) => setCompareItems(items)}
              onTotalCountChange={setTotalCount}
              readOnly={!canEdit}
            />
          </Suspense>
        ) : activeFolderLockState ? (
          <LockedFolderGate
            libraryId={activeFolderLockState.libraryId}
            libraryName={activeFolderLockState.libraryName}
            folderPath={activeFolderLockState.folderPath}
            lockedByPath={activeFolderLockState.lockedByPath}
            isAdmin={isAdmin}
            onUnlocked={(nextLibraries) => {
              setFolderTrees(nextLibraries);
              setPrivacyRefreshNonce((n) => n + 1);
              setReloadToken((t) => t + 1);
              void refreshMetadata();
              showToast('已解锁隐私文件夹');
            }}
            onOpenManagePrivacy={
              isAdmin
                ? () =>
                    openFolderPrivacy(
                      activeFolderLockState.libraryId,
                      activeFolderLockState.lockedByPath,
                    )
                : undefined
            }
          />
        ) : (
          <VirtualTimeline
            filter={baseFilter}
            density={density}
            reloadToken={reloadToken}
            inlineMutation={inlineMutation}
            selectedIds={selectedIds}
            keyboardSelectionEnabled={!anyOverlayOpen}
            onToggleSelect={handleToggleSelect}
            onSelectMultiple={handleSelectMultiple}
            onReplaceSelection={setSelectedIds}
            onClearSelection={handleClearSelection}
            onLoadedItemsChange={handleLoadedItemsChange}
            onOpenLightbox={handleOpenTimelineLightbox}
            onContextMenuTile={handleContextMenuTile}
            onBucketsLoaded={rememberTimeline}
            onTotalCountChange={setTotalCount}
            initialAnchor={restoredAnchor}
            onAnchorChange={handleTimelineAnchorChange}
            revealMedia={revealMedia}
            granularity={preferences.timelineGranularity}
            onGranularityChange={handleGranularityChange}
            headerSlot={folderAlbumHeaderSlot}
            emptyTitle={
              section === 'inbox'
                ? '太棒了！待整理收件箱已清空'
                : section === 'folderAlbum'
                  ? '此相册文件夹暂无直属照片'
                  : section === 'album'
                    ? '此虚拟精选集暂无照片'
                    : '当前视图暂无照片或视频'
            }
            emptySubtitle={
              section === 'inbox'
                ? '所有照片均已归入精选集、贴标签或打分收藏'
                : section === 'folderAlbum'
                  ? '可直接把照片拖拽到左侧此文件夹，或点击「导入照片(查重)」导入到这里'
                  : section === 'album'
                    ? '可在浏览照片时直接拖拽照片到左侧此精选集，或选中后点击顶部「精选集」'
                    : '尝试清空搜索框或切换筛选条件'
            }
          />
        )}
        </ErrorBoundary>
      </main>

      {selectedIds.size > 0 ? (
        <MobileSelectionBar
          selectedCount={selectedIds.size}
          section={section}
          activeFolder={activeFolder}
          folderTrees={folderTrees}
          albums={albums}
          tags={tags}
          userRole={userRole}
          isAdmin={isAdmin}
          isSelectionInLockedFolder={isViewingLockedFolder}
          onBatchAction={handleBatchAction}
          onMoveSelectionToFolder={(libId, fp, mode) =>
            handleMoveMediaToFolder(Array.from(selectedIds), libId, fp, mode)
          }
          onCreateFolderAndMoveSelection={async (
            libId,
            parentPath,
            newName,
            mode,
          ) => {
            try {
              const created = await api.createFolderAlbum(
                libId,
                parentPath,
                newName,
              );
              setFolderTrees(created.libraries);
              await handleMoveMediaToFolder(
                Array.from(selectedIds),
                created.libraryId,
                created.folderPath,
                mode,
              );
            } catch (err) {
              showToast((err as Error).message || '新建并移动失败');
            }
          }}
          onExportSelection={() => {
            const ids = Array.from(selectedIds);
            setExportTarget({
              label: `已选中的 ${ids.length} 项照片/视频`,
              scope: 'selection',
              mediaIds: ids,
              defaultZipName: `精选导出_${ids.length}项`,
            });
            setExportOpen(true);
          }}
          onShareSelection={() => {
            setShareTarget({
              shareType: 'selection',
              mediaIds: Array.from(selectedIds),
              defaultTitle: `精选照片分享 (${selectedIds.size}项)`,
            });
            setShareOpen(true);
          }}
          onCompareSelection={() =>
            void openCompareForIds(Array.from(selectedIds))
          }
          onBatchDateSelection={() =>
            openBatchDateForIds(Array.from(selectedIds))
          }
          onRequestPurgeSelected={() => setPurgeTarget(Array.from(selectedIds))}
        />
      ) : (
        <MobileNav
          section={section}
          stats={stats}
          onSelectSection={(s) => {
            if (s === 'folderAlbum') {
              setSection('folderAlbum');
              if (!activeFolder && folderTrees[0]) {
                setActiveFolder({
                  libraryId: folderTrees[0].libraryId,
                  folderPath: '',
                });
              }
            } else {
              setSection(s);
              setActiveFolder(null);
            }
            setActiveAlbumId(null);
            setActivePersonId(null);
            setActiveSmartAlbumId(null);
            setActiveTagPath(null);
          }}
          onOpenMenu={() => setMobileMenuOpen(true)}
        />
      )}

      <Suspense fallback={null}>
        {triageOpen && (
          <ErrorBoundary
            title="快速挑片遇到异常"
            onReset={() => setTriageOpen(false)}
          >
            <MobileTriageModal
              open={triageOpen}
              filter={baseFilter}
              folderTrees={folderTrees}
              onClose={() => setTriageOpen(false)}
              onChanged={() => {
                setReloadToken((t) => t + 1);
                void refreshMetadata();
              }}
              onMoveToFolder={handleMoveMediaToFolder}
              onCreateFolderAlbum={handleCreateFolderAlbum}
              onNotify={showToast}
            />
          </ErrorBoundary>
        )}
        {lightboxId !== null && (
          <ErrorBoundary
            title="大图预览遇到异常"
            onReset={() => setLightboxId(null)}
          >
          <Lightbox
            items={lightboxItems}
            currentId={lightboxId}
            onClose={() => {
              const closingId = lightboxIdRef.current;
              setLightboxInitialCrop(false);
              setLightboxId(null);
              triggerRevealFromLightbox(closingId);
            }}
            onChangeId={setLightboxId}
            initialCropOpen={lightboxInitialCrop}
            onClearInitialCrop={() => setLightboxInitialCrop(false)}
            onNearBoundary={
              lightboxBoundaryEnabled ? handleLightboxNearBoundary : undefined
            }
            onItemCreated={(created, sourceId) => {
              loadedItemMapRef.current.set(created.id, created);
              setLightboxItems((prev) => [
                created,
                ...prev.filter((it) => it.id !== created.id),
              ]);
              setLightboxId(current => current === sourceId ? created.id : current);
            }}
            onItemPatched={(updated) => {
              loadedItemMapRef.current.set(updated.id, updated);
              setLightboxItems((prev) =>
                prev.map((it) =>
                  it.id === updated.id ? { ...it, ...updated } : it,
                ),
              );
              patchSemanticMedia(updated);
              mutationSeqRef.current += 1;
              setInlineMutation({
                seq: mutationSeqRef.current,
                type: 'patch',
                id: updated.id,
                patch: {
                  isFavorite: updated.isFavorite,
                  rating: updated.rating,
                  isOrganized: updated.isOrganized,
                  estimatedDate: updated.estimatedDate,
                  takenAt: updated.takenAt,
                  takenAtTs: updated.takenAtTs,
                  monthBucket: updated.monthBucket,
                  dayBucket: updated.dayBucket,
                  width: updated.width,
                  height: updated.height,
                  mtimeMs: updated.mtimeMs,
                  thumbhash: updated.thumbhash,
                  fileSize: updated.fileSize,
                },
              });
            }}
            onItemTrashed={(id) => {
              const trashedItem =
                lightboxItems.find((it) => it.id === id) ??
                loadedItemMapRef.current.get(id);
              loadedItemMapRef.current.delete(id);
              setSelectedIds((prev) => {
                if (!prev.has(id)) return prev;
                const next = new Set(prev);
                next.delete(id);
                return next;
              });
              setLightboxItems((prev) => prev.filter((it) => it.id !== id));
              removeSemanticMedia(id);
              mutationSeqRef.current += 1;
              setInlineMutation({
                seq: mutationSeqRef.current,
                type: 'remove',
                id,
                monthBucket: trashedItem?.monthBucket,
              });
              setTotalCount((c) => Math.max(0, c - 1));
            }}
            onNotify={showToast}
            onMoveToFolder={async (mediaId, libId, fp) => {
              await handleMoveMediaToFolder([mediaId], libId, fp, 'move');
            }}
            onSetFolderCover={async (libId, fp, mediaId) => {
              try {
                const res = await api.setFolderAlbumCover(libId, fp, mediaId);
                setFolderTrees(res.libraries);
                showToast('已将该照片设为相册文件夹封面');
              } catch (err) {
                showToast((err as Error).message);
              }
            }}
            onJumpToPerson={handleJumpToPerson}
            onFindVisualSimilar={(source) => void runSemanticSearch({ source })}
            onMutated={(opts) => {
              // Reload view if item sort order/filter membership may have changed
              const filterMayExclude =
                section === 'favorites' ||
                section === 'inbox' ||
                section === 'smartAlbum' ||
                section === 'album' ||
                section === 'tag' ||
                section === 'people' ||
                section === 'storage' ||
                section === 'duplicates' ||
                minRating > 0 ||
                Boolean(debouncedSearch) ||
                Boolean(opts?.structural);
              if (filterMayExclude) {
                setReloadToken((t) => t + 1);
              }
              void refreshLightweightStatsAndTags();
            }}
            folderTrees={folderTrees}
            albums={albums}
            tags={tags}
            readOnly={!canEdit || section === 'trash'}
            defaultSlideshowIntervalSec={preferences.slideshowIntervalSec}
            defaultShowFaceBoxes={preferences.showFaceBoxesDefault}
            onSlideshowIntervalChange={(sec) =>
              updatePreferences({ slideshowIntervalSec: sec })
            }
          />
          </ErrorBoundary>
        )}

        {settingsTab !== null && (
          <SettingsModal
            open={settingsTab !== null}
            initialTab={settingsTab}
            onClose={() => setSettingsTab(null)}
            isAdmin={isAdmin}
            userRole={userRole}
            authStatus={authStatus}
            libraries={libraries}
            folderTrees={folderTrees}
            aiStatus={aiStatus}
            density={density}
            preferences={preferences}
            privacyRefreshNonce={privacyRefreshNonce}
            onUpdatePreferences={updatePreferences}
            onDensityChange={setDensity}
            onAiStatusUpdated={setAiStatus}
            onLibrariesChanged={() => {
              setReloadToken((t) => t + 1);
              void refreshMetadata();
            }}
            onOpenFolderPrivacy={openFolderPrivacy}
            onJumpToFolder={(libraryId, folderPath) => {
              setSection('folderAlbum');
              setActiveFolder({ libraryId, folderPath });
              setActiveAlbumId(null);
              setActivePersonId(null);
              setActiveSmartAlbumId(null);
              setActiveTagPath(null);
            }}
            onFolderTreesUpdated={(nextLibraries) => {
              refreshAfterPrivacyChange();
              setFolderTrees(nextLibraries);
              setReloadToken((t) => t + 1);
              void refreshMetadata();
            }}
            onAuthUpdated={(st) => {
              setAuthStatus(st);
              showToast('安全与成员配置已更新');
            }}
            onLogout={() => void handleLogout()}
            onRestored={() => {
              setReloadToken((t) => t + 1);
              void refreshMetadata();
            }}
            onNotify={showToast}
          />
        )}

        {importOpen && (
          <ImportModal
            open={importOpen}
            folderTrees={folderTrees}
            defaultTarget={importDefaultTarget ?? activeFolder}
            onClose={() => {
              setImportOpen(false);
              setImportDefaultTarget(null);
            }}
            onImported={() => {
              setReloadToken((t) => t + 1);
              void refreshMetadata();
            }}
            onOpenSetup={() => openSettings('libraries')}
            isAdmin={isAdmin}
          />
        )}

        {exportOpen && (
          <ExportModal
            open={exportOpen}
            target={exportTarget}
            onClose={() => setExportOpen(false)}
            isAdmin={isAdmin}
          />
        )}

        {shareOpen && (
          <ShareModal
            open={shareOpen}
            target={shareTarget}
            authStatus={authStatus}
            onOpenSecurity={() => {
              setShareOpen(false);
              openSettings('security');
            }}
            onClose={() => setShareOpen(false)}
          />
        )}

        {folderPickerState !== null && (
          <FolderPickerModal
            open={folderPickerState !== null}
            title={
              folderPickerState?.kind === 'moveFolder'
                ? `移动文件夹「${folderPickerState.name}」`
                : folderPickerState?.title ?? '选择目标相册文件夹'
            }
            subtitle={
              folderPickerState?.kind === 'moveFolder'
                ? '将会在硬盘上将整个目录及其照片一起搬迁到所选父文件夹下'
                : folderPickerState?.kind === 'copyMedia'
                  ? '保留原图，在目标文件夹新建一份副本'
                  : '将在硬盘上把原文件（及关联实况视频）移动到目标文件夹'
            }
            confirmLabel={
              folderPickerState?.kind === 'copyMedia'
                ? '确认复制到此处'
                : '确认移动到此处'
            }
            folderTrees={folderTrees}
            excludeFolder={
              folderPickerState?.kind === 'moveFolder'
                ? {
                    libraryId: folderPickerState.libraryId,
                    folderPath: folderPickerState.folderPath,
                  }
                : undefined
            }
            onCreateFolder={handleCreateFolderAlbum}
            onConfirm={async (targetLibId, targetPath) => {
              if (!folderPickerState) return;
              if (folderPickerState.kind === 'moveFolder') {
                await handleMoveFolderAlbum(
                  folderPickerState.libraryId,
                  folderPickerState.folderPath,
                  targetLibId,
                  targetPath,
                  true,
                );
              } else {
                await handleMoveMediaToFolder(
                  folderPickerState.mediaIds,
                  targetLibId,
                  targetPath,
                  folderPickerState.kind === 'copyMedia' ? 'copy' : 'move',
                  true,
                );
              }
            }}
            onClose={() => setFolderPickerState(null)}
          />
        )}

        {compareItems !== null && (
          <CompareModal
            open={compareItems !== null}
            items={compareItems ?? []}
            onClose={() => setCompareItems(null)}
            readOnly={!canEdit}
            onKeepOnly={async (_keepId, trashIds) => {
              if (trashIds.length > 0) {
                await api.batchMedia({ mediaIds: trashIds, action: 'trash' });
                setReloadToken((t) => t + 1);
                void refreshMetadata();
                showToast(`已保留最佳照片，并将 ${trashIds.length} 张移入回收站`);
              }
              setCompareItems(null);
              setSelectedIds(new Set());
            }}
            onTrashSingle={async (id) => {
              await api.batchMedia({ mediaIds: [id], action: 'trash' });
              setReloadToken((t) => t + 1);
              void refreshMetadata();
              setCompareItems((prev) => {
                if (!prev) return null;
                const next = prev.filter((x) => x.id !== id);
                return next.length > 0 ? next : null;
              });
              showToast('已移入回收站');
            }}
            onToggleFavorite={async (item) => {
              const updated = await api.updateMedia(item.id, {
                isFavorite: !item.isFavorite,
              });
              setCompareItems((prev) =>
                prev
                  ? prev.map((it) =>
                      it.id === item.id ? { ...it, ...updated } : it,
                    )
                  : null,
              );
              mutationSeqRef.current += 1;
              setInlineMutation({
                seq: mutationSeqRef.current,
                type: 'patch',
                id: updated.id,
                patch: { isFavorite: updated.isFavorite },
              });
              void refreshMetadata();
            }}
          />
        )}

        {batchDateState !== null && (
          <BatchDateModal
            open={batchDateState !== null}
            mediaIds={batchDateState?.mediaIds ?? []}
            sampleItem={batchDateState?.sampleItem}
            onClose={() => setBatchDateState(null)}
            onSaved={(affected) => {
              setReloadToken((t) => t + 1);
              setSelectedIds(new Set());
              void refreshMetadata();
              showToast(`已更新 ${affected} 项的日期或地点`);
            }}
          />
        )}

        {smartAlbumModalState !== null && (
          <SmartAlbumModal
            open={smartAlbumModalState !== null}
            editing={smartAlbumModalState?.editing ?? null}
            initialFilter={smartAlbumModalState?.initialFilter}
            tags={tags}
            onClose={() => setSmartAlbumModalState(null)}
            onSaved={(list, createdId) => {
              setSmartAlbums(list);
              if (createdId) {
                setSection('smartAlbum');
                setActiveSmartAlbumId(createdId);
                setActiveFolder(null);
                setActiveAlbumId(null);
                setActivePersonId(null);
                setActiveTagPath(null);
              } else {
                setReloadToken((t) => t + 1);
              }
              showToast('已保存智能相册规则');
            }}
          />
        )}
      </Suspense>

      {folderPrivacyTarget !== null && (
        <FolderPrivacyModal
          open={folderPrivacyTarget !== null}
          target={folderPrivacyTarget}
          onClose={() => setFolderPrivacyTarget(null)}
          onUpdated={({ libraries: nextLibraries }) => {
            refreshAfterPrivacyChange();
            setFolderTrees(nextLibraries);
            setPrivacyRefreshNonce((n) => n + 1);
            setReloadToken((t) => t + 1);
            void refreshMetadata();
          }}
          onNotify={showToast}
        />
      )}

      {contextMenu && contextMenuView && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          header={contextMenuView.header}
          entries={contextMenuView.entries}
          onClose={() => setContextMenu(null)}
        />
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-16 md:bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-medium shadow-xl"
        >
          {toast}
        </div>
      )}
    </div>
  );
}

export default MainAlbumApp;
