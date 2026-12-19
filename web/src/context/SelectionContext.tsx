import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TimelineInlineMutation } from '../components/VirtualTimeline';
import { api, buildFilterQuery } from '../lib/api';
import { batchCatalogChange } from '../lib/catalogRefresh';
import { formatTrashRestoreResult } from '../lib/format';
import { completeSelectionRange, recordRecentFolderKey, type SelectionOrderLoader } from '../lib/mobileOrganize';
import type { BatchActionResult, BatchActionType, MediaItem } from '../lib/types';
import { useCatalog } from './CatalogContext';
import { createAppContext } from './createAppContext';
import { useNavigation } from './NavigationContext';

const BATCH_TOAST: Partial<
  Record<BatchActionType, (count: number, affected: number, extra?: { rating?: number }) => string>
> = {
  trash: (_c, affected) => `已将 ${affected} 项移入回收站`,
  favorite: (count) => `已收藏 ${count} 项`,
  unfavorite: () => '已取消收藏',
  rate: (_c, _a, extra) => (extra?.rating ? `已设为 ${extra.rating} 星` : '已清除评分'),
  addTag: () => '已批量添加标签',
  removeTag: () => '已批量移除标签',
  addToAlbum: () => '已加入虚拟精选集',
  removeFromAlbum: () => '已从虚拟精选集移除',
  markOrganized: (count) => `已将 ${count} 项标记为已整理`,
  unmarkOrganized: (count) => `已将 ${count} 项移回待整理`,
};

function useSelectionActionsController(deps: {
  selectedIdsRef: React.MutableRefObject<Set<number>>;
  lastClickedIdRef: React.MutableRefObject<number | null>;
  loadedItemMapRef: React.MutableRefObject<Map<number, MediaItem>>;
  orderedIdsRef: React.MutableRefObject<ArrayLike<number>>;
  mutationSeqRef: React.MutableRefObject<number>;
  batchBusyRef: React.MutableRefObject<boolean>;
  setSelectedIds: React.Dispatch<React.SetStateAction<Set<number>>>;
  setMobileSelectMode: React.Dispatch<React.SetStateAction<boolean>>;
  setBatchBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setInlineMutation: React.Dispatch<React.SetStateAction<TimelineInlineMutation | null>>;
}) {
  const catalog = useCatalog();
  const nav = useNavigation();
  const latestRef = useRef({ catalog, nav });
  latestRef.current = { catalog, nav };
  const orderLoader = useRef<SelectionOrderLoader | undefined>(undefined);
  const rangeRequest = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => rangeRequest.current?.abort(), [buildFilterQuery(nav.baseFilter), nav.section]);

  return useMemo(() => {
    const withBatchLock = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      if (deps.batchBusyRef.current) return undefined;
      deps.batchBusyRef.current = true;
      deps.setBatchBusy(true);
      try {
        return await fn();
      } finally {
        deps.batchBusyRef.current = false;
        deps.setBatchBusy(false);
      }
    };

    const showTrashRestoreResult = (result: BatchActionResult) => {
      if (result.restoreIssues?.length) {
        const restored = new Set(result.restoredIds);
        deps.setSelectedIds((cur) => new Set([...cur].filter((id) => !restored.has(id))));
      } else {
        deps.setSelectedIds(new Set());
        deps.setMobileSelectMode(false);
      }
      latestRef.current.catalog.showToast(formatTrashRestoreResult(result));
    };

    const showTrashUndo = (result: BatchActionResult, message: string) => {
      const { catalog: cat } = latestRef.current;
      const receipt = result.trashUndo;
      if (!receipt?.mediaIds.length) {
        cat.showToast(result.affected ? message : '没有新的项目移入回收站');
        return;
      }
      cat.showToast(message, {
        action: { label: '撤销', onClick: () => {
          void withBatchLock(async () => {
            try {
              const restored = await api.undoTrash(receipt);
              cat.setStats(restored.stats);
              cat.refreshCatalog('all', { updated: ['stats'] });
              cat.showToast(formatTrashRestoreResult(restored));
            } catch (err) { cat.showToast((err as Error).message || '撤销失败'); }
          });
        } },
      });
    };

    const runBatchOnIds = async (
      ids: number[], action: BatchActionType, extra?: { rating?: number; albumId?: number; tagPath?: string },
    ) => {
      if (ids.length === 0) return;
      await withBatchLock(async () => {
        const { catalog: cat } = latestRef.current;
        try {
          const res = await api.batchMedia({ mediaIds: ids, action, ...extra });
          cat.setStats(res.stats);
          if (action === 'restore') showTrashRestoreResult(res);
          else {
            deps.setSelectedIds(new Set());
            deps.setMobileSelectMode(false);
          }
          cat.refreshCatalog(batchCatalogChange(action), { updated: ['stats'] });
          const msg = BATCH_TOAST[action]?.(ids.length, res.affected, extra);
          if (msg) {
            if (action === 'trash') showTrashUndo(res,msg);
            else cat.showToast(msg);
          }
        } catch (err) {
          cat.showToast((err as Error).message || '批量操作失败');
        }
      });
    };

    const moveMediaToFolderInner = async (
      mediaIds: number[], targetLibraryId: number, targetFolderPath: string,
      mode: 'move' | 'copy' = 'move', rethrowOnError = false,
    ) => {
      const { catalog: cat } = latestRef.current;
      try {
        const res = await api.moveMediaToFolder(mediaIds, targetLibraryId, targetFolderPath, mode);
        cat.setFolderTrees(res.libraries);
        cat.setStats(res.stats);
        cat.refreshCatalog('all', { updated: ['folders', 'stats'] });
        const destLabel = targetFolderPath || '图库根目录';
        const okCount = mode === 'move' ? res.movedCount : res.copiedCount;
        if (okCount > 0) recordRecentFolderKey(targetLibraryId, targetFolderPath);
        const verb = mode === 'move' ? '移动到' : '复制到';
        if (res.errors?.length) {
          const moreErrors = res.errors.length > 1 ? `（另有 ${res.errors.length - 1} 项失败）` : '';
          if (okCount === 0) {
            const errMsg = `未能${verb}「${destLabel}」：${res.errors[0]}${moreErrors}`;
            cat.showToast(errMsg);
            if (rethrowOnError) throw new Error(errMsg);
            return;
          }
          deps.setSelectedIds(new Set());
          deps.setMobileSelectMode(false);
          cat.showToast(`已将 ${okCount} 项${verb}「${destLabel}」，${res.errors.length} 项失败：${res.errors[0]}${moreErrors}`);
          return;
        }
        deps.setSelectedIds(new Set());
        deps.setMobileSelectMode(false);
        cat.showToast(
          mode === 'move' ? `已将 ${res.movedCount} 项移动到「${destLabel}」` : `已复制 ${res.copiedCount} 项到「${destLabel}」`,
        );
      } catch (err) {
        cat.showToast((err as Error).message);
        if (rethrowOnError) throw err;
      }
    };

    const moveMediaToFolder = async (
      mediaIds: number[], targetLibraryId: number, targetFolderPath: string,
      mode: 'move' | 'copy' = 'move', rethrowOnError = false,
    ) => {
      if (mediaIds.length === 0) return;
      await withBatchLock(() => moveMediaToFolderInner(mediaIds, targetLibraryId, targetFolderPath, mode, rethrowOnError));
    };

    return {
      selectedIdsRef: deps.selectedIdsRef,
      loadedItemMapRef: deps.loadedItemMapRef,
      setSelectedIds: deps.setSelectedIds,
      emitInlineMutation: (mutation: Omit<TimelineInlineMutation, 'seq'>) => {
        deps.mutationSeqRef.current += 1;
        deps.setInlineMutation({ ...mutation, seq: deps.mutationSeqRef.current });
      },
      handleToggleSelect: (id: number, shiftKey: boolean, orderedIds: number[]) => {
        deps.setSelectedIds((prev) => {
          const next = new Set(prev);
          if (shiftKey && deps.lastClickedIdRef.current !== null) {
            const startIdx = orderedIds.indexOf(deps.lastClickedIdRef.current);
            const endIdx = orderedIds.indexOf(id);
            if (startIdx !== -1 && endIdx !== -1) {
              const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
              for (let i = lo; i <= hi; i++) next.add(orderedIds[i]);
              deps.lastClickedIdRef.current = id;
              return next;
            }
          }
          if (next.has(id)) next.delete(id); else next.add(id);
          deps.lastClickedIdRef.current = id;
          return next;
        });
      },
      handleSelectMultiple: (ids: number[], selected: boolean) => {
        deps.setSelectedIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) selected ? next.add(id) : next.delete(id);
          return next;
        });
      },
      handleClearSelection: () => {
        rangeRequest.current?.abort();
        deps.lastClickedIdRef.current = null;
        deps.setSelectedIds(new Set());
        deps.setMobileSelectMode(false);
      },
      setMobileSelectMode: (active: boolean) => {
        deps.setMobileSelectMode(active);
        if (!active) deps.setSelectedIds(new Set());
      },
      handleOrderedIdsChange: (ids: ArrayLike<number>, load?: SelectionOrderLoader) => {
        if (load !== orderLoader.current) rangeRequest.current?.abort();
        deps.orderedIdsRef.current = ids;
        orderLoader.current = load;
      },
      selectRangeBetweenSelection: () => withBatchLock(async () => {
        const selection = deps.selectedIdsRef.current;
        const { catalog: cat } = latestRef.current;
        const request = new AbortController();
        rangeRequest.current = request;
        try {
          const range = await completeSelectionRange(deps.orderedIdsRef.current,selection,request.signal,orderLoader.current);
          if (request.signal.aborted || selection !== deps.selectedIdsRef.current) return;
          if (!range.length) { cat.showToast('请先选择区间首尾至少 2 张照片'); return; }
          const next = new Set(range);
          deps.setSelectedIds(current => current === selection ? next : current);
          cat.showToast(next.size > selection.size ? `已连选区间，共选中 ${next.size} 项` : '当前选中项已是连续区间');
        } catch (err) {
          if (!request.signal.aborted) cat.showToast((err as Error).message || '无法获取完整区间，已保留原选择');
        } finally { if (rangeRequest.current === request) rangeRequest.current = null; }
      }),
      handleLoadedItemsChange: (items: MediaItem[]) => {
        deps.loadedItemMapRef.current = new Map(items.map((it) => [it.id, it]));
      },
      showTrashRestoreResult,
      runBatchOnIds,
      handleBatchAction: (action: BatchActionType, extra?: { rating?: number; albumId?: number; tagPath?: string }) =>
        runBatchOnIds(Array.from(deps.selectedIdsRef.current), action, extra),
      moveMediaToFolder,
      moveSelectionToFolder: (libId: number, fp: string, mode: 'move' | 'copy') =>
        moveMediaToFolder(Array.from(deps.selectedIdsRef.current), libId, fp, mode),
      createFolderAndMoveSelection: async (libId: number, parentPath: string, newName: string, mode: 'move' | 'copy') => {
        await withBatchLock(async () => {
          const { catalog: cat } = latestRef.current;
          try {
            const created = await api.createFolderAlbum(libId, parentPath, newName);
            cat.setFolderTrees(created.libraries);
            await moveMediaToFolderInner(Array.from(deps.selectedIdsRef.current), created.libraryId, created.folderPath, mode);
          } catch (err) { cat.showToast((err as Error).message || '新建并移动失败'); }
        });
      },
      deleteFolderAlbum: async (libraryId: number, folderPath: string) => {
        const { catalog: cat, nav: cur } = latestRef.current;
        const resetActiveIfMatches = () => {
          if (cur.section === 'folderAlbum' && cur.activeFolder?.libraryId === libraryId &&
            (cur.activeFolder.folderPath === folderPath || cur.activeFolder.folderPath.startsWith(`${folderPath}/`))) {
            cur.setActiveFolder({ libraryId, folderPath: '' });
          }
        };
        try {
          const res = await api.deleteFolderAlbum(libraryId, folderPath, 'empty_only');
          cat.setFolderTrees(res.libraries);
          cat.setStats(res.stats);
          if (!res.removedDir) {
            return cat.showToast('该文件夹内仍包含非相册文件（如文档或附属文件），为保护数据未删除物理目录');
          }
          resetActiveIfMatches();
          cat.showToast('已删除空相册文件夹');
        } catch (err) {
          const msg = (err as Error).message;
          if (msg.includes('非相册文件') || msg.includes('已加密')) return cat.showToast(msg);
          if (confirm(`${msg}\n\n确认将该相册文件夹里的照片移入软件回收站吗？（原文件可在回收站恢复）`)) {
            try {
              const res = await api.deleteFolderAlbum(libraryId, folderPath, 'trash_contents');
              cat.setFolderTrees(res.libraries);
              cat.setStats(res.stats);
              deps.setSelectedIds(new Set());
              cat.refreshCatalog('all', { updated: ['folders', 'stats'] });
              resetActiveIfMatches();
              cat.showToast(`已将 ${res.trashedMediaCount} 项移入回收站`);
            } catch (innerErr) { cat.showToast((innerErr as Error).message); }
          }
        }
      },
      addMediaToAlbum: async (albumId: number, mediaIds: number[]) => {
        await withBatchLock(async () => {
          const { catalog: cat } = latestRef.current;
          try {
            cat.setAlbums((await api.addAlbumMedia(albumId, mediaIds)).albums);
            deps.setSelectedIds(new Set());
            deps.setMobileSelectMode(false);
            cat.refreshCatalog('albums', { updated: ['albums'] });
            cat.showToast(`已将 ${mediaIds.length} 项加入精选集`);
          } catch (err) { cat.showToast((err as Error).message); }
        });
      },
      trashMediaIds: async (ids: number[], toastMessage: string) => {
        const { catalog: cat } = latestRef.current;
        try {
          const res = await api.batchMedia({ mediaIds: ids, action: 'trash' });
          cat.setStats(res.stats);
          cat.refreshCatalog('all', { updated: ['stats'] });
          showTrashUndo(res,res.affected === ids.length ? toastMessage : `已将 ${res.affected} 项移入回收站`);
        } catch (err) { cat.showToast((err as Error).message || '移入回收站失败'); throw err; }
      },
      restoreAllTrash: async () => {
        await withBatchLock(async () => {
          const { catalog: cat } = latestRef.current;
          try {
            const res = await api.batchMedia({ mediaIds: 'all_trashed', action: 'restore' });
            cat.setStats(res.stats);
            cat.refreshCatalog('all', { updated: ['stats'] });
            showTrashRestoreResult(res);
          } catch (err) {
            cat.showToast((err as Error).message || '恢复回收站失败');
          }
        });
      },
      clearSelectionAndCaches: () => {
        rangeRequest.current?.abort();
        orderLoader.current = undefined;
        deps.setSelectedIds(new Set());
        deps.setMobileSelectMode(false);
        deps.lastClickedIdRef.current = null;
        deps.loadedItemMapRef.current.clear();
        deps.orderedIdsRef.current = [];
      },
    };
  }, [deps.selectedIdsRef, deps.lastClickedIdRef, deps.loadedItemMapRef, deps.orderedIdsRef, deps.mutationSeqRef, deps.batchBusyRef, deps.setSelectedIds, deps.setMobileSelectMode, deps.setBatchBusy, deps.setInlineMutation]);
}

export interface SelectionStateValue {
  selectedIds: Set<number>;
  mobileSelectMode: boolean;
  batchBusy: boolean;
  inlineMutation: TimelineInlineMutation | null;
}

const [SelectionStateCtx, useSelection] = createAppContext<SelectionStateValue>('useSelection');
const [SelectionActionsCtx, useSelectionActions] = createAppContext<ReturnType<typeof useSelectionActionsController>>('useSelectionActions');
export { useSelection, useSelectionActions };

export const SelectionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const nav = useNavigation();
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [mobileSelectMode, setMobileSelectMode] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [inlineMutation, setInlineMutation] = useState<TimelineInlineMutation | null>(null);

  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const lastClickedIdRef = useRef<number | null>(null);
  const loadedItemMapRef = useRef<Map<number, MediaItem>>(new Map());
  const orderedIdsRef = useRef<ArrayLike<number>>([]);
  const mutationSeqRef = useRef(0);
  const batchBusyRef = useRef(false);

  const scope = buildFilterQuery(nav.baseFilter);
  useLayoutEffect(() => {
    const empty = new Set<number>();
    selectedIdsRef.current = empty;
    setSelectedIds(empty);
    setMobileSelectMode(false);
    lastClickedIdRef.current = null;
    loadedItemMapRef.current.clear();
    orderedIdsRef.current = [];
  }, [
    scope,
    nav.section, nav.activeFolder?.libraryId, nav.activeFolder?.folderPath, nav.includeSubfolders,
    nav.activeAlbumId, nav.activePersonId, nav.activeSmartAlbumId, nav.activeTagPath,
    nav.mediaTypeFilter, nav.minRating, nav.screenshotsOnly, nav.debouncedSearch, nav.searchMode,
  ]);

  useEffect(() => {
    if (nav.semanticLoading) {
      setSelectedIds(new Set());
      setMobileSelectMode(false);
      lastClickedIdRef.current = null;
      loadedItemMapRef.current.clear();
      orderedIdsRef.current = [];
    } else if (nav.semanticResult) {
      loadedItemMapRef.current = new Map(nav.semanticResult.items.map(({ media }) => [media.id, media]));
      orderedIdsRef.current = nav.semanticResult.items.map(({ media }) => media.id);
    }
  }, [nav.semanticLoading, nav.semanticResult]);

  const actions = useSelectionActionsController({
    selectedIdsRef, lastClickedIdRef, loadedItemMapRef, orderedIdsRef, mutationSeqRef, batchBusyRef,
    setSelectedIds, setMobileSelectMode, setBatchBusy, setInlineMutation,
  });
  const stateValue = useMemo(
    () => ({ selectedIds, mobileSelectMode, batchBusy, inlineMutation }),
    [selectedIds, mobileSelectMode, batchBusy, inlineMutation],
  );

  return (
    <SelectionActionsCtx.Provider value={actions}>
      <SelectionStateCtx.Provider value={stateValue}>{children}</SelectionStateCtx.Provider>
    </SelectionActionsCtx.Provider>
  );
};
