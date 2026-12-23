import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Check, Heart, Play, Sparkles, Star } from 'lucide-react';
import { formatDuration, mediaThumbSmUrl, mediaVideoPreviewUrl } from '../../lib/format';
import { getSessionProofVersion, subscribeSessionProofVersion } from '../../lib/gallerySession';
import { decodeThumbHashUrl } from '../../lib/thumbhash';
import { sharedSmallThumbCache } from '../../lib/thumbCache';
import type { MediaItem } from '../../lib/types';
import { observeViewportChanges } from '../../lib/viewport';

export interface MediaTileProps {
  item: MediaItem;
  left: number;
  top: number;
  width: number;
  height: number;
  isSelected: boolean;
  tabStop: boolean;
  isHighlighted?: boolean;
  selectionMode: boolean;
  useBatchThumbCache: boolean;
  onSelect?: (id: number, shiftKey: boolean) => void;
  onOpen: (item: MediaItem) => void;
  onContextMenuItem?: (e: React.MouseEvent, item: MediaItem) => void;
  onDragStartItem?: (e: React.DragEvent, id: number) => void;
  shareToken?: string;
}

export function useCachedSmallThumb(
  mediaId: number,
  useBatchThumbCache: boolean,
  mtimeMs?: number,
) {
  const subscribe = useCallback(
    (cb: () => void) =>
      useBatchThumbCache ? sharedSmallThumbCache.subscribe(mediaId, cb) : () => {},
    [useBatchThumbCache, mediaId],
  );
  const cachedBlobUrl = useSyncExternalStore(
    subscribe,
    () => (useBatchThumbCache ? sharedSmallThumbCache.getObjectUrl(mediaId, mtimeMs) : null),
    () => null,
  );
  const pendingFallback = useSyncExternalStore(
    subscribe,
    () => (useBatchThumbCache ? sharedSmallThumbCache.isPendingFallback(mediaId, mtimeMs) : true),
    () => false,
  );
  return { cachedBlobUrl, pendingFallback };
}

function clearTimer(ref: React.MutableRefObject<number | null>) {
  if (ref.current !== null) {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

export const MediaTile: React.FC<MediaTileProps> = React.memo(
  ({
    item,
    left,
    top,
    width,
    height,
    isSelected,
    tabStop,
    isHighlighted = false,
    selectionMode,
    useBatchThumbCache,
    onSelect,
    onOpen,
    onContextMenuItem,
    onDragStartItem,
    shareToken,
  }) => {
    const { cachedBlobUrl, pendingFallback } = useCachedSmallThumb(
      item.id,
      useBatchThumbCache,
      item.mtimeMs,
    );
    const proofVersion = useSyncExternalStore(
      subscribeSessionProofVersion,
      getSessionProofVersion,
      getSessionProofVersion,
    );
    const directUrl = useMemo(
      () => mediaThumbSmUrl(item.id, shareToken, item.mtimeMs),
      // proofVersion re-signs private galleryReadUrl() when the session proof rotates in place
      [item.id, shareToken, item.mtimeMs, proofVersion],
    );
    const alreadySeenDirect =
      !useBatchThumbCache || pendingFallback
        ? sharedSmallThumbCache.isDirectUrlLoaded(directUrl)
        : false;

    const [directLoaded, setDirectLoaded] = useState(alreadySeenDirect);
    const [hoverPreview, setHoverPreview] = useState(false);
    const hoverTimerRef = useRef<number | null>(null);
    const longPressTimerRef = useRef<number | null>(null);
    const longPressStartRef = useRef<{ x: number; y: number; stopObserving: () => void } | null>(null);
    const longPressFiredRef = useRef(false);
    const thumbHashUrl = useMemo(() => decodeThumbHashUrl(item.thumbhash), [item.thumbhash]);

    useEffect(() => {
      setDirectLoaded(sharedSmallThumbCache.isDirectUrlLoaded(directUrl));
    }, [directUrl]);

    const cancelLongPress = useCallback(() => {
      if (!longPressStartRef.current) return;
      clearTimer(longPressTimerRef);
      longPressStartRef.current.stopObserving();
      longPressStartRef.current = null;
    }, []);

    useEffect(() => () => {
      clearTimer(hoverTimerRef);
      cancelLongPress();
    }, [cancelLongPress]);

    const handleDirectImgRef = useCallback(
      (img: HTMLImageElement | null) => {
        if (img && img.complete && img.naturalWidth > 0) {
          sharedSmallThumbCache.markDirectUrlLoaded(directUrl);
          setDirectLoaded(true);
        }
      },
      [directUrl],
    );

    const canHoverVideo = item.mediaType === 'video' && !shareToken;
    const shouldUseDirectImg = !useBatchThumbCache || (!cachedBlobUrl && pendingFallback);
    const hasInstantImage = Boolean(cachedBlobUrl) || (shouldUseDirectImg && directLoaded);

    return (
      <div
        data-media-tile="true"
        draggable={!!onSelect}
        onMouseEnter={canHoverVideo ? () => {
          clearTimer(hoverTimerRef);
          hoverTimerRef.current = window.setTimeout(() => setHoverPreview(true), 280);
        } : undefined}
        onMouseLeave={canHoverVideo ? () => {
          clearTimer(hoverTimerRef);
          setHoverPreview(false);
        } : undefined}
        onDragStart={onSelect && onDragStartItem ? (e) => onDragStartItem(e, item.id) : undefined}
        onContextMenu={!shareToken && onContextMenuItem ? (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!longPressFiredRef.current) onContextMenuItem(e, item);
        } : undefined}
        onPointerDown={onSelect ? () => { longPressFiredRef.current = false; } : undefined}
        onTouchStart={onSelect ? (e) => {
          if (e.touches.length === 1) longPressFiredRef.current = false;
          if (e.touches.length !== 1 || selectionMode) {
            cancelLongPress();
            return;
          }
          cancelLongPress();
          longPressStartRef.current = {
            x: e.touches[0].clientX, y: e.touches[0].clientY,
            stopObserving: observeViewportChanges(cancelLongPress),
          };
          longPressTimerRef.current = window.setTimeout(() => {
            cancelLongPress();
            longPressFiredRef.current = true;
            try {
              if (typeof navigator !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(12);
            } catch { /* ignore unsupported vibrate */ }
            onSelect(item.id, false);
          }, 420);
        } : undefined}
        onTouchMove={onSelect ? (e) => {
          if (!longPressStartRef.current || e.touches.length !== 1) {
            cancelLongPress();
            return;
          }
          const dx = e.touches[0].clientX - longPressStartRef.current.x;
          const dy = e.touches[0].clientY - longPressStartRef.current.y;
          if (Math.hypot(dx, dy) > 10) cancelLongPress();
        } : undefined}
        onTouchEnd={onSelect ? cancelLongPress : undefined}
        onTouchCancel={onSelect ? () => { cancelLongPress(); longPressFiredRef.current = false; } : undefined}
        className={`group absolute overflow-hidden rounded-lg bg-zinc-200 dark:bg-zinc-800 cursor-pointer select-none transition-transform duration-150 ${
          isSelected
            ? 'ring-3 ring-blue-500 scale-[0.97]'
            : isHighlighted
              ? 'ring-3 ring-blue-400 shadow-lg shadow-blue-500/25 z-10'
              : ''
        }`}
        style={{ left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` }}
        onClick={(e) => {
          if (longPressFiredRef.current) {
            longPressFiredRef.current = false;
            return;
          }
          if (onSelect && (selectionMode || e.metaKey || e.ctrlKey || e.shiftKey)) {
            onSelect(item.id, e.shiftKey);
          } else {
            onOpen(item);
          }
        }}
      >
        <button
          type="button"
          data-tile-id={item.id}
          tabIndex={tabStop ? 0 : -1}
          aria-keyshortcuts={onSelect ? 'Space' : undefined}
          onKeyDown={event => {
            if (event.key !== ' ' || !onSelect || event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            if (!event.repeat) onSelect(item.id, event.shiftKey);
          }}
          aria-label={`${selectionMode && onSelect ? '选择' : '打开'} ${item.filename}`}
          aria-pressed={selectionMode && onSelect ? isSelected : undefined}
          className="absolute inset-0 h-full w-full focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-[-4px] focus-visible:outline-blue-500"
        >
          {thumbHashUrl && !hasInstantImage && (
            <img src={thumbHashUrl} alt="" aria-hidden="true" className="absolute inset-0 w-full h-full object-cover scale-105" />
          )}

          {cachedBlobUrl ? (
            <img
              src={cachedBlobUrl}
              alt={item.filename}
              data-timeline-thumb=""
              decoding="async"
              onError={() => sharedSmallThumbCache.invalidateMedia(item.id)}
              className="w-full h-full object-cover group-hover:brightness-95"
            />
          ) : shouldUseDirectImg ? (
            <img
              ref={handleDirectImgRef}
              src={directUrl}
              alt={item.filename}
              data-timeline-thumb=""
              decoding="async"
              onLoad={() => {
                sharedSmallThumbCache.markDirectUrlLoaded(directUrl);
                setDirectLoaded(true);
              }}
              onError={() => setDirectLoaded(true)}
              className={`w-full h-full object-cover group-hover:brightness-95 ${
                alreadySeenDirect
                  ? 'opacity-100'
                  : directLoaded
                    ? 'opacity-100 transition-opacity duration-150'
                    : 'opacity-0'
              }`}
            />
          ) : null}
        </button>

        {hoverPreview && canHoverVideo && (
          <video
            src={mediaVideoPreviewUrl(item.id, item.mtimeMs)}
            autoPlay muted loop playsInline preload="auto"
            className="absolute inset-0 w-full h-full object-cover pointer-events-none"
          />
        )}

        {onSelect && selectionMode && (
          <span aria-hidden="true" className={`pointer-events-none absolute top-2 left-2 w-6 h-6 rounded-full flex items-center justify-center border ${isSelected
            ? 'bg-blue-600 border-blue-600 text-white shadow-sm' : 'bg-black/35 border-white/85 text-transparent group-hover:bg-black/55'}`}>
            <Check className="w-3.5 h-3.5 stroke-[3]" />
          </span>
        )}
        {onSelect && !selectionMode && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={`选择 ${item.filename}`}
            aria-pressed={isSelected}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(item.id, e.shiftKey);
            }}
            className={`absolute top-2 left-2 w-6 h-6 rounded-full flex items-center justify-center border transition-all ${
              isSelected
                ? 'bg-blue-600 border-blue-600 text-white opacity-100 shadow-sm'
                : 'bg-black/35 border-white/80 text-transparent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-black/55'
            }`}
          >
            <Check className="w-3.5 h-3.5 stroke-[3]" />
          </button>
        )}

        <div className="absolute top-2 right-2 flex items-center gap-1 pointer-events-none">
          {item.isMissing && (
            <span className="px-1.5 rounded bg-black/70 text-white text-[10px]">原片离线</span>
          )}
          {item.hasLivePhoto && (
            <span className="px-1.5 py-0.5 rounded-full bg-black/55 text-white text-[10px] font-medium flex items-center gap-0.5 backdrop-blur-xs">
              <Sparkles className="w-2.5 h-2.5" />
              实况
            </span>
          )}
          {item.isFavorite && (
            <span className="w-5 h-5 rounded-full bg-black/45 flex items-center justify-center">
              <Heart className="w-3 h-3 text-rose-400 fill-rose-400" />
            </span>
          )}
        </div>

        <div className="absolute bottom-1.5 inset-x-2 flex items-center justify-between pointer-events-none">
          <div className="flex items-center gap-1">
            {item.rating > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-black/55 text-amber-300 text-[10px] flex items-center gap-0.5 backdrop-blur-xs">
                <Star className="w-2.5 h-2.5 fill-current" />
                {item.rating}
              </span>
            )}
          </div>
          {item.mediaType === 'video' && (
            <span className="px-1.5 py-0.5 rounded bg-black/60 text-white text-[10px] font-medium flex items-center gap-1 backdrop-blur-xs tabular-nums">
              <Play className="w-2.5 h-2.5 fill-current" />
              {formatDuration(item.durationMs)}
            </span>
          )}
        </div>
      </div>
    );
  },
);

MediaTile.displayName = 'MediaTile';
