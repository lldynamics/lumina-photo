import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  FolderInput,
  FolderPlus,
  Heart,
  Loader2,
  Play,
  SkipForward,
  Sparkles,
  Star,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { useModalFocus } from '../hooks/useModalFocus';
import { api } from '../lib/api';
import { flattenFolderTrees } from '../lib/folderTree';
import {
  formatCaptureDate,
  formatDuration,
  mediaLiveVideoUrl,
  mediaThumbLgUrl,
  mediaThumbSmUrl,
  mediaVideoUrl,
} from '../lib/format';
import {
  loadRecentFolderKeys,
  recordRecentFolderKey,
  resolveRecentFolders,
  resolveTriageSwipe,
} from '../lib/mobileOrganize';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import type {
  LibraryFolderTree,
  MediaFilterParams,
  MediaItem,
  TimelineBucket,
} from '../lib/types';

interface MobileTriageModalProps {
  open: boolean;
  filter: MediaFilterParams;
  folderTrees: LibraryFolderTree[];
  onClose: () => void;
  onChanged: () => void;
  onMoveToFolder: (
    mediaIds: number[],
    targetLibraryId: number,
    targetFolderPath: string,
    mode?: 'move' | 'copy',
    rethrowOnError?: boolean,
  ) => Promise<void>;
  onCreateFolderAlbum: (
    libraryId: number,
    parentPath: string,
    name: string,
  ) => Promise<string | null>;
  onNotify: (msg: string) => void;
}

type UndoEntry =
  | { kind: 'organize'; item: MediaItem }
  | { kind: 'favorite'; item: MediaItem; prevFavorite: boolean }
  | { kind: 'trash'; item: MediaItem }
  | { kind: 'rate'; item: MediaItem; prevRating: number }
  | { kind: 'skip'; item: MediaItem };

export const MobileTriageModal: React.FC<MobileTriageModalProps> = ({
  open,
  filter,
  folderTrees,
  onClose,
  onChanged,
  onMoveToFolder,
  onCreateFolderAlbum,
  onNotify,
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
  const [newSubName, setNewSubName] = useState('');
  const [playingLive, setPlayingLive] = useState(false);
  const [liveTranscode, setLiveTranscode] = useState(false);
  const [videoTranscode, setVideoTranscode] = useState(false);
  const [lgLoaded, setLgLoaded] = useState(false);
  const [lgFailed, setLgFailed] = useState(false);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const [isDragging, setIsDragging] = useState(false);

  const bucketsRef = useRef<TimelineBucket[]>([]);
  const bucketIdxRef = useRef(0);
  const nextCursorRef = useRef<string | null>(null);
  const seenIdsRef = useRef<Set<number>>(new Set());
  const fetchingMoreRef = useRef(false);
  const mutatedRef = useRef(false);
  const sessionFilterRef = useRef<MediaFilterParams>(filter);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const liveHoldTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (liveHoldTimerRef.current !== null) {
        window.clearTimeout(liveHoldTimerRef.current);
        liveHoldTimerRef.current = null;
      }
    };
  }, []);

  const flatFolders = useMemo(
    () => flattenFolderTrees(folderTrees),
    [folderTrees],
  );
  const recentFolders = useMemo(
    () => resolveRecentFolders(loadRecentFolderKeys(), flatFolders),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flatFolders, moveSheetOpen],
  );

  const fetchMoreItems = useCallback(async () => {
    if (fetchingMoreRef.current) return;
    fetchingMoreRef.current = true;
    try {
      const added: MediaItem[] = [];
      const activeFilter = sessionFilterRef.current;
      while (added.length < 24 && bucketIdxRef.current < bucketsRef.current.length) {
        const b = bucketsRef.current[bucketIdxRef.current];
        const page = await api.getBucketMedia(
          b.bucket,
          activeFilter,
          undefined,
          nextCursorRef.current
            ? { cursor: nextCursorRef.current, direction: 'next' }
            : {},
        );
        for (const item of page.items) {
          if (!seenIdsRef.current.has(item.id)) {
            seenIdsRef.current.add(item.id);
            added.push(item);
          }
        }
        if (page.nextCursor) {
          nextCursorRef.current = page.nextCursor;
        } else {
          bucketIdxRef.current += 1;
          nextCursorRef.current = null;
        }
      }
      if (added.length > 0) {
        setQueue((prev) => [...prev, ...added]);
      }
    } catch (err) {
      setError((err as Error).message || '加载待整理照片失败');
    } finally {
      fetchingMoreRef.current = false;
    }
  }, []);

  const latestFilterRef = useRef(filter);
  latestFilterRef.current = filter;

  useEffect(() => {
    if (!open) return;
    const snapshotFilter = latestFilterRef.current;
    sessionFilterRef.current = snapshotFilter;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setQueue([]);
    setProcessedCount(0);
    setTrashedCount(0);
    setUndoStack([]);
    setRatingOpen(false);
    setMoveSheetOpen(false);
    setPlayingLive(false);
    setLiveTranscode(false);
    setVideoTranscode(false);
    setDragOffset({ x: 0, y: 0 });
    mutatedRef.current = false;
    bucketsRef.current = [];
    bucketIdxRef.current = 0;
    nextCursorRef.current = null;
    seenIdsRef.current = new Set();

    api
      .getTimelineBuckets(snapshotFilter)
      .then(async (res) => {
        if (cancelled) return;
        bucketsRef.current = res.buckets;
        setTotalInitial(res.totalCount);
        await fetchMoreItems();
      })
      .catch((err) => {
        if (!cancelled) {
          setError((err as Error).message || '加载收件箱失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, fetchMoreItems]);

  // Keep buffer topped up while user triages
  useEffect(() => {
    if (!open || loading) return;
    if (
      queue.length < 10 &&
      bucketIdxRef.current < bucketsRef.current.length &&
      !fetchingMoreRef.current
    ) {
      void fetchMoreItems();
    }
  }, [open, loading, queue.length, fetchMoreItems]);

  // Preload next 2 photos for instant card transition without aborting active preloads on tail append
  const next1 = queue[1];
  const next2 = queue[2];
  useEffect(() => {
    if (!open) return;
    for (const item of [next1, next2]) {
      if (item && item.mediaType === 'photo') {
        const img = new Image();
        img.src = mediaThumbLgUrl(item.id, undefined, item.mtimeMs);
      }
    }
  }, [open, next1?.id, next1?.mtimeMs, next2?.id, next2?.mtimeMs]);

  const currentItem = queue[0] ?? null;

  useEffect(() => {
    setPlayingLive(false);
    setLiveTranscode(false);
    setVideoTranscode(false);
    setRatingOpen(false);
    setLgLoaded(false);
    setLgFailed(false);
  }, [currentItem?.id]);

  const handleClose = useCallback(() => {
    if (mutatedRef.current) {
      onChanged();
    }
    onClose();
  }, [onChanged, onClose]);

  const pushUndo = (entry: UndoEntry) => {
    setUndoStack((prev) => [...prev.slice(-29), entry]);
  };

  const advanceQueue = () => {
    setQueue((prev) => prev.slice(1));
  };

  const handleOrganizeKeep = useCallback(async () => {
    if (!currentItem || busy) return;
    setBusy(true);
    try {
      await api.batchMedia({
        mediaIds: [currentItem.id],
        action: 'markOrganized',
      });
      mutatedRef.current = true;
      pushUndo({ kind: 'organize', item: currentItem });
      setProcessedCount((c) => c + 1);
      advanceQueue();
    } catch (err) {
      onNotify((err as Error).message || '标记已整理失败');
    } finally {
      setBusy(false);
    }
  }, [currentItem, busy, onNotify]);

  const handleFavoriteKeep = useCallback(async () => {
    if (!currentItem || busy) return;
    setBusy(true);
    try {
      await api.batchMedia({
        mediaIds: [currentItem.id],
        action: 'favorite',
      });
      mutatedRef.current = true;
      pushUndo({
        kind: 'favorite',
        item: currentItem,
        prevFavorite: currentItem.isFavorite,
      });
      setProcessedCount((c) => c + 1);
      advanceQueue();
    } catch (err) {
      onNotify((err as Error).message || '收藏失败');
    } finally {
      setBusy(false);
    }
  }, [currentItem, busy, onNotify]);

  const handleRateKeep = useCallback(
    async (stars: number) => {
      if (!currentItem || busy) return;
      setBusy(true);
      setRatingOpen(false);
      try {
        await api.batchMedia({
          mediaIds: [currentItem.id],
          action: 'rate',
          rating: stars,
        });
        mutatedRef.current = true;
        pushUndo({ kind: 'rate', item: currentItem, prevRating: currentItem.rating });
        setProcessedCount((c) => c + 1);
        advanceQueue();
      } catch (err) {
        onNotify((err as Error).message || '评分失败');
      } finally {
        setBusy(false);
      }
    },
    [currentItem, busy, onNotify],
  );

  const handleTrash = useCallback(async () => {
    if (!currentItem || busy) return;
    setBusy(true);
    try {
      await api.batchMedia({
        mediaIds: [currentItem.id],
        action: 'trash',
      });
      mutatedRef.current = true;
      pushUndo({ kind: 'trash', item: currentItem });
      setProcessedCount((c) => c + 1);
      setTrashedCount((c) => c + 1);
      advanceQueue();
    } catch (err) {
      onNotify((err as Error).message || '移入回收站失败');
    } finally {
      setBusy(false);
    }
  }, [currentItem, busy, onNotify]);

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
      if (last.kind === 'trash') {
        await api.batchMedia({ mediaIds: [last.item.id], action: 'restore' });
        setTrashedCount((c) => Math.max(0, c - 1));
        setProcessedCount((c) => Math.max(0, c - 1));
      } else if (last.kind === 'organize') {
        await api.batchMedia({
          mediaIds: [last.item.id],
          action: 'unmarkOrganized',
        });
        setProcessedCount((c) => Math.max(0, c - 1));
      } else if (last.kind === 'favorite') {
        await api.batchMedia({
          mediaIds: [last.item.id],
          action: last.prevFavorite ? 'favorite' : 'unfavorite',
        });
        setProcessedCount((c) => Math.max(0, c - 1));
      } else if (last.kind === 'rate') {
        await api.batchMedia({
          mediaIds: [last.item.id],
          action: 'rate',
          rating: last.prevRating,
        });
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

  const handleMoveAndOrganize = async (
    targetLibraryId: number,
    targetFolderPath: string,
  ) => {
    if (!currentItem || busy) return;
    setBusy(true);
    setMoveSheetOpen(false);
    try {
      await onMoveToFolder(
        [currentItem.id],
        targetLibraryId,
        targetFolderPath,
        'move',
        true,
      );
      recordRecentFolderKey(targetLibraryId, targetFolderPath);
      await api
        .batchMedia({ mediaIds: [currentItem.id], action: 'markOrganized' })
        .catch(() => {});
      mutatedRef.current = true;
      setProcessedCount((c) => c + 1);
      advanceQueue();
    } catch {
      // onMoveToFolder already showed toast
    } finally {
      setBusy(false);
    }
  };

  // Keyboard shortcuts for desktop/iPad keyboard users
  useEffect(() => {
    if (!open || moveSheetOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        handleClose();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        void handleOrganizeKeep();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handleSkip();
      } else if (e.key === 'ArrowUp' || e.key === 'x' || e.key === 'X' || e.key === 'Delete') {
        e.preventDefault();
        void handleTrash();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        void handleFavoriteKeep();
      } else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        void handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    open,
    moveSheetOpen,
    handleClose,
    handleOrganizeKeep,
    handleSkip,
    handleTrash,
    handleFavoriteKeep,
    handleUndo,
  ]);

  const modalRef = useModalFocus(open);

  if (!open) return null;

  const swipeIntent = isDragging
    ? resolveTriageSwipe(dragOffset.x, dragOffset.y, 44, 52)
    : null;

  const clearLiveHold = () => {
    if (liveHoldTimerRef.current !== null) {
      window.clearTimeout(liveHoldTimerRef.current);
      liveHoldTimerRef.current = null;
    }
  };

  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label="单手快速挑片整理"
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-zinc-950 text-white flex flex-col select-none"
    >
      {/* Top Bar */}
      <div className="flex items-center justify-between px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 bg-gradient-to-b from-black/80 to-transparent z-20 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={handleClose}
            aria-label="退出快速挑片"
            className="p-2 rounded-full bg-white/10 hover:bg-white/20"
          >
            <X className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <div className="text-sm font-semibold flex items-center gap-2">
              <span>快速挑片整理</span>
              <span className="text-xs font-normal text-zinc-400 tabular-nums">
                已整理 {processedCount}
                {totalInitial > 0 ? ` / ${totalInitial}` : ''}
              </span>
            </div>
            {currentItem && (
              <div className="text-[11px] text-zinc-400 truncate">
                {formatCaptureDate(currentItem)}
                {currentItem.locationName ? ` · ${currentItem.locationName}` : ''}
                {` · ${currentItem.filename}`}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {currentItem?.hasLivePhoto && (
            <button
              type="button"
              onClick={() => {
                setPlayingLive((v) => {
                  if (!v) setLiveTranscode(false);
                  return !v;
                });
              }}
              className={`px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 ${
                playingLive
                  ? 'bg-amber-400 text-black'
                  : 'bg-white/15 hover:bg-white/25 text-white'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              实况
            </button>
          )}
          <button
            type="button"
            disabled={undoStack.length === 0 || busy}
            onClick={() => void handleUndo()}
            className="px-2.5 py-1.5 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-35 text-xs flex items-center gap-1"
            title="撤销上一步 (Z)"
          >
            <Undo2 className="w-3.5 h-3.5" />
            撤销
          </button>
        </div>
      </div>

      {/* Main Card Area */}
      <div className="flex-1 relative flex items-center justify-center overflow-hidden px-3 py-2">
        {loading ? (
          <div className="flex flex-col items-center gap-2 text-zinc-400 text-xs">
            <Loader2 className="w-6 h-6 animate-spin text-blue-400" />
            <span>正在加载待整理照片...</span>
          </div>
        ) : error ? (
          <div className="text-center space-y-3 max-w-xs">
            <div className="text-sm text-rose-400">{error}</div>
            <button
              type="button"
              onClick={handleClose}
              className="px-4 py-2 rounded-xl bg-white/15 text-xs"
            >
              返回收件箱
            </button>
          </div>
        ) : !currentItem ? (
          <div className="text-center space-y-3 px-6 max-w-sm">
            <div className="w-16 h-16 rounded-3xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-8 h-8" />
            </div>
            <div className="text-lg font-semibold">太棒了，这批照片已挑完！</div>
            <p className="text-xs text-zinc-400 leading-relaxed">
              本次共处理 {processedCount} 项
              {trashedCount > 0 ? `（其中 ${trashedCount} 项已移入软件回收站）` : ''}。
            </p>
            <button
              type="button"
              onClick={handleClose}
              className="px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 text-sm font-medium"
            >
              完成并返回
            </button>
          </div>
        ) : (
          <div
            className="relative w-full h-full max-w-2xl flex items-center justify-center touch-none"
            onTouchStart={(e) => {
              if (e.touches.length !== 1 || busy) return;
              if ((e.target as HTMLElement | null)?.closest('video, button, input')) return;
              touchStartRef.current = {
                x: e.touches[0].clientX,
                y: e.touches[0].clientY,
              };
              setIsDragging(true);
              if (currentItem.hasLivePhoto && !playingLive) {
                clearLiveHold();
                liveHoldTimerRef.current = window.setTimeout(() => {
                  liveHoldTimerRef.current = null;
                  setLiveTranscode(false);
                  setPlayingLive(true);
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
              const finalDx = endTouch ? endTouch.clientX - start.x : dragOffset.x;
              const finalDy = endTouch ? endTouch.clientY - start.y : dragOffset.y;
              const intent = resolveTriageSwipe(finalDx, finalDy);
              touchStartRef.current = null;
              setIsDragging(false);
              setDragOffset({ x: 0, y: 0 });
              if (intent === 'organize') void handleOrganizeKeep();
              else if (intent === 'trash') void handleTrash();
              else if (intent === 'skip') handleSkip();
            }}
            onTouchCancel={() => {
              clearLiveHold();
              touchStartRef.current = null;
              setIsDragging(false);
              setDragOffset({ x: 0, y: 0 });
            }}
          >
            {/* Swipe visual badge */}
            {swipeIntent && (
              <div
                className={`absolute top-5 z-30 px-4 py-1.5 rounded-full text-xs font-bold tracking-wide shadow-xl pointer-events-none ${
                  swipeIntent === 'organize'
                    ? 'bg-emerald-500 text-white'
                    : swipeIntent === 'trash'
                      ? 'bg-rose-600 text-white'
                      : 'bg-zinc-700 text-zinc-100'
                }`}
              >
                {swipeIntent === 'organize'
                  ? '松手：保留并标记已整理'
                  : swipeIntent === 'trash'
                    ? '松手：移入回收站'
                    : '松手：暂跳过'}
              </div>
            )}

            <div
              className="relative w-full h-full flex items-center justify-center rounded-2xl overflow-hidden bg-black/50"
              style={{
                transform: `translate3d(${dragOffset.x}px, ${Math.min(40, dragOffset.y)}px, 0) rotate(${dragOffset.x * 0.03}deg)`,
                transition: isDragging
                  ? 'none'
                  : 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              {currentItem.mediaType === 'video' ? (
                <video
                  key={`triage-video-${currentItem.id}-${videoTranscode ? 'tr' : 'raw'}`}
                  src={mediaVideoUrl(currentItem.id, videoTranscode)}
                  poster={mediaThumbLgUrl(
                    currentItem.id,
                    undefined,
                    currentItem.mtimeMs,
                  )}
                  onError={() => {
                    if (!videoTranscode) setVideoTranscode(true);
                  }}
                  controls
                  playsInline
                  className="max-w-full max-h-full object-contain rounded-xl"
                />
              ) : (
                <>
                  <img
                    src={
                      sharedSmallThumbCache.getObjectUrl(
                        currentItem.id,
                        currentItem.mtimeMs,
                      ) ??
                      mediaThumbSmUrl(
                        currentItem.id,
                        undefined,
                        currentItem.mtimeMs,
                      )
                    }
                    alt={lgFailed ? currentItem.filename : ''}
                    aria-hidden={!lgFailed}
                    draggable={false}
                    className={`absolute inset-0 w-full h-full object-contain pointer-events-none transition-all duration-150 ${
                      lgFailed
                        ? 'opacity-100 blur-none'
                        : lgLoaded
                          ? 'opacity-0'
                          : 'opacity-85 blur-[1px]'
                    }`}
                  />
                  {!lgFailed && (
                    <img
                      key={`triage-img-${currentItem.id}`}
                      src={mediaThumbLgUrl(
                        currentItem.id,
                        undefined,
                        currentItem.mtimeMs,
                      )}
                      alt={currentItem.filename}
                      draggable={false}
                      onLoad={() => setLgLoaded(true)}
                      onError={() => {
                        setLgLoaded(false);
                        setLgFailed(true);
                      }}
                      className={`relative max-w-full max-h-full object-contain rounded-xl transition-opacity duration-150 ${
                        lgLoaded ? 'opacity-100' : 'opacity-0'
                      }`}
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
                      src={mediaLiveVideoUrl(currentItem.id, undefined, {
                        transcode: liveTranscode,
                        versionMs: currentItem.mtimeMs,
                      })}
                      autoPlay
                      playsInline
                      onEnded={() => setPlayingLive(false)}
                      onError={() => {
                        if (!liveTranscode) setLiveTranscode(true);
                        else setPlayingLive(false);
                      }}
                      className="absolute inset-0 w-full h-full object-contain z-10"
                    />
                  )}
                </>
              )}

              {currentItem.mediaType === 'video' && currentItem.durationMs && (
                <div className="absolute top-3 left-3 px-2 py-0.5 rounded-full bg-black/65 text-[11px] flex items-center gap-1 pointer-events-none">
                  <Play className="w-3 h-3 fill-current" />
                  {formatDuration(currentItem.durationMs)}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Gesture hint & Rating Popover */}
      {currentItem && (
        <div className="px-4 pt-1 pb-[max(0.9rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black via-black/90 to-transparent z-20 shrink-0 space-y-2.5">
          {ratingOpen && (
            <div className="flex items-center justify-center gap-2 py-1.5">
              {[1, 2, 3, 4, 5].map((star) => (
                <button
                  key={star}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRateKeep(star)}
                  className="w-10 h-10 rounded-full bg-white/10 hover:bg-amber-500/30 flex items-center justify-center active:scale-95"
                  aria-label={`评 ${star} 星`}
                >
                  <Star className="w-5 h-5 text-amber-400 fill-amber-400" />
                </button>
              ))}
            </div>
          )}

          <div className="text-center text-[11px] text-zinc-500">
            左滑跳过 · 上滑回收站 · 右滑保留
            {currentItem.hasLivePhoto ? ' · 长按播实况' : ''}
          </div>

          {/* Thumb-friendly action buttons */}
          <div className="max-w-md mx-auto grid grid-cols-6 gap-2 items-center">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleTrash()}
              className="flex flex-col items-center gap-1 py-2 rounded-2xl bg-rose-600/20 hover:bg-rose-600/35 text-rose-400 active:scale-95 transition-transform"
            >
              <Trash2 className="w-5 h-5" />
              <span className="text-[10px]">回收站</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={handleSkip}
              className="flex flex-col items-center gap-1 py-2 rounded-2xl bg-white/10 hover:bg-white/20 text-zinc-200 active:scale-95 transition-transform"
            >
              <SkipForward className="w-5 h-5" />
              <span className="text-[10px]">跳过</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => setMoveSheetOpen(true)}
              className="flex flex-col items-center gap-1 py-2 rounded-2xl bg-blue-600/25 hover:bg-blue-600/40 text-blue-300 active:scale-95 transition-transform"
            >
              <FolderInput className="w-5 h-5" />
              <span className="text-[10px]">移目录</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => setRatingOpen((v) => !v)}
              className={`flex flex-col items-center gap-1 py-2 rounded-2xl active:scale-95 transition-transform ${
                ratingOpen
                  ? 'bg-amber-500/30 text-amber-300'
                  : 'bg-white/10 hover:bg-white/20 text-amber-300'
              }`}
            >
              <Star className="w-5 h-5" />
              <span className="text-[10px]">评分</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleFavoriteKeep()}
              className="flex flex-col items-center gap-1 py-2 rounded-2xl bg-pink-600/20 hover:bg-pink-600/35 text-pink-400 active:scale-95 transition-transform"
            >
              <Heart className="w-5 h-5" />
              <span className="text-[10px]">收藏</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleOrganizeKeep()}
              className="flex flex-col items-center gap-1 py-2 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-medium active:scale-95 transition-transform"
            >
              <Check className="w-5 h-5" />
              <span className="text-[10px]">保留</span>
            </button>
          </div>
        </div>
      )}

      {/* Move to Folder Bottom Sheet */}
      {moveSheetOpen && currentItem && (
        <div
          className="fixed inset-0 z-55 bg-black/60 backdrop-blur-xs flex flex-col justify-end"
          onClick={() => setMoveSheetOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="rounded-t-3xl bg-zinc-900 border-t border-zinc-800 max-h-[75vh] flex flex-col overflow-hidden pb-[env(safe-area-inset-bottom)]"
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
              <span className="text-sm font-semibold">
                移入相册目录并标记已整理
              </span>
              <button
                type="button"
                onClick={() => setMoveSheetOpen(false)}
                className="p-1.5 rounded-full hover:bg-zinc-800 text-zinc-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto p-4 space-y-3 text-xs">
              {recentFolders.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] text-zinc-400">最近常用目录</div>
                  <div className="flex flex-wrap gap-1.5">
                    {recentFolders.map((f) => (
                      <button
                        key={`triage-recent-${f.libraryId}::${f.folderPath}`}
                        type="button"
                        onClick={() =>
                          void handleMoveAndOrganize(f.libraryId, f.folderPath)
                        }
                        className="px-3 py-1.5 rounded-full bg-blue-500/20 border border-blue-500/40 text-blue-200 font-medium"
                      >
                        {f.folderPath
                          ? f.folderPath.split('/').pop()
                          : f.label.trim()}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {(() => {
                const createLib =
                  folderTrees.find((t) => !t.isLocked || t.isUnlocked) ?? folderTrees[0];
                if (!createLib) return null;
                return (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const trimmed = newSubName.trim();
                    if (!trimmed) return;
                    const createdPath = await onCreateFolderAlbum(
                      createLib.libraryId,
                      '',
                      trimmed,
                    );
                    if (createdPath !== null) {
                      setNewSubName('');
                      await handleMoveAndOrganize(
                        createLib.libraryId,
                        createdPath,
                      );
                    }
                  }}
                  className="flex gap-1.5"
                >
                  <input
                    value={newSubName}
                    onChange={(e) => setNewSubName(e.target.value)}
                    placeholder="新建目录，如 家庭/2026旅行"
                    className="flex-1 px-3 py-2 rounded-xl border border-zinc-700 bg-zinc-800 text-white outline-none"
                  />
                  <button
                    type="submit"
                    className="px-3 py-2 rounded-xl bg-blue-600 text-white font-medium flex items-center gap-1"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                    新建
                  </button>
                </form>
                );
              })()}

              <div className="divide-y divide-zinc-800 rounded-2xl border border-zinc-800 overflow-hidden">
                {flatFolders.map((f) => (
                  <button
                    key={`triage-folder-${f.libraryId}::${f.folderPath}`}
                    type="button"
                    disabled={Boolean(f.isLockedSealed)}
                    onClick={() =>
                      void handleMoveAndOrganize(f.libraryId, f.folderPath)
                    }
                    className="w-full text-left px-3.5 py-2.5 hover:bg-zinc-800 flex items-center justify-between gap-2 disabled:opacity-40"
                  >
                    <span className="whitespace-pre truncate">
                      {f.label}
                      {f.isLockedSealed ? '（🔒 加密目录）' : ''}
                    </span>
                    {!f.isLockedSealed && (
                      <span className="text-[11px] text-zinc-400 tabular-nums shrink-0">
                        {f.totalCount}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
