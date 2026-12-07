import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TimelineInlineMutation } from '../components/VirtualTimeline';
import { api } from '../lib/api';
import { batchCatalogChange } from '../lib/catalogRefresh';
import { formatTrashRestoreResult } from '../lib/format';
import { recordRecentFolderKey } from '../lib/mobileOrganize';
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
  mutationSeqRef: React.MutableRefObject<number>;
  setSelectedIds: React.Dispatch<React.SetStateAction<Set<number>>>;
  setInlineMutation: React.Dispatch<React.SetStateAction<TimelineInlineMutation | null>>;
}) {
  const catalog = useCatalog();
  const nav = useNavigation();
  const latestRef = useRef({ catalog, nav });
  latestRef.current = { catalog, nav };

  return useMemo(() => {
    const showTrashRestoreResult = (result: BatchActionResult) => {
      if (result.restoreIssues?.length) {
        const restored = new Set(result.restoredIds);
        deps.setSelectedIds((cur) => new Set([...cur].filter((id) => !restored.has(id))));
      } else {
        deps.setSelectedIds(new Set());
      }
      latestRef.current.catalog.showToast(formatTrashRestoreResult(result));
    };

    const runBatchOnIds = async (
      ids: number[], action: BatchActionType, extra?: { rating?: number; albumId?: number; tagPath?: string },
    ) => {
      if (ids.length === 0) return;
      const { catalog: cat } = latestRef.current;
      try {
        const res = await api.batchMedia({ mediaIds: ids, action, ...extra });
        cat.setStats(res.stats);
        if (action === 'restore') showTrashRestoreResult(res);
        else deps.setSelectedIds(new Set());
        cat.refreshCatalog(batchCatalogChange(action), { updated: ['stats'] });
        const msg = BATCH_TOAST[action]?.(ids.length, res.affected, extra);
        if (msg) cat.showToast(msg);
      } catch (err) {
        cat.showToast((err as Error).message || '批量操作失败');
      }
    };

    const moveMediaToFolder = async (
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
          if (okCount === 0) {
            const errMsg = `未能${verb}「${destLabel}」：${res.errors[0]}`;
            cat.showToast(errMsg);
            if (rethrowOnError) throw new Error(errMsg);
            return;
          }
          deps.setSelectedIds(new Set());
          cat.showToast(`已将 ${okCount} 项${verb}「${destLabel}」，${res.errors.length} 项失败：${res.errors[0]}`);
          return;
        }
        deps.setSelectedIds(new Set());
        cat.showToast(
          mode === 'move' ? `已将 ${res.movedCount} 项移动到「${destLabel}」` : `已复制 ${res.copiedCount} 项到「${destLabel}」`,
        );
      } catch (err) {
        cat.showToast((err as Error).message);
        if (rethrowOnError) throw err;
      }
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
      handleClearSelection: () => deps.setSelectedIds(new Set()),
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
        const { catalog: cat } = latestRef.current;
        try {
          const created = await api.createFolderAlbum(libId, parentPath, newName);
          cat.setFolderTrees(created.libraries);
          await moveMediaToFolder(Array.from(deps.selectedIdsRef.current), created.libraryId, created.folderPath, mode);
        } catch (err) { cat.showToast((err as Error).message || '新建并移动失败'); }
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
        const { catalog: cat } = latestRef.current;
        try {
          cat.setAlbums((await api.addAlbumMedia(albumId, mediaIds)).albums);
          deps.setSelectedIds(new Set());
          cat.refreshCatalog('albums', { updated: ['albums'] });
          cat.showToast(`已将 ${mediaIds.length} 项加入精选集`);
        } catch (err) { cat.showToast((err as Error).message); }
      },
      trashMediaIds: async (ids: number[], toastMessage: string) => {
        const { catalog: cat } = latestRef.current;
        try {
          const res = await api.batchMedia({ mediaIds: ids, action: 'trash' });
          cat.setStats(res.stats);
          cat.refreshCatalog('all', { updated: ['stats'] });
          cat.showToast(toastMessage);
        } catch (err) { cat.showToast((err as Error).message || '移入回收站失败'); throw err; }
      },
      restoreAllTrash: async () => {
        const { catalog: cat } = latestRef.current;
        const res = await api.batchMedia({ mediaIds: 'all_trashed', action: 'restore' });
        cat.setStats(res.stats);
        cat.refreshCatalog('all', { updated: ['stats'] });
        showTrashRestoreResult(res);
      },
      clearSelectionAndCaches: () => {
        deps.setSelectedIds(new Set());
        deps.lastClickedIdRef.current = null;
        deps.loadedItemMapRef.current.clear();
      },
    };
  }, [deps.selectedIdsRef, deps.lastClickedIdRef, deps.loadedItemMapRef, deps.mutationSeqRef, deps.setSelectedIds, deps.setInlineMutation]);
}

export interface SelectionStateValue {
  selectedIds: Set<number>;
  inlineMutation: TimelineInlineMutation | null;
}

const [SelectionStateCtx, useSelection] = createAppContext<SelectionStateValue>('useSelection');
const [SelectionActionsCtx, useSelectionActions] = createAppContext<ReturnType<typeof useSelectionActionsController>>('useSelectionActions');
export { useSelection, useSelectionActions };

export const SelectionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const nav = useNavigation();
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [inlineMutation, setInlineMutation] = useState<TimelineInlineMutation | null>(null);

  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const lastClickedIdRef = useRef<number | null>(null);
  const loadedItemMapRef = useRef<Map<number, MediaItem>>(new Map());
  const mutationSeqRef = useRef(0);

  useEffect(() => {
    setSelectedIds(new Set());
    lastClickedIdRef.current = null;
  }, [
    nav.section, nav.activeFolder?.libraryId, nav.activeFolder?.folderPath, nav.includeSubfolders,
    nav.activeAlbumId, nav.activePersonId, nav.activeSmartAlbumId, nav.activeTagPath,
    nav.mediaTypeFilter, nav.minRating, nav.screenshotsOnly, nav.debouncedSearch, nav.searchMode,
  ]);

  useEffect(() => {
    if (nav.semanticLoading) {
      setSelectedIds(new Set());
      lastClickedIdRef.current = null;
      loadedItemMapRef.current.clear();
    } else if (nav.semanticResult) {
      loadedItemMapRef.current = new Map(nav.semanticResult.items.map(({ media }) => [media.id, media]));
    }
  }, [nav.semanticLoading, nav.semanticResult]);

  const actions = useSelectionActionsController({
    selectedIdsRef, lastClickedIdRef, loadedItemMapRef, mutationSeqRef, setSelectedIds, setInlineMutation,
  });
  const stateValue = useMemo(() => ({ selectedIds, inlineMutation }), [selectedIds, inlineMutation]);

  return (
    <SelectionActionsCtx.Provider value={actions}>
      <SelectionStateCtx.Provider value={stateValue}>{children}</SelectionStateCtx.Provider>
    </SelectionActionsCtx.Provider>
  );
};
