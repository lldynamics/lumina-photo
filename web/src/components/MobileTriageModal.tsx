import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, CheckCircle2, FolderInput, Heart, Loader2, Play,
  SkipForward, Sparkles, Star, Trash2, Undo2, X,
} from 'lucide-react';
import { useSheetDrag } from '../hooks/useSheetDrag';
import { useModalFocus } from '../hooks/useModalFocus';
import { api } from '../lib/api';
import { flattenFolderTrees } from '../lib/folderTree';
import {
  formatCaptureDate, formatDuration, mediaLiveVideoUrl,
  mediaThumbLgUrl, mediaThumbSmUrl, mediaVideoUrl, type VideoQualityTier,
} from '../lib/format';
import {
  loadRecentFolderKeys, resolveRecentFolders, resolveTriageSwipe, shouldShowTriageGestureHint,
} from '../lib/mobileOrganize';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import { observeViewportChanges } from '../lib/viewport';
import type { BatchActionType, LibraryFolderTree, MediaFilterParams, MediaItem, TimelineBucket, TrashUndo } from '../lib/types';
import { FolderTargetPickerContent } from './shared/SelectionPickers';

interface MobileTriageModalProps {
  open: boolean;
  filter: MediaFilterParams;
  folderTrees: LibraryFolderTree[];
  onClose: () => void;
  onOpenTrash?: () => void;
  onChanged: () => void;
  onMoveToFolder: (
    mediaIds: number[], targetLibraryId: number, targetFolderPath: string,
    mode?: 'move' | 'copy', rethrowOnError?: boolean,
  ) => Promise<void>;
  onCreateFolderAlbum: (libraryId: number, parentPath: string, name: string) => Promise<string | null>;
  onNotify: (msg: string) => void;
  defaultVideoQuality?: VideoQualityTier;
}

type UndoEntry =
  | { kind: 'organize'; item: MediaItem }
  | { kind: 'favorite'; item: MediaItem; prevFavorite: boolean }
  | { kind: 'trash'; item: MediaItem; receipt?: TrashUndo }
  | { kind: 'rate'; item: MediaItem; prevRating: number }
  | { kind: 'skip'; item: MediaItem };

export const MobileTriageModal: React.FC<MobileTriageModalProps> = ({
  open, filter, folderTrees, onClose, onOpenTrash, onChanged, onMoveToFolder, onCreateFolderAlbum, onNotify, defaultVideoQuality = 'original',
}) => {
  const [queue, setQueue] = useState<MediaItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [processedCount, setProcessedCount] = useState(0);
  const [trashedCount, setTrashedCount] = useState(0);
  const [totalInitial, setTotalInitial] = useState(0);
  const [busy, setBusy] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [ratingOpen, setRatingOpen] = useState(false);
  const [moveSheetOpen, setMoveSheetOpen] = useState(false);
  const { offset: moveSheetDragY, handlers: sheetHandlers } = useSheetDrag(open && moveSheetOpen, () => setMoveSheetOpen(false));
  const [playingLive, setPlayingLive] = useState(false);
  const [liveTranscode, setLiveTranscode] = useState(false);
  const [videoTranscode, setVideoTranscode] = useState(defaultVideoQuality !== 'original');
  const [preview, setPreview] = useState<{ src: string; loaded: boolean } | null>(null);
  const previewRef = useRef<HTMLImageElement>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const bucketsRef = useRef<TimelineBucket[]>([]);
  const bucketIdxRef = useRef(0);
  const nextCursorRef = useRef<string | null>(null);
  const seenIdsRef = useRef<Set<number>>(new Set());
  const fetchingMoreRef = useRef(false);
  const sessionRef = useRef<AbortController | null>(null);
  const mutatedRef = useRef(false);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const sessionFilterRef = useRef(filter);
  const latestFilterRef = useRef(filter);
  latestFilterRef.current = filter;
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const liveHoldTimerRef = useRef<number | null>(null);

  const clearLiveHold = useCallback(() => {
    if (liveHoldTimerRef.current !== null) {
      window.clearTimeout(liveHoldTimerRef.current);
      liveHoldTimerRef.current = null;
    }
  }, []);

  const cancelSwipe = useCallback(() => {
    clearLiveHold();
    touchStartRef.current = null;
    setIsDragging(false);
    setDragOffset({ x: 0, y: 0 });
  }, [clearLiveHold]);

  useEffect(() => {
    if (!open) return;
    const stopObserving = observeViewportChanges(cancelSwipe);
    return () => {
      clearLiveHold();
      stopObserving();
    };
  }, [open, cancelSwipe, clearLiveHold]);

  const flatFolders = useMemo(() => flattenFolderTrees(folderTrees), [folderTrees]);
  const recentFolders = useMemo(
    () => resolveRecentFolders(loadRecentFolderKeys(), flatFolders),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flatFolders, moveSheetOpen],
  );

  const fetchMoreItems = useCallback(async () => {
    const signal = sessionRef.current?.signal;
    if (!signal || signal.aborted || fetchingMoreRef.current) return;
    fetchingMoreRef.current = true;
    try {
      const added: MediaItem[] = [];
      const activeFilter = sessionFilterRef.current;
      while (added.length < 24 && bucketIdxRef.current < bucketsRef.current.length) {
        const b = bucketsRef.current[bucketIdxRef.current];
        const page = await api.getBucketMedia(
          b.bucket, activeFilter, signal,
          nextCursorRef.current ? { cursor: nextCursorRef.current, direction: 'next' } : {},
        );
        if (signal.aborted) return;
        for (const item of page.items) {
          if (!seenIdsRef.current.has(item.id)) {
            seenIdsRef.current.add(item.id);
            added.push(item);
          }
        }
        if (page.nextCursor) nextCursorRef.current = page.nextCursor;
        else { bucketIdxRef.current += 1; nextCursorRef.current = null; }
      }
      if (added.length > 0) setQueue((prev) => [...prev, ...added]);
    } catch (err) {
      if (!signal.aborted) setError((err as Error).message || '加载待整理照片失败');
    } finally {
      if (!signal.aborted) fetchingMoreRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const snapshotFilter = latestFilterRef.current;
    sessionFilterRef.current = snapshotFilter;
    const controller = new AbortController();
    const { signal } = controller;
    sessionRef.current = controller;
    fetchingMoreRef.current = false;
    setLoading(true);
    setPreview(null);
    setBusy(false);
    setTotalInitial(0);
    setError(null);
    setQueue([]);
    setProcessedCount(0);
    setTrashedCount(0);
    setUndoStack([]);
    setRatingOpen(false);
    setMoveSheetOpen(false);
    setPlayingLive(false);
    setLiveTranscode(false);
    setVideoTranscode(defaultVideoQuality !== 'original');
    setDragOffset({ x: 0, y: 0 });
    mutatedRef.current = false;
    bucketsRef.current = [];
    bucketIdxRef.current = 0;
    nextCursorRef.current = null;
    seenIdsRef.current = new Set();

    api.getTimelineBuckets(snapshotFilter, signal)
      .then(async (res) => {
        if (signal.aborted) return;
        bucketsRef.current = res.buckets;
        setTotalInitial(res.totalCount);
        await fetchMoreItems();
      })
      .catch((err) => { if (!signal.aborted) setError((err as Error).message || '加载收件箱失败'); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => { controller.abort(); sessionRef.current = null; };
  }, [open, fetchMoreItems]);

  useEffect(() => {
    if (!open || loading) return;
    if (queue.length < 10 && bucketIdxRef.current < bucketsRef.current.length && !fetchingMoreRef.current) {
      void fetchMoreItems();
    }
  }, [open, loading, queue.length, fetchMoreItems]);

  const next1 = queue[1];
  const next2 = queue[2];
  useEffect(() => {
    if (!open) return;
    for (const item of [next1, next2]) {
      if (item?.mediaType === 'photo') {
        const img = new Image();
        img.src = mediaThumbLgUrl(item.id, undefined, item.mtimeMs);
      }
    }
  }, [open, next1?.id, next1?.mtimeMs, next2?.id, next2?.mtimeMs]);

  const currentItem = queue[0] ?? null;
  const lgSrc = currentItem?.mediaType === 'photo' ? mediaThumbLgUrl(currentItem.id, undefined, currentItem.mtimeMs) : '';
  const lgLoaded = preview?.src === lgSrc && preview.loaded;
  const lgFailed = preview?.src === lgSrc && !preview.loaded;
  useEffect(() => {
    const img = previewRef.current;
    if (img?.complete && img.naturalWidth > 0) setPreview({ src: lgSrc, loaded: true });
  }, [lgSrc, open]);

  useEffect(() => {
    setPlayingLive(false);
    setLiveTranscode(false);
    setVideoTranscode(defaultVideoQuality !== 'original');
    setRatingOpen(false);
  }, [currentItem?.id]);

  const handleClose = useCallback(() => {
    if (mutatedRef.current) {
      mutatedRef.current = false;
      onChangedRef.current();
    }
    onClose();
  }, [onClose]);

  const handleOpenTrash = useCallback(() => {
    if (mutatedRef.current) {
      mutatedRef.current = false;
      onChangedRef.current();
    }
    onOpenTrash?.();
  }, [onOpenTrash]);

  useEffect(() => {
    if (!open && mutatedRef.current) {
      mutatedRef.current = false;
      onChangedRef.current();
    }
  }, [open]);

  useEffect(() => () => {
    if (mutatedRef.current) {
      mutatedRef.current = false;
      onChangedRef.current();
    }
  }, []);

  const pushUndo = (entry: UndoEntry) => setUndoStack((prev) => [...prev.slice(-29), entry]);
  const advanceQueue = () => setQueue((prev) => prev.slice(1));

  const applyCardAction = useCallback(async (
    action: BatchActionType,
    undoEntry: UndoEntry,
    failMsg: string,
    extra?: { rating?: number; isTrash?: boolean },
  ) => {
    if (!currentItem || busy) return;
    setBusy(true);
    if (action === 'rate') setRatingOpen(false);
    try {
      const result = await api.batchMedia({ mediaIds: [currentItem.id], action, rating: extra?.rating });
      mutatedRef.current = true;
      if (undoEntry.kind === 'trash') {
        if (result.trashUndo) pushUndo({...undoEntry,receipt:result.trashUndo});
        else if (!result.affected) onNotify('这张照片已经移入回收站');
      } else pushUndo(undoEntry);
      setProcessedCount((c) => c + 1);
      if (extra?.isTrash) setTrashedCount((c) => c + result.affected);
      advanceQueue();
    } catch (err) {
      onNotify((err as Error).message || failMsg);
    } finally {
      setBusy(false);
    }
  }, [currentItem, busy, onNotify]);

  const handleOrganizeKeep = useCallback(() =>
    currentItem ? applyCardAction('markOrganized', { kind: 'organize', item: currentItem }, '标记已整理失败') : Promise.resolve(),
    [currentItem, applyCardAction],
  );
  const handleFavoriteKeep = useCallback(() =>
    currentItem ? applyCardAction('favorite', { kind: 'favorite', item: currentItem, prevFavorite: currentItem.isFavorite }, '收藏失败') : Promise.resolve(),
    [currentItem, applyCardAction],
  );
  const handleRateKeep = useCallback((stars: number) =>
    currentItem ? applyCardAction('rate', { kind: 'rate', item: currentItem, prevRating: currentItem.rating }, '评分失败', { rating: stars }) : Promise.resolve(),
    [currentItem, applyCardAction],
  );
  const handleTrash = useCallback(() =>
    currentItem ? applyCardAction('trash', { kind: 'trash', item: currentItem }, '移入回收站失败', { isTrash: true }) : Promise.resolve(),
    [currentItem, applyCardAction],
  );
  const handleSkip = useCallback(() => {
    if (!currentItem || busy) return;
    pushUndo({ kind: 'skip', item: currentItem });
    advanceQueue();
  }, [currentItem, busy]);

  const handleUndo = useCallback(async () => {
    if (undoStack.length === 0 || busy) return;
    const last = undoStack[undoStack.length - 1];
    setBusy(true);
    try {
      const undoMap: Record<Exclude<UndoEntry['kind'], 'skip'>, () => Promise<unknown>> = {
        trash: async () => {
          if (last.kind !== 'trash' || !last.receipt) throw new Error('缺少本次删除记录，请在回收站确认');
          await api.undoTrash(last.receipt);
          setTrashedCount((c) => Math.max(0, c - 1));
        },
        organize: () => api.batchMedia({ mediaIds: [last.item.id], action: 'unmarkOrganized' }),
        favorite: () => api.batchMedia({ mediaIds: [last.item.id], action: (last as Extract<UndoEntry, { kind: 'favorite' }>).prevFavorite ? 'favorite' : 'unfavorite' }),
        rate: () => api.batchMedia({ mediaIds: [last.item.id], action: 'rate', rating: (last as Extract<UndoEntry, { kind: 'rate' }>).prevRating }),
      };
      if (last.kind !== 'skip') {
        await undoMap[last.kind]();
        setProcessedCount((c) => Math.max(0, c - 1));
      }
      mutatedRef.current = true;
      setUndoStack((prev) => prev.slice(0, -1));
      setQueue((prev) => [last.item, ...prev]);
      onNotify('已撤销上一步操作');
    } catch (err) {
      onNotify((err as Error).message || '撤销失败');
    } finally {
      setBusy(false);
    }
  }, [undoStack, busy, onNotify]);

  const handleMoveAndOrganize = async (targetLibraryId: number, targetFolderPath: string) => {
    if (!currentItem || busy) return;
    setBusy(true);
    setMoveSheetOpen(false);
    try {
      await onMoveToFolder([currentItem.id], targetLibraryId, targetFolderPath, 'move', true);
      await api.batchMedia({ mediaIds: [currentItem.id], action: 'markOrganized' }).catch(() => {});
      mutatedRef.current = true;
      setProcessedCount((c) => c + 1);
      advanceQueue();
    } catch { /* onMoveToFolder already showed toast */ }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (moveSheetOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setMoveSheetOpen(false);
        }
        return;
      }
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === 'Escape') { e.preventDefault(); handleClose(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); void handleOrganizeKeep(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); handleSkip(); }
      else if (e.key === 'ArrowUp' || e.key === 'x' || e.key === 'X' || e.key === 'Delete') { e.preventDefault(); void handleTrash(); }
      else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); void handleFavoriteKeep(); }
      else if (e.key === 'z' || e.key === 'Z') { e.preventDefault(); void handleUndo(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, moveSheetOpen, handleClose, handleOrganizeKeep, handleSkip, handleTrash, handleFavoriteKeep, handleUndo]);

  const modalRef = useModalFocus(open);
  const moveRef = useModalFocus(open && moveSheetOpen && Boolean(currentItem), () => setMoveSheetOpen(false));
  if (!open) return null;

  const swipeIntent = isDragging ? resolveTriageSwipe(dragOffset.x, dragOffset.y, 44, 52) : null;
  const createLib = folderTrees.find((t) => !t.isLocked || t.isUnlocked);

  const actionButtons = [
    { label: '回收站', icon: <Trash2 className="w-5 h-5" />, cls: 'bg-rose-600/20 hover:bg-rose-600/35 text-rose-400', onClick: () => void handleTrash() },
    { label: '跳过', icon: <SkipForward className="w-5 h-5" />, cls: 'bg-white/10 hover:bg-white/20 text-zinc-200', onClick: handleSkip },
    { label: '移目录', icon: <FolderInput className="w-5 h-5" />, cls: 'bg-blue-600/25 hover:bg-blue-600/40 text-blue-300', onClick: () => setMoveSheetOpen(true) },
    { label: '收藏', icon: <Heart className="w-5 h-5" />, cls: 'bg-pink-600/20 hover:bg-pink-600/35 text-pink-400', onClick: () => void handleFavoriteKeep() },
    { label: '保留', icon: <Check className="w-5 h-5" />, cls: 'bg-emerald-600 hover:bg-emerald-500 text-white font-medium', onClick: () => void handleOrganizeKeep() },
  ];

  return (
    <div ref={modalRef} role="dialog" aria-modal="true" aria-label="单手快速挑片整理" tabIndex={-1} className="fixed inset-0 z-50 safe-inline bg-zinc-950 text-white flex flex-col select-none">
      <div className="flex items-center justify-between px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 bg-gradient-to-b from-black/80 to-transparent z-20 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button type="button" onClick={handleClose} aria-label="退出快速挑片" className="size-11 grid place-items-center rounded-full bg-white/10 hover:bg-white/20 shrink-0">
            <X className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <div className="text-sm font-semibold flex items-center gap-2">
              <span>快速挑片整理</span>
              <span className="text-xs font-normal text-zinc-400 tabular-nums">已整理 {processedCount}{totalInitial > 0 ? ` / ${totalInitial}` : ''}</span>
            </div>
            {currentItem && (
              <div className="text-[11px] text-zinc-400 truncate">
                {formatCaptureDate(currentItem)}{currentItem.locationName ? ` · ${currentItem.locationName}` : ''}{` · ${currentItem.filename}`}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {currentItem && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setRatingOpen((v) => !v)}
              aria-expanded={ratingOpen}
              className={`min-h-9 px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 transition-colors ${
                ratingOpen || currentItem.rating > 0
                  ? 'bg-amber-500/25 text-amber-300 border border-amber-400/30'
                  : 'bg-white/10 hover:bg-white/20 text-zinc-200'
              }`}
              title="设置星级评分"
            >
              <Star className={`w-3.5 h-3.5 ${currentItem.rating > 0 ? 'fill-current' : ''}`} />
              <span>{currentItem.rating > 0 ? `${currentItem.rating}★` : '评分'}</span>
            </button>
          )}
          {currentItem?.hasLivePhoto && (
            <button
              type="button"
              onClick={() => setPlayingLive((v) => { if (!v) setLiveTranscode(false); return !v; })}
              className={`min-h-9 px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 ${playingLive ? 'bg-amber-400 text-black' : 'bg-white/15 hover:bg-white/25 text-white'}`}
            >
              <Sparkles className="w-3.5 h-3.5" />实况
            </button>
          )}
          <button
            type="button" disabled={undoStack.length === 0 || busy} onClick={() => void handleUndo()}
            className="min-h-9 px-2.5 py-1.5 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-35 text-xs flex items-center gap-1" title="撤销上一步 (Z)"
          >
            <Undo2 className="w-3.5 h-3.5" />撤销
          </button>
        </div>
      </div>

      <div className="flex-1 relative flex items-center justify-center overflow-hidden px-3 py-2">
        {loading ? (
          <div className="flex flex-col items-center gap-2 text-zinc-400 text-xs">
            <Loader2 className="w-6 h-6 animate-spin text-blue-400" /><span>正在加载待整理照片...</span>
          </div>
        ) : error ? (
          <div className="text-center space-y-3 max-w-xs">
            <div className="text-sm text-rose-400">{error}</div>
            <button type="button" onClick={handleClose} className="px-4 py-2 rounded-xl bg-white/15 text-xs">返回收件箱</button>
          </div>
        ) : !currentItem ? (
          <div className="text-center space-y-3 px-6 max-w-sm">
            <div className="w-16 h-16 rounded-3xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto"><CheckCircle2 className="w-8 h-8" /></div>
            <div className="text-lg font-semibold">太棒了，这批照片已挑完！</div>
            <p className="text-xs text-zinc-400 leading-relaxed">本次共处理 {processedCount} 项{trashedCount > 0 ? `（其中 ${trashedCount} 项已移入软件回收站）` : ''}。</p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-1">
              <button type="button" onClick={handleClose} className="w-full sm:w-auto min-h-11 px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 text-sm font-medium">
                完成并返回
              </button>
              {trashedCount > 0 && onOpenTrash && (
                <button
                  type="button"
                  onClick={handleOpenTrash}
                  className="w-full sm:w-auto min-h-11 px-5 py-2.5 rounded-2xl bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/35 text-rose-300 text-sm font-medium inline-flex items-center justify-center gap-1.5"
                >
                  <Trash2 className="w-4 h-4" />
                  前往回收站确认清理（{trashedCount} 项）
                </button>
              )}
            </div>
          </div>
        ) : (
          <div
            className="relative w-full h-full max-w-2xl flex items-center justify-center touch-none"
            onTouchStart={(e) => {
              if (e.touches.length !== 1 || busy) return cancelSwipe();
              if ((e.target as HTMLElement | null)?.closest('video, button, input')) return;
              touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
              setIsDragging(true);
              if (currentItem.hasLivePhoto && !playingLive) {
                clearLiveHold();
                liveHoldTimerRef.current = window.setTimeout(() => {
                  liveHoldTimerRef.current = null; setLiveTranscode(false); setPlayingLive(true);
                }, 380);
              }
            }}
            onTouchMove={(e) => {
              if (!touchStartRef.current || e.touches.length !== 1) return;
              const dx = e.touches[0].clientX - touchStartRef.current.x;
              const dy = e.touches[0].clientY - touchStartRef.current.y;
              if (Math.hypot(dx, dy) > 12) clearLiveHold();
              setDragOffset({ x: dx, y: dy });
            }}
            onTouchEnd={(e) => {
              clearLiveHold();
              const start = touchStartRef.current;
              if (!start) return;
              const endTouch = e.changedTouches[0];
              const intent = resolveTriageSwipe(endTouch ? endTouch.clientX - start.x : dragOffset.x, endTouch ? endTouch.clientY - start.y : dragOffset.y);
              cancelSwipe();
              if (intent === 'organize') void handleOrganizeKeep();
              else if (intent === 'trash') void handleTrash();
              else if (intent === 'skip') handleSkip();
            }}
            onTouchCancel={cancelSwipe}
          >
            {swipeIntent && (
              <div className={`absolute top-5 z-30 px-4 py-1.5 rounded-full text-xs font-bold tracking-wide shadow-xl pointer-events-none ${
                swipeIntent === 'organize' ? 'bg-emerald-500 text-white' : swipeIntent === 'trash' ? 'bg-rose-600 text-white' : 'bg-zinc-700 text-zinc-100'
              }`}>
                {swipeIntent === 'organize' ? '松手：保留并标记已整理' : swipeIntent === 'trash' ? '松手：移入回收站' : '松手：暂跳过'}
              </div>
            )}

            <div
              className={`relative w-full h-full flex items-center justify-center rounded-2xl overflow-hidden bg-black/50 transition-shadow ${
                swipeIntent === 'organize'
                  ? 'ring-2 ring-emerald-400/80'
                  : swipeIntent === 'trash'
                    ? 'ring-2 ring-rose-500/80'
                    : swipeIntent === 'skip'
                      ? 'ring-2 ring-zinc-400/70'
                      : ''
              }`}
              style={{
                transform: `translate3d(${dragOffset.x}px, ${Math.min(40, dragOffset.y)}px, 0) rotate(${dragOffset.x * 0.03}deg)`,
                transition: isDragging ? 'none' : 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              {currentItem.mediaType === 'video' ? (
                <video
                  key={`triage-video-${currentItem.id}-${videoTranscode ? 'tr' : 'raw'}-${defaultVideoQuality}`}
                  src={mediaVideoUrl(currentItem.id, videoTranscode || defaultVideoQuality !== 'original', undefined, undefined, defaultVideoQuality)}
                  poster={mediaThumbLgUrl(currentItem.id, undefined, currentItem.mtimeMs)}
                  onError={() => { if (!videoTranscode) setVideoTranscode(true); }}
                  controls playsInline className="max-w-full max-h-full object-contain rounded-xl"
                />
              ) : (
                <>
                  <img
                    src={sharedSmallThumbCache.getObjectUrl(currentItem.id, currentItem.mtimeMs) ?? mediaThumbSmUrl(currentItem.id, undefined, currentItem.mtimeMs)}
                    alt={lgFailed ? currentItem.filename : ''} aria-hidden={!lgFailed} draggable={false}
                    className={`absolute inset-0 w-full h-full object-contain pointer-events-none transition-all duration-150 ${lgFailed ? 'opacity-100 blur-none' : lgLoaded ? 'opacity-0' : 'opacity-85 blur-[1px]'}`}
                  />
                  {!lgFailed && (
                    <img
                      ref={previewRef} key={lgSrc}
                      src={lgSrc}
                      alt={currentItem.filename} draggable={false}
                      onLoad={() => setPreview({ src: lgSrc, loaded: true })}
                      onError={() => setPreview({ src: lgSrc, loaded: false })}
                      className={`relative max-w-full max-h-full object-contain rounded-xl transition-opacity duration-150 ${lgLoaded ? 'opacity-100' : 'opacity-0'}`}
                    />
                  )}
                  {lgFailed && (
                    <div className="absolute bottom-3 left-1/2 -translate-x-1/2 px-2.5 py-1 rounded-full bg-black/70 text-[10px] text-zinc-300 backdrop-blur-xs pointer-events-none whitespace-nowrap">
                      原片暂不可访问 · 显示缓存缩略图
                    </div>
                  )}
                  {playingLive && currentItem.hasLivePhoto && (
                    <video
                      key={`triage-live-${currentItem.id}-${liveTranscode}`}
                      src={mediaLiveVideoUrl(currentItem.id, undefined, { transcode: liveTranscode, versionMs: currentItem.mtimeMs })}
                      autoPlay playsInline onEnded={() => setPlayingLive(false)}
                      onError={() => { if (!liveTranscode) setLiveTranscode(true); else setPlayingLive(false); }}
                      className="absolute inset-0 w-full h-full object-contain z-10"
                    />
                  )}
                </>
              )}

              {currentItem.mediaType === 'video' && currentItem.durationMs && (
                <div className="absolute top-3 left-3 px-2 py-0.5 rounded-full bg-black/65 text-[11px] flex items-center gap-1 pointer-events-none">
                  <Play className="w-3 h-3 fill-current" />{formatDuration(currentItem.durationMs)}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {currentItem && (
        <div className="px-4 pt-1 pb-[max(0.9rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black via-black/90 to-transparent z-20 shrink-0 space-y-2.5">
          {ratingOpen && (
            <div className="flex items-center justify-center gap-2 py-1.5">
              {[1, 2, 3, 4, 5].map((star) => (
                <button key={star} type="button" disabled={busy} onClick={() => void handleRateKeep(star)} className="size-11 rounded-full bg-white/10 hover:bg-amber-500/30 flex items-center justify-center active:scale-95" aria-label={`评 ${star} 星`}>
                  <Star className="w-5 h-5 text-amber-400 fill-amber-400" />
                </button>
              ))}
            </div>
          )}

          {shouldShowTriageGestureHint(processedCount) && (
            <div className="text-center text-[11px] text-zinc-500">
              左滑跳过 · 上滑回收站 · 右滑保留{currentItem.hasLivePhoto ? ' · 长按播实况' : ''}
            </div>
          )}

          <div className="max-w-md mx-auto grid grid-cols-5 gap-2 items-stretch">
            {actionButtons.map((b) => (
              <button key={b.label} type="button" disabled={busy} onClick={b.onClick} className={`min-h-13 flex flex-col items-center justify-center gap-1 py-2 rounded-2xl active:scale-95 transition-transform ${b.cls}`}>
                {b.icon}<span className="text-[11px]">{b.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {moveSheetOpen && currentItem && (
        <div className="fixed inset-0 z-55 safe-dialog bg-black/60 backdrop-blur-xs flex flex-col items-center justify-end sm:justify-center" onClick={() => setMoveSheetOpen(false)}>
          <div ref={moveRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="移入相册目录"
            onClick={(e) => e.stopPropagation()}
            style={moveSheetDragY > 0 ? { transform: `translateY(${moveSheetDragY}px)` } : undefined}
            className={`w-full sm:max-w-lg rounded-t-3xl sm:rounded-3xl bg-zinc-900 border-t border-zinc-800 max-h-[min(85dvh,100%)] flex flex-col overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0 ${moveSheetDragY > 0 ? '' : 'transition-transform duration-150'}`}
          >
            <div
              {...sheetHandlers}
              className="shrink-0 touch-none sm:pt-3"
            >
              <div className="sm:hidden flex justify-center pt-2 pb-1">
                <span className="w-10 h-1 rounded-full bg-zinc-700" />
              </div>
              <div className="flex items-center justify-between px-4 pb-2.5 pt-0.5 border-b border-zinc-800">
                <span className="text-sm font-semibold">移入相册目录并标记已整理</span>
                <button type="button" aria-label="关闭移动面板" onClick={() => setMoveSheetOpen(false)} className="p-1.5 rounded-full hover:bg-zinc-800 text-zinc-400">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="overflow-y-auto p-4 text-xs">
              <FolderTargetPickerContent
                variant="sheet"
                theme="dark"
                showModeToggle={false}
                flatFolders={flatFolders}
                recentFolders={recentFolders}
                canCreate={Boolean(createLib)}
                createPlaceholder="新建目录，如 家庭/2026旅行"
                createLabel="新建"
                onSelectFolder={(libId, fp) => handleMoveAndOrganize(libId, fp)}
                onCreateFolderAndMove={createLib ? async (name) => {
                  const createdPath = await onCreateFolderAlbum(createLib.libraryId, '', name);
                  if (createdPath !== null) await handleMoveAndOrganize(createLib.libraryId, createdPath);
                } : undefined}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
