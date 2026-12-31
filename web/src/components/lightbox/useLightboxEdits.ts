import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { api } from '../../lib/api';
import { checkedTrash } from '../../lib/checkedTrash';
import { batchCatalogChange } from '../../lib/catalogRefresh';
import type { BatchEditOptions } from '../../lib/tagEdits';
import type {
  BatchActionType,
  MediaDetail,
  MediaItem,
  MediaMetadataPatch,
  PhotoTransformRequest,
} from '../../lib/types';
import { useConfirm } from '../shared/Confirmation';
import type { LightboxProps } from './capabilities';
import { enqueueMediaEdit, pendingMarks, type PendingEdit } from './mediaEdits';
import type { useLightboxDetail } from './useLightboxDetail';

interface EditOptions extends Pick<
  LightboxProps,
  | 'items'
  | 'trashFilter'
  | 'currentId'
  | 'onChangeId'
  | 'onClose'
  | 'onMutated'
  | 'onItemPatched'
  | 'onItemCreated'
  | 'onItemTrashed'
  | 'onNotify'
  | 'onMoveToFolder'
> {
  canEdit: boolean;
  currentIndex: number;
  resource: ReturnType<typeof useLightboxDetail>;
  modalRef: RefObject<HTMLDivElement | null>;
  openCropEditor: () => void;
  resetZoom: () => void;
  setCropModeOpen: Dispatch<SetStateAction<boolean>>;
  setImgRetryKey: Dispatch<SetStateAction<number>>;
  setPlayingLive: Dispatch<SetStateAction<boolean>>;
}

export function useLightboxEdits({
  items,
  trashFilter,
  currentId,
  currentIndex,
  resource,
  canEdit,
  modalRef,
  onClose,
  onChangeId,
  onMutated,
  onItemPatched,
  onItemCreated,
  onItemTrashed,
  onNotify,
  onMoveToFolder,
  openCropEditor,
  resetZoom,
  setCropModeOpen,
  setImgRetryKey,
  setPlayingLive,
}: EditOptions) {
  const { detail, activeDetailId, setDetail } = resource;
  const currentItem = items[currentIndex];
  const ask = useConfirm(currentItem?.id);
  const [splittingLive, setSplittingLive] = useState(false);
  const [imageEdits, setImageEdits] = useState(
    new Map<number, 'rotate' | 'transform' | 'adjust'>(),
  );
  const rotating = imageEdits.get(currentId) === 'rotate';
  const adjusting = imageEdits.get(currentId) === 'adjust';
  const transformBusy = imageEdits.get(currentId) === 'transform' || adjusting;
  const editBusy = rotating || transformBusy;
  const setImageEdit = useCallback((id: number, op: 'rotate' | 'transform' | 'adjust' | null) => {
    setImageEdits((prev) => {
      const next = new Map(prev);
      if (op) next.set(id, op);
      else next.delete(id);
      return next;
    });
  }, []);

  const editQueue = useRef(new Map<number, Promise<unknown>>());
  const [pendingEdits, setPendingEdits] = useState<PendingEdit[]>([]);
  const { isFav, isOrg, rating, savingMeta } = pendingMarks(detail ?? currentItem, pendingEdits);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const trashedIds = useRef(new Set<number>());
  useEffect(() => {
    // Only suppress pending removals until the parent has applied them.
    for (const id of trashedIds.current) {
      if (!items.some((item) => item.id === id)) trashedIds.current.delete(id);
    }
  }, [items]);
  const trashingIdsRef = useRef<Set<number>>(new Set());

  // A queued mutation may outlive the viewer that authorized it. Changing
  // role or share scope remounts the session and cancels undispatched work.
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const enqueue = useCallback(
    <T>(id: number, save: () => Promise<T>) =>
      enqueueMediaEdit(editQueue.current, id, () => {
        if (!active.current || !canEdit) throw new Error('当前无法编辑照片');
        return save();
      }),
    [canEdit],
  );

  const applySingleUpdate = useCallback(
    async (patch: MediaMetadataPatch, opts?: { rethrow?: boolean }) => {
      if (!currentItem || !canEdit || trashingIdsRef.current.has(currentItem.id)) return;
      const edit = { id: currentItem.id, patch };
      setPendingEdits((prev) => [...prev, edit]);
      try {
        const updated = await enqueue(edit.id, () => api.updateMedia(edit.id, patch));
        setDetail(updated);
        onItemPatched?.(updated);
        const structural =
          patch.takenAt !== undefined ||
          patch.estimatedDate !== undefined ||
          patch.scanDate !== undefined;
        onMutated({ change: structural ? 'dates' : 'marks', structural });
      } catch (err) {
        onNotify?.((err as Error).message || '保存更改失败');
        if (opts?.rethrow) throw err;
      } finally {
        setPendingEdits((prev) => prev.filter((item) => item !== edit));
      }
    },
    [currentItem, canEdit, enqueue, setDetail, onMutated, onItemPatched, onNotify],
  );

  const applyBatch = useCallback(
    async (action: BatchActionType, extra?: BatchEditOptions) => {
      if (!currentItem || !canEdit || trashingIdsRef.current.has(currentItem.id)) return;
      const targetId = currentItem.id;
      if (action === 'trash') trashingIdsRef.current.add(targetId);
      try {
        const { res, refreshed } = await enqueue(targetId, async () => {
          const res =
            action === 'trash' || action === 'restore'
              ? await checkedTrash({
                  action,
                  ids: [targetId],
                  shown: new Map([[targetId, detail ?? currentItem]]),
                  filter: trashFilter ?? {},
                  current: () => active.current && activeDetailId.current === targetId,
                })
              : await api.batchMedia({ mediaIds: [targetId], action, ...extra });
          return {
            res,
            refreshed:
              action === 'trash' || !active.current ? null : await api.getMediaDetail(targetId),
          };
        });
        if (!active.current) return;
        if (!refreshed) {
          if (!res.affected) {
            onNotify?.('没有新的项目移入回收站');
            return;
          }
          trashedIds.current.add(targetId);
          onItemTrashed?.(targetId, res);
          onMutated({ change: 'all', stats: res.stats });
          if (!modalRef.current || activeDetailId.current !== targetId) return;
          const latest = itemsRef.current;
          const index = latest.findIndex((item) => item.id === targetId);
          const start = index < 0 ? Math.min(currentIndex, latest.length) : index + 1;
          const available = (item: MediaItem) =>
            !trashedIds.current.has(item.id) && !trashingIdsRef.current.has(item.id);
          const nextItem =
            latest.slice(start).find(available) ?? latest.slice(0, start).reverse().find(available);
          if (nextItem) onChangeId(nextItem.id);
          else onClose();
          return;
        }
        setDetail(refreshed);
        onItemPatched?.(refreshed);
        onMutated({ change: batchCatalogChange(action), stats: res.stats });
      } catch (err) {
        onNotify?.((err as Error).message || '操作失败，请重试');
      } finally {
        if (action === 'trash') trashingIdsRef.current.delete(targetId);
      }
    },
    [
      currentItem,
      trashFilter,
      detail,
      activeDetailId,
      modalRef,
      canEdit,
      enqueue,
      currentIndex,
      setDetail,
      onMutated,
      onItemPatched,
      onItemTrashed,
      onChangeId,
      onClose,
      onNotify,
    ],
  );

  const applyEditedResult = useCallback(
    (media: MediaDetail, isCurrent: boolean) => {
      if (isCurrent) {
        setDetail(media);
        setImgRetryKey((k) => k + 1);
      }
      onItemPatched?.(media);
      onMutated({ change: 'edited' });
    },
    [setDetail, setImgRetryKey, onItemPatched, onMutated],
  );

  const runImageEdit = useCallback(
    async <T>(
      mode: 'rotate' | 'transform',
      task: (id: number) => Promise<T>,
      onSuccess: (res: T, id: number, isCurrent: boolean) => void,
    ) => {
      if (
        !currentItem ||
        !canEdit ||
        rotating ||
        transformBusy ||
        trashingIdsRef.current.has(currentItem.id)
      )
        return;
      const id = currentItem.id;
      setImageEdit(id, mode);
      try {
        const res = await enqueue(id, () => task(id));
        onSuccess(res, id, activeDetailId.current === id);
      } catch (err) {
        onNotify?.((err as Error).message);
      } finally {
        setImageEdit(id, null);
      }
    },
    [
      currentItem,
      canEdit,
      enqueue,
      rotating,
      transformBusy,
      setImageEdit,
      onNotify,
      activeDetailId,
    ],
  );

  const handleRotate = useCallback(
    async (angle: 90 | 180 | 270) => {
      if (currentItem?.mediaType !== 'photo') return;
      if (currentItem.hasLivePhoto && canEdit && !editBusy) {
        openCropEditor();
        onNotify?.('实况照片已打开裁剪与翻转面板，可「另存为新照片」保留原实况动态效果');
        return;
      }
      await runImageEdit(
        'rotate',
        (id) => api.rotateMedia(id, angle),
        (res, _id, isCurrent) => {
          applyEditedResult(res.media, isCurrent);
          onNotify?.(`已旋转 ${angle}°，原片已保存至同目录 ${res.originalBackup}`);
        },
      );
    },
    [currentItem, canEdit, editBusy, openCropEditor, onNotify, runImageEdit, applyEditedResult],
  );

  const handleApplyTransform = useCallback(
    async (req: PhotoTransformRequest) =>
      runImageEdit(
        'transform',
        (id) => api.transformMedia(id, req),
        (res, id, isCurrent) => {
          if (isCurrent) {
            setCropModeOpen(false);
            resetZoom();
          }
          if (res.saveMode === 'copy') {
            onItemCreated?.(res.media, id);
            onMutated({ change: 'all', structural: true });
            onNotify?.(`已另存为新照片「${res.media.filename}」`);
          } else {
            applyEditedResult(res.media, isCurrent);
            onNotify?.(
              res.originalBackup
                ? `已保存修改，最初原片已安全留底于 ${res.originalBackup}`
                : '已保存裁剪与翻转修改',
            );
          }
        },
      ),
    [
      runImageEdit,
      resetZoom,
      setCropModeOpen,
      onItemCreated,
      onMutated,
      onNotify,
      applyEditedResult,
    ],
  );

  const handleRevertOriginal = useCallback(async () => {
    if (!detail?.hasOriginalBackup || editBusy || !canEdit) return;
    if (!(await ask('确认将该照片无损还原为首次旋转/裁剪前的最初原图吗？'))) return;
    await runImageEdit(
      'transform',
      (id) => api.revertMediaOriginal(id),
      (res, _id, isCurrent) => {
        if (isCurrent) resetZoom();
        applyEditedResult(res.media, isCurrent);
        onNotify?.('已无损恢复至最初原图');
      },
    );
  }, [
    detail?.hasOriginalBackup,
    ask,
    editBusy,
    canEdit,
    runImageEdit,
    resetZoom,
    applyEditedResult,
    onNotify,
  ]);

  const splitLivePhoto = async () => {
    if (!canEdit || !currentItem?.hasLivePhoto || editBusy || splittingLive) return;
    if (trashingIdsRef.current.has(currentItem.id)) return;
    if (!(await ask('将照片和视频分开显示？两个原文件都会保留，重新扫描后也会保持独立。'))) return;
    setSplittingLive(true);
    try {
      const res = await enqueue(currentItem.id, () => api.splitLivePhoto(currentItem.id));
      setDetail(res.media);
      if (activeDetailId.current === currentItem.id) setPlayingLive(false);
      onItemPatched?.(res.media);
      onMutated({ change: 'all', structural: true });
      onNotify?.(
        res.videoIndexed ? '照片和视频已分开显示' : '已解除配对。视频可访问后请重新扫描图库',
      );
    } catch (error) {
      onNotify?.((error as Error).message);
    } finally {
      setSplittingLive(false);
    }
  };

  const moveToFolder =
    canEdit && onMoveToFolder
      ? async (id: number, libraryId: number, folderPath: string) => {
          if (trashingIdsRef.current.has(id)) throw new Error('照片正在移入回收站');
          await enqueue(id, () => onMoveToFolder(id, libraryId, folderPath));
        }
      : undefined;

  return {
    isFav,
    isOrg,
    rating,
    savingMeta,
    applySingleUpdate,
    applyBatch,
    adjusting,
    transformBusy,
    editBusy,
    setImageEdit,
    handleRotate,
    handleApplyTransform,
    handleRevertOriginal,
    splittingLive,
    splitLivePhoto,
    moveToFolder,
  };
}
