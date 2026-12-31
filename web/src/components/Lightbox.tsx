import { useLightboxGestures } from './lightbox/useLightboxGestures';
import { useLightboxKeyboard } from './lightbox/useLightboxKeyboard';
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { debugFallback } from '../lib/debug';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Crop,
  Heart,
  History,
  Info,
  Keyboard,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  ScanFace,
  Sparkles,
  Star,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useModalFocus } from '../hooks/useModalFocus';
import { usePhotoAdjustments } from './lightbox/usePhotoAdjustments';
import {
  formatCaptureDate,
  mediaLiveVideoUrl,
  mediaOriginalUrl,
  mediaThumbLgUrl,
  mediaThumbSmUrl,
} from '../lib/format';
import { resizePanOffset } from '../lib/mobileOrganize';
import type { SlideshowIntervalSec } from '../lib/preferences';
import { Filmstrip } from './lightbox/Filmstrip';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import { LightboxActions } from './lightbox/LightboxActions';
import { LightboxFaceOverlay } from './lightbox/LightboxFaceOverlay';

const LightboxAdjust = lazy(() => import('./lightbox/LightboxAdjust').then((m) => ({ default: m.LightboxAdjust })));
const AdjustPreview = lazy(() => import('./insights/AdjustEditor').then((m) => ({ default: m.AdjustPreview })));
const LightboxCropOverlay = lazy(() => import('./LightboxCropOverlay').then((m) => ({ default: m.LightboxCropOverlay })));
const LightboxInfoDrawer = lazy(() => import('./lightbox/LightboxInfoDrawer').then((m) => ({ default: m.LightboxInfoDrawer })));
const LightboxShortcutsOverlay = lazy(() => import('./lightbox/LightboxShortcutsOverlay').then((m) => ({ default: m.LightboxShortcutsOverlay })));

import {
  lightboxCapabilities,
  type LightboxProps,
  type LightboxCapabilities,
} from './lightbox/capabilities';
import { LightboxDownloads } from './lightbox/LightboxDownloads';
import { LightboxVideo, type VideoTransport } from './lightbox/LightboxVideo';
import { useLightboxDetail } from './lightbox/useLightboxDetail';
import { useLightboxEdits } from './lightbox/useLightboxEdits';

const ICON_BTN = 'p-2 rounded-full bg-white/10 backdrop-blur-md border border-white/12 hover:bg-white/20 transition-colors';
const NAV_BTN = 'hidden sm:flex absolute z-20 w-11 h-11 rounded-full bg-black/45 backdrop-blur-md border border-white/12 hover:bg-black/75 items-center justify-center transition-all hover:scale-105';
const SLIDESHOW_SECS: SlideshowIntervalSec[] = [3, 5, 8, 15];
const STARS = [1, 2, 3, 4, 5];

export const Lightbox: React.FC<LightboxProps> = props => {
  if (props.shareToken !== undefined && !props.shareToken.trim()) return null;
  const caps = lightboxCapabilities(props);
  // Discard private details, active dialogs and queued edits before displaying
  // the same ID in another share or with different permissions.
  const scope = JSON.stringify([props.shareToken, caps.canEdit, caps.canDownload]);
  return <LightboxSession key={scope} {...props} caps={caps} />;
};

const LightboxSession: React.FC<LightboxProps & { caps: LightboxCapabilities }> = ({
  caps,
  items,
  trashFilter,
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
  tagSpacesSupported,
  shareToken,
  defaultSlideshowIntervalSec = 5,
  defaultShowFaceBoxes = false,
  defaultVideoQuality = 'original',
  ambientBackdrop = true,
  onSlideshowIntervalChange,
  onVideoQualityChange,
}) => {
  const currentIndex = useMemo(() => items.findIndex((it) => it.id === currentId), [items, currentId]);
  const currentItem = items[currentIndex];
  const resource = useLightboxDetail(currentId, caps.canInspect && !!currentItem);
  const { detail, activeDetailId, detailFailed, setDetail, retryDetail } = resource;
  const modalRef = useModalFocus(Boolean(currentItem));
  const videoTransport = useRef<VideoTransport | null>(null);
  const videoAudio = useRef({ muted: false, rate: 1 });

  const [infoOpen, setInfoOpen] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [imgRetryKey, setImgRetryKey] = useState(0);
  const effectiveMtime = detail?.mtimeMs ?? currentItem?.mtimeMs;
  const adjustments = usePhotoAdjustments(caps.canInspect ? detail ?? currentItem : undefined);
  const imgSrc = showOriginal && caps.canViewOriginal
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
  const [playingLive, setPlayingLive] = useState(false);
  const [liveTranscode, setLiveTranscode] = useState(false);
  const [liveDownloadOpen, setLiveDownloadOpen] = useState(false);
  const [chromeHidden, setChromeHidden] = useState(false);
  const [cropModeOpen, setCropModeOpen] = useState(false);
  const [editingFaceId, setEditingFaceId] = useState<number | null>(null);
  const [hoveredFaceId, setHoveredFaceId] = useState<number | null>(null);
  const [showFaceBoxes, setShowFaceBoxes] = useState(defaultShowFaceBoxes);
  const [slideshowPlaying, setSlideshowPlaying] = useState(false);
  const [slideshowIntervalSec, setSlideshowIntervalSec] = useState<SlideshowIntervalSec>(defaultSlideshowIntervalSec);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const mainImgRef = useRef<HTMLImageElement | null>(null);
  const [imgBox, setImgBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  const goPrev = useCallback(() => {
    if (currentIndex > 0) onChangeId(items[currentIndex - 1].id);
  }, [currentIndex, items, onChangeId]);

  const goNext = useCallback(() => {
    if (currentIndex >= 0 && currentIndex < items.length - 1) onChangeId(items[currentIndex + 1].id);
  }, [currentIndex, items, onChangeId]);

  const {
    handlers, stageRef, scale, scaleRef, setScale, pan, setPan, adjustZoom, resetZoom,
    cancelGesture, swipeOffsetX, dismissDragY, manipulating,
  } = useLightboxGestures({
    currentId, currentIndex, itemCount: items.length, isPhoto: currentItem?.mediaType === 'photo',
    hasLivePhoto: Boolean(currentItem?.hasLivePhoto), canInspect: caps.canInspect, infoOpen, cropModeOpen,
    playingLive, setChromeHidden, setPlayingLive, setLiveTranscode, setInfoOpen, onClose, goPrev, goNext,
  });

  const openCropEditor = useCallback(() => {
    if (!caps.canEdit) return;
    setSlideshowPlaying(false);
    setPlayingLive(false);
    setCropModeOpen(true);
  }, [caps.canEdit]);

  const {
    isFav, isOrg, rating, savingMeta, applySingleUpdate, applyBatch,
    adjusting, transformBusy, editBusy, setImageEdit, handleRotate, handleApplyTransform,
    handleRevertOriginal, splittingLive, splitLivePhoto, moveToFolder,
  } = useLightboxEdits({
    items, trashFilter, currentId, currentIndex, resource, canEdit: caps.canEdit, modalRef, onClose, onChangeId,
    onMutated, onItemPatched, onItemCreated, onItemTrashed, onNotify, onMoveToFolder,
    openCropEditor, resetZoom, setCropModeOpen, setImgRetryKey, setPlayingLive,
  });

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
  }, [mainImgLoaded, imgKey, measureImgBox, stageRef, scaleRef, setPan]);

  useEffect(() => {
    cancelGesture();
    resetZoom();
    setShowOriginal(false);
    setImgRetryKey(0);
    setPlayingLive(false);
    setLiveTranscode(false);
    setLiveDownloadOpen(false);
    setCropModeOpen(false);
    setEditingFaceId(null);
    setHoveredFaceId(null);
  }, [currentId, cancelGesture, resetZoom]);

  useEffect(() => {
    if (cropModeOpen || infoOpen || mainImgError || shortcutsOpen) {
      setChromeHidden(false);
    }
  }, [cropModeOpen, infoOpen, mainImgError, shortcutsOpen]);

  useEffect(() => {
    if (initialCropOpen && caps.canEdit && currentItem?.mediaType === 'photo') {
      openCropEditor();
      onClearInitialCrop?.();
    }
  }, [initialCropOpen, caps.canEdit, currentItem?.id, currentItem?.mediaType, openCropEditor, onClearInitialCrop]);


  useEffect(() => {
    if (!onNearBoundary || currentIndex < 0) return;
    if (currentIndex <= 2) onNearBoundary('prev');
    if (currentIndex >= items.length - 3) onNearBoundary('next');
  }, [currentIndex, items.length, onNearBoundary]);

  useEffect(() => {
    const preloads: HTMLImageElement[] = [];
    const neighbors = [items[currentIndex - 1], items[currentIndex + 1]];
    for (const n of neighbors) {
      if (n?.mediaType === 'photo') {
        const img = new Image();
        img.decoding = 'async';
        img.src = mediaThumbLgUrl(n.id, shareToken, n.mtimeMs);
        if (typeof img.decode === 'function') {
          void img.decode().catch(() => debugFallback('Lightbox.preloadDecode'));
        }
        preloads.push(img);
      }
    }
    return () => {
      for (const img of preloads) img.src = '';
    };
  }, [currentIndex, items, shareToken]);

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

  useLightboxKeyboard({
    cropModeOpen, infoOpen, transformBusy, editBusy, liveDownloadOpen, shortcutsOpen, onClose, goPrev, goNext,
    items, caps, applySingleUpdate, applyBatch, handleRotate, openCropEditor, adjustZoom, resetZoom,
    isFav, detail, currentItem, videoTransport, scaleRef, setCropModeOpen, setLiveDownloadOpen,
    setShortcutsOpen, setInfoOpen, setSlideshowPlaying, setShowFaceBoxes, setScale,
  });

  if (!currentItem) return null;

  const smFallbackSrc =
    (caps.canInspect ? sharedSmallThumbCache.getObjectUrl(currentItem.id, effectiveMtime) : null) ??
    mediaThumbSmUrl(currentItem.id, shareToken, effectiveMtime);
  const originalHref = mediaOriginalUrl(currentItem.id, true, shareToken, effectiveMtime);
  const backdropOpacity = Math.max(0.35, 0.95 - (Math.max(0, dismissDragY) / 360) * 0.6);

  const adjusted = caps.canInspect && !showOriginal && !infoOpen && !playingLive && !showFaceBoxes && adjustments.data?.entry;
  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label="照片详情"
      tabIndex={-1}
      style={{ backgroundColor: `rgba(0, 0, 0, ${backdropOpacity})` }}
      className="photo-viewer lumina-fade-in fixed inset-0 z-50 safe-inline text-white flex select-none overflow-hidden"
    >
      <div className="relative flex-1 flex flex-col min-w-0 min-h-0" inert={cropModeOpen}>
        {ambientBackdrop && currentItem.mediaType === 'photo' && !cropModeOpen && !mainImgError && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden z-0 [contain:strict]">
            <img
              key={`ambient-${currentItem.id}`}
              src={smFallbackSrc}
              alt=""
              draggable={false}
              decoding="async"
              className="w-full h-full object-cover scale-125 blur-3xl opacity-[0.26] saturate-150 transform-gpu transition-opacity duration-500"
            />
            <div className="absolute inset-0 bg-radial from-black/25 via-black/55 to-black/85" />
          </div>
        )}
        <div className={`relative flex items-center justify-between gap-2 px-3 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 lg:px-4 lg:pt-[max(0.75rem,env(safe-area-inset-top))] lg:pb-3 bg-gradient-to-b from-black/75 via-black/35 to-transparent z-20 transition-opacity duration-200 ${chromeHidden ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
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

                {currentItem.hasLivePhoto && caps.canEdit && (
                  <button
                    type="button"
                    disabled={splittingLive || editBusy}
                    className="px-2.5 py-1.5 rounded-full text-xs bg-white/10 hover:bg-white/20 disabled:opacity-50"
                    onClick={() => void splitLivePhoto()}
                  >
                    {splittingLive ? '正在拆分…' : '拆分实况'}
                  </button>
                )}

                {caps.canViewOriginal && (
                  <button
                    type="button"
                    onClick={() => setShowOriginal((v) => !v)}
                    className={`flex px-2.5 py-1.5 rounded-full text-xs border backdrop-blur-md transition-colors ${showOriginal ? 'bg-[var(--lumina-accent)] border-teal-300/40 text-white' : 'bg-white/10 border-white/12 hover:bg-white/20'}`}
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

                {caps.canEdit && (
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
                      className={`px-2.5 py-1.5 rounded-full text-xs font-medium hidden lg:flex items-center gap-1 backdrop-blur-md border transition-colors disabled:opacity-40 ${
                        cropModeOpen ? 'bg-[var(--lumina-accent)] border-teal-400/50 text-white' : 'bg-white/10 border-white/12 hover:bg-white/20 text-white'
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
                  <button type="button" onClick={resetZoom} data-keep-open className="px-2.5 py-1.5 rounded-full bg-white/15 backdrop-blur-md border border-white/18 hover:bg-white/25 text-xs font-medium tabular-nums inline-flex items-center gap-1 transition-colors" aria-label="还原尺寸" title="还原尺寸">
                    <Maximize2 className="w-3.5 h-3.5" />
                    <span>{Math.round(scale * 100)}%</span>
                  </button>
                )}
              </>
            )}

            {caps.canEdit && (
              <>
                <button type="button" onClick={() => void applySingleUpdate({ isFavorite: !isFav })} className={`hidden lg:block ${ICON_BTN}`} aria-label="收藏" title="收藏 (F)">
                  <Heart className={`w-4 h-4 ${isFav ? 'text-rose-500 fill-rose-500' : 'text-white'}`} />
                </button>
                <button type="button" onClick={() => void applyBatch('trash')} className="hidden lg:block p-2 rounded-full bg-white/10 backdrop-blur-md border border-white/12 hover:bg-rose-600 hover:border-rose-500 transition-colors" aria-label="移入回收站" title="移入回收站 (X)">
                  <Trash2 className="w-4 h-4" />
                </button>
              </>
            )}

            {items.length > 1 && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSlideshowPlaying((v) => !v)}
                  className={`px-2.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-1 backdrop-blur-md border transition-colors text-white ${
                    slideshowPlaying ? 'bg-emerald-600 border-emerald-400/50 hover:bg-emerald-700' : 'bg-white/10 border-white/12 hover:bg-white/20'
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

            {caps.canInspect && currentItem.mediaType === 'photo' && detail?.faces && detail.faces.length > 0 && (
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

            {caps.canDownload && (
              <LightboxDownloads key={currentId} caps={caps} currentItem={currentItem} effectiveMtime={effectiveMtime}
                originalHref={originalHref} shareToken={shareToken} liveDownloadOpen={liveDownloadOpen}
                setLiveDownloadOpen={setLiveDownloadOpen} onNotify={onNotify} />
            )}

            <button
              type="button"
              onClick={() => setShortcutsOpen((v) => !v)}
              className={`hidden sm:block p-2 rounded-full transition-colors text-white ${shortcutsOpen ? 'bg-white/25' : 'bg-white/10 hover:bg-white/20'}`}
              aria-label="快捷键速查" title="快捷键速查 (?)"
            >
              <Keyboard className="w-4 h-4" />
            </button>

            {caps.canInspect && (
              <button
                type="button"
                onClick={() => setInfoOpen((v) => !v)}
                className={`${!caps.canEdit ? '' : 'hidden lg:block'} p-2 rounded-full border backdrop-blur-md transition-colors ${infoOpen ? 'bg-[var(--lumina-accent)] border-teal-300/40 text-white' : 'bg-white/10 border-white/12 hover:bg-white/20'}`}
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
              className="h-full w-full bg-gradient-to-r from-teal-400 via-emerald-300 to-amber-400 origin-left"
              style={{ animation: `lumina-slide-progress ${slideshowIntervalSec}s linear forwards` }}
            />
          </div>
        )}

        <div
          ref={stageRef}
          className="relative z-10 flex-1 isolate flex items-center justify-center overflow-hidden touch-none"
          {...handlers}
        >
          {caps.canInspect && !infoOpen && !cropModeOpen && dismissDragY < -14 && (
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
            <LightboxVideo key={currentId} currentItem={currentItem} detail={detail} effectiveMtime={effectiveMtime}
              shareToken={shareToken} caps={caps} originalHref={originalHref} transport={videoTransport} audio={videoAudio}
              defaultVideoQuality={defaultVideoQuality} onVideoQualityChange={onVideoQualityChange}
              slideshowPlaying={slideshowPlaying} advanceSlideshow={advanceSlideshow}
              showControls={() => setChromeHidden(false)} />
          ) : (
            <div
              className="relative w-full h-full flex items-center justify-center"
              style={{
                transform: `translate(${pan.x + swipeOffsetX}px, ${pan.y + dismissDragY}px) scale(${dismissDragY > 0 ? Math.max(0.84, 1 - dismissDragY / 700) : scale})`,
                transition: dismissDragY === 0 && swipeOffsetX === 0 && !manipulating ? 'transform 160ms ease-out' : 'none',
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
                      className="px-3 py-1.5 rounded-lg bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-xs text-white font-medium transition-colors"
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
                    className={`relative max-w-full max-h-full object-contain transition-opacity duration-200 ${
                      mainImgLoaded && !adjusted ? 'opacity-100' : 'opacity-0'
                    } ${slideshowPlaying && scale === 1 && !cropModeOpen && !playingLive ? 'lumina-ken-burns' : ''} ${scale > 1 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
                  />

                  {mainImgLoaded && adjusted && adjustments.data && (
                    <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <Suspense fallback={null}>
                      <AdjustPreview key={currentId} item={adjustments.data.photo} value={adjustments.data.value} />
                    </Suspense>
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

                  {caps.canInspect && mainImgLoaded && !adjusted && (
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

        {caps.canInspect && !cropModeOpen && !chromeHidden && !slideshowPlaying && items.length > 1 && (
          <Filmstrip items={items} index={currentIndex} choose={onChangeId} />
        )}
        {caps.canInspect && (
          <div className={`relative z-20 @container px-3 py-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black/85 via-black/45 to-transparent flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-300 transition-opacity duration-200 ${chromeHidden ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
            <div className="flex items-center gap-1 max-lg:@max-[26rem]:mx-auto">
              {caps.canEdit ? (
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

            {caps.canEdit && (
              <div className="flex lg:hidden items-stretch justify-between w-full @min-[26rem]:w-auto gap-1.5">
                {[
                  { show: true, disabled: false, ariaLabel: isFav ? '取消收藏' : '收藏', text: isFav ? '已收藏' : '收藏', cls: isFav ? 'bg-rose-500/25 text-rose-400' : 'bg-white/10 text-zinc-200', icon: <Heart className={`w-4 h-4 ${isFav ? 'fill-current' : ''}`} />, onClick: () => void applySingleUpdate({ isFavorite: !isFav }) },
                  { show: true, disabled: false, ariaLabel: isOrg ? '移回待整理' : '标记已整理', text: isOrg ? '已整理' : '待整理', cls: isOrg ? 'bg-emerald-500/25 text-emerald-400' : 'bg-white/10 text-zinc-200', icon: <CheckCircle2 className="w-4 h-4" />, onClick: () => void applySingleUpdate({ isOrganized: !isOrg }) },
                  { show: currentItem.mediaType === 'photo', disabled: editBusy, ariaLabel: '裁剪与翻转', text: '裁剪', cls: 'bg-white/10 text-zinc-200', icon: <Crop className="w-4 h-4" />, onClick: openCropEditor },
                  { show: true, disabled: false, ariaLabel: '照片详情与整理', text: '详情', cls: infoOpen ? 'bg-[var(--lumina-accent)]/30 text-teal-200' : 'bg-white/10 text-zinc-200', icon: <Info className="w-4 h-4" />, onClick: () => setInfoOpen((v) => !v) },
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
              {caps.canEdit && (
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

      <Suspense fallback={null}>
        {infoOpen && caps.canInspect && (
          <LightboxInfoDrawer
            key={currentItem.id}
            detail={detail}
            detailFailed={detailFailed}
            onRetryDetail={retryDetail}
            readOnly={!caps.canEdit}
            savingMeta={savingMeta}
            folderTrees={folderTrees}
            albums={albums}
            tags={tags}
            tagSpacesSupported={tagSpacesSupported}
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
            onMoveToFolder={moveToFolder}
            onSetFolderCover={caps.canEdit ? onSetFolderCover : undefined}
            onJumpToPerson={onJumpToPerson}
            onFindVisualSimilar={onFindVisualSimilar}
            onMutated={onMutated}
            onNotify={onNotify}
          />
        )}

        {caps.canEdit && cropModeOpen && currentItem.mediaType === 'photo' && (
          <LightboxCropOverlay
            key={currentId}
            adjustmentBusy={adjusting}
            adjustments={
              <Suspense fallback={<div className="p-5 text-sm text-white">正在加载调色面板…</div>}>
                <LightboxAdjust resource={adjustments} busy={adjusting}
                  setBusy={saving => setImageEdit(currentId, saving ? 'adjust' : null)}
                  cancel={() => setCropModeOpen(false)} saved={() => {
                    if (activeDetailId.current !== currentId) return;
                    adjustments.reload();
                    setShowOriginal(false);
                    setCropModeOpen(false);
                    onNotify?.('已保存无损调整，原件未改动');
                  }} />
              </Suspense>
            }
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

        {shortcutsOpen && (
          <LightboxShortcutsOverlay open={shortcutsOpen} caps={caps} onClose={() => setShortcutsOpen(false)} />
        )}
      </Suspense>
    </div>
  );
};
