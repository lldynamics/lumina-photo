import { debugFallback } from '../lib/debug';
import { useConfirm } from '../components/shared/Confirmation';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useSignalStore, useSnapshot } from '../hooks/useSignalStore';
import type { ExportTarget } from '../components/ExportModal';
import { useSemanticSearch, type SemanticSearchTarget } from '../hooks/useSemanticSearch';
import { api } from '../lib/api';
import { confirmCollectionDeletion } from '../lib/collectionDeletion';
import { findAlbumById, findFolderNode } from '../lib/folderTree';
import { decodeNavFromSearch } from '../lib/navUrl';
import { tagLabel } from '../lib/tagSpaces';
import type { TimelineGranularity } from '../lib/preferences';
import { intersectToolbarFilter, type AdvancedFilter } from '../lib/timelineFilter';
import type { ViewportAnchor } from '../lib/timelineLayoutEngine';
import type {
  ActiveFolderSelection, GridDensity, MediaFilterParams,
  NavSection, SmartAlbum, TimelineBucket,
} from '../lib/types';
import { useCatalog } from './CatalogContext';
import { createAppContext } from './createAppContext';

interface ActiveFolderLockState {
  libraryId: number;
  libraryName: string;
  folderPath: string;
  lockedByPath: string;
}

export interface NavDestination {
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activePersonId: number | null;
  activeTagId: number | null;
  activeTagPath: string | null;
}

const INITIAL_NAV: NavDestination = {
  section: 'all',
  activeFolder: null,
  activeAlbumId: null,
  activeSmartAlbumId: null,
  activePersonId: null,
  activeTagId: null,
  activeTagPath: null,
};

const RESTORABLE_SECTIONS = new Set<NavSection>([
  'all', 'inbox', 'favorites', 'folderAlbum', 'album', 'smartAlbum',
  'map', 'people', 'storage', 'tag', 'duplicates', 'trash', 'family', 'insights',
]);

function readInitialNavFromHistory(authScope: string): NavDestination {
  try {
    const st = window.history.state as {
      luminaNav?: boolean;
      authScope?: string;
      section?: NavSection;
      activeFolder?: ActiveFolderSelection | null;
      activeAlbumId?: number | null;
      activeSmartAlbumId?: number | null;
      activePersonId?: number | null;
      activeTagId?: number | null;
      activeTagPath?: string | null;
    } | null;
    if (st?.luminaNav && st.authScope !== authScope) return INITIAL_NAV;
    if (!st?.luminaNav || !st.section || !RESTORABLE_SECTIONS.has(st.section)) {
      const decoded = decodeNavFromSearch(window.location.search);
      return decoded ? { ...decoded, activeTagId: decoded.activeTagId ?? null } : INITIAL_NAV;
    }
    return {
      section: st.section,
      activeFolder:
        st.activeFolder && typeof st.activeFolder.libraryId === 'number' && typeof st.activeFolder.folderPath === 'string'
          ? { libraryId: st.activeFolder.libraryId, folderPath: st.activeFolder.folderPath }
          : null,
      activeAlbumId: typeof st.activeAlbumId === 'number' ? st.activeAlbumId : null,
      activeSmartAlbumId: typeof st.activeSmartAlbumId === 'number' ? st.activeSmartAlbumId : null,
      activePersonId: typeof st.activePersonId === 'number' ? st.activePersonId : null,
      activeTagId: typeof st.activeTagId === 'number' ? st.activeTagId : null,
      activeTagPath: st.activeTagId == null && typeof st.activeTagPath === 'string' ? st.activeTagPath : null,
    };
  } catch {
    return INITIAL_NAV;
  }
}

function remapCurrentFolder(cur: NavDestination, fromId: number, from: string, toId: number, to: string): NavDestination {
  const active = cur.activeFolder;
  if (cur.section !== 'folderAlbum' || active?.libraryId !== fromId ||
    (active.folderPath !== from && !active.folderPath.startsWith(`${from}/`))) return cur;
  return { ...cur, activeFolder: { libraryId: toId, folderPath: to + active.folderPath.slice(from.length) } };
}

function useNavigationController() {
  const catalog = useCatalog();
  const { isCurrent } = catalog;
  const ask = useConfirm(isCurrent);
  const [sidebarCompact, setSidebarCompact] = useState(() => {
    try { return localStorage.getItem('lumina.sidebar.compact') === '1'; } catch { return false; }
  });
  const [immersive, setImmersive] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [nav, setNav] = useState<NavDestination>(() => readInitialNavFromHistory(catalog.authScope));
  const [includeSubfolders, setIncludeSubfolders] = useState(true);
  const searchDraft = useSignalStore('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [searchMode, setSearchMode] = useState<'keyword' | 'semantic'>('keyword');
  const [mediaTypeFilter, setMediaTypeFilter] = useState<'photo' | 'video' | undefined>(undefined);
  const [minRating, setMinRating] = useState(0);
  const [advanced, setAdvanced] = useState<AdvancedFilter>({});
  const [screenshotsOnly, setScreenshotsOnly] = useState(false);
  const [density, setDensity] = useState<GridDensity>('standard');
  const [result, setResult] = useState({ key: '', count: 0 });
  const [inboxHeaderHidden, setInboxHeaderHidden] = useState(false);
  const [mapPhotosVisible, setMapPhotosVisible] = useState(false);
  const [scrollToTopToken, setScrollToTopToken] = useState(0);

  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setSearchInput = useCallback((next: React.SetStateAction<string>) => {
    searchDraft.set(next);
    clearTimeout(debounce.current);
    debounce.current = setTimeout(() => setDebouncedSearch(searchDraft.getSnapshot().trim()), 250);
  }, [searchDraft]);
  useEffect(() => () => clearTimeout(debounce.current), []);

  const semantic = useSemanticSearch();
  useEffect(() => {
    try { localStorage.setItem('lumina.sidebar.compact', sidebarCompact ? '1' : '0'); } catch { /* optional */ debugFallback('NavigationContext.restoreNavigation'); }
  }, [sidebarCompact]);
  useEffect(() => {
    setImmersive(false);
    if (nav.section !== 'semantic') setSearchMode('keyword');
  }, [nav.section]);

  const activeNavEntryIdRef = useRef(1);
  const savedAnchorsByEntryRef = useRef<Map<number, ViewportAnchor>>(new Map());
  const [restoredAnchor, setRestoredAnchor] = useState<ViewportAnchor | null>(null);
  const timelineBucketsRef = useRef<{
    buckets: TimelineBucket[]; groupBy: 'month' | 'day'; filter: MediaFilterParams; prefetching: Set<string>;
  }>({ buckets: [], groupBy: 'month', filter: {}, prefetching: new Set() });
  const viewExportRef = useRef<Pick<ExportTarget, 'scope' | 'mediaIds' | 'filter'> | null>(null);

  const latestRef = useRef({ catalog, nav, semantic, includeSubfolders });
  latestRef.current = { catalog, nav, semantic, includeSubfolders };

  const actions = useMemo(() => {
    const navigate = (section: NavSection, patch: Partial<NavDestination> = {}) => {
      if (section !== 'semantic') latestRef.current.semantic.reset();
      setNav({ ...INITIAL_NAV, section, ...patch });
    };

    const clearFilters = () => {
      setSearchInput('');
      setDebouncedSearch('');
      setMediaTypeFilter(undefined);
      setMinRating(0);
      setScreenshotsOnly(false);
      setAdvanced({});
    };

    const runSemanticSearch = (target: SemanticSearchTarget) => {
      setNav((prev) => ({ ...prev, section: 'semantic' }));
      setSearchMode('semantic');
      setResult({ key: '', count: 0 });
      const { nav: cur, includeSubfolders, semantic } = latestRef.current;
      const folder = cur.section === 'folderAlbum' || cur.section === 'semantic' ? cur.activeFolder : null;
      return semantic.run(target, folder ? { ...folder, includeSubfolders } : undefined);
    };

    const selectSmartAlbum = (id: number) => navigate('smartAlbum', { activeSmartAlbumId: id });

    return {
      clearFilters,
      searchAll: (query: string) => {
        setSearchMode('keyword');
        setSearchInput(query);
        setDebouncedSearch(query.trim());
        navigate('all');
      },
      setActiveFolder: (activeFolder: ActiveFolderSelection | null) =>
        setNav((prev) => ({ ...prev, activeFolder })),
      setActivePersonId: (activePersonId: number | null) =>
        setNav((prev) => ({ ...prev, activePersonId })),
      toggleIncludeSubfolders: () => setIncludeSubfolders((v) => !v),
      handleGranularityChange: (timelineGranularity: TimelineGranularity) =>
        latestRef.current.catalog.updatePreferences({ timelineGranularity }),
      handleTimelineAnchorChange: (anchor: ViewportAnchor | null) => {
        if (!anchor) return;
        const map = savedAnchorsByEntryRef.current;
        map.set(activeNavEntryIdRef.current, anchor);
        if (map.size > 64) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
      },
      rememberTimeline: (buckets: TimelineBucket[], filter: MediaFilterParams, groupBy: 'month' | 'day') => {
        timelineBucketsRef.current = { buckets, filter, groupBy, prefetching: new Set() };
      },
      rememberExportIds: (ids: number[] | null) => {
        viewExportRef.current = ids ? { scope: 'selection', mediaIds: [...new Set(ids)] } : null;
      },
      rememberMapFilter: (filter: MediaFilterParams | null) => {
        viewExportRef.current = filter ? { scope: 'filter', filter } : null;
        // The overview reports a count for export, but only a city or bounds opens the grid.
        setMapPhotosVisible(Boolean(filter && !filter.namedLocationOnly));
      },
      runSemanticSearch,
      navigate,
      selectSection: (s: NavSection) => navigate(s),
      selectFolderAlbum: (libraryId: number, folderPath: string) =>
        navigate('folderAlbum', { activeFolder: { libraryId, folderPath } }),
      selectAlbum: (albumId: number) => navigate('album', { activeAlbumId: albumId }),
      selectFamily: (albumId: number | null) => navigate('family', { activeAlbumId: albumId }),
      selectSmartAlbum,
      selectTag: (tagPath: string, tagId?: number) => navigate('tag', {
        activeTagId: tagId ?? null, activeTagPath: tagId === undefined ? tagPath : null,
      }),
      jumpToPerson: (personId: number) => navigate('people', { activePersonId: personId }),
      selectMobileSection: (s: NavSection) => {
        const { nav: cur, catalog: cat } = latestRef.current;
        if (cur.section === s && (s !== 'folderAlbum' || cur.activeFolder)) {
          setScrollToTopToken((n) => n + 1);
          return;
        }
        if (s === 'folderAlbum') {
          const defaultLib = cat.folderTrees.find((t) => !t.isLocked || t.isUnlocked) ?? cat.folderTrees[0];
          navigate('folderAlbum', {
            activeFolder: cur.activeFolder ??
              (defaultLib ? { libraryId: defaultLib.libraryId, folderPath: '' } : null),
          });
        } else navigate(s);
      },
      changeSearchMode: (nextMode: 'keyword' | 'semantic') => {
        const { nav: cur } = latestRef.current;
        const q = searchDraft.getSnapshot();
        setSearchMode(nextMode);
        if (nextMode === 'semantic') {
          setNav((prev) => ({ ...prev, section: 'semantic' }));
          if (q.trim()) void runSemanticSearch({ query: q });
        } else if (cur.section === 'semantic') {
          latestRef.current.semantic.reset();
          setNav((prev) => ({ ...prev, section: prev.activeFolder ? 'folderAlbum' : 'all' }));
        }
      },
      restoreNavState: (st: {
        section?: NavSection; activeFolder: ActiveFolderSelection | null;
        activeAlbumId: number | null; activeSmartAlbumId: number | null;
        activePersonId: number | null; activeTagId: number | null; activeTagPath: string | null;
      }) => setNav((prev) => ({
        section: st.section ?? prev.section,
        activeFolder: st.activeFolder, activeAlbumId: st.activeAlbumId,
        activeSmartAlbumId: st.activeSmartAlbumId, activePersonId: st.activePersonId,
        activeTagId: st.activeTagId, activeTagPath: st.activeTagId === null ? st.activeTagPath : null,
      })),
      resetNavigation: (fullReset: boolean) => {
        savedAnchorsByEntryRef.current.clear();
        setRestoredAnchor(null);
        viewExportRef.current = null;
        timelineBucketsRef.current = { buckets: [], groupBy: 'month', filter: {}, prefetching: new Set() };
        latestRef.current.semantic.reset();
        if (fullReset) {
          setNav(INITIAL_NAV);
          clearFilters();
          setSearchMode('keyword');
        }
      },
      moveFolderAlbum: async (
        srcLibraryId: number, srcFolderPath: string, targetLibraryId: number, targetParentPath: string, rethrowOnError = false,
      ) => {
        const { catalog: cat } = latestRef.current;
        try {
          const res = await api.moveFolderAlbum(srcLibraryId, srcFolderPath, targetLibraryId, targetParentPath);
          if (!cat.isCurrent()) return;
          cat.setFolderTrees(res.libraries);
          setNav(cur => remapCurrentFolder(cur, srcLibraryId, srcFolderPath, res.libraryId, res.folderPath));
          cat.refreshCatalog('timeline', { updated: ['folders'] });
          cat.showToast(`已将文件夹移动到「${res.folderPath}」`);
        } catch (err) {
          if (!cat.isCurrent()) return;
          cat.showToast((err as Error).message);
          if (rethrowOnError) throw err;
        }
      },
      renameFolderAlbum: async (libraryId: number, folderPath: string, newName: string) => {
        const { catalog: cat } = latestRef.current;
        try {
          const res = await api.renameFolderAlbum(libraryId, folderPath, newName);
          if (!cat.isCurrent()) return;
          cat.setFolderTrees(res.libraries);
          setNav(cur => remapCurrentFolder(cur, libraryId, folderPath, libraryId, res.folderPath));
          cat.refreshCatalog('timeline', { updated: ['folders'] });
          cat.showToast(`已重命名为「${newName}」`);
        } catch (err) { cat.showToast((err as Error).message); }
      },
      deleteSmartAlbum: async (id: number) => {
        const { catalog: cat } = latestRef.current;
        try {
          const { smartAlbums } = await api.deleteSmartAlbum(id);
          if (!cat.isCurrent()) return;
          cat.setSmartAlbums(smartAlbums);
          setNav(cur => cur.section === 'smartAlbum' && cur.activeSmartAlbumId === id ? INITIAL_NAV : cur);
          cat.showToast('已删除智能相册');
        } catch (err) { cat.showToast((err as Error).message); }
      },
      deleteAlbum: async (albumId: number) => {
        const { catalog: cat } = latestRef.current;
        try {
          const album = findAlbumById(cat.albums, albumId);
          const preview = await api.previewCollectionDeletion('albums', albumId);
          if (!cat.isCurrent()) return;
          const version = await confirmCollectionDeletion('albums', albumId, album?.name, preview, ask);
          if (!version || !cat.isCurrent()) return;
          const { albums } = await api.deleteAlbum(albumId, version);
          if (!cat.isCurrent()) return;
          cat.setAlbums(albums);
          setNav(cur => cur.section === 'album' && cur.activeAlbumId !== null &&
            !findAlbumById(albums, cur.activeAlbumId) ? INITIAL_NAV : cur);
          cat.refreshCatalog('albums', { updated: ['albums'] });
          cat.showToast('已删除虚拟精选集');
        } catch (err) { cat.showToast((err as Error).message); }
      },
      renameTag: async (id: number, newPath: string) => {
        const { catalog: cat } = latestRef.current;
        try {
          const prevTag = cat.tags.find((t) => t.id === id);
          if (!prevTag || !isCurrent()) return false;
          const cleanNew = newPath.trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
          const { tags } = await api.updateTag(id, { path: cleanNew }, cat.tagSpacesSupported);
          if (!cat.isCurrent()) return false;
          cat.setTags(tags);
          if (!prevTag.space || prevTag.space === 'shared') setNav(cur => {
            const path = cur.activeTagPath;
            if (cur.section !== 'tag' || cur.activeTagId !== null || !path ||
                (path !== prevTag.path && !path.startsWith(`${prevTag.path}/`))) return cur;
            return { ...cur, activeTagPath: cleanNew + path.slice(prevTag.path.length) };
          });
          cat.refreshCatalog('tags', { updated: ['tags'] });
          cat.showToast('已更新标签');
          return true;
        } catch (err) { cat.showToast((err as Error).message); return false; }
      },
      deleteTag: async (id: number) => {
        const { catalog: cat } = latestRef.current;
        try {
          const prevTag = cat.tags.find((t) => t.id === id);
          if (!prevTag || !isCurrent()) return;
          const preview = await api.previewCollectionDeletion('tags', id, cat.tagSpacesSupported);
          if (!cat.isCurrent()) return;
          const version = await confirmCollectionDeletion('tags', id, prevTag.path, preview,
            (message, label) => ask(cat.tagSpacesSupported ? tagLabel(prevTag, cat.tags) + '\n' + message : message, label));
          if (!version || !cat.isCurrent()) return;
          const { tags } = await api.deleteTag(id, version, cat.tagSpacesSupported);
          if (!cat.isCurrent()) return;
          cat.setTags(tags);
          setNav(cur => {
            if (cur.section !== 'tag') return cur;
            if (cur.activeTagId !== null) return tags.some(t => t.id === cur.activeTagId) ? cur : INITIAL_NAV;
            return (!prevTag.space || prevTag.space === 'shared') && cur.activeTagPath &&
              (cur.activeTagPath === prevTag.path || cur.activeTagPath.startsWith(`${prevTag.path}/`)) ? INITIAL_NAV : cur;
          });
          cat.refreshCatalog('tags', { updated: ['tags'] });
          cat.showToast('已删除标签');
        } catch (err) { cat.showToast((err as Error).message); }
      },
      saveSmartAlbumResult: (list: SmartAlbum[], createdId?: number) => {
        if (!isCurrent()) return;
        const { catalog: cat } = latestRef.current;
        cat.setSmartAlbums(list);
        if (createdId) {
          // The new rule already contains the search and toolbar conditions.
          if (latestRef.current.nav.activeSmartAlbumId !== createdId) clearFilters();
          selectSmartAlbum(createdId);
        }
        cat.refreshCatalog('timeline', { timeline: !createdId, updated: ['smartAlbums'] });
        cat.showToast('已保存智能相册规则');
      },
    };
  }, [ask, searchDraft, setSearchInput, isCurrent]);

  const activeSmartAlbum = useMemo(
    () => catalog.smartAlbums.find((s) => s.id === nav.activeSmartAlbumId) ?? null,
    [catalog.smartAlbums, nav.activeSmartAlbumId],
  );
  const tagById = useMemo(() => new Map(catalog.tagSpacesSupported ? catalog.tags.map(t => [t.id, t] as const) : []),
    [catalog.tags, catalog.tagSpacesSupported]);
  const activeTag = nav.activeTagId === null ? undefined : tagById.get(nav.activeTagId);

  const baseFilter = useMemo<MediaFilterParams>(() => {
    const selectedTag = advanced.tagId === undefined ? undefined : tagById.get(advanced.tagId);
    const f = intersectToolbarFilter(
      nav.section === 'smartAlbum' ? activeSmartAlbum?.filter : undefined,
      { ...advanced, tagPath: selectedTag?.path ?? advanced.tagPath, mediaType: mediaTypeFilter || undefined,
        minRating, screenshotsOnly, search: searchMode === 'keyword' ? debouncedSearch : '' },
      nav.section,
    );
    if (nav.section === 'inbox') f.inboxOnly = true;
    else if (nav.section === 'favorites') f.favoriteOnly = true;
    else if (nav.section === 'folderAlbum') {
      if (nav.activeFolder) {
        f.libraryId = nav.activeFolder.libraryId;
        f.folderPath = nav.activeFolder.folderPath;
        f.includeSubfolders = includeSubfolders;
      } else {
        f.matchNone = true;
      }
    } else if (nav.section === 'album') {
      if (nav.activeAlbumId !== null) {
        f.albumId = nav.activeAlbumId;
        f.includeSubAlbums = true;
      } else {
        f.matchNone = true;
      }
    } else if (nav.section === 'people' && nav.activePersonId !== null) {
      if (f.personId && nav.activePersonId !== f.personId) f.matchNone = true;
      f.personId = nav.activePersonId;
    }
    else if (nav.section === 'tag') {
      const path = activeTag?.path ?? nav.activeTagPath;
      if (!path || (f.tagPath && f.tagPath !== path) ||
        (activeTag && f.tagId !== undefined && f.tagId !== activeTag.id)) f.matchNone = true;
      else {
        f.tagPath = path;
        if (activeTag) f.tagId = activeTag.id;
      }
    } else if (nav.section === 'trash') f.trashedOnly = true;
    // Missing access or an older server must never silently broaden an
    // identity-based filter into a same-named path in another namespace.
    if ((f.tagId !== undefined && !tagById.has(f.tagId)) ||
        (nav.section === 'tag' && nav.activeTagId !== null && !activeTag) ||
        (selectedTag?.space === 'personal' && ((nav.section === 'smartAlbum' && activeSmartAlbum?.filter.tagPath) ||
          (nav.section === 'tag' && nav.activeTagId === null)))) {
      f.matchNone = true;
      delete f.tagId;
      delete f.tagPath;
    }
    if (f.tagId !== undefined) delete f.tagPath;
    return f;
  }, [advanced, mediaTypeFilter, minRating, screenshotsOnly, debouncedSearch, searchMode, nav, includeSubfolders, activeSmartAlbum, activeTag, tagById]);

  // Do not expose a previous view's count during a filter change or reload.
  const countKey = JSON.stringify([nav.section, baseFilter, catalog.reloadToken, catalog.privacyRefreshNonce]);
  const setTotalCount = useCallback((next: React.SetStateAction<number>) => {
    setResult(prev => {
      if (typeof next === 'function' && prev.key !== countKey) return prev;
      const count = typeof next === 'function' ? next(prev.count) : next;
      return prev.key === countKey && prev.count === count ? prev : { key: countKey, count };
    });
  }, [countKey]);
  const reportedCount = result.key === countKey ? result.count : null;
  const hasFilters = Boolean(Object.values(advanced).some(Boolean) || mediaTypeFilter || minRating || screenshotsOnly || (searchMode === 'keyword' && debouncedSearch));

  const currentFolderInfo = useMemo(
    () => nav.section === 'folderAlbum' && nav.activeFolder
      ? findFolderNode(catalog.folderTrees, nav.activeFolder.libraryId, nav.activeFolder.folderPath)
      : null,
    [nav.section, nav.activeFolder, catalog.folderTrees],
  );

  const currentAlbumNode = useMemo(
    () => nav.section === 'album' && nav.activeAlbumId !== null ? findAlbumById(catalog.albums, nav.activeAlbumId) : null,
    [nav.section, nav.activeAlbumId, catalog.albums],
  );

  const sectionTitle = useMemo(() => {
    switch (nav.section) {
      case 'inbox': return '待整理';
      case 'favorites': return '我的收藏';
      case 'folderAlbum':
        if (!nav.activeFolder) return '相册目录';
        if (!nav.activeFolder.folderPath) return currentFolderInfo?.libraryName ?? '图库根目录';
        return nav.activeFolder.folderPath.split('/').pop() ?? nav.activeFolder.folderPath;
      case 'duplicates': return '重复与相似挑片';
      case 'map': return '足迹地图';
      case 'people': return '人物相册';
      case 'family': return '家庭相册';
      case 'insights': return '图库统计与同步';
      case 'semantic': return 'AI 语义搜图';
      case 'storage': return '空间与大文件';
      case 'trash': return '回收站';
      case 'album': return currentAlbumNode ? `精选集 · ${currentAlbumNode.name}` : '虚拟精选集';
      case 'smartAlbum': return activeSmartAlbum?.name ?? '动态智能相册';
      case 'tag': return activeTag ? tagLabel(activeTag, catalog.tags) : nav.activeTagPath ? `#${nav.activeTagPath}` : '标签';
      default: return '全部照片与视频';
    }
  }, [nav.section, nav.activeFolder, nav.activeTagPath, currentFolderInfo, currentAlbumNode, activeSmartAlbum, activeTag, catalog.tags]);

  const { isViewingLockedFolder, activeFolderLockState } = useMemo(() => {
    if (nav.section !== 'folderAlbum' || !nav.activeFolder) {
      return { isViewingLockedFolder: false, activeFolderLockState: null as ActiveFolderLockState | null };
    }
    const lib = catalog.folderTrees.find((t) => t.libraryId === nav.activeFolder!.libraryId);
    const fp = nav.activeFolder.folderPath;
    const isLocked = !fp ? Boolean(lib?.isLocked) : Boolean(lib?.isLocked || currentFolderInfo?.node?.effectiveLocked);
    let lockState: ActiveFolderLockState | null = null;
    if (lib) {
      if (lib.isLocked && !lib.isUnlocked) {
        lockState = { libraryId: lib.libraryId, libraryName: lib.libraryName, folderPath: fp, lockedByPath: '' };
      } else if (fp) {
        // The tree deliberately omits descendants behind a sealed ancestor.
        let nodes = lib.children;
        while (nodes.length) {
          const node = nodes.find(item => fp === item.folderPath || fp.startsWith(item.folderPath + '/'));
          if (!node) break;
          if (node.effectiveLocked && !node.isUnlocked) {
            lockState = {
              libraryId: lib.libraryId, libraryName: lib.libraryName, folderPath: fp,
              lockedByPath: node.lockedByPath ?? node.folderPath,
            };
            break;
          }
          nodes = node.children;
        }
      }
    }
    return { isViewingLockedFolder: isLocked || Boolean(lockState), activeFolderLockState: lockState };
  }, [nav.section, nav.activeFolder, catalog.folderTrees, currentFolderInfo]);

  const showOnboarding = catalog.librariesLoaded && catalog.libraries.length === 0 &&
    !['trash', 'duplicates', 'map', 'storage', 'people', 'semantic', 'family', 'insights'].includes(nav.section);

  const commands = useMemo(() => ({
    ...actions, setInboxHeaderHidden, setMobileMenuOpen, setSidebarCompact, setImmersive,
    setSearchInput, setSearchMode, setMediaTypeFilter, setMinRating, setAdvanced, setScreenshotsOnly, setDensity,
    patchSemanticMedia: semantic.patchMedia, removeSemanticMedia: semantic.removeMedia,
    resetSemanticSearch: semantic.reset, setRestoredAnchor,
  }), [actions, setSearchInput, semantic.patchMedia, semantic.removeMedia, semantic.reset]);

  const state = useMemo(() => ({
    ...nav, activeTagPath: activeTag?.path ?? nav.activeTagPath,
    hasFilters, inboxHeaderHidden, mobileMenuOpen, includeSubfolders, sidebarCompact, immersive,
    debouncedSearch, searchMode, mediaTypeFilter, minRating, advanced, screenshotsOnly, density,
    // The reporter must stay bound to the filter that requested the count.
    reportedCount, setTotalCount, mapPhotosVisible, scrollToTopToken,
    semanticQuery: semantic.search.query, semanticSourceItem: semantic.search.source,
    semanticResult: semantic.search.result, semanticLoading: semantic.search.loading,
    semanticError: semantic.search.error, activeNavEntryIdRef, savedAnchorsByEntryRef, restoredAnchor,
    timelineBucketsRef, viewExportRef, activeSmartAlbum, baseFilter,
    currentFolderInfo, currentAlbumNode, sectionTitle,
    isViewingLockedFolder, activeFolderLockState, showOnboarding,
  }), [
    nav, activeTag, hasFilters, inboxHeaderHidden, mobileMenuOpen, sidebarCompact, immersive, includeSubfolders, debouncedSearch, searchMode,
    advanced, mediaTypeFilter, minRating, screenshotsOnly, density, reportedCount, setTotalCount, mapPhotosVisible,
    scrollToTopToken, semantic.search, restoredAnchor, activeSmartAlbum, baseFilter, currentFolderInfo,
    currentAlbumNode, sectionTitle, isViewingLockedFolder, activeFolderLockState, showOnboarding,
  ]);
  return { state, commands, searchDraft };
}

type Navigation = ReturnType<typeof useNavigationController>;
const [NavigationState, useNavigationState] = createAppContext<Navigation['state']>('useNavigationState');
const [NavigationActions, useNavigationActions] = createAppContext<Navigation['commands']>('useNavigationActions');
const [SearchDraft, useSearchDraft] = createAppContext<Navigation['searchDraft']>('useSearchDraft');
export { useNavigationActions, useNavigationState };

export function useNavigation() {
  const state = useNavigationState();
  const actions = useNavigationActions();
  return useMemo(() => ({ ...state, ...actions }), [state, actions]);
}

export function useSearchInput() {
  return useSnapshot(useSearchDraft());
}

/** Hide stale totals immediately. Only notify count readers when the draft
 * crosses the boundary between the committed search and a pending search. */
export function useNavigationWithCount() {
  const nav = useNavigation();
  const draft = useSearchDraft();
  const matches = () => nav.searchMode !== 'keyword' || draft.getSnapshot().trim() === nav.debouncedSearch;
  const current = useSyncExternalStore(draft.subscribe, matches, matches);
  return useMemo(() => ({
    ...nav,
    countReady: current && nav.reportedCount !== null,
    totalCount: nav.section === 'semantic' ? nav.semanticResult?.items.length ?? 0 : current ? nav.reportedCount ?? 0 : 0,
  }), [nav, current]);
}

export const NavigationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { commands, state, searchDraft } = useNavigationController();
  return (
    <NavigationActions.Provider value={commands}>
      <SearchDraft.Provider value={searchDraft}>
        <NavigationState.Provider value={state}>{children}</NavigationState.Provider>
      </SearchDraft.Provider>
    </NavigationActions.Provider>
  );
};
