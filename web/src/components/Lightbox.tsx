import { useConfirm } from './shared/Confirmation';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Crop,
  Download,
  Film,
  FolderArchive,
  Heart,
  History,
  Image as ImageIcon,
  Info,
  Keyboard,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  ScanFace,
  Share2,
  Sparkles,
  Star,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useModalFocus } from '../hooks/useModalFocus';
import { api } from '../lib/api';
import { LightboxAdjust, usePhotoAdjustments } from './lightbox/LightboxAdjust';
import { AdjustPreview } from './insights/AdjustEditor';
import { batchCatalogChange, type CatalogChange } from '../lib/catalogRefresh';
import {
  formatCaptureDate,
  formatDuration,
  mediaLiveBundleUrl,
  mediaLiveVideoUrl,
  mediaOriginalUrl,
  mediaThumbLgUrl,
  mediaThumbSmUrl,
  mediaVideoUrl,
  type VideoQualityTier,
} from '../lib/format';
import { clampPanOffset, computeFocalZoomPan, isDoubleTap, resizePanOffset, supportsWebFileShare } from '../lib/mobileOrganize';
import { observeViewportChanges } from '../lib/viewport';
import type { SlideshowIntervalSec } from '../lib/preferences';
import { Filmstrip } from './lightbox/Filmstrip';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import type {
  AlbumNode,
  BatchActionResult,
  BatchActionType,
  LibraryFolderTree,
  LibraryStats,
  MediaDetail,
  MediaItem,
  MediaMetadataPatch,
  PhotoTransformRequest,
  TagItem,
} from '../lib/types';
import { LightboxCropOverlay } from './LightboxCropOverlay';
import { LightboxActions } from './lightbox/LightboxActions';
import { LightboxFaceOverlay } from './lightbox/LightboxFaceOverlay';
import { LightboxInfoDrawer } from './lightbox/LightboxInfoDrawer';
import { LightboxShortcutsOverlay } from './lightbox/LightboxShortcutsOverlay';
import { enqueueMediaEdit, pendingMarks, type PendingEdit } from './lightbox/mediaEdits';

interface LightboxProps {
  items: MediaItem[];
  currentId: number;
  onClose: () => void;
  onChangeId: (id: number) => void;
  onNearBoundary?: (direction: 'prev' | 'next') => void;
  onMutated: (opts: { change: CatalogChange; structural?: boolean; stats?: LibraryStats }) => void;
  onItemPatched?: (updated: MediaDetail) => void;
  onItemCreated?: (created: MediaDetail, sourceId: number) => void;
  onItemTrashed?: (id: number, result: BatchActionResult) => void;
  notifications?: React.ReactNode;
  onNotify?: (msg: string) => void;
  initialCropOpen?: boolean;
  onClearInitialCrop?: () => void;
  onMoveToFolder?: (mediaId: number, targetLibraryId: number, targetFolderPath: string) => Promise<void>;
  onSetFolderCover?: (libraryId: number, folderPath: string, mediaId: number) => Promise<void>;
  onJumpToPerson?: (personId: number) => void;
  onFindVisualSimilar?: (item: MediaItem) => void;
  folderTrees?: LibraryFolderTree[];
  albums?: AlbumNode[];
  tags?: TagItem[];
  shareToken?: string;
  allowDownload?: boolean;
  readOnly?: boolean;
  defaultSlideshowIntervalSec?: SlideshowIntervalSec;
  defaultShowFaceBoxes?: boolean;
  defaultVideoQuality?: VideoQualityTier;
  onSlideshowIntervalChange?: (sec: SlideshowIntervalSec) => void;
  onVideoQualityChange?: (quality: VideoQualityTier) => void;
}

const ICON_BTN = 'p-2 rounded-full bg-white/10 hover:bg-white/20 transition-colors';
const NAV_BTN = 'hidden sm:flex absolute z-20 w-11 h-11 rounded-full bg-black/45 hover:bg-black/75 items-center justify-center transition-colors';
const SLIDESHOW_SECS: SlideshowIntervalSec[] = [3, 5, 8, 15];
const STARS = [1, 2, 3, 4, 5];

function touchDistance(t1: React.Touch, t2: React.Touch): number {
  return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
}

function touchMidpoint(t1: React.Touch, t2: React.Touch): { x: number; y: number } {
  return { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
}

export const Lightbox: React.FC<LightboxProps> = ({
  items,
  currentId,
  onClose,
  onChangeId,
  onNearBoundary,
  onMutated,
  onItemPatched,
  onItemCreated,
  onItemTrashed,
  notifications,
  onNotify,
  initialCropOpen = false,
  onClearInitialCrop,
  onMoveToFolder,
  onSetFolderCover,
  onJumpToPerson,
  onFindVisualSimilar,
  folderTrees = [],
  albums = [],
  tags = [],
  shareToken,
  allowDownload = true,
  readOnly = false,
  defaultSlideshowIntervalSec = 5,
  defaultShowFaceBoxes = false,
  defaultVideoQuality = 'original',
  onSlideshowIntervalChange,
  onVideoQualityChange,
}) => {
  const currentIndex = useMemo(() => items.findIndex((it) => it.id === currentId), [items, currentId]);
  const currentItem = items[currentIndex];
  const ask = useConfirm(currentItem?.id);

  const [loadedDetail, setLoadedDetail] = useState<MediaDetail | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const [detailRetry, setDetailRetry] = useState(0);
  const activeDetailId = useRef(currentId);
  activeDetailId.current = currentId;
  const detailRequest = useRef<AbortController | null>(null);
  const detail = loadedDetail?.id === currentId ? loadedDetail : null;
  const setDetail = useCallback((value: MediaDetail | null) => {
    if (value && value.id !== activeDetailId.current) return;
    // A completed mutation supersedes any initial read still in flight.
    detailRequest.current?.abort();
    setDetailFailed(false);
    setLoadedDetail(value);
  }, []);

  const [infoOpen, setInfoOpen] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [imgRetryKey, setImgRetryKey] = useState(0);
  const effectiveMtime = detail?.mtimeMs ?? currentItem?.mtimeMs;
  const adjustments = usePhotoAdjustments(shareToken ? undefined : detail ?? currentItem);
  const canViewOriginal = !shareToken || allowDownload;
  const imgSrc = showOriginal && canViewOriginal
    ? mediaOriginalUrl(currentId, false, shareToken, effectiveMtime)
    : mediaThumbLgUrl(currentId, shareToken, effectiveMtime);
  const imgKey = `${imgSrc}#${imgRetryKey}`;
  const [imageResult, setImageResult] = useState<{ key: string; status: 'loaded' | 'error' } | null>(null);
  // Discard the previous attempt even on A → B → A before B has finished loading.
  React.useLayoutEffect(() => {
    setImageResult(previous => previous?.key === imgKey ? previous : null);
  }, [imgKey]);
  const mainImgLoaded = imageResult?.key === imgKey && imageResult.status === 'loaded';
  const mainImgError = imageResult?.key === imgKey && imageResult.status === 'error';
  const [transcodeVideo, setTranscodeVideo] = useState(defaultVideoQuality !== 'original');
  const [videoQuality, setVideoQuality] = useState<VideoQualityTier>(defaultVideoQuality);
  const preferredVideoQualityRef = useRef<VideoQualityTier>(defaultVideoQuality);
  preferredVideoQualityRef.current = defaultVideoQuality;
  const [transcodeStartSec, setTranscodeStartSec] = useState(0);
  const [playheadOffsetSec, setPlayheadOffsetSec] = useState(0);
  const [transcodeDraftSec, setTranscodeDraftSec] = useState<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const isTranscodingActive = transcodeVideo || videoQuality !== 'original';
  const togglePlayback = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPaused(true));
    else video.pause();
  }, []);
  const seekDraft = useRef<number | null>(null);
  const commitSeek = useCallback(() => {
    if (seekDraft.current === null) return;
    if (seekDraft.current === transcodeStartSec && videoRef.current) {
      // A transcoded stream is not natively seekable. Reload this segment.
      videoRef.current.load();
    }
    setTranscodeStartSec(seekDraft.current);
    setPlayheadOffsetSec(0);
    seekDraft.current = null;
    setTranscodeDraftSec(null);
  }, [transcodeStartSec]);
  const [videoError, setVideoError] = useState(false);
  const [videoRetryKey, setVideoRetryKey] = useState(0);
  const [splittingLive, setSplittingLive] = useState(false);
  const [playingLive, setPlayingLive] = useState(false);
  const [liveTranscode, setLiveTranscode] = useState(false);
  const [liveDownloadOpen, setLiveDownloadOpen] = useState(false);
  const [nativeSharing, setNativeSharing] = useState(false);
  const [chromeHidden, setChromeHidden] = useState(false);
  const liveDownloadRef = useRef<HTMLDivElement | null>(null);
  const canWebShare = useMemo(() => supportsWebFileShare(), []);

  const [cropModeOpen, setCropModeOpen] = useState(false);
  const [imageEdits, setImageEdits] = useState(new Map<number, 'rotate' | 'transform' | 'adjust'>());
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

  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ dragging: boolean; pointerId: number | null; startX: number; startY: number; origX: number; origY: number }>({
    dragging: false, pointerId: null, startX: 0, startY: 0, origX: 0, origY: 0,
  });
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const pinchRef = useRef<{
    startDist: number;
    startScale: number;
    startPan: { x: number; y: number };
    startMidOffsetX: number;
    startMidOffsetY: number;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const touchPointerRef = useRef(false);
  const singleTapTimerRef = useRef<number | null>(null);
  const liveLongPressRef = useRef<number | null>(null);
  const [dismissDragY, setDismissDragY] = useState(0);
  const [swipeOffsetX, setSwipeOffsetX] = useState(0);

  const editQueue = useRef(new Map<number, Promise<unknown>>());
  const [pendingEdits, setPendingEdits] = useState<PendingEdit[]>([]);
  const { isFav, isOrg, rating, savingMeta } = pendingMarks(detail ?? currentItem, pendingEdits);
  const [editingFaceId, setEditingFaceId] = useState<number | null>(null);
  const [hoveredFaceId, setHoveredFaceId] = useState<number | null>(null);
  const [showFaceBoxes, setShowFaceBoxes] = useState(defaultShowFaceBoxes);
  const [slideshowPlaying, setSlideshowPlaying] = useState(false);
  const [slideshowIntervalSec, setSlideshowIntervalSec] = useState<SlideshowIntervalSec>(defaultSlideshowIntervalSec);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const mainImgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const trashedIds = useRef(new Set<number>());
  useEffect(() => {
    // Only suppress pending removals until the parent has applied them.
    for (const id of trashedIds.current) {
      if (!items.some(item => item.id === id)) trashedIds.current.delete(id);
    }
  }, [items]);
  const trashingIdsRef = useRef<Set<number>>(new Set());
  const zoomTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const cropModeOpenRef = useRef(cropModeOpen);
  cropModeOpenRef.current = cropModeOpen;
  const isCurrentPhotoRef = useRef(currentItem?.mediaType === 'photo');
  isCurrentPhotoRef.current = currentItem?.mediaType === 'photo';
  const [imgBox, setImgBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  const clearLiveLongPress = useCallback(() => {
    if (liveLongPressRef.current !== null) {
      window.clearTimeout(liveLongPressRef.current);
      liveLongPressRef.current = null;
    }
  }, []);

  const resetZoom = useCallback(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const adjustZoom = useCallback((delta: number) => {
    setScale((s) => {
      const next = Math.min(5, Math.max(1, s + delta));
      if (next <= 1) {
        setPan({ x: 0, y: 0 });
      } else {
        const rect = stageRef.current?.getBoundingClientRect();
        const stageW = rect?.width ?? window.innerWidth;
        const stageH = rect?.height ?? window.innerHeight;
        setPan((prev) => clampPanOffset(prev, next, stageW, stageH));
      }
      return next;
    });
  }, []);

  const openCropEditor = useCallback(() => {
    setSlideshowPlaying(false);
    setPlayingLive(false);
    setCropModeOpen(true);
  }, []);

  const clearSingleTapTimer = useCallback(() => {
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => { clearLiveLongPress(); clearSingleTapTimer(); }, [clearLiveLongPress, clearSingleTapTimer]);

  const measureImgBox = useCallback(() => {
    const img = mainImgRef.current;
    if (!img || img.offsetWidth === 0 || img.offsetHeight === 0) return setImgBox(null);
    setImgBox({ left: img.offsetLeft, top: img.offsetTop, width: img.offsetWidth, height: img.offsetHeight });
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    const img = mainImgRef.current;
    if (!stage) return;
    // WebKit may finish a cached image before the first effect runs.
    if (!mainImgLoaded && img?.complete && img.naturalWidth > 0) {
      setImageResult({ key: imgKey, status: 'loaded' });
    }
    const size = () => ({
      width: img?.offsetWidth || stage.clientWidth,
      height: img?.offsetHeight || stage.clientHeight,
    });
    let previous = size();
    if (mainImgLoaded) measureImgBox();
    else setImgBox(null);
    const ro = new ResizeObserver(() => {
      if (!stage.clientWidth || !stage.clientHeight) return;
      const from = previous;
      const next = size();
      previous = next;
      if (mainImgLoaded) measureImgBox();
      if (scaleRef.current > 1) {
        const viewport = { width: stage.clientWidth, height: stage.clientHeight };
        const zoom = scaleRef.current;
        setPan(p => resizePanOffset(p, zoom, from, next, viewport));
      }
    });
    ro.observe(stage);
    if (img) ro.observe(img);
    return () => ro.disconnect();
  }, [mainImgLoaded, imgKey, measureImgBox]);

  const cancelGesture = useCallback(() => {
    clearLiveLongPress();
    clearSingleTapTimer();
    lastTapRef.current = null;
    swipeStartRef.current = null;
    zoomTouchStartRef.current = null;
    pinchRef.current = null;
    dragRef.current.dragging = false;
    dragRef.current.pointerId = null;
    setDismissDragY(0);
    setSwipeOffsetX(0);
  }, [clearLiveLongPress, clearSingleTapTimer]);

  useEffect(() => observeViewportChanges(cancelGesture), [cancelGesture]);

  useEffect(() => {
    cancelGesture();
    resetZoom();
    setShowOriginal(false);
    setImgRetryKey(0);
    const prefQuality = preferredVideoQualityRef.current;
    setTranscodeVideo(prefQuality !== 'original');
    setVideoQuality(prefQuality);
    setTranscodeStartSec(0);
    setPlayheadOffsetSec(0);
    seekDraft.current = null;
    setTranscodeDraftSec(null);
    setVideoError(false);
    setVideoRetryKey(0);
    setPaused(false);
    setPlayingLive(false);
    setLiveTranscode(false);
    setLiveDownloadOpen(false);
    setCropModeOpen(false);
    setEditingFaceId(null);
    setHoveredFaceId(null);
  }, [currentId, cancelGesture, resetZoom]);

  useEffect(() => {
    if (cropModeOpen || infoOpen || mainImgError || videoError || shortcutsOpen) {
      setChromeHidden(false);
    }
  }, [cropModeOpen, infoOpen, mainImgError, videoError, shortcutsOpen]);

  useEffect(() => {
    if (initialCropOpen && !shareToken && !readOnly && currentItem?.mediaType === 'photo') {
      openCropEditor();
      onClearInitialCrop?.();
    }
  }, [initialCropOpen, shareToken, readOnly, currentItem?.id, currentItem?.mediaType, openCropEditor, onClearInitialCrop]);

  useEffect(() => {
    if (!liveDownloadOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (liveDownloadRef.current && !liveDownloadRef.current.contains(ev.target as Node)) setLiveDownloadOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [liveDownloadOpen]);

  useEffect(() => {
    if (!onNearBoundary || currentIndex < 0) return;
    if (currentIndex <= 2) onNearBoundary('prev');
    if (currentIndex >= items.length - 3) onNearBoundary('next');
  }, [currentIndex, items.length, onNearBoundary]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (cropModeOpenRef.current || !isCurrentPhotoRef.current) return;
      if (e.ctrlKey || e.metaKey || scaleRef.current > 1 || e.altKey) {
        e.preventDefault();
        adjustZoom(e.deltaY < 0 ? 0.25 : -0.25);
      }
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, [currentId, adjustZoom]);

  useEffect(() => {
    setDetailFailed(false);
    if (!currentItem || shareToken) return setDetail(null);
    const controller = new AbortController();
    detailRequest.current = controller;
    api
      .getMediaDetail(currentItem.id, controller.signal)
      .then((d) => !controller.signal.aborted && d.id === activeDetailId.current && setLoadedDetail(d))
      .catch(() => !controller.signal.aborted && setDetailFailed(true));
    return () => controller.abort();
  }, [currentItem?.id, shareToken, detailRetry, setDetail]);

  useEffect(() => {
    const neighbors = [items[currentIndex - 1], items[currentIndex + 1]];
    for (const n of neighbors) {
      if (n?.mediaType === 'photo') {
        const img = new Image();
        img.src = mediaThumbLgUrl(n.id, shareToken, n.mtimeMs);
      }
    }
  }, [currentIndex, items, shareToken]);

  const goPrev = useCallback(() => {
    if (currentIndex > 0) onChangeId(items[currentIndex - 1].id);
  }, [currentIndex, items, onChangeId]);

  const goNext = useCallback(() => {
    if (currentIndex >= 0 && currentIndex < items.length - 1) onChangeId(items[currentIndex + 1].id);
  }, [currentIndex, items, onChangeId]);

  const advanceSlideshow = useCallback(() => {
    if (items.length <= 1) return setSlideshowPlaying(false);
    onChangeId(currentIndex >= 0 && currentIndex < items.length - 1 ? items[currentIndex + 1].id : items[0].id);
  }, [currentIndex, items, onChangeId]);

  useEffect(() => {
    if (scale > 1 && slideshowPlaying) setSlideshowPlaying(false);
  }, [scale, slideshowPlaying]);

  useEffect(() => {
    if (!slideshowPlaying || !currentItem) return;
    if (items.length <= 1) return setSlideshowPlaying(false);
    if (currentItem.mediaType === 'video' || playingLive) return;
    const timer = window.setTimeout(advanceSlideshow, slideshowIntervalSec * 1000);
    return () => window.clearTimeout(timer);
  }, [slideshowPlaying, slideshowIntervalSec, currentItem, items.length, playingLive, advanceSlideshow]);

  const applySingleUpdate = useCallback(
    async (patch: MediaMetadataPatch, opts?: { rethrow?: boolean }) => {
      if (!currentItem || shareToken || readOnly || trashingIdsRef.current.has(currentItem.id)) return;
      const edit = { id: currentItem.id, patch };
      setPendingEdits(prev => [...prev, edit]);
      try {
        const updated = await enqueueMediaEdit(editQueue.current, edit.id, () => api.updateMedia(edit.id, patch));
        setDetail(updated);
        onItemPatched?.(updated);
        const structural = patch.takenAt !== undefined || patch.estimatedDate !== undefined || patch.scanDate !== undefined;
        onMutated({ change: structural ? 'dates' : 'marks', structural });
      } catch (err) {
        onNotify?.((err as Error).message || '保存更改失败');
        if (opts?.rethrow) throw err;
      } finally {
        setPendingEdits(prev => prev.filter(item => item !== edit));
      }
    },
    [currentItem, shareToken, readOnly, setDetail, onMutated, onItemPatched, onNotify],
  );

  const applyBatch = useCallback(
    async (action: BatchActionType, extra?: { albumId?: number; tagPath?: string; rating?: number }) => {
      if (!currentItem || shareToken || readOnly || trashingIdsRef.current.has(currentItem.id)) return;
      const targetId = currentItem.id;
      if (action === 'trash') trashingIdsRef.current.add(targetId);
      try {
        const { res, refreshed } = await enqueueMediaEdit(editQueue.current, targetId, async () => {
          const res = await api.batchMedia({ mediaIds: [targetId], action, ...extra });
          return { res, refreshed: action === 'trash' ? null : await api.getMediaDetail(targetId) };
        });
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
          const index = latest.findIndex(item => item.id === targetId);
          const start = index < 0 ? Math.min(currentIndex, latest.length) : index + 1;
          const available = (item: MediaItem) => !trashedIds.current.has(item.id) && !trashingIdsRef.current.has(item.id);
          const nextItem = latest.slice(start).find(available) ?? latest.slice(0, start).reverse().find(available);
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
    [currentItem, shareToken, readOnly, items, currentIndex, setDetail, onMutated, onItemPatched, onItemTrashed, onChangeId, onClose, onNotify],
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
    [setDetail, onItemPatched, onMutated],
  );

  const runImageEdit = useCallback(
    async <T,>(mode: 'rotate' | 'transform', task: (id: number) => Promise<T>, onSuccess: (res: T, id: number, isCurrent: boolean) => void) => {
      if (!currentItem || shareToken || readOnly || rotating || transformBusy || trashingIdsRef.current.has(currentItem.id)) return;
      const id = currentItem.id;
      setImageEdit(id, mode);
      try {
        const res = await enqueueMediaEdit(editQueue.current, id, () => task(id));
        onSuccess(res, id, activeDetailId.current === id);
      } catch (err) {
        onNotify?.((err as Error).message);
      } finally {
        setImageEdit(id, null);
      }
    },
    [currentItem, shareToken, readOnly, rotating, transformBusy, setImageEdit, onNotify],
  );

  const handleRotate = useCallback(
    async (angle: 90 | 180 | 270) => {
      if (currentItem?.mediaType !== 'photo') return;
      if (currentItem.hasLivePhoto && !shareToken && !readOnly && !editBusy) {
        openCropEditor();
        onNotify?.('实况照片已打开裁剪与翻转面板，可「另存为新照片」保留原实况动态效果');
        return;
      }
      await runImageEdit('rotate', (id) => api.rotateMedia(id, angle), (res, _id, isCurrent) => {
        applyEditedResult(res.media, isCurrent);
        onNotify?.(`已旋转 ${angle}°，原片已保存至同目录 ${res.originalBackup}`);
      });
    },
    [currentItem, shareToken, readOnly, editBusy, openCropEditor, onNotify, runImageEdit, applyEditedResult],
  );

  const handleApplyTransform = useCallback(
    async (req: PhotoTransformRequest) =>
      runImageEdit('transform', (id) => api.transformMedia(id, req), (res, id, isCurrent) => {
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
          onNotify?.(res.originalBackup ? `已保存修改，最初原片已安全留底于 ${res.originalBackup}` : '已保存裁剪与翻转修改');
        }
      }),
    [runImageEdit, resetZoom, onItemCreated, onMutated, onNotify, applyEditedResult],
  );

  const handleRevertOriginal = useCallback(async () => {
    if (!detail?.hasOriginalBackup || editBusy || shareToken || readOnly) return;
    if (!await ask('确认将该照片无损还原为首次旋转/裁剪前的最初原图吗？')) return;
    await runImageEdit('transform', (id) => api.revertMediaOriginal(id), (res, _id, isCurrent) => {
      if (isCurrent) resetZoom();
      applyEditedResult(res.media, isCurrent);
      onNotify?.('已无损恢复至最初原图');
    });
  }, [detail?.hasOriginalBackup, editBusy, shareToken, readOnly, runImageEdit, resetZoom, applyEditedResult, onNotify]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('[data-confirmation]')) return;
      const target = e.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return;

      if (cropModeOpen) {
        if (e.key === 'Escape' && !transformBusy) {
          e.preventDefault();
          setCropModeOpen(false);
        }
        return;
      }
      if (liveDownloadOpen && e.key === 'Escape') {
        e.preventDefault();
        return setLiveDownloadOpen(false);
      }
      if (shortcutsOpen) {
        if (e.key === 'Escape' || e.key === '?' || (e.key === '/' && e.shiftKey)) {
          e.preventDefault();
          setShortcutsOpen(false);
        }
        return;
      }

      const key = e.key.toLowerCase();
      if (e.key === 'Escape') {
        e.preventDefault();
        if (infoOpen && !window.matchMedia('(min-width: 48rem)').matches) return setInfoOpen(false);
        onClose();
      } else if (e.key === '?' || (e.key === '/' && e.shiftKey)) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if (currentItem?.mediaType === 'video' && videoRef.current && [' ', 'k', 'j', 'l', 'm'].includes(key)) {
        if (key === ' ' && target?.closest('button:focus-visible, a:focus-visible')) return;
        e.preventDefault();
        const video = videoRef.current;
        // After a keyboard transport command, Space belongs to the player.
        if (target !== video) video.focus({ preventScroll: true });
        if (key === 'j' || key === 'l') {
          const duration = (currentItem.durationMs ?? 0) / 1000 || video.duration;
          if (!Number.isFinite(duration) || duration <= 0) return;
          const position = Math.max(0, Math.min(duration - 1, transcodeStartSec + video.currentTime + (key === 'j' ? -10 : 10)));
          if (isTranscodingActive) {
            seekDraft.current = Math.floor(position);
            commitSeek();
          } else video.currentTime = position;
        } else if (!e.repeat) {
          if (key === 'm') video.muted = !video.muted;
          else togglePlayback();
        }
      } else if (e.key === ' ' && currentItem?.mediaType !== 'video') {
        if (target?.closest('button, a, video, [role="button"]')) return;
        e.preventDefault();
        if (items.length > 1) setSlideshowPlaying((v) => !v);
      } else if (e.key === 'ArrowLeft') {
        if (target?.tagName === 'VIDEO') return;
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        if (target?.tagName === 'VIDEO') return;
        e.preventDefault();
        goNext();
      } else if (currentItem?.mediaType === 'photo' && (e.key === '+' || e.key === '=')) {
        e.preventDefault();
        adjustZoom(0.5);
      } else if (currentItem?.mediaType === 'photo' && (e.key === '-' || e.key === '_')) {
        e.preventDefault();
        adjustZoom(-0.5);
      } else if (currentItem?.mediaType === 'photo' && key === 'z') {
        e.preventDefault();
        if (scaleRef.current > 1) resetZoom();
        else setScale(2);
      } else if (!shareToken && currentItem?.mediaType === 'photo' && key === 'b' && detail?.faces?.length) {
        e.preventDefault();
        setShowFaceBoxes((v) => !v);
      } else if (!shareToken && !readOnly && e.key >= '0' && e.key <= '5') {
        e.preventDefault();
        void applySingleUpdate({ rating: Number(e.key) });
      } else if (!shareToken && !readOnly && key === 'f') {
        e.preventDefault();
        void applySingleUpdate({ isFavorite: !isFav });
      } else if (!shareToken && !readOnly && (key === 'x' || e.key === 'Backspace' || e.key === 'Delete')) {
        e.preventDefault();
        if (!e.repeat) void applyBatch('trash');
      } else if (!shareToken && key === 'i') {
        e.preventDefault();
        setInfoOpen((v) => !v);
      } else if (!shareToken && !readOnly && key === 'r') {
        e.preventDefault();
        void handleRotate(e.shiftKey ? 270 : 90);
      } else if (!shareToken && !readOnly && !editBusy && currentItem?.mediaType === 'photo' && key === 'c') {
        e.preventDefault();
        openCropEditor();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    cropModeOpen, infoOpen, transformBusy, editBusy, liveDownloadOpen, shortcutsOpen, onClose, goPrev, goNext,
    items.length, shareToken, readOnly, applySingleUpdate, applyBatch, handleRotate, openCropEditor,
    adjustZoom, resetZoom, isFav, detail?.faces, currentItem?.mediaType, currentItem?.durationMs, transcodeStartSec, isTranscodingActive, commitSeek, togglePlayback,
  ]);

  const modalRef = useModalFocus(Boolean(currentItem));
  if (!currentItem) return null;

  const smFallbackSrc =
    (!shareToken ? sharedSmallThumbCache.getObjectUrl(currentItem.id, effectiveMtime) : null) ??
    mediaThumbSmUrl(currentItem.id, shareToken, effectiveMtime);
  const originalHref = mediaOriginalUrl(currentItem.id, true, shareToken, effectiveMtime);
  const backdropOpacity = Math.max(0.35, 0.95 - (Math.max(0, dismissDragY) / 360) * 0.6);

  const handleTapZoomCheck = (touch: React.Touch, target: EventTarget | null) => {
    if (currentItem.mediaType !== 'photo' || (target as HTMLElement | null)?.closest('button, a, video, input, select')) return;
    const nowTap = { time: Date.now(), x: touch.clientX, y: touch.clientY };
    if (isDoubleTap(lastTapRef.current, nowTap)) {
      clearSingleTapTimer();
      lastTapRef.current = null;
      if (scale > 1) {
        resetZoom();
      } else {
        const rect = stageRef.current?.getBoundingClientRect();
        const stageW = rect?.width ?? window.innerWidth;
        const stageH = rect?.height ?? window.innerHeight;
        const focalOffsetX = rect ? touch.clientX - (rect.left + rect.width / 2) : 0;
        const focalOffsetY = rect ? touch.clientY - (rect.top + rect.height / 2) : 0;
        const nextScale = 2.2;
        setScale(nextScale);
        setPan(computeFocalZoomPan({ prevScale: 1, nextScale, prevPan: { x: 0, y: 0 }, focalOffsetX, focalOffsetY, stageWidth: stageW, stageHeight: stageH }));
      }
    } else {
      lastTapRef.current = nowTap;
      clearSingleTapTimer();
      if (scale === 1 && !infoOpen && !cropModeOpen) {
        singleTapTimerRef.current = window.setTimeout(() => {
          singleTapTimerRef.current = null;
          setChromeHidden((v) => !v);
        }, 260);
      }
    }
  };

  const handleNativeShare = async () => {
    if (nativeSharing || !canWebShare) return;
    setNativeSharing(true);
    try {
      const fetchUrl = mediaOriginalUrl(currentItem.id, false, shareToken, effectiveMtime);
      const res = await fetch(fetchUrl, { credentials: 'same-origin' });
      if (!res.ok) throw new Error('读取文件失败');
      const blob = await res.blob();
      const mime = blob.type || (currentItem.mediaType === 'video' ? 'video/mp4' : 'image/jpeg');
      const file = new File([blob], currentItem.filename, { type: mime });
      if (!navigator.canShare?.({ files: [file] })) {
        onNotify?.('当前系统不支持直接分享此文件格式，请改用下载');
        return;
      }
      await navigator.share({ files: [file], title: currentItem.filename });
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        onNotify?.((err as Error)?.message || '系统分享失败，请改用下载');
      }
    } finally {
      setNativeSharing(false);
    }
  };

  const endPanDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    dragRef.current.dragging = false;
    dragRef.current.pointerId = null;
  };

  const resetVideoState = (
    nextTranscode: boolean,
    nextQuality: VideoQualityTier = nextTranscode ? videoQuality : 'original',
    persistPref = false,
  ) => {
    setVideoError(false);
    setTranscodeStartSec(0);
    setPlayheadOffsetSec(0);
    seekDraft.current = null;
    setTranscodeDraftSec(null);
    setTranscodeVideo(nextTranscode || nextQuality !== 'original');
    setVideoQuality(nextQuality);
    if (persistPref) {
      preferredVideoQualityRef.current = nextQuality;
      onVideoQualityChange?.(nextQuality);
    }
  };
  const adjusted = !shareToken && !showOriginal && !infoOpen && !playingLive && !showFaceBoxes && adjustments.data?.entry;
  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label="照片详情"
      tabIndex={-1}
      style={{ backgroundColor: `rgba(0, 0, 0, ${backdropOpacity})` }}
      className="photo-viewer fixed inset-0 z-50 safe-inline text-white flex select-none"
    >
      <div className="relative flex-1 flex flex-col min-w-0 min-h-0" inert={cropModeOpen}>
        <div className={`relative flex items-center justify-between gap-2 px-3 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 lg:px-4 lg:pt-[max(0.75rem,env(safe-area-inset-top))] lg:pb-3 bg-gradient-to-b from-black/75 to-transparent z-20 transition-opacity duration-200 ${chromeHidden ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
          <div className="flex items-center gap-3 min-w-0">
            <button type="button" onClick={onClose} className={`${ICON_BTN} shrink-0 max-lg:w-11 max-lg:h-11 grid place-items-center`} aria-label="关闭照片" title="关闭 (Esc)">
              <X className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="text-sm font-medium truncate" title={currentItem.filename}>{currentItem.filename}</div>
              <div className="text-[11px] text-zinc-400 truncate">
                {formatCaptureDate(detail ?? currentItem)}
                {(detail?.locationName ?? currentItem.locationName) && ` · ${detail?.locationName ?? currentItem.locationName}`}
                {' · '}
                {currentIndex + 1} / {items.length}
              </div>
            </div>
          </div>

          <LightboxActions key={currentItem.id}>
            {currentItem.mediaType === 'photo' && (
              <>
                {currentItem.hasLivePhoto && (
                  <button
                    type="button"
                    onClick={() => setPlayingLive((v) => { if (!v) setLiveTranscode(false); return !v; })}
                    className={`px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 transition-colors ${
                      playingLive ? 'bg-amber-400 text-black' : 'bg-white/10 hover:bg-white/20'
                    }`}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {playingLive ? '实况播放中' : '播放实况'}
                  </button>
                )}

                {currentItem.hasLivePhoto && !shareToken && !readOnly && (
                  <button
                    type="button"
                    disabled={splittingLive || editBusy}
                    className="px-2.5 py-1.5 rounded-full text-xs bg-white/10 hover:bg-white/20 disabled:opacity-50"
                    onClick={async () => {
                      if (trashingIdsRef.current.has(currentItem.id)) return;
                      if (!await ask('将照片和视频分开显示？两个原文件都会保留，重新扫描后也会保持独立。')) return;
                      setSplittingLive(true);
                      try {
                        const res = await enqueueMediaEdit(editQueue.current, currentItem.id, () => api.splitLivePhoto(currentItem.id));
                        setDetail(res.media);
                        if (activeDetailId.current === currentItem.id) setPlayingLive(false);
                        onItemPatched?.(res.media);
                        onMutated({ change: 'all', structural: true });
                        onNotify?.(res.videoIndexed ? '照片和视频已分开显示' : '已解除配对。视频可访问后请重新扫描图库');
                      } catch (error) {
                        onNotify?.((error as Error).message);
                      } finally {
                        setSplittingLive(false);
                      }
                    }}
                  >
                    {splittingLive ? '正在拆分…' : '拆分实况'}
                  </button>
                )}

                {canViewOriginal && (
                  <button
                    type="button"
                    onClick={() => setShowOriginal((v) => !v)}
                    className={`flex px-2.5 py-1.5 rounded-full text-xs transition-colors ${showOriginal ? 'bg-blue-600 text-white' : 'bg-white/10 hover:bg-white/20'}`}
                  >
                    {showOriginal ? '原图模式' : '高清预览'}
                  </button>
                )}

                {[[-0.5, '缩小', ZoomOut], [0.5, '放大', ZoomIn]].map(([delta, label, Icon]) => {
                  const IconComp = Icon as typeof ZoomOut;
                  return (
                    <button key={label as string} type="button" data-keep-open aria-label={label as string} onClick={() => adjustZoom(delta as number)} className={ICON_BTN} title={label as string}>
                      <IconComp className="w-4 h-4" />
                    </button>
                  );
                })}

                {!shareToken && !readOnly && (
                  <>
                    {!currentItem.hasLivePhoto && ([[270, '逆时针旋转 90° (Shift+R)', RotateCcw], [90, '顺时针旋转 90° (R)', RotateCw]] as const).map(([angle, title, Icon]) => (
                      <button key={angle} type="button" data-keep-open aria-label={title} disabled={editBusy} onClick={() => void handleRotate(angle)} className={`${ICON_BTN} disabled:opacity-40`} title={title}>
                        <Icon className="w-4 h-4" />
                      </button>
                    ))}
                    <button
                      type="button"
                      disabled={editBusy}
                      onClick={() => { setSlideshowPlaying(false); setPlayingLive(false); setCropModeOpen((v) => !v); }}
                      className={`px-2.5 py-1.5 rounded-full text-xs font-medium hidden lg:flex items-center gap-1 transition-colors disabled:opacity-40 ${
                        cropModeOpen ? 'bg-sky-600 text-white' : 'bg-white/10 hover:bg-white/20 text-white'
                      }`}
                      title="裁剪、翻转与画幅比例 (C)"
                    >
                      <Crop className="w-3.5 h-3.5" />
                      <span className="hidden lg:inline">裁剪翻转</span>
                    </button>
                    {detail?.hasOriginalBackup && (
                      <button
                        type="button"
                        disabled={editBusy}
                        onClick={() => void handleRevertOriginal()}
                        className="px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/35 text-amber-200 transition-colors disabled:opacity-40"
                        aria-label="无损恢复至首次旋转/裁剪前的最初原图" title="无损恢复至首次旋转/裁剪前的最初原图"
                      >
                        <History className="w-3.5 h-3.5" />
                        <span>还原原图</span>
                      </button>
                    )}
                  </>
                )}

                {scale > 1 && (
                  <button type="button" onClick={resetZoom} data-keep-open className={ICON_BTN} aria-label="还原尺寸" title="还原尺寸">
                    <Maximize2 className="w-4 h-4" />
                  </button>
                )}
              </>
            )}

            {!shareToken && !readOnly && (
              <>
                <button type="button" onClick={() => void applySingleUpdate({ isFavorite: !isFav })} className={`hidden lg:block ${ICON_BTN}`} aria-label="收藏" title="收藏 (F)">
                  <Heart className={`w-4 h-4 ${isFav ? 'text-rose-500 fill-rose-500' : 'text-white'}`} />
                </button>
                <button type="button" onClick={() => void applyBatch('trash')} className="hidden lg:block p-2 rounded-full bg-white/10 hover:bg-rose-600 transition-colors" aria-label="移入回收站" title="移入回收站 (X)">
                  <Trash2 className="w-4 h-4" />
                </button>
              </>
            )}

            {items.length > 1 && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSlideshowPlaying((v) => !v)}
                  className={`px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 transition-colors text-white ${
                    slideshowPlaying ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-white/10 hover:bg-white/20'
                  }`}
                  aria-label={slideshowPlaying ? '暂停幻灯片' : '开始幻灯片自动播放'}
                  title={slideshowPlaying ? '暂停幻灯片 (Space)' : '开始幻灯片自动播放 (Space)'}
                >
                  {slideshowPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  <span className="hidden lg:inline">{slideshowPlaying ? '播放中' : '幻灯片'}</span>
                </button>
                {slideshowPlaying && (
                  <select
                    value={slideshowIntervalSec}
                    onChange={(e) => {
                      const next = Number(e.target.value) as SlideshowIntervalSec;
                      setSlideshowIntervalSec(next);
                      onSlideshowIntervalChange?.(next);
                    }}
                    aria-label="幻灯片切换间隔"
                    className="hidden sm:block px-2 py-1 rounded-full bg-white/15 hover:bg-white/25 text-[11px] text-white outline-none cursor-pointer"
                  >
                    {SLIDESHOW_SECS.map((sec) => (
                      <option key={sec} value={sec} className="bg-zinc-900">{sec}秒</option>
                    ))}
                  </select>
                )}
              </div>
            )}

            {!shareToken && currentItem.mediaType === 'photo' && detail?.faces && detail.faces.length > 0 && (
              <button
                type="button"
                onClick={() => setShowFaceBoxes((v) => !v)}
                className={`p-2 rounded-full transition-colors text-white ${showFaceBoxes ? 'bg-sky-600' : 'bg-white/10 hover:bg-white/20'}`}
                aria-label={showFaceBoxes ? '隐藏人脸框' : '显示人脸框'}
                title={showFaceBoxes ? '隐藏原图人脸框 (B)' : `显示原图人脸框 (${detail.faces.length} 张脸, 快捷键 B)`}
              >
                <ScanFace className="w-4 h-4" />
              </button>
            )}

            {allowDownload && canWebShare && (
              <button
                type="button"
                disabled={nativeSharing}
                onClick={() => void handleNativeShare()}
                className="px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 bg-white/10 hover:bg-white/20 text-white transition-colors disabled:opacity-50"
                aria-label="调用系统分享面板" title="调用系统分享面板（存到手机相册 / 发送给好友）"
              >
                <Share2 className="w-3.5 h-3.5" />
                <span>{nativeSharing ? '准备中…' : '存相册/分享'}</span>
              </button>
            )}

            {allowDownload && (currentItem.hasLivePhoto ? (
              <div ref={liveDownloadRef} className="max-lg:contents lg:relative">
                <button
                  type="button"
                  onClick={() => setLiveDownloadOpen((v) => !v)}
                  className={`px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 transition-colors text-white ${
                    liveDownloadOpen ? 'bg-white/25' : 'bg-white/10 hover:bg-white/20'
                  }`}
                  aria-expanded={liveDownloadOpen} aria-label="下载实况照片" title="下载实况照片（支持打包原图+视频套装）"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">下载实况</span>
                  <ChevronDown className="w-3 h-3 opacity-80" />
                </button>
                {liveDownloadOpen && (
                  <div className="max-lg:order-last max-lg:basis-full max-lg:[&_a]:min-h-11 lg:absolute lg:right-0 lg:mt-2 lg:w-64 rounded-2xl bg-zinc-900/95 border border-zinc-700/80 shadow-2xl p-2 z-40 text-xs text-zinc-200">
                    <a
                      href={mediaLiveBundleUrl(currentItem.id, shareToken)}
                      onClick={() => setLiveDownloadOpen(false)}
                      className="flex items-start gap-2.5 px-2.5 py-2 rounded-lg hover:bg-white/10 transition-colors"
                    >
                      <FolderArchive className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
                      <div>
                        <div className="font-medium text-white">打包下载实况套装 (.zip)</div>
                        <div className="text-[11px] text-zinc-400">含同名原图 + 视频，导入相册自动识别实况</div>
                      </div>
                    </a>
                    <a
                      href={originalHref}
                      {...(shareToken ? {} : { download: currentItem.filename })}
                      onClick={() => setLiveDownloadOpen(false)}
                      className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-white/10 transition-colors"
                    >
                      <ImageIcon className="w-4 h-4 text-sky-400 shrink-0" />
                      <span>仅下载静态原图</span>
                    </a>
                    <a
                      href={mediaLiveVideoUrl(currentItem.id, shareToken, { download: true, versionMs: effectiveMtime })}
                      onClick={() => setLiveDownloadOpen(false)}
                      className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-white/10 transition-colors"
                    >
                      <Film className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span>仅下载实况视频 (.mov)</span>
                    </a>
                  </div>
                )}
              </div>
            ) : (
              <a
                href={originalHref}
                {...(shareToken ? {} : { download: currentItem.filename })}
                className={ICON_BTN}
                aria-label="下载原文件" title="下载原文件"
              >
                <Download className="w-4 h-4" />
              </a>
            ))}

            <button
              type="button"
              onClick={() => setShortcutsOpen((v) => !v)}
              className={`hidden sm:block p-2 rounded-full transition-colors text-white ${shortcutsOpen ? 'bg-white/25' : 'bg-white/10 hover:bg-white/20'}`}
              aria-label="快捷键速查" title="快捷键速查 (?)"
            >
              <Keyboard className="w-4 h-4" />
            </button>

            {!shareToken && (
              <button
                type="button"
                onClick={() => setInfoOpen((v) => !v)}
                className={`${readOnly ? '' : 'hidden lg:block'} p-2 rounded-full transition-colors ${infoOpen ? 'bg-blue-600 text-white' : 'bg-white/10 hover:bg-white/20'}`}
                aria-label="照片信息与整理" title="照片信息与整理 (I)"
              >
                <Info className="w-4 h-4" />
              </button>
            )}
          </LightboxActions>
        </div>

        {slideshowPlaying && currentItem.mediaType === 'photo' && !playingLive && (
          <div className="h-0.5 w-full bg-white/10 overflow-hidden z-20">
            <div
              key={`slide-prog-${currentItem.id}-${slideshowIntervalSec}`}
              className="h-full w-full bg-gradient-to-r from-sky-400 via-emerald-400 to-blue-500 origin-left"
              style={{ animation: `lumina-slide-progress ${slideshowIntervalSec}s linear forwards` }}
            />
          </div>
        )}

        <div
          ref={stageRef}
          className="flex-1 relative isolate flex items-center justify-center overflow-hidden touch-none"
          onTouchStart={(e) => {
            const targetEl = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
            if (targetEl?.closest('video, input, button, a, select, textarea, [role="slider"]')) {
              cancelGesture();
              return;
            }
            if (cropModeOpen) return;
            clearLiveLongPress();
            if (e.touches.length === 2 && currentItem.mediaType === 'photo') {
              clearSingleTapTimer();
              swipeStartRef.current = null;
              zoomTouchStartRef.current = null;
              setDismissDragY(0);
              setSwipeOffsetX(0);
              dragRef.current.dragging = false;
              const rect = stageRef.current?.getBoundingClientRect();
              const mid = touchMidpoint(e.touches[0], e.touches[1]);
              pinchRef.current = {
                startDist: Math.max(10, touchDistance(e.touches[0], e.touches[1])),
                startScale: scale,
                startPan: { ...pan },
                startMidOffsetX: rect ? mid.x - (rect.left + rect.width / 2) : 0,
                startMidOffsetY: rect ? mid.y - (rect.top + rect.height / 2) : 0,
              };
            } else if (e.touches.length === 1) {
              const t = e.touches[0];
              if (scale === 1) {
                zoomTouchStartRef.current = null;
                swipeStartRef.current = { x: t.clientX, y: t.clientY };
                if (currentItem.mediaType === 'photo' && currentItem.hasLivePhoto && !playingLive) {
                  liveLongPressRef.current = window.setTimeout(() => {
                    liveLongPressRef.current = null;
                    setLiveTranscode(false);
                    setPlayingLive(true);
                  }, 380);
                }
              } else {
                zoomTouchStartRef.current = { x: t.clientX, y: t.clientY };
              }
            }
          }}
          onTouchMove={(e) => {
            if (cropModeOpen) return;
            if (e.touches.length === 2 && pinchRef.current && currentItem.mediaType === 'photo') {
              const pr = pinchRef.current;
              const nextScale = Math.min(5, Math.max(1, pr.startScale * (touchDistance(e.touches[0], e.touches[1]) / pr.startDist)));
              const rect = stageRef.current?.getBoundingClientRect();
              const stageW = rect?.width ?? window.innerWidth;
              const stageH = rect?.height ?? window.innerHeight;
              const mid = touchMidpoint(e.touches[0], e.touches[1]);
              const curMidX = rect ? mid.x - (rect.left + rect.width / 2) : 0;
              const curMidY = rect ? mid.y - (rect.top + rect.height / 2) : 0;
              const anchored = computeFocalZoomPan({
                prevScale: pr.startScale,
                nextScale,
                prevPan: pr.startPan,
                focalOffsetX: pr.startMidOffsetX,
                focalOffsetY: pr.startMidOffsetY,
                stageWidth: stageW,
                stageHeight: stageH,
              });
              const shifted = clampPanOffset(
                { x: anchored.x + (curMidX - pr.startMidOffsetX), y: anchored.y + (curMidY - pr.startMidOffsetY) },
                nextScale,
                stageW,
                stageH,
              );
              setScale(nextScale);
              setPan(shifted);
              return;
            }
            if (e.touches.length === 1 && swipeStartRef.current && scale === 1) {
              const dx = e.touches[0].clientX - swipeStartRef.current.x;
              const dy = e.touches[0].clientY - swipeStartRef.current.y;
              if (Math.hypot(dx, dy) > 10) {
                clearLiveLongPress();
                clearSingleTapTimer();
              }
              if (!infoOpen && dy > 14 && dy > Math.abs(dx) * 1.25) {
                setDismissDragY(Math.min(240, dy));
                if (swipeOffsetX !== 0) setSwipeOffsetX(0);
              } else if (!shareToken && !infoOpen && dy < -14 && Math.abs(dy) > Math.abs(dx) * 1.25) {
                setDismissDragY(Math.max(-44, dy * 0.35));
                if (swipeOffsetX !== 0) setSwipeOffsetX(0);
              } else if (!infoOpen && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.15) {
                const atEdge = (dx > 0 && currentIndex <= 0) || (dx < 0 && currentIndex >= items.length - 1);
                const damped = atEdge ? dx * 0.28 : dx;
                setSwipeOffsetX(Math.max(-220, Math.min(220, damped)));
                if (dismissDragY !== 0) setDismissDragY(0);
              } else {
                if (dismissDragY !== 0) setDismissDragY(0);
                if (swipeOffsetX !== 0) setSwipeOffsetX(0);
              }
            }
          }}
          onTouchEnd={(e) => {
            clearLiveLongPress();
            if (e.touches.length < 2) pinchRef.current = null;
            if (cropModeOpen) {
              setDismissDragY(0);
              setSwipeOffsetX(0);
              return;
            }
            const touch = e.changedTouches[0];
            if (!touch) {
              setDismissDragY(0);
              setSwipeOffsetX(0);
              return;
            }
            if (swipeStartRef.current && scale === 1) {
              const dx = touch.clientX - swipeStartRef.current.x;
              const dy = touch.clientY - swipeStartRef.current.y;
              swipeStartRef.current = null;
              setDismissDragY(0);
              setSwipeOffsetX(0);
              if (!infoOpen && dy > 95 && dy > Math.abs(dx) * 1.35) return onClose();
              if (!shareToken && !infoOpen && dy < -75 && Math.abs(dy) > Math.abs(dx) * 1.35) {
                lastTapRef.current = null;
                clearSingleTapTimer();
                setInfoOpen(true);
                return;
              }
              if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                lastTapRef.current = null;
                clearSingleTapTimer();
                return dx > 0 ? goPrev() : goNext();
              }
              if (Math.hypot(dx, dy) < 12) handleTapZoomCheck(touch, e.target);
            } else if (scale > 1 && e.touches.length === 0) {
              const startPos = zoomTouchStartRef.current;
              zoomTouchStartRef.current = null;
              if (startPos && Math.hypot(touch.clientX - startPos.x, touch.clientY - startPos.y) < 12) {
                handleTapZoomCheck(touch, e.target);
              } else {
                lastTapRef.current = null;
              }
            }
          }}
          onTouchCancel={cancelGesture}
          onDoubleClick={(e) => {
            // Zoomed drags capture the pointer here. Touch double taps already zoom in onTouchEnd.
            if (touchPointerRef.current || cropModeOpen || currentItem.mediaType !== 'photo') return;
            const targetEl = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
            if (targetEl?.closest('button, a, video, input, select')) return;
            if (scale > 1) resetZoom();
            else setScale(2);
          }}
          onPointerDown={(e) => {
            touchPointerRef.current = e.pointerType === 'touch';
            if (dragRef.current.dragging || cropModeOpen || scale <= 1 || e.button !== 0 || pinchRef.current) return;
            if ((e.target as HTMLElement | null)?.closest('button, a, input, select, video')) return;
            e.currentTarget.setPointerCapture?.(e.pointerId);
            dragRef.current = { dragging: true, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
          }}
          onPointerMove={(e) => {
            if (!dragRef.current.dragging || e.pointerId !== dragRef.current.pointerId || pinchRef.current) return;
            const maxX = Math.max(0, ((scale - 1) * (stageRef.current?.clientWidth ?? window.innerWidth)) / 2);
            const maxY = Math.max(0, ((scale - 1) * (stageRef.current?.clientHeight ?? window.innerHeight)) / 2);
            setPan({
              x: Math.max(-maxX, Math.min(maxX, dragRef.current.origX + (e.clientX - dragRef.current.startX))),
              y: Math.max(-maxY, Math.min(maxY, dragRef.current.origY + (e.clientY - dragRef.current.startY))),
            });
          }}
          onPointerUp={endPanDrag}
          onPointerCancel={endPanDrag} onLostPointerCapture={endPanDrag}
        >
          {!shareToken && !infoOpen && !cropModeOpen && dismissDragY < -14 && (
            <div className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 z-25 px-3.5 py-1.5 rounded-full bg-zinc-900/90 border border-white/15 text-xs font-medium text-white shadow-xl flex items-center gap-1.5 backdrop-blur-md">
              <ChevronUp className="w-3.5 h-3.5" />
              <span>{dismissDragY <= -26 ? '松手查看详情与整理' : '继续上滑查看详情'}</span>
            </div>
          )}

          {!cropModeOpen && currentIndex > 0 && (
            <button type="button" onClick={goPrev} className={`${NAV_BTN} left-4`} aria-label="上一张" title="上一张 (←)">
              <ChevronLeft className="w-6 h-6" />
            </button>
          )}

          {currentItem.mediaType === 'video' ? (
            <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-3 bg-black">
              {videoError ? (
                <div className="max-w-sm rounded-2xl bg-zinc-900/90 border border-white/10 px-6 py-5 text-center space-y-3">
                  <div className="text-sm font-medium text-white">视频加载或转码播放失败</div>
                  <p className="text-xs text-zinc-400">原视频文件可能已离线、格式不受当前浏览器支持，或服务器并发转码已达上限。</p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => { resetVideoState(transcodeVideo); setVideoRetryKey((k) => k + 1); }}
                      className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs text-white font-medium"
                    >
                      重试播放
                    </button>
                    {allowDownload && (
                      <a href={originalHref} className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200">
                        下载原视频
                      </a>
                    )}
                  </div>
                </div>
              ) : (
                <video
                  key={`${currentItem.id}-${isTranscodingActive}-${videoQuality}-${transcodeStartSec}-${videoRetryKey}`}
                  src={mediaVideoUrl(currentItem.id, isTranscodingActive, shareToken, isTranscodingActive ? transcodeStartSec : undefined, videoQuality)}
                  poster={mediaThumbLgUrl(currentItem.id, shareToken, effectiveMtime)}
                  ref={videoRef}
                  tabIndex={0} autoFocus
                  aria-label="视频播放器"
                  controls={!isTranscodingActive} autoPlay={!paused} playsInline muted={muted}
                  onPlay={() => setPaused(false)} onPause={() => setPaused(true)}
                  onVolumeChange={e => setMuted(e.currentTarget.muted)}
                  onRateChange={e => setRate(e.currentTarget.playbackRate)}
                  onLoadedMetadata={e => { e.currentTarget.playbackRate = rate; }}
                  onCanPlay={e => {
                    const video = e.currentTarget;
                    if (!paused && video.paused) void video.play().catch(() => setPaused(true));
                  }}
                  onClick={isTranscodingActive ? togglePlayback : undefined}
                  controlsList={!allowDownload ? 'nodownload' : undefined}
                  onTimeUpdate={(e) => isTranscodingActive && setPlayheadOffsetSec(e.currentTarget.currentTime || 0)}
                  onEnded={() => slideshowPlaying && advanceSlideshow()}
                  onError={() => (!isTranscodingActive ? resetVideoState(true, 'original') : setVideoError(true))}
                  className="min-h-0 max-w-full max-h-full rounded-lg shadow-2xl"
                />
              )}

              {isTranscodingActive && !videoError && currentItem.durationMs && currentItem.durationMs > 1000 && (() => {
                const maxSeekSec = Math.max(0, Math.floor((currentItem.durationMs - 1000) / 1000));
                const currentDisplaySec = transcodeDraftSec ?? Math.min(maxSeekSec, Math.floor(transcodeStartSec + playheadOffsetSec));
                return (
                  <div className="w-full max-w-md flex items-center gap-2.5 px-3 py-1.5 rounded-full bg-white/10 text-[11px] text-zinc-200">
                    <span className="tabular-nums shrink-0">{formatDuration(currentDisplaySec * 1000)}</span>
                    <input
                      type="range" min={0} max={maxSeekSec} step={1} value={currentDisplaySec}
                      onPointerDown={e => e.currentTarget.setPointerCapture?.(e.pointerId)}
                      onChange={e => {
                        seekDraft.current = e.currentTarget.valueAsNumber;
                        setTranscodeDraftSec(seekDraft.current);
                        if (e.nativeEvent.type === 'change') commitSeek();
                      }}
                      onPointerUp={commitSeek}
                      onPointerCancel={commitSeek}
                      onLostPointerCapture={commitSeek}
                      onBlur={commitSeek}
                      onKeyUp={commitSeek}
                      aria-label="转码流定位进度"
                      className="flex-1 min-w-0 accent-blue-500 cursor-pointer"
                    />
                    <span className="tabular-nums shrink-0 text-zinc-400">{formatDuration(currentItem.durationMs)}</span>
                  </div>
                );
              })()}

              {!videoError && <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
                {isTranscodingActive && <>
                  <button type="button" className="px-3 min-h-10 rounded-full bg-white/10" onClick={togglePlayback}>{paused ? '播放' : '暂停'}</button>
                  <button type="button" className="px-3 min-h-10 rounded-full bg-white/10" onClick={() => setMuted(!muted)}>{muted ? '取消静音' : '静音'}</button>
                  <button type="button" className="px-3 min-h-10 rounded-full bg-white/10" onClick={() => {
                    const stage = videoRef.current?.parentElement;
                    if (document.fullscreenElement) void document.exitFullscreen();
                    else void stage?.requestFullscreen?.().catch(() => {});
                  }}>全屏</button>
                </>}
                <select aria-label="播放倍速" className="rounded-xl bg-zinc-800 p-2" value={rate}
                  onChange={e => { if (videoRef.current) videoRef.current.playbackRate = Number(e.target.value); }}>
                  {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(speed => <option key={speed} value={speed}>{speed}×</option>)}
                </select>
              </div>}
              <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs">
                {([
                  { id: 'native', label: '原画直播', active: !isTranscodingActive, onClick: () => resetVideoState(false, 'original', true) },
                  { id: 'compat', label: '兼容原画', active: isTranscodingActive && videoQuality === 'original', onClick: () => resetVideoState(true, 'original', true) },
                  { id: '1080', label: '1080p', active: videoQuality === '1080', onClick: () => resetVideoState(true, '1080', true) },
                  { id: '720', label: '720p 省流', active: videoQuality === '720', onClick: () => resetVideoState(true, '720', true) },
                ] as const).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={opt.onClick}
                    className={`px-3 py-1 rounded-full transition-colors ${
                      opt.active ? 'bg-blue-600 text-white font-medium' : 'bg-white/10 hover:bg-white/20 text-zinc-300'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div
              className="relative w-full h-full flex items-center justify-center"
              style={{
                transform: `translate(${pan.x + swipeOffsetX}px, ${pan.y + dismissDragY}px) scale(${dismissDragY > 0 ? Math.max(0.84, 1 - dismissDragY / 700) : scale})`,
                transition: dismissDragY === 0 && swipeOffsetX === 0 && !dragRef.current.dragging && !pinchRef.current ? 'transform 160ms ease-out' : 'none',
              }}
            >
              {!mainImgLoaded && !mainImgError && (
                <img src={smFallbackSrc} alt="" aria-hidden="true" draggable={false} className="absolute max-w-full max-h-full object-contain blur-[1px] opacity-90" />
              )}
              {mainImgError ? (
                <div className="relative z-10 max-w-sm rounded-2xl bg-zinc-900/90 border border-white/10 px-6 py-5 text-center space-y-3">
                  <div className="text-sm font-medium text-white">{showOriginal ? '原图加载失败' : '高清预览加载失败'}</div>
                  <p className="text-xs text-zinc-400">原磁盘可能暂时未挂载，或文件已移动/损坏。</p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setImgRetryKey((k) => k + 1)}
                      className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs text-white font-medium"
                    >
                      重试加载
                    </button>
                    {showOriginal && (
                      <button type="button" onClick={() => setShowOriginal(false)} className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200">
                        切回高清预览
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <img
                    ref={mainImgRef}
                    key={imgKey}
                    src={imgSrc}
                    alt={currentItem.filename}
                    draggable={false}
                    onLoad={e => {
                      if (mainImgRef.current === e.currentTarget) setImageResult({ key: imgKey, status: 'loaded' });
                    }}
                    onError={e => {
                      if (mainImgRef.current === e.currentTarget) setImageResult({ key: imgKey, status: 'error' });
                    }}
                    className={`relative max-w-full max-h-full object-contain transition-opacity duration-150 ${
                      mainImgLoaded && !adjusted ? 'opacity-100' : 'opacity-0'
                    } ${scale > 1 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
                  />

                  {mainImgLoaded && adjusted && adjustments.data && (
                    <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                      <AdjustPreview key={currentId} item={adjustments.data.photo} value={adjustments.data.value} />
                      <span className="absolute left-3 top-3 px-2 py-1 rounded-md text-xs bg-black/60 text-white">已同步调色</span>
                    </div>
                  )}
                  {playingLive && currentItem.hasLivePhoto && (
                    <video
                      key={`live-${currentItem.id}-${liveTranscode}`}
                      src={mediaLiveVideoUrl(currentItem.id, shareToken, { transcode: liveTranscode, versionMs: effectiveMtime })}
                      autoPlay playsInline
                      onEnded={() => setPlayingLive(false)}
                      onError={() => {
                        if (!liveTranscode) return setLiveTranscode(true);
                        setPlayingLive(false);
                        setLiveTranscode(false);
                        onNotify?.('实况视频加载失败，可能原文件未连接');
                      }}
                      className="absolute inset-0 w-full h-full object-contain z-15"
                    />
                  )}

                  {!shareToken && mainImgLoaded && !adjusted && (
                    <LightboxFaceOverlay
                      imgBox={imgBox}
                      faces={detail?.faces}
                      showFaceBoxes={showFaceBoxes}
                      hoveredFaceId={hoveredFaceId}
                      editingFaceId={editingFaceId}
                      onHoverFace={setHoveredFaceId}
                      onSelectFace={(id) => { setInfoOpen(true); setHoveredFaceId(id); }}
                      onJumpToPerson={onJumpToPerson}
                      onOpenInfo={() => setInfoOpen(true)}
                      onCloseLightbox={onClose}
                    />
                  )}
                </>
              )}
            </div>
          )}

          {!cropModeOpen && currentIndex < items.length - 1 && (
            <button type="button" onClick={goNext} className={`${NAV_BTN} right-4`} aria-label="下一张" title="下一张 (→)">
              <ChevronRight className="w-6 h-6" />
            </button>
          )}
        </div>

        {!shareToken && !cropModeOpen && !chromeHidden && !slideshowPlaying && items.length > 1 && (
          <Filmstrip items={items} index={currentIndex} choose={onChangeId} />
        )}
        {!shareToken && (
          <div className={`@container px-3 py-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black/85 to-transparent flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-300 transition-opacity duration-200 ${chromeHidden ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
            <div className="flex items-center gap-1 max-lg:@max-[26rem]:mx-auto">
              {!readOnly ? (
                STARS.map((star) => (
                  <button
                    key={star}
                    type="button"
                    onClick={() => void applySingleUpdate({ rating: rating === star ? 0 : star })}
                    className="size-10 sm:size-auto sm:p-1 flex items-center justify-center hover:scale-110 transition-transform"
                    aria-label={`设为 ${star} 星`} title={`设为 ${star} 星 (快捷键 ${star})`}
                  >
                    <Star className={`w-5 h-5 sm:w-4 sm:h-4 ${star <= rating ? 'text-amber-400 fill-amber-400' : 'text-zinc-600'}`} />
                  </button>
                ))
              ) : rating > 0 ? (
                <div className="flex items-center gap-0.5 px-1">
                  {STARS.map((star) => (
                    <Star key={star} className={`w-3.5 h-3.5 ${star <= rating ? 'text-amber-400 fill-amber-400' : 'text-zinc-700'}`} />
                  ))}
                </div>
              ) : (
                <span className="text-[11px] text-zinc-500">只读浏览模式</span>
              )}
            </div>

            {!readOnly && (
              <div className="flex lg:hidden items-stretch justify-between w-full @min-[26rem]:w-auto gap-1.5">
                {[
                  { show: true, disabled: false, ariaLabel: isFav ? '取消收藏' : '收藏', text: isFav ? '已收藏' : '收藏', cls: isFav ? 'bg-rose-500/25 text-rose-400' : 'bg-white/10 text-zinc-200', icon: <Heart className={`w-4 h-4 ${isFav ? 'fill-current' : ''}`} />, onClick: () => void applySingleUpdate({ isFavorite: !isFav }) },
                  { show: true, disabled: false, ariaLabel: isOrg ? '移回待整理' : '标记已整理', text: isOrg ? '已整理' : '待整理', cls: isOrg ? 'bg-emerald-500/25 text-emerald-400' : 'bg-white/10 text-zinc-200', icon: <CheckCircle2 className="w-4 h-4" />, onClick: () => void applySingleUpdate({ isOrganized: !isOrg }) },
                  { show: currentItem.mediaType === 'photo', disabled: editBusy, ariaLabel: '裁剪与翻转', text: '裁剪', cls: 'bg-white/10 text-zinc-200', icon: <Crop className="w-4 h-4" />, onClick: openCropEditor },
                  { show: true, disabled: false, ariaLabel: '照片详情与整理', text: '详情', cls: infoOpen ? 'bg-blue-500/25 text-blue-300' : 'bg-white/10 text-zinc-200', icon: <Info className="w-4 h-4" />, onClick: () => setInfoOpen((v) => !v) },
                  { show: true, disabled: false, ariaLabel: '移入回收站', text: '删除', cls: 'bg-rose-600/25 text-rose-400', icon: <Trash2 className="w-4 h-4" />, onClick: () => void applyBatch('trash') },
                ].filter((b) => b.show).map((b) => (
                  <button
                    key={b.ariaLabel}
                    type="button"
                    disabled={b.disabled}
                    onClick={b.onClick}
                    aria-label={b.ariaLabel}
                    className={`min-h-12 flex-1 @min-[26rem]:flex-none @min-[26rem]:min-w-14 px-1.5 py-1.5 rounded-2xl flex flex-col items-center justify-center gap-1 text-[10px] font-medium active:scale-95 transition-all disabled:opacity-40 disabled:pointer-events-none ${b.cls}`}
                  >
                    {b.icon}
                    <span>{b.text}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="hidden lg:@min-[45rem]:flex items-center gap-4 text-[11px] text-zinc-400">
              <span>←/→ 切换</span>
              {currentItem.mediaType === 'video' ? <span>Space / K 播放暂停 · J / L 跳转 · M 静音</span> : items.length > 1 && <span>Space 幻灯片</span>}
              {!readOnly && (
                <>
                  <span>1-5 打星</span>
                  <span>F 收藏</span>
                  {currentItem.mediaType === 'photo' && (
                    <>
                      {!currentItem.hasLivePhoto && <span>R 旋转</span>}
                      <span>C 裁剪翻转</span>
                    </>
                  )}
                  <span>X 移入回收站</span>
                </>
              )}
              <span>I 照片信息</span>
              <button type="button" onClick={() => setShortcutsOpen((v) => !v)} className="hover:text-white underline decoration-dotted underline-offset-2">
                ? 快捷键
              </button>
              <span>Esc 退出</span>
            </div>
          </div>
        )}
        {notifications}
      </div>

      {infoOpen && !shareToken && (
        <LightboxInfoDrawer
          key={currentItem.id}
          detail={detail}
          detailFailed={detailFailed}
          onRetryDetail={() => setDetailRetry((n) => n + 1)}
          readOnly={readOnly}
          savingMeta={savingMeta}
          folderTrees={folderTrees}
          albums={albums}
          tags={tags}
          showFaceBoxes={showFaceBoxes}
          onToggleFaceBoxes={() => setShowFaceBoxes((v) => !v)}
          hoveredFaceId={hoveredFaceId}
          onHoverFace={setHoveredFaceId}
          editingFaceId={editingFaceId}
          onChangeEditingFaceId={setEditingFaceId}
          onCloseDrawer={() => setInfoOpen(false)}
          onCloseLightbox={onClose}
          onDetailUpdated={(refreshed) => { setDetail(refreshed); onItemPatched?.(refreshed); }}
          onApplyBatch={applyBatch}
          onApplySingleUpdate={applySingleUpdate}
          onMoveToFolder={onMoveToFolder && (async (id, libraryId, folderPath) => {
            if (trashingIdsRef.current.has(id)) throw new Error('照片正在移入回收站');
            await enqueueMediaEdit(editQueue.current, id, () => onMoveToFolder(id, libraryId, folderPath));
          })}
          onSetFolderCover={onSetFolderCover}
          onJumpToPerson={onJumpToPerson}
          onFindVisualSimilar={onFindVisualSimilar}
          onMutated={onMutated}
          onNotify={onNotify}
        />
      )}

      {cropModeOpen && currentItem.mediaType === 'photo' && (
        <LightboxCropOverlay
          key={currentId}
          adjustmentBusy={adjusting}
          adjustments={!shareToken && !readOnly ? <LightboxAdjust resource={adjustments} busy={adjusting}
            setBusy={saving => setImageEdit(currentId, saving ? 'adjust' : null)}
            cancel={() => setCropModeOpen(false)} saved={() => {
              if (activeDetailId.current !== currentId) return;
              adjustments.reload();
              setShowOriginal(false);
              setCropModeOpen(false);
              onNotify?.('已保存无损调整，原件未改动');
            }} /> : undefined}
          imgSrc={mediaThumbLgUrl(currentItem.id, shareToken, effectiveMtime)}
          filename={currentItem.filename}
          naturalWidth={detail?.width ?? currentItem.width}
          naturalHeight={detail?.height ?? currentItem.height}
          ext={detail?.ext ?? currentItem.filename.split('.').pop() ?? ''}
          hasLivePhoto={currentItem.hasLivePhoto}
          onCancel={() => { if (!transformBusy) setCropModeOpen(false); }}
          onApply={handleApplyTransform}
        />
      )}

      <LightboxShortcutsOverlay open={shortcutsOpen} shareToken={shareToken} readOnly={readOnly} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
};
