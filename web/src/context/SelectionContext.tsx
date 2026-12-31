import { useConfirm } from '../components/shared/Confirmation';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TimelineInlineMutation } from '../components/VirtualTimeline';
import { api, buildFilterQuery } from '../lib/api';
import { createBatchLock, directAlbumRemoval } from '../lib/batchActions';
import { checkedTrash, undoCheckedTrash, type CheckedResult } from '../lib/checkedTrash';
import { batchCatalogChange } from '../lib/catalogRefresh';
import { flattenFolderTrees } from '../lib/folderTree';
import { formatTrashRestoreResult } from '../lib/format';
import { completeSelectionRange, recordRecentFolderKey, type SelectionOrderLoader } from '../lib/mobileOrganize';
import type { BatchEditOptions } from '../lib/tagEdits';
import type { BatchActionType, DuplicateReview, MediaItem } from '../lib/types';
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
  removeFromAlbum: (count, affected) => `已从当前精选集移除 ${affected} 项` + (count > affected ? `，跳过 ${count - affected} 项` : ''),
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
  const { isCurrent: currentAccess } = catalog;
  const ask = useConfirm(catalog.isCurrent);
  const nav = useNavigation();
  const latestRef = useRef({ catalog, nav });
  latestRef.current = { catalog, nav };
  const orderLoader = useRef<SelectionOrderLoader | undefined>(undefined);
  const rangeRequest = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const filterKey = buildFilterQuery(nav.baseFilter);
  useLayoutEffect(() => () => rangeRequest.current?.abort(), [filterKey, nav.section, catalog.privacyRefreshNonce]);

  return useMemo(() => {
    const withBatchLock = createBatchLock(deps.batchBusyRef, deps.setBatchBusy);

    const clearIfUnchanged = (selection: Set<number>) => {
      if (selection !== deps.selectedIdsRef.current) return;
      deps.setSelectedIds(cur => cur === selection ? new Set() : cur);
      deps.setMobileSelectMode(false);
    };

    const restoreMessage = (result: CheckedResult) =>
      [formatTrashRestoreResult(result), result.warning].filter(Boolean).join('，');

    const showTrashRestoreResult = (result: CheckedResult, selection = deps.selectedIdsRef.current) => {
      if (result.restoreIssues?.length || result.warning) {
        const restored = new Set(result.restoredIds);
        deps.setSelectedIds(cur => cur === selection ? new Set([...cur].filter(id => !restored.has(id))) : cur);
      } else {
        clearIfUnchanged(selection);
      }
      latestRef.current.catalog.showToast(restoreMessage(result));
    };

    const showTrashUndo = (result: CheckedResult, message: string, onRestored?: (ids: number[]) => void) => {
      if (!mounted.current) return;
      const { catalog: cat, nav: atTrash } = latestRef.current;
      const receipts = result.receipts ?? (result.trashUndo ? [result.trashUndo] : []);
      if (!receipts.length) {
        cat.showToast(result.affected ? message : '没有新的项目移入回收站');
        return;
      }
      if (atTrash.section === 'semantic') atTrash.removeSemanticMedia(receipts.flatMap(r => r.mediaIds));
      let requested = false;
      cat.showToast([message, result.warning].filter(Boolean).join('，'), {
        action: { label: '撤销', shortcut: 'trashUndo', onClick: () => {
          if (requested || !mounted.current || !cat.isCurrent()) return;
          requested = true;
          void withBatchLock(async () => {
            if (!mounted.current || !cat.isCurrent()) return;
            try {
              const restored = await undoCheckedTrash(receipts, () => mounted.current && cat.isCurrent());
              if (!mounted.current || !cat.isCurrent()) return;
              if (restored.restoredIds?.length) onRestored?.(restored.restoredIds);
              cat.setStats(restored.stats);
              cat.refreshCatalog('all', { updated: ['stats'] });
              const current = latestRef.current.nav;
              if (current.section === 'semantic' && atTrash.section === 'semantic' &&
                  current.semanticQuery === atTrash.semanticQuery && current.semanticSourceItem?.id === atTrash.semanticSourceItem?.id) {
                void current.runSemanticSearch(current.semanticSourceItem
                  ? { source: current.semanticSourceItem } : { query: current.semanticQuery });
              }
              cat.showToast(restoreMessage(restored));
            } catch (err) { if (mounted.current) cat.showToast((err as Error).message || '撤销失败'); }
          }, true);
        } },
      });
    };

    const runBatchOnIds = async (
      ids: number[], action: BatchActionType, extra?: BatchEditOptions,
    ) => {
      if (!ids.length || !mounted.current || !currentAccess()) return;
      await withBatchLock(async () => {
        const { catalog: cat } = latestRef.current;
        try {
          const selection = deps.selectedIdsRef.current;
          let request: { mediaIds: number[]; requireAll?: boolean } = { mediaIds: ids };
          if (action === 'removeFromAlbum') {
            if (!extra?.albumId) throw new Error('请选择要移除项目的精选集');
            const { buckets } = await api.getTimelineSelection({ albumId: extra.albumId, includeSubAlbums: false });
            const plan = directAlbumRemoval(ids, buckets);
            const isCurrent = () => mounted.current && cat.isCurrent() &&
              selection === deps.selectedIdsRef.current;
            if (!isCurrent() || !await ask(plan.message, '确认移除') || !isCurrent()) return;
            request = plan.request;
          }
          const res: CheckedResult = action === 'trash' || action === 'restore'
            ? await checkedTrash({
                action, ids, filter: latestRef.current.nav.baseFilter, shown: new Map(deps.loadedItemMapRef.current),
                current: () => mounted.current && cat.isCurrent() && selection === deps.selectedIdsRef.current,
              })
            : await api.batchMedia({ ...request, action, ...extra });
          if (!mounted.current || !cat.isCurrent()) return;
          cat.setStats(res.stats);
          if (action === 'restore') showTrashRestoreResult(res, selection);
          else if (res.warning) {
            const moved = new Set(res.receipts?.flatMap(r => r.mediaIds));
            deps.setSelectedIds(cur => cur === selection ? new Set([...cur].filter(id => !moved.has(id))) : cur);
          } else clearIfUnchanged(selection);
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
      selection = deps.selectedIdsRef.current,
    ) => {
      const { catalog: cat } = latestRef.current;
      try {
        const res = await api.moveMediaToFolder(mediaIds, targetLibraryId, targetFolderPath, mode);
        if (!mounted.current || !cat.isCurrent()) return;
        cat.setFolderTrees(res.libraries);
        cat.setStats(res.stats);
        cat.refreshCatalog('all', { updated: ['folders', 'stats'] });
        const destLabel = targetFolderPath || '图库根目录';
        const okCount = mode === 'move' ? res.movedCount : res.copiedCount;
        if (okCount > 0) {
          const dest = flattenFolderTrees(res.libraries).find(f =>
            f.libraryId === targetLibraryId && f.folderPath === targetFolderPath);
          if (dest && !dest.isEffectiveLocked && !dest.isLockedSealed) {
            recordRecentFolderKey(targetLibraryId, targetFolderPath);
          }
        }
        const verb = mode === 'move' ? '移动到' : '复制到';
        if (rethrowOnError && !okCount && !res.skippedCount && !res.errors?.length) {
          throw new Error('未找到可操作的原件，请刷新后重试');
        }
        if (res.errors?.length) {
          const moreErrors = res.errors.length > 1 ? `（另有 ${res.errors.length - 1} 项失败）` : '';
          if (okCount === 0) {
            const errMsg = `未能${verb}「${destLabel}」：${res.errors[0]}${moreErrors}`;
            if (rethrowOnError) throw new Error(errMsg);
            cat.showToast(errMsg);
            return;
          }
          clearIfUnchanged(selection);
          cat.showToast(`已将 ${okCount} 项${verb}「${destLabel}」，${res.errors.length} 项失败：${res.errors[0]}${moreErrors}`);
          return;
        }
        clearIfUnchanged(selection);
        cat.showToast(
          mode === 'copy' ? `已复制 ${res.copiedCount} 项到「${destLabel}」`
            : !res.movedCount && res.skippedCount ? `${res.skippedCount} 项已在「${destLabel}」`
            : `已将 ${res.movedCount} 项移动到「${destLabel}」${res.skippedCount ? `，另有 ${res.skippedCount} 项已在此目录` : ''}`,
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
      if (deps.batchBusyRef.current && rethrowOnError) throw new Error('上一次批量操作尚未完成');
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
          if (!cat.isCurrent() || request.signal.aborted || selection !== deps.selectedIdsRef.current) return;
          if (!range.length) { cat.showToast('请先选择区间首尾至少 2 张照片'); return; }
          const next = new Set(range);
          deps.setSelectedIds(current => current === selection ? next : current);
          cat.showToast(next.size > selection.size ? `已连选区间，共选中 ${next.size} 项` : '当前选中项已是连续区间');
        } catch (err) {
          if (!request.signal.aborted) cat.showToast((err as Error).message || '无法获取完整区间，已保留原选择');
        } finally { if (rangeRequest.current === request) rangeRequest.current = null; }
      }),
      handleLoadedItemsChange: (items: MediaItem[]) => {
        const next = new Map(items.map((it) => [it.id, it]));
        // Keep the displayed version of selected items after page eviction.
        for (const [id, item] of deps.loadedItemMapRef.current) {
          if (!next.has(id) && deps.selectedIdsRef.current.has(id)) next.set(id, item);
        }
        deps.loadedItemMapRef.current = next;
      },
      showTrashRestoreResult,
      showTrashUndo,
      runBatchOnIds,
      handleBatchAction: (action: BatchActionType, extra?: BatchEditOptions) =>
        runBatchOnIds(Array.from(deps.selectedIdsRef.current), action, extra),
      moveMediaToFolder,
      moveSelectionToFolder: (libId: number, fp: string, mode: 'move' | 'copy') =>
        moveMediaToFolder(Array.from(deps.selectedIdsRef.current), libId, fp, mode),
      createFolderAndMoveSelection: async (libId: number, parentPath: string, newName: string, mode: 'move' | 'copy') => {
        await withBatchLock(async () => {
          const { catalog: cat } = latestRef.current;
          try {
            const selection = deps.selectedIdsRef.current;
            if (!selection.size) return;
            const created = await api.createFolderAlbum(libId, parentPath, newName);
            if (!mounted.current || !cat.isCurrent()) return;
            cat.setFolderTrees(created.libraries);
            await moveMediaToFolderInner([...selection], created.libraryId, created.folderPath, mode, false, selection);
          } catch (err) { cat.showToast((err as Error).message || '新建并移动失败'); }
        });
      },
      deleteFolderAlbum: (libraryId: number, folderPath: string) => withBatchLock(async () => {
        const { catalog: cat } = latestRef.current;
        const selection = deps.selectedIdsRef.current;
        const resetActiveIfMatches = () => {
          const cur = latestRef.current.nav;
          if (cur.section === 'folderAlbum' && cur.activeFolder?.libraryId === libraryId &&
            (cur.activeFolder.folderPath === folderPath || cur.activeFolder.folderPath.startsWith(`${folderPath}/`))) {
            cur.setActiveFolder({ libraryId, folderPath: '' });
          }
        };
        try {
          const { planId, count } = await api.previewFolderDeletion(libraryId, folderPath);
          if (!planId || !Number.isSafeInteger(count) || count < 0) {
            throw new Error('未能核对目录清单，请更新相册服务后重试');
          }
          const message = count > 0
            ? `将「${folderPath}」及子目录中的 ${count} 项移入回收站？可从回收站恢复。若有其他文件，磁盘上的目录将保留。`
            : `删除空目录「${folderPath}」？若有其他文件，目录将保留。`;
          if (!mounted.current || !cat.isCurrent() || !await ask(message) || !mounted.current || !cat.isCurrent()) return;
          const res = await api.deleteFolderAlbum(libraryId, folderPath, count > 0 ? 'trash_contents' : 'empty_only', planId);
          if (!mounted.current || !cat.isCurrent()) return;
          if (res.trashedMediaCount !== count || typeof res.removedDir !== 'boolean') {
            throw new Error('无法确认删除结果，请刷新图库并检查回收站');
          }
          cat.setFolderTrees(res.libraries);
          cat.setStats(res.stats);
          if (count > 0) {
            clearIfUnchanged(selection);
            cat.refreshCatalog('all', { updated: ['folders', 'stats'] });
            cat.showToast(`已将 ${count} 项移入回收站，${res.removedDir ? '目录已删除' : '磁盘上的目录已保留'}`);
          } else {
            cat.showToast(res.removedDir ? '已删除空相册文件夹' : '目录内仍有文件，已保留目录和文件');
          }
          if (res.removedDir || count > 0) resetActiveIfMatches();
        } catch (err) {
          if (mounted.current) cat.showToast((err as Error).message);
        }
      }),
      createAlbumFromSelection: (name: string) => withBatchLock(async () => {
        const { catalog: cat } = latestRef.current;
        const selection = deps.selectedIdsRef.current;
        if (!selection.size || !cat.canEdit || !name.trim()) return false;
        const res = await api.createAlbumFromSelection(name.trim(), Array.from(selection));
        if (!mounted.current || !cat.isCurrent()) return false;
        cat.setAlbums(res.albums);
        cat.refreshCatalog('albums', { updated: ['albums'] });
        if (res.addedCount !== selection.size) {
          throw new Error('服务端已创建精选集，但没有确认加入结果。请从现有精选集选择刚创建的项目重试。');
        }
        clearIfUnchanged(selection);
        cat.showToast(`已创建「${name.trim()}」并加入 ${selection.size} 项，原件位置未变`);
        return true;
      }),
      addMediaToAlbum: async (albumId: number, mediaIds: number[]) => {
        await withBatchLock(async () => {
          const { catalog: cat } = latestRef.current;
          try {
            const selection = deps.selectedIdsRef.current;
            const { albums } = await api.addAlbumMedia(albumId, mediaIds);
            if (!mounted.current || !cat.isCurrent()) return;
            cat.setAlbums(albums);
            clearIfUnchanged(selection);
            cat.refreshCatalog('albums', { updated: ['albums'] });
            cat.showToast(`已将 ${mediaIds.length} 项加入精选集`);
          } catch (err) { cat.showToast((err as Error).message); }
        });
      },
      trashMediaIds: async (ids: number[], toastMessage: string, shown: MediaItem[], groups?: DuplicateReview[]) => {
        const { catalog: cat } = latestRef.current;
        try {
          const res = groups ? await api.trashDuplicates(ids,groups) : await checkedTrash({
            action: 'trash', ids, shown: new Map(shown.map(item => [item.id, item])), filter: {},
            current: () => mounted.current && cat.isCurrent(),
          });
          if (!mounted.current || !cat.isCurrent()) return;
          cat.setStats(res.stats);
          cat.refreshCatalog('all', { updated: ['stats'] });
          showTrashUndo(res,res.affected === ids.length ? toastMessage : `已将 ${res.affected} 项移入回收站`);
        } catch (err) { cat.showToast((err as Error).message || '移入回收站失败'); throw err; }
      },
      restoreAllTrash: async () => {
        await withBatchLock(async () => {
          const { catalog: cat } = latestRef.current;
          try {
            const selection = deps.selectedIdsRef.current;
            const filter = { trashedOnly: true };
            const { buckets, selectionRevision } = await api.getPickSelection(filter);
            const res = await checkedTrash({
              action: 'restore', ids: buckets.flatMap(b => b.ids), filter, selectionRevision,
              shown: new Map(deps.loadedItemMapRef.current),
              current: () => mounted.current && cat.isCurrent() && selection === deps.selectedIdsRef.current,
            });
            if (!mounted.current || !cat.isCurrent()) return;
            cat.setStats(res.stats);
            cat.refreshCatalog('all', { updated: ['stats'] });
            showTrashRestoreResult(res, selection);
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
  }, [ask, deps, currentAccess]);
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
    nav.activeAlbumId, nav.activePersonId, nav.activeSmartAlbumId, nav.activeTagPath, nav.activeTagId,
    nav.advanced, nav.mediaTypeFilter, nav.minRating, nav.screenshotsOnly, nav.debouncedSearch, nav.searchMode,
  ]);

  useEffect(() => {
    if (nav.section !== 'semantic') return;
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
  }, [nav.section, nav.semanticLoading, nav.semanticResult]);

  const actionDependencies = useMemo(() => ({
    selectedIdsRef, lastClickedIdRef, loadedItemMapRef, orderedIdsRef, mutationSeqRef, batchBusyRef,
    setSelectedIds, setMobileSelectMode, setBatchBusy, setInlineMutation,
  }), []);
  const actions = useSelectionActionsController(actionDependencies);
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
