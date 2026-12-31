import { debugFallback } from '../lib/debug';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, Bookmark, FolderInput, Heart, Loader2, Play,
  SkipForward, Sparkles, Star, Trash2, Undo2, X,
} from 'lucide-react';
import { usePickDraft } from '../hooks/usePickDraft';
import { PickProgress } from './PickProgress';
import { useSheetDrag } from '../hooks/useSheetDrag';
import { useModalFocus } from '../hooks/useModalFocus';
import { useHlsVideo } from '../hooks/useHlsVideo';
import { api } from '../lib/api';
import { flattenFolderTrees, hasUnlockedFolders } from '../lib/folderTree';
import {
  formatCaptureDate, formatDuration, mediaLiveVideoUrl,
  mediaHlsUrl, mediaThumbLgUrl, mediaThumbSmUrl, mediaVideoUrl, supportsMseHls, supportsNativeHls, type VideoQualityTier,
} from '../lib/format';
import {
  loadRecentFolderKeys, moveAndMarkOrganized, resolveRecentFolders, resolveTriageSwipe, shouldShowTriageGestureHint, triageKeyIntent,
} from '../lib/mobileOrganize';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import { observeViewportChanges } from '../lib/viewport';
import { TrashReview } from './shared/TrashReview';
import { REVIEW_LIMIT } from '../lib/trashReview';
import type { BatchActionType, BatchActionResult, LibraryFolderTree, MediaFilterParams, MediaItem } from '../lib/types';
import { FolderTargetPickerContent } from './shared/SelectionPickers';

interface MobileTriageModalProps {
  open: boolean;
  account: string;
  filter: MediaFilterParams;
  folderTrees: LibraryFolderTree[];
  onClose: () => void;
  onTrashed: (result: BatchActionResult) => void;
  onClearFilters: () => void;
  backHandler: React.MutableRefObject<(() => boolean) | null>;
  reviewBackHandler: React.MutableRefObject<(() => boolean) | null>;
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
  | { kind: 'organize'; item: MediaItem; prevOrganized: boolean }
  | { kind: 'favorite'; item: MediaItem; prevFavorite: boolean }
  | { kind: 'pending'; item: MediaItem }
  | { kind: 'rate'; item: MediaItem; prevRating: number }
  | { kind: 'skip'; item: MediaItem };

function cardSelection(item: MediaItem) {
  return { mediaIds: [item.id], requireAll: true,
    expectedSourceVersions: item.sourceVersion ? { [item.id]: item.sourceVersion } : undefined };
}

export const MobileTriageModal: React.FC<MobileTriageModalProps> = ({
  open, account, filter, folderTrees, onClose, onTrashed, onClearFilters, backHandler, reviewBackHandler, onChanged, onMoveToFolder, onCreateFolderAlbum, onNotify, defaultVideoQuality = 'original',
}) => {
  const privateSession = useMemo(() => hasUnlockedFolders(folderTrees), [folderTrees]);
  const picks = usePickDraft(open,account,filter,privateSession);
  const { draft, pending, next1, next2, mark, undo, loading, error } = picks;
  const [unconfirmedMoves, setUnconfirmedMoves] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [manage, setManage] = useState(false);
  const seenCount = draft.marks.length;
  const totalInitial = draft.ids.length;
  const shown = picks.saved?.draft ?? draft;
  const showProgress = !!picks.saved || manage || draft.review || (totalInitial > 0 && seenCount === totalInitial);
  const [busy, setBusy] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [ratingOpen, setRatingOpen] = useState(false);
  const [moveSheetOpen, setMoveSheetOpen] = useState(false);
  const { offset: moveSheetDragY, handlers: sheetHandlers } = useSheetDrag(open && moveSheetOpen, () => setMoveSheetOpen(false));
  const [playingLive, setPlayingLive] = useState(false);
  const [liveTranscode, setLiveTranscode] = useState(false);
  const [videoTranscode, setVideoTranscode] = useState(defaultVideoQuality !== 'original');
  const [hlsFailed, setHlsFailed] = useState(false);
  const triageVideoRef = useRef<HTMLVideoElement | null>(null);
  const nativeHls = useMemo(() => supportsNativeHls(), []);
  const mseHls = useMemo(() => !nativeHls && supportsMseHls(), [nativeHls]);
  const [preview, setPreview] = useState<{ src: string; loaded: boolean } | null>(null);
  const previewRef = useRef<HTMLImageElement>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const mutatedRef = useRef(false);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const touchStartRef = useRef<{ id: number; itemId: number; x: number; y: number } | null>(null);
  const [showUpgradeHint] = useState(() => {
    try { return localStorage.getItem('lumina.triage.swipes.v2') !== '1'; } catch { return true; }
  });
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
    () => moveSheetOpen ? resolveRecentFolders(loadRecentFolderKeys(), flatFolders) : [],
    [flatFolders, moveSheetOpen],
  );

  useEffect(() => {
    setManage(false);
    setUndoStack([]);
    setReviewOpen(false);
    setUnconfirmedMoves(0);
    setMoveSheetOpen(false);
    setPreview(null);
    cancelSwipe();
  }, [picks.generation, cancelSwipe]);

  useEffect(() => {
    if (!open) return;
    for (const item of [next1, next2]) {
      if (item?.mediaType === 'photo') {
        const img = new Image();
        img.src = mediaThumbLgUrl(item.id, undefined, item.mtimeMs);
      }
    }
  }, [open, next1, next2]);

  const currentItem = !showProgress && !loading && !error ? picks.current : null;
  const caption = currentItem ? [formatCaptureDate(currentItem),currentItem.locationName,currentItem.filename].filter(Boolean).join(' · ') : '';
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
    setHlsFailed(false);
    setRatingOpen(false);
  }, [currentItem?.id, defaultVideoQuality]);

  const finish = useCallback(() => {
    if (mutatedRef.current) {
      mutatedRef.current = false;
      onChangedRef.current();
    }
    onClose();
  }, [onClose]);

  const handleClose = useCallback(() => {
    if (busy) return;
    if (pending.length && !showProgress) setReviewOpen(true);
    else finish();
  }, [busy, pending.length, showProgress, finish]);

  useEffect(() => {
    backHandler.current = () => {
      if (moveSheetOpen) { setMoveSheetOpen(false); return true; }
      if (busy) return true;
      if (manage && !draft.review) { setManage(false); return true; }
      if (!pending.length || showProgress) return false;
      setReviewOpen(true);
      return true;
    };
    return () => { backHandler.current = null; };
  }, [backHandler, busy, pending.length, moveSheetOpen, manage, draft.review, showProgress]);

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

  const pushUndo = (entry: UndoEntry) => {
    try { localStorage.setItem('lumina.triage.swipes.v2', '1'); } catch { /* optional */ debugFallback('MobileTriageModal.saveUndo'); }
    setUndoStack((prev) => [...prev.slice(-29), entry]);
  };

  const applyCardAction = useCallback(async (
    action: BatchActionType,
    undoEntry: UndoEntry,
    failMsg: string,
    extra?: { rating?: number },
  ) => {
    if (!currentItem || busy) return;
    setBusy(true);
    if (action === 'rate') setRatingOpen(false);
    try {
      // isOrganized can come from a favorite, rating or album. Setting the
      // manual flag here would keep it organized even after undoing the swipe.
      if (undoEntry.kind !== 'organize' || !undoEntry.prevOrganized) {
        await api.batchMedia({ ...cardSelection(currentItem), action, rating: extra?.rating });
        mutatedRef.current = true;
      }
      pushUndo(undoEntry);
      cancelSwipe();
      mark(currentItem,'k');
    } catch (err) {
      onNotify((err as Error).message || failMsg);
    } finally {
      setBusy(false);
    }
  }, [currentItem, busy, onNotify, cancelSwipe, mark]);

  const handleOrganizeKeep = useCallback(() =>
    currentItem ? applyCardAction('markOrganized', { kind: 'organize', item: currentItem, prevOrganized: currentItem.isOrganized }, '标记已整理失败') : Promise.resolve(),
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
  const markPending = useCallback(() => {
    if (!currentItem || busy) return;
    if (pending.length >= REVIEW_LIMIT) { setReviewOpen(true); return; }
    pushUndo({ kind: 'pending', item: currentItem });
    cancelSwipe();
    mark(currentItem,'t');
    if (pending.length + 1 === REVIEW_LIMIT) setReviewOpen(true);
  }, [currentItem, busy, pending.length, cancelSwipe, mark]);
  const handleSkip = useCallback(() => {
    if (!currentItem || busy) return;
    pushUndo({ kind: 'skip', item: currentItem });
    cancelSwipe();
    mark(currentItem,'s');
  }, [currentItem, busy, cancelSwipe, mark]);

  const handleUndo = useCallback(async () => {
    if (undoStack.length === 0 || busy) return;
    const last = undoStack[undoStack.length - 1];
    setBusy(true);
    try {
      const undoMap: Record<Exclude<UndoEntry['kind'], 'skip' | 'pending'>, () => Promise<unknown>> = {
        organize: () => api.batchMedia({ ...cardSelection(last.item), action: 'unmarkOrganized' }),
        favorite: () => api.batchMedia({ ...cardSelection(last.item), action: (last as Extract<UndoEntry, { kind: 'favorite' }>).prevFavorite ? 'favorite' : 'unfavorite' }),
        rate: () => api.batchMedia({ ...cardSelection(last.item), action: 'rate', rating: (last as Extract<UndoEntry, { kind: 'rate' }>).prevRating }),
      };
      if (last.kind !== 'skip' && last.kind !== 'pending' && !(last.kind === 'organize' && last.prevOrganized)) {
        await undoMap[last.kind]();
        mutatedRef.current = true;
      }
      setUndoStack((prev) => prev.slice(0, -1));
      undo();
      onNotify('已撤销上一步操作');
    } catch (err) {
      onNotify((err as Error).message || '撤销失败');
    } finally {
      setBusy(false);
    }
  }, [undoStack, busy, onNotify, undo]);

  const handleMoveAndOrganize = async (targetLibraryId: number, targetFolderPath: string) => {
    if (!currentItem || busy) return;
    setBusy(true);
    setMoveSheetOpen(false);
    try {
      const status = await moveAndMarkOrganized(
        () => onMoveToFolder([currentItem.id], targetLibraryId, targetFolderPath, 'move', true),
        () => api.batchMedia({ mediaIds: [currentItem.id], action: 'markOrganized' }),
      );
      mutatedRef.current = true;
      if (status !== 'organized') {
        setUnconfirmedMoves(c => c + 1);
        onNotify(`「${currentItem.filename}」已在目标目录，请核对整理状态，无需重复移动`);
      }
      cancelSwipe();
      mark(currentItem, status === 'organized' ? 'k' : 's');
      setUndoStack([]);
    } catch { /* onMoveToFolder already showed toast */ debugFallback('MobileTriageModal.moveMedia'); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (!open || reviewOpen || moveSheetOpen || showProgress || loading) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.metaKey || e.ctrlKey || e.altKey ||
          (e.target as HTMLElement)?.closest?.('input, textarea, select, video, [contenteditable]')) return;
      const intent = triageKeyIntent(e.key);
      if (!intent) return;
      e.preventDefault();
      if (intent === 'undo') void handleUndo();
      else if (!error && intent === 'organize') void handleOrganizeKeep();
      else if (!error && intent === 'favorite') void handleFavoriteKeep();
      else if (!error && intent === 'pending') markPending();
      else if (!error && intent === 'skip') handleSkip();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, reviewOpen, moveSheetOpen, showProgress, loading, error, handleOrganizeKeep, handleSkip, markPending, handleFavoriteKeep, handleUndo]);

  const modalRef = useModalFocus(open, handleClose);
  const moveRef = useModalFocus(open && moveSheetOpen && Boolean(currentItem), () => setMoveSheetOpen(false));
  const currentTriageWantsTranscode = videoTranscode || defaultVideoQuality !== 'original';
  const currentTriageUseHls = Boolean(
    currentItem?.mediaType === 'video' &&
    currentTriageWantsTranscode &&
    !hlsFailed &&
    (nativeHls || mseHls) &&
    currentItem.durationMs &&
    currentItem.durationMs > 0,
  );
  const currentTriageHlsUrl = currentTriageUseHls && currentItem
    ? mediaHlsUrl(currentItem.id, defaultVideoQuality)
    : null;
  useHlsVideo({
    videoRef: triageVideoRef,
    url: currentTriageHlsUrl,
    enabled: Boolean(currentTriageHlsUrl && mseHls),
    attachKey: `${currentItem?.id ?? 0}-${defaultVideoQuality}-${videoTranscode ? 'tr' : 'raw'}`,
    onFatalError: () => setHlsFailed(true),
  });

  if (!open) return null;

  const swipeIntent = isDragging ? resolveTriageSwipe(dragOffset.x, dragOffset.y) : null;
  const createLib = folderTrees.find((t) => !t.isLocked || t.isUnlocked);

  const hasFilters = Boolean(filter.search || filter.mediaType || filter.minRating || filter.screenshotsOnly || filter.groupPhotosOnly || filter.outsideAlbumsOnly || filter.hasLivePhotoOnly || filter.rawOnly || filter.dateFrom || filter.dateTo || filter.city || filter.location || filter.personId || filter.tagPath || filter.tagId);
  const actionButtons = [
    { label: '待删', icon: <Trash2 className="w-5 h-5" />, cls: 'bg-rose-600/20 hover:bg-rose-600/35 text-rose-400', onClick: markPending },
    { label: '跳过', icon: <SkipForward className="w-5 h-5" />, cls: 'bg-white/10 hover:bg-white/20 text-zinc-200', onClick: handleSkip },
    { label: '移目录', icon: <FolderInput className="w-5 h-5" />, cls: 'bg-blue-600/25 hover:bg-blue-600/40 text-blue-300', onClick: () => setMoveSheetOpen(true) },
    { label: '收藏', icon: <Heart className="w-5 h-5" />, cls: 'bg-pink-600/20 hover:bg-pink-600/35 text-pink-400', onClick: () => void handleFavoriteKeep() },
    { label: '保留', icon: <Check className="w-5 h-5" />, cls: 'bg-emerald-600 hover:bg-emerald-500 text-white font-medium', onClick: () => void handleOrganizeKeep() },
  ];

  return (
    <div ref={modalRef} role="dialog" aria-modal="true" aria-label="单手快速挑片整理" tabIndex={-1} className="fixed inset-0 z-50 safe-inline bg-zinc-950 text-white flex flex-col select-none">
      <div className="flex items-center justify-between px-2 min-[430px]:px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 bg-gradient-to-b from-black/80 to-transparent z-20 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button type="button" disabled={busy} onClick={handleClose} aria-label="退出快速挑片" className="size-11 grid place-items-center rounded-full bg-white/10 hover:bg-white/20 shrink-0">
            <X className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <div className="text-sm font-semibold flex flex-wrap items-center gap-x-2 whitespace-nowrap">
              <span>快速挑片</span>
              <span className="text-xs font-normal text-zinc-300 tabular-nums">
                已看 {shown.marks.length}{shown.ids.length > 0 ? ` / ${shown.ids.length}` : ''}
              </span>
            </div>
            {currentItem && <div className="hidden sm:block text-[11px] text-zinc-400 truncate">{caption}</div>}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {!showProgress && !loading && <button type="button" disabled={busy}
            onClick={() => setManage(true)} className="min-h-10 px-3 rounded-full text-xs bg-white/10 hover:bg-white/20"
            aria-label="挑片进度与跨设备接续">进度</button>}
          {currentItem && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setRatingOpen((v) => !v)}
              aria-expanded={ratingOpen} aria-label={currentItem.rating ? `评分 ${currentItem.rating} 星` : '评分'}
              className={`min-h-10 min-w-10 justify-center px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 transition-colors ${
                ratingOpen || currentItem.rating > 0
                  ? 'bg-amber-500/25 text-amber-300 border border-amber-400/30'
                  : 'bg-white/10 hover:bg-white/20 text-zinc-200'
              }`}
              title="设置星级评分"
            >
              <Star className={`w-3.5 h-3.5 ${currentItem.rating > 0 ? 'fill-current' : ''}`} />
              <span className="hidden min-[430px]:inline">{currentItem.rating > 0 ? `${currentItem.rating}★` : '评分'}</span>
            </button>
          )}
          {currentItem?.hasLivePhoto && (
            <button
              type="button"
              aria-label="实况" aria-pressed={playingLive}
              onClick={() => setPlayingLive((v) => { if (!v) setLiveTranscode(false); return !v; })}
              className={`min-h-10 min-w-10 justify-center px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 ${playingLive ? 'bg-amber-400 text-black' : 'bg-white/15 hover:bg-white/25 text-white'}`}
            >
              <Sparkles className="w-3.5 h-3.5" /><span className="hidden min-[430px]:inline">实况</span>
            </button>
          )}
          {currentItem && <button
            type="button" aria-label="撤销" disabled={undoStack.length === 0 || busy} onClick={() => void handleUndo()}
            className="min-h-10 min-w-10 justify-center px-2.5 py-1.5 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-35 text-xs flex items-center gap-1" title="撤销上一次挑片标记 (Z)，不撤销原件移动"
          >
            <Undo2 className="w-3.5 h-3.5" /><span className="hidden min-[430px]:inline">撤销</span>
          </button>}
        </div>
      </div>

      {currentItem && <div className="sm:hidden text-center text-xs text-zinc-400 truncate px-3 pb-1.5">{caption}</div>}
      {picks.problem && <p role="alert" className="px-4 py-2 text-center text-xs text-rose-200">{picks.problem}</p>}
      {picks.removed > 0 && <p role="status" className="text-center text-xs text-amber-200">已排除 {picks.removed} 项失效、已变化或无权查看的原件</p>}
      {unconfirmedMoves > 0 && <p role="alert" className="px-4 py-2 text-center text-xs text-amber-200">
        {unconfirmedMoves} 项已在目标目录，整理标记尚未确认。请返回待整理核对，避免重复移动。
      </p>}
      <div className="flex-1 relative flex items-center justify-center overflow-hidden px-3 py-2">
        {loading || (!error && !showProgress && !currentItem && seenCount < totalInitial) ? (
          <div className="flex flex-col items-center gap-2 text-zinc-400 text-xs">
            <Loader2 className="w-6 h-6 motion-safe:animate-spin text-teal-400" /><span>正在加载待整理照片...</span>
          </div>
        ) : showProgress ? (
          <div className="w-full h-full flex flex-col items-center justify-center min-h-0">
            {error && <p role="alert" className="text-sm text-rose-300 px-4">{error}</p>}
            <PickProgress session={picks} busy={busy} setBusy={setBusy} onExit={finish}
              onReview={() => setReviewOpen(true)} onChanged={() => { mutatedRef.current = true; }}
              onContinue={() => {
                if (draft.review) picks.update(d => ({...d,review:false,batchStart:d.marks.length}));
                setManage(false);
              }} />
          </div>
        ) : error ? (
          <div className="text-center space-y-3 max-w-xs">
            <div className="text-sm text-rose-400">{error}</div>
            <button type="button" onClick={() => void picks.retry()} className="px-4 min-h-11 rounded-xl bg-white/15">重试</button>
            <button type="button" onClick={handleClose} className="px-4 min-h-11 rounded-xl bg-white/15 text-xs">返回收件箱</button>
          </div>
        ) : !currentItem ? (
          <div className="text-center space-y-4 px-6 max-w-sm">
            <p className="text-lg font-semibold">当前条件下没有可挑选的照片</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {hasFilters && <button type="button" className="min-h-11 px-4 rounded-xl bg-blue-600" onClick={() => { onClearFilters(); finish(); }}>清除条件</button>}
              <button type="button" onClick={finish} className="min-h-11 px-4 rounded-xl bg-white/15">返回待整理</button>
            </div>
          </div>
        ) : (
          <div
            className="relative w-full h-full max-w-2xl flex items-center justify-center touch-none"
            onPointerDown={e => {
              if (!e.isPrimary || e.button !== 0 || busy) return cancelSwipe();
              if ((e.target as HTMLElement).closest('video, button, input')) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              touchStartRef.current = { id: e.pointerId, itemId: currentItem.id, x: e.clientX, y: e.clientY };
              setIsDragging(true);
              if (currentItem.hasLivePhoto && !playingLive) {
                clearLiveHold();
                liveHoldTimerRef.current = window.setTimeout(() => {
                  cancelSwipe();
                  setLiveTranscode(false);
                  setPlayingLive(true);
                }, 380);
              }
            }}
            onPointerMove={e => {
              const start = touchStartRef.current;
              if (!start || start.id !== e.pointerId) return;
              const dx = e.clientX - start.x;
              const dy = e.clientY - start.y;
              if (Math.hypot(dx, dy) > 12) clearLiveHold();
              setDragOffset({ x: dx, y: dy });
            }}
            onPointerUp={e => {
              const start = touchStartRef.current;
              if (!start || start.id !== e.pointerId) return;
              cancelSwipe();
              if (start.itemId !== currentItem.id || busy || reviewOpen || moveSheetOpen) return;
              const intent = resolveTriageSwipe(e.clientX - start.x, e.clientY - start.y);
              if (intent === 'organize') void handleOrganizeKeep();
              else if (intent === 'pending') markPending();
              else if (intent === 'favorite') void handleFavoriteKeep();
            }}
            onPointerCancel={cancelSwipe}
            onLostPointerCapture={e => { if (touchStartRef.current?.id === e.pointerId) cancelSwipe(); }}
          >
            <button type="button" aria-pressed={draft.preferred === currentItem.id} disabled={busy}
              className="absolute top-3 left-3 z-20 flex items-center gap-1 min-h-11 px-3 rounded-full bg-black/70 text-xs text-white aria-pressed:text-amber-300"
              onClick={() => picks.update(d => ({ ...d, preferred:d.preferred === currentItem.id ? undefined : currentItem.id }))}>
              <Bookmark className={'size-4 ' + (draft.preferred === currentItem.id ? 'fill-current' : '')} />
              {draft.preferred === currentItem.id ? '已选首选' : '选为首选'}
            </button>
            {swipeIntent && (
              <div className={`absolute top-5 z-30 px-4 py-1.5 rounded-full text-xs font-bold tracking-wide shadow-xl pointer-events-none ${
                swipeIntent === 'organize' ? 'bg-emerald-500 text-white' : swipeIntent === 'pending' ? 'bg-rose-600 text-white' : 'bg-zinc-700 text-zinc-100'
              }`}>
                {swipeIntent === 'organize' ? '松手：保留并标记已整理' : swipeIntent === 'pending' ? '松手标记待删，复核后处理' : '松手收藏'}
              </div>
            )}

            <div
              className={`relative w-full h-full flex items-center justify-center rounded-2xl overflow-hidden bg-black/50 transition-shadow ${
                swipeIntent === 'organize'
                  ? 'ring-2 ring-emerald-400/80'
                  : swipeIntent === 'pending'
                    ? 'ring-2 ring-rose-500/80'
                    : swipeIntent === 'favorite'
                      ? 'ring-2 ring-zinc-400/70'
                      : ''
              }`}
              style={{
                transform: `translate3d(${dragOffset.x}px, ${Math.min(40, dragOffset.y)}px, 0) rotate(${dragOffset.x * 0.03}deg)`,
                transition: isDragging ? 'none' : 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              {currentItem.mediaType === 'video' ? (() => {
                const wantsTranscode = currentTriageWantsTranscode;
                const useHls = currentTriageUseHls;
                return (
                <video
                  ref={triageVideoRef}
                  key={`triage-video-${currentItem.id}-${videoTranscode ? 'tr' : 'raw'}-${useHls ? 'hls' : 'mp4'}-${defaultVideoQuality}`}
                  src={useHls
                    ? (nativeHls ? mediaHlsUrl(currentItem.id, defaultVideoQuality) : undefined)
                    : mediaVideoUrl(currentItem.id, wantsTranscode, undefined, undefined, defaultVideoQuality)}
                  poster={mediaThumbLgUrl(currentItem.id, undefined, currentItem.mtimeMs)}
                  onError={() => {
                    if (useHls) setHlsFailed(true);
                    else if (!videoTranscode) setVideoTranscode(true);
                  }}
                  controls playsInline className="max-w-full max-h-full object-contain rounded-xl"
                />
                );
              })() : (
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
                <div className="absolute top-3 right-3 px-2 py-0.5 rounded-full bg-black/65 text-[11px] flex items-center gap-1 pointer-events-none">
                  <Play className="w-3 h-3 fill-current" />{formatDuration(currentItem.durationMs)}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {currentItem && !error && (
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

          {pending.length > 0 && <div className="text-center">
            <button type="button" disabled={busy} className="text-xs text-rose-200 bg-rose-900/40 px-4 rounded-full min-h-10"
              onClick={() => setReviewOpen(true)}>复核待删 {picks.counts.t} 项 · {picks.counts.t > REVIEW_LIMIT ? '分批核对' : '尚未移入回收站'}</button>
          </div>}
          <div className="text-center text-xs text-zinc-300">
            {showUpgradeHint && shouldShowTriageGestureHint(seenCount) && <p className="text-amber-200 mb-1">手势已更新 · 待删只做标记，退出前可撤销</p>}
            左滑待删 · 上滑收藏 · 右滑保留{currentItem.hasLivePhoto ? ' · 长按播实况' : ''}
          </div>

          <div className="max-w-md mx-auto grid grid-cols-5 gap-2 items-stretch">
            {actionButtons.map((b) => (
              <button key={b.label} type="button" disabled={busy} onClick={b.onClick} className={`min-h-13 flex flex-col items-center justify-center gap-1 py-2 rounded-2xl active:scale-95 transition-transform ${b.cls}`}>
                {b.icon}<span className="text-[11px]">{b.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {reviewOpen && pending.length > 0 && <TrashReview items={pending} filter={{}} morePending={picks.counts.t > pending.length}
        backHandler={reviewBackHandler} onCancel={excluded => {
          // An unchecked original stays untouched, including when the user
          // goes back, continues swiping and then opens the review again.
          if (excluded.size) {
            picks.revise(excluded,'s');
            setUndoStack(prev => prev.map(entry =>
              entry.kind === 'pending' && excluded.has(entry.item.id) ? { kind: 'skip', item: entry.item } : entry));
          }
          setReviewOpen(false);
        }} onDiscard={() => {
          picks.revise(new Set(pending.map(item=>item.id)), 's');
          finish();
        }}
        onApplied={result => {
          picks.finishReview(pending, result.trashUndo?.mediaIds ?? []);
          mutatedRef.current = true;
          finish();
          onTrashed(result);
        }} />}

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
                <button type="button" aria-label="关闭移动面板" onClick={() => setMoveSheetOpen(false)} className="size-11 sm:size-9 grid place-items-center rounded-full hover:bg-zinc-800 text-zinc-400">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="overflow-y-auto p-4 text-xs">
              <p className="mb-3 text-amber-200">选择目录后会移动磁盘原件。挑片的撤销按钮只撤销标记，无法撤销移动。</p>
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
