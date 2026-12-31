import { debugFallback } from '../lib/debug';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSignalStore, useSnapshot } from '../hooks/useSignalStore';
import { mergeViewerPage, updateViewerTrash, type ViewerTrash } from '../components/lightbox/mediaEdits';
import { timelineGroupKey } from '../lib/timelineLayoutEngine';
import type { ExportTarget } from '../components/ExportModal';
import type { FolderPrivacyTarget } from '../components/FolderPrivacyModal';
import type { SettingsTab } from '../components/SettingsModal';
import type { TimelineRevealRequest } from '../components/VirtualTimeline';
import { useNavHistory } from '../hooks/useNavHistory';
import { api } from '../lib/api';
import { mediaWithoutTags } from '../lib/tagEdits';
import {
  buildContextMenuView,
  type AppContextMenuState,
  type AppFolderPickerState,
  type AppShareTarget,
} from '../lib/buildContextMenu';
import { findFolderNode, flattenFolderTrees, unlockedRulePath } from '../lib/folderTree';
import type { FileDrop } from '../lib/fileDrop';
import { formatBytes } from '../lib/format';
import { clearRecentFolders, clearSharedTargetCache, consumeSharedTargetFiles, parsePwaLaunchAction, transferLaunchFolder } from '../lib/mobileOrganize';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import { clearAllUploadReceipts } from '../lib/uploadReceipts';
import type {
  ActiveFolderSelection, FolderPrivacyRuleItem, LibraryFolderTree, MediaFilterParams, MediaItem, SmartAlbum,
} from '../lib/types';
import { useCatalog } from './CatalogContext';
import { createAppContext } from './createAppContext';
import { useNavigationWithCount } from './NavigationContext';
import { useSelectionActions } from './SelectionContext';

type ToolDialog =
  | { kind: 'addSelection' | 'createFamily' | 'members' | 'addPhotos' | 'correctFaces' | 'syncPicker' | 'syncLayout' }
  | { kind: 'discussion'; mediaId: number }
  | { kind: 'syncItem'; item: MediaItem; tab?: 'review' | 'progress' | 'adjust' | 'wall' }
  | { kind: 'visit'; label: string; filter: MediaFilterParams };

function useOverlayController() {
  const catalog = useCatalog();
  const nav = useNavigationWithCount();
  const sel = useSelectionActions();

  const [lightboxId, setLightboxId] = useState<number | null>(null);
  const [lightboxSource, setLightboxItems] = useState<MediaItem[]>([]);
  const [viewerTrash, setViewerTrash] = useState<ViewerTrash>({ session: 0, ids: new Set() });
  const lightboxItems = useMemo(() => viewerTrash.ids.size
    ? lightboxSource.filter(item => !viewerTrash.ids.has(item.id)) : lightboxSource, [lightboxSource, viewerTrash]);
  const [lightboxBoundaryEnabled, setLightboxBoundaryEnabled] = useState(true);
  const [lightboxInitialCrop, setLightboxInitialCrop] = useState(false);
  const [revealMedia, setRevealMedia] = useState<TimelineRevealRequest | null>(null);

  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [settingsStartOnIndex, setSettingsStartOnIndex] = useState(false);
  const [folderPrivacyTarget, setFolderPrivacyTarget] = useState<FolderPrivacyTarget | null>(null);
  const [importModal, setImportModal] = useState<{
    defaultTarget: ActiveFolderSelection | null; drop?: FileDrop; files?: File[];
  } | null>(null);
  const triageBackHandler = useRef<(() => boolean) | null>(null);
  const reviewBackHandler = useRef<(() => boolean) | null>(null);
  const [launchTriage, setLaunchTriage] = useState(false);
  const [triageOpen, setTriageOpen] = useState(false);
  const [toolDialog, setToolDialog] = useState<ToolDialog | null>(null);
  const [exportTarget, setExportTarget] = useState<ExportTarget | null>(null);
  const [shareTarget, setShareTarget] = useState<AppShareTarget | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<number[] | 'all_trashed' | null>(null);
  const [compareItems, setCompareItems] = useState<MediaItem[] | null>(null);
  const [batchDateState, setBatchDateState] = useState<{ mediaIds: number[]; sampleItem: MediaItem | null } | null>(null);
  const [smartAlbumModalState, setSmartAlbumModalState] = useState<{
    editing: SmartAlbum | null; initialFilter?: MediaFilterParams;
  } | null>(null);
  const [folderPickerState, setFolderPickerState] = useState<AppFolderPickerState | null>(null);
  const [mobileSelectionSheet, setMobileSelectionSheet] = useState<'move' | 'organize' | 'tag' | 'album' | 'more' | null>(null);
  const [contextMenu, setContextMenu] = useState<AppContextMenuState | null>(null);
  const [sidebarCreateTrigger, setSidebarCreateTrigger] = useState<{
    libraryId: number; parentPath: string; nonce: number;
  } | null>(null);
  const [sidebarRenameTrigger, setSidebarRenameTrigger] = useState<{
    libraryId: number; folderPath: string; currentName: string; nonce: number;
  } | null>(null);

  const revealSeqRef = useRef(0);
  const lightboxIdRef = useRef(lightboxId);
  lightboxIdRef.current = lightboxId;
  const lightboxItemsRef = useRef(lightboxItems);
  lightboxItemsRef.current = lightboxItems;
  const latestRef = useRef({ catalog, nav, sel, viewerTrash });
  latestRef.current = { catalog, nav, sel, viewerTrash };

  const { isCurrent } = catalog;
  const actions = useMemo(() => {
    const triggerRevealFromLightbox = (closingId: number | null) => {
      if (closingId === null) return;
      revealSeqRef.current += 1;
      setRevealMedia({ id: closingId, seq: revealSeqRef.current });
    };

    const openLightbox = (item: MediaItem, list: MediaItem[], opts?: { boundary?: boolean; crop?: boolean }) => {
      setViewerTrash(prev => ({ session: prev.session + 1, ids: new Set() }));
      setLightboxItems(list);
      setLightboxBoundaryEnabled(opts?.boundary ?? true);
      setLightboxInitialCrop(Boolean(opts?.crop));
      setLightboxId(item.id);
    };

    const openCompareForIds = async (ids: number[]) => {
      const { catalog: cat, sel: s } = latestRef.current;
      const list: MediaItem[] = [];
      for (const id of ids.slice(0, 4)) {
        let it = s.loadedItemMapRef.current.get(id);
        if (!it) {
          try {
            it = mediaWithoutTags(await api.getMediaDetail(id));
            if (!isCurrent()) return;
            s.loadedItemMapRef.current.set(id, it);
          } catch {
            if (!isCurrent()) return;
            debugFallback('OverlayContext.loadCompare');
          }
        }
        if (it?.mediaType === 'photo') list.push(it);
      }
      if (!isCurrent()) return;
      if (list.length < 2) return cat.showToast('请至少选择 2 张照片进行并排对比');
      setCompareItems(list);
    };

    const openBatchDateForIds = (ids: number[], fallbackSample?: MediaItem) => {
      if (ids.length === 0) return;
      const sample = fallbackSample ?? latestRef.current.sel.loadedItemMapRef.current.get(ids[0]) ?? null;
      setBatchDateState({ mediaIds: ids, sampleItem: sample });
    };

    const openFolderPrivacy = (libraryId: number, folderPath: string, rule?: FolderPrivacyRuleItem) => {
      const trees = latestRef.current.catalog.folderTrees;
      const lib = trees.find((t) => t.libraryId === libraryId);
      const libraryName = rule?.libraryName ?? lib?.libraryName ?? `图库 #${libraryId}`;
      const found = folderPath ? findFolderNode(trees, libraryId, folderPath) : null;
      const folder = rule ?? (folderPath ? found?.node : lib);
      setFolderPrivacyTarget({
        libraryId, libraryName, folderPath,
        folderName: !folderPath ? libraryName : (found?.node?.name ?? folderPath.split('/').pop() ?? libraryName),
        exclusionScope: folder?.exclusionScope ?? (folder?.isExcluded ? 'global' : 'none'),
        isLocked: Boolean(folder?.isLocked),
        isUnlocked: Boolean(folder?.isUnlocked),
      });
    };

    const clearSensitiveClientState = (fullReset = false) => {
      const { nav: n, sel: s } = latestRef.current;
      void sharedSmallThumbCache.clearAll();
      clearRecentFolders();
      clearAllUploadReceipts();
      setFolderPrivacyTarget(null);
      setSmartAlbumModalState(null);
      setImportModal(null);
      setRevealMedia(null);
      s.clearSelectionAndCaches();
      setLightboxId(null);
      setLightboxItems([]);
      setViewerTrash(prev => ({ session: prev.session + 1, ids: new Set() }));
      setLightboxInitialCrop(false);
      setCompareItems(null);
      setBatchDateState(null);
      setTriageOpen(false);
      setExportTarget(null);
      setShareTarget(null);
      setFolderPickerState(null);
      setMobileSelectionSheet(null);
      setToolDialog(null);
      setContextMenu(null);
      setPurgeTarget(null);
      n.resetNavigation(fullReset);
    };

    const refreshAfterPrivacyChange = (nextLibraries: LibraryFolderTree[], displayOnly = false, notice = '已更新文件夹隐私设置') => {
      if (!isCurrent()) return;
      const { catalog: cat, nav: n, sel: s } = latestRef.current;
      if (displayOnly) {
        // Changing only All Photos visibility should not discard pending upload receipts or reset search.
        if (n.baseFilter.allPhotosView) s.clearSelectionAndCaches();
        cat.setFolderTrees(nextLibraries);
        cat.refreshCatalog('allPhotosVisibility', { updated: ['folders'], timeline: n.baseFilter.allPhotosView === true });
        cat.completePrivacyRefresh(notice, false);
        return;
      }
      clearSensitiveClientState(false);
      cat.setFolderTrees(nextLibraries);
      cat.refreshCatalog('all', { updated: ['folders'], invalidatePending: true });
      n.clearFilters();
      if (n.section === 'semantic') n.selectSection('all');
      cat.completePrivacyRefresh(notice);
    };

    return {
      triggerRevealFromLightbox,
      openLightbox,
      closeLightbox: () => {
        const closingId = lightboxIdRef.current;
        setLightboxInitialCrop(false);
        setLightboxId(null);
        triggerRevealFromLightbox(closingId);
      },
      handleLightboxNearBoundary: (direction: 'prev' | 'next') => {
        const { buckets, filter, groupBy, prefetching } = latestRef.current.nav.timelineBucketsRef.current;
        const items = lightboxItemsRef.current;
        if (!buckets.length || !items.length) return;
        const edgeItem = direction === 'prev' ? items[0] : items[items.length - 1];
        if (!edgeItem) return;
        const edgeBucketKey = timelineGroupKey(edgeItem, groupBy);
        const curBucketIdx = buckets.findIndex((b) => b.bucket === edgeBucketKey);
        if (curBucketIdx === -1) return;
        const context = latestRef.current.nav.timelineBucketsRef.current;
        const { session } = latestRef.current.viewerTrash;
        const key = `${session}/${direction}/${edgeItem.id}`;
        if (prefetching.has(key)) return;
        prefetching.add(key);
        void (async () => {
          let page = await api.getBucketMedia(edgeBucketKey, filter, undefined, {
            direction, cursor: `${edgeItem.takenAtTs}:${edgeItem.id}`,
          });
          if (!isCurrent()) return;
          if (!page.items.length) {
            const adj = buckets[curBucketIdx + (direction === 'prev' ? -1 : 1)];
            if (!adj) return;
            page = await api.getBucketMedia(adj.bucket, filter, undefined, { direction });
          }
          if (!isCurrent() || latestRef.current.nav.timelineBucketsRef.current !== context || !page.items.length) return;
          const { viewerTrash: current } = latestRef.current;
          if (current.session !== session || lightboxIdRef.current === null) return;
          setLightboxItems(prev => mergeViewerPage(prev, page.items, direction, edgeItem.id, current.ids));
        })().catch(() => debugFallback('OverlayContext.fetchAdjacent')).finally(() => prefetching.delete(key));
      },
      openSettings: (tab?: SettingsTab) => {
        setSettingsStartOnIndex(tab === undefined);
        setSettingsTab(tab ?? 'appearance');
      },
      openFolderPrivacy,
      openImport: (target?: ActiveFolderSelection) => setImportModal({ defaultTarget: target ?? null }),
      openExportSelection: () => {
        const ids = Array.from(latestRef.current.sel.selectedIdsRef.current);
        setExportTarget({
          label: `已选中的 ${ids.length} 项照片/视频`, scope: 'selection',
          mediaIds: ids, defaultZipName: `精选导出_${ids.length}项`,
        });
      },
      openExportFolder: (libraryId: number, folderPath: string, title: string) =>
        setExportTarget({
          label: `相册文件夹：${folderPath || title}`, scope: 'folder',
          libraryId, folderPath, includeSubfolders: true, defaultZipName: title,
        }),
      openExportForCurrentView: () => {
        const { catalog: cat, nav: n } = latestRef.current;
        if (n.section === 'family' || n.section === 'insights') return;
        if (n.section === 'semantic') {
          const ids = n.semanticResult?.items.map(({ media }) => media.id) ?? [];
          if (!ids.length || n.semanticLoading) return cat.showToast('请先取得搜索结果');
          return setExportTarget({
            scope: 'selection', mediaIds: ids, label: `搜索结果（${ids.length} 项）`, defaultZipName: '搜索结果',
          });
        }
        if (['duplicates', 'map', 'storage'].includes(n.section)) {
          const target = n.viewExportRef.current;
          if (!target) return cat.showToast('请等待当前视图加载完成');
          const count = target.mediaIds?.length ?? n.totalCount;
          if (!count) return cat.showToast('当前视图没有可导出的照片');
          return setExportTarget({
            ...target, label: `${n.sectionTitle}（${count} 项）`, expectedCount: count, defaultZipName: n.sectionTitle,
          });
        }
        if (n.section === 'people' && n.activePersonId === null) return cat.showToast('请先打开需要导出的人物相册');
        setExportTarget({
          label: `${n.sectionTitle}（当前筛选结果，共 ${n.totalCount} 项）`, scope: 'filter',
          filter: n.baseFilter, expectedCount: n.totalCount, defaultZipName: n.sectionTitle || 'Lumina 相册导出',
        });
      },
      openShareSelection: () => {
        const ids = Array.from(latestRef.current.sel.selectedIdsRef.current);
        setShareTarget({ shareType: 'selection', mediaIds: ids, defaultTitle: `精选照片分享 (${ids.length}项)` });
      },
      openShareFolder: (libraryId: number, folderPath: string, title: string) =>
        setShareTarget({ shareType: 'folder', libraryId, folderPath, defaultTitle: title }),
      openShareAlbum: (albumId: number, title: string) =>
        setShareTarget({ shareType: 'album', albumId, defaultTitle: title }),
      requestPurgeSelected: () => setPurgeTarget(Array.from(latestRef.current.sel.selectedIdsRef.current)),
      handlePurgeConfirm: async (target: number[] | 'all_trashed', planId: string) => {
        const { catalog: cat, sel: s } = latestRef.current;
        // The preview may have expired because another window changed the trash.
        // Refresh the grid and counters even when the server rejects this action.
        const res = await api.purgeMedia({ mediaIds: target, confirm: true, planId })
          .finally(() => cat.refreshCatalog('all'));
        if (!isCurrent()) return;
        setPurgeTarget(null);
        s.handleClearSelection();
        const retained = res.retainedBytes ?? 0;
        const summary = [`已移入废纸篓 ${res.purgedCount} 项（${formatBytes(res.freedBytes + retained)}）`];
        if (retained) summary.push(`原磁盘仍保留 ${formatBytes(retained)}，可在「空间与大文件」核对并清理留底`);
        if (res.errors.length) summary.push(`${res.errors.length} 项异常，${res.errors[0]}`);
        cat.showToast(summary.join('。'));
      },
      openCompareForIds,
      openCompareSelection: () => void openCompareForIds(Array.from(latestRef.current.sel.selectedIdsRef.current)),
      openBatchDateForIds,
      openBatchDateSelection: () => openBatchDateForIds(Array.from(latestRef.current.sel.selectedIdsRef.current)),
      handleContextMenuTile: (e: React.MouseEvent, item: MediaItem, orderedItems: MediaItem[]) => {
        const ids = latestRef.current.sel.selectedIdsRef.current;
        setContextMenu({
          kind: 'media', x: e.clientX, y: e.clientY, item, orderedItems,
          targetIds: ids.has(item.id) && ids.size > 1 ? Array.from(ids) : [item.id],
        });
      },
      handleContextMenuFolder: (e: React.MouseEvent, target: { libraryId: number; folderPath: string; name: string; isRoot: boolean }) => {
        const trees = latestRef.current.catalog.folderTrees;
        const lib = trees.find((t) => t.libraryId === target.libraryId);
        const found = target.isRoot || !target.folderPath ? null : findFolderNode(trees, target.libraryId, target.folderPath);
        setContextMenu({
          kind: 'folder', x: e.clientX, y: e.clientY, ...target,
          isEffectiveLocked: Boolean(target.isRoot || !target.folderPath ? lib?.isLocked : found?.node?.effectiveLocked),
          isUnlocked: Boolean(target.isRoot || !target.folderPath ? lib?.isUnlocked : found?.node?.isUnlocked),
        });
      },
      clearSensitiveClientState,
      refreshAfterPrivacyChange,
      handleLockFolder: async (libraryId: number, folderPath: string) => {
        if (!isCurrent()) return;
        const { catalog: cat } = latestRef.current;
        try {
          const tree = cat.folderTrees.find(lib => lib.libraryId === libraryId);
          await cat.privacyWrite(
            () => api.lockFolder({ libraryId, folderPath: unlockedRulePath(tree, folderPath) }),
            result => refreshAfterPrivacyChange(result.libraries, false, '已立即重新上锁该隐私文件夹'),
          );
        } catch (err) { cat.showToast((err as Error).message || '上锁失败'); }
      },
      handleLogout: async () => {
        const { catalog: cat } = latestRef.current;
        try {
          const res = await api.logoutAdmin();
          if (!isCurrent()) return;
          clearSensitiveClientState(true);
          void clearSharedTargetCache();
          cat.resetRealtimeState();
          cat.setAuthStatus(res.status);
          setSettingsTab(null);
          cat.showToast('已退出登录');
        } catch (err) {
          cat.showToast((err as Error).message || '退出登录失败');
        }
      },
    };
  }, [isCurrent]);

  const seenRemoteRevision = useRef(catalog.remoteAccessRevision);
  useLayoutEffect(() => {
    if (seenRemoteRevision.current !== catalog.remoteAccessRevision) {
      seenRemoteRevision.current = catalog.remoteAccessRevision;
      actions.clearSensitiveClientState();
      nav.clearFilters();
    }
  }, [catalog.remoteAccessRevision, actions, nav]);

  const anyOverlayOpen =
    lightboxId !== null || triageOpen || settingsTab !== null || folderPrivacyTarget !== null ||
    importModal !== null || exportTarget !== null || shareTarget !== null || compareItems !== null ||
    batchDateState !== null || smartAlbumModalState !== null || folderPickerState !== null ||
    purgeTarget !== null || mobileSelectionSheet !== null || toolDialog !== null;

  const anyOverlayStore = useSignalStore(anyOverlayOpen);
  useEffect(() => {
    anyOverlayStore.set(anyOverlayOpen);
  }, [anyOverlayOpen, anyOverlayStore]);

  // Never carry photos or pending choices between accounts or privacy scopes.
  const toolScope = JSON.stringify([catalog.authStatus?.currentUser, catalog.privacyRefreshNonce]);
  useEffect(() => {
    setToolDialog(null);
    setCompareItems(null);
    setTriageOpen(false);
    setLaunchTriage(false);
  }, [toolScope]);

  useEffect(() => {
    if (!launchTriage) return;
    if (!catalog.canEdit || nav.section !== 'inbox' || anyOverlayOpen) {
      setLaunchTriage(false);
      return;
    }
    if (!nav.countReady) return;
    setLaunchTriage(false);
    setTriageOpen(true);
  }, [launchTriage, nav.section, nav.totalCount, nav.countReady, anyOverlayOpen, catalog.canEdit]);

  const launchHandledRef = useRef(false);
  useEffect(() => {
    if (launchHandledRef.current) return;
    if (!catalog.authChecked) return;
    if (catalog.authStatus?.authRequired && !catalog.authStatus.authenticated) return;
    const search = window.location.search;
    const launch = parsePwaLaunchAction(search);
    const hasTarget = launch.section === 'folderAlbum' && new URLSearchParams(search).has('libraryId');
    if (hasTarget && (!catalog.librariesLoaded || (catalog.libraries.length && !catalog.folderTrees.length))) return;
    launchHandledRef.current = true;
    if (!launch.section && !launch.action) return;

    try {
      const url = new URL(window.location.href);
      if (hasTarget) {
        url.searchParams.delete('libraryId');
        url.searchParams.delete('folderPath');
      }
      url.searchParams.delete('section');
      url.searchParams.delete('action');
      if (launch.action === 'share-target') url.searchParams.delete('handoff');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch { debugFallback('OverlayContext.clearLaunchParameters'); }

    if (launch.action === 'updates') {
      if (catalog.isAdmin) setSettingsTab('updates');
      else catalog.showToast('仅全局管理员可检查软件更新');
      return;
    }
    if (launch.action === 'triage') {
      nav.selectMobileSection('inbox');
      if (catalog.canEdit) setLaunchTriage(true);
      return;
    }
    if (hasTarget) {
      const folder = transferLaunchFolder(search, flattenFolderTrees(catalog.folderTrees));
      if (folder) nav.selectFolderAlbum(folder.libraryId, folder.folderPath);
      else catalog.showToast('上传目标不可用，请先检查图库或解锁文件夹');
      return;
    }
    if (launch.section) nav.selectMobileSection(launch.section);
    if (launch.action === 'import' && catalog.canEdit) {
      actions.openImport();
    } else if (launch.action === 'share-target') {
      // Always consume and clear the Web Share Target cache even for read-only accounts so shared files do not linger.
      const handoff = new URLSearchParams(search).get('handoff');
      void consumeSharedTargetFiles(handoff).then((files) => {
        if (!catalog.isCurrent()) return;
        if (!catalog.canEdit || !latestRef.current.catalog.canEdit) {
          catalog.showToast('当前账号为只读权限，无法导入系统分享的文件');
          return;
        }
        if (!files.length) {
          catalog.showToast('未能完整接收分享，请重新分享或直接选择原文件');
          return;
        }
        setImportModal({ defaultTarget: null, files });
      });
    }
  }, [catalog, nav, actions]);

  const activeFolderNode = nav.currentFolderInfo?.node;
  const redactFolderUrl = Boolean(
    (nav.activeFolder && (!nav.currentFolderInfo || (nav.activeFolder.folderPath && !activeFolderNode))) ||
    nav.isViewingLockedFolder ||
    nav.activeFolderLockState ||
    activeFolderNode?.isLocked ||
    activeFolderNode?.effectiveLocked ||
    activeFolderNode?.isUnlocked ||
    activeFolderNode?.lockedByPath,
  );

  useNavHistory({
    authScope: catalog.authScope,
    section: nav.section, activeFolder: nav.activeFolder, activeAlbumId: nav.activeAlbumId,
    activeSmartAlbumId: nav.activeSmartAlbumId, activePersonId: nav.activePersonId,
    activeTagId: nav.activeTagId, activeTagPath: nav.activeTagId === null ? nav.activeTagPath : null,
    overlayOpen: anyOverlayOpen || nav.mobileMenuOpen,
    redactFolderUrl,
    onOverlayBack: () => reviewBackHandler.current?.() || triageBackHandler.current?.() || false,
    onEntryChange: (entryId, isPopRestore) => {
      nav.activeNavEntryIdRef.current = entryId;
      nav.setRestoredAnchor(isPopRestore ? (nav.savedAnchorsByEntryRef.current.get(entryId) ?? null) : null);
    },
    onRestoreState: (st) => {
      if (st.closeOverlays) {
        const closingId = lightboxIdRef.current;
        if (closingId !== null) {
          setLightboxInitialCrop(false);
          setLightboxId(null);
          actions.triggerRevealFromLightbox(closingId);
        }
        setTriageOpen(false);
        setSettingsTab(null);
        setFolderPrivacyTarget(null);
        setImportModal(null);
        setExportTarget(null);
        setShareTarget(null);
        setCompareItems(null);
        setBatchDateState(null);
        setSmartAlbumModalState(null);
        setFolderPickerState(null);
        setMobileSelectionSheet(null);
        setToolDialog(null);
        setPurgeTarget(null);
        setContextMenu(null);
        nav.setMobileMenuOpen(false);
      }
      nav.restoreNavState(st);
    },
  });

  const contextMenuView = useMemo(
    () => buildContextMenuView({
      contextMenu, section: nav.section, canEdit: catalog.canEdit, isAdmin: catalog.isAdmin,
      isSelectionInLockedFolder: nav.isViewingLockedFolder,
      onCloseMenu: () => setContextMenu(null),
      onOpenExport: setExportTarget, onOpenShare: setShareTarget, onOpenImport: actions.openImport,
      onTriggerSidebarCreate: (libraryId, parentPath) => setSidebarCreateTrigger({ libraryId, parentPath, nonce: Date.now() }),
      onTriggerSidebarRename: (libraryId, folderPath, currentName) =>
        setSidebarRenameTrigger({ libraryId, folderPath, currentName, nonce: Date.now() }),
      onOpenFolderPicker: setFolderPickerState, onOpenFolderPrivacy: actions.openFolderPrivacy,
      onSelectFolderAlbum: nav.selectFolderAlbum,
      onDeleteFolderAlbum: (libraryId, folderPath) => void sel.deleteFolderAlbum(libraryId, folderPath),
      onRunBatch: sel.runBatchOnIds, onRequestPurge: setPurgeTarget,
      onOpenTags: ids => {
        if (!catalog.isCurrent() || !catalog.canEdit) return;
        sel.setSelectedIds(new Set(ids));
        setMobileSelectionSheet('tag');
      },
      onOpenLightbox: (item, orderedItems) =>
        actions.openLightbox(item, orderedItems, { boundary: !['storage', 'semantic', 'duplicates'].includes(nav.section) }),
      onOpenLightboxCrop: (item, orderedItems) =>
        actions.openLightbox(item, orderedItems, { boundary: !['storage', 'semantic', 'duplicates'].includes(nav.section), crop: true }),
      onOpenCompare: (ids) => void actions.openCompareForIds(ids),
      onOpenBatchDate: actions.openBatchDateForIds,
      onPatchRotated: (result) => {
        if (!catalog.isCurrent()) return;
        const media = mediaWithoutTags(result);
        sel.loadedItemMapRef.current.set(media.id, media);
        nav.patchSemanticMedia(media);
        sel.emitInlineMutation({
          type: 'patch', id: media.id,
          patch: { width: media.width, height: media.height, mtimeMs: media.mtimeMs, thumbhash: media.thumbhash, fileSize: media.fileSize },
        });
        catalog.refreshCatalog('edited', { timeline: false });
      },
      onNotify: catalog.showToast,
    }),
    [contextMenu, actions, nav, sel, catalog],
  );

  const overlayActions = useMemo(() => ({
    ...actions,
    setLightboxId,
    setLightboxItems,
    setLightboxInitialCrop,
    setSettingsTab,
    setFolderPrivacyTarget,
    setImportModal,
    setTriageOpen,
    triageBackHandler,
    reviewBackHandler,
    setExportTarget,
    setShareTarget,
    setPurgeTarget,
    setCompareItems,
    setBatchDateState,
    setSmartAlbumModalState,
    setFolderPickerState,
    setMobileSelectionSheet,
    setToolDialog,
    setContextMenu,
  }), [actions]);

  const fullState = useMemo(() => ({
    ...overlayActions,
    lightboxId, lightboxItems,
    setViewerItemTrashed: (id: number, trashed: boolean) =>
      setViewerTrash(prev => updateViewerTrash(prev, viewerTrash.session, id, trashed)),
    lightboxBoundaryEnabled, lightboxInitialCrop, revealMedia,
    settingsTab, settingsStartOnIndex, folderPrivacyTarget,
    importModal, triageOpen,
    exportTarget, shareTarget,
    purgeTarget, compareItems,
    batchDateState, smartAlbumModalState,
    folderPickerState, mobileSelectionSheet,
    toolDialog,
    contextMenu, contextMenuView,
    sidebarCreateTrigger, sidebarRenameTrigger, anyOverlayOpen,
  }), [
    overlayActions, lightboxId, lightboxItems, viewerTrash.session, lightboxBoundaryEnabled, lightboxInitialCrop, revealMedia,
    settingsTab, settingsStartOnIndex, folderPrivacyTarget, importModal, triageOpen, exportTarget, shareTarget, purgeTarget,
    compareItems, batchDateState, smartAlbumModalState, folderPickerState, mobileSelectionSheet, toolDialog,
    contextMenu, contextMenuView, sidebarCreateTrigger, sidebarRenameTrigger, anyOverlayOpen,
  ]);

  return { fullState, overlayActions, anyOverlayStore };
}

type OverlayController = ReturnType<typeof useOverlayController>;
const [OverlayCtx, useOverlay] = createAppContext<OverlayController['fullState']>('useOverlay');
const [OverlayActionsCtx, useOverlayActions] = createAppContext<OverlayController['overlayActions']>('useOverlayActions');
const [OverlayAnyOpenCtx, useOverlayAnyOpenStore] = createAppContext<OverlayController['anyOverlayStore']>('useAnyOverlayOpen');
export { useOverlay, useOverlayActions };

export function useAnyOverlayOpen(): boolean {
  return useSnapshot(useOverlayAnyOpenStore());
}

export const OverlayProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { fullState, overlayActions, anyOverlayStore } = useOverlayController();
  return (
    <OverlayActionsCtx.Provider value={overlayActions}>
      <OverlayAnyOpenCtx.Provider value={anyOverlayStore}>
        <OverlayCtx.Provider value={fullState}>{children}</OverlayCtx.Provider>
      </OverlayAnyOpenCtx.Provider>
    </OverlayActionsCtx.Provider>
  );
};
