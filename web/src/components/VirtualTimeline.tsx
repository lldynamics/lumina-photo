import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Check,
  ChevronsUpDown,
  Film,
  Heart,
  Play,
  Sparkles,
  Star,
} from 'lucide-react';
import { api, buildFilterQuery } from '../lib/api';
import {
  formatDuration,
  formatMonthLabel,
  mediaThumbSmUrl,
  mediaVideoPreviewUrl,
} from '../lib/format';
import {
  computeJustifiedLayout,
  type JustifiedRow,
} from '../lib/justifiedLayout';
import type { TimelineGranularity } from '../lib/preferences';
import { decodeThumbHashUrl } from '../lib/thumbhash';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import {
  buildIdIndexMap,
  buildStaticSkeleton,
  buildTimelineGeometryLayout,
  captureViewportAnchor,
  estimateFallbackPageBodyHeight,
  findRowIndexForItem,
  findVisibleBucketRange,
  findVisibleRowRange,
  intersectMarqueeInLayout,
  materializeRowBoxes,
  mutateSkeletonInline,
  resolveAnchorCanvasY,
  resolveMediaCenterCanvasY,
  type ViewportAnchor,
} from '../lib/timelineLayoutEngine';
import {
  buildQuickJumpIndex,
  buildYearOverviewGroups,
  computeScrollFraction,
  findActiveBucketAtCanvasY,
  resolveScrubberTarget,
  type YearOverviewGroup,
} from '../lib/timelineNavigation';
import {
  collectMissingIdChunks,
  computeTimelineFetchPlan,
  createScrollVelocityTracker,
  evictFurthestMetadata,
  getAdaptiveClientBudgets,
  recordScrollSample,
} from '../lib/timelineScheduler';
import { TimelineDateOverlay } from './TimelineDateOverlay';
import { TimelineYearOverview } from './TimelineYearOverview';
import type {
  GridDensity,
  MediaFilterParams,
  MediaItem,
  TimelineBucket,
  TimelineSkeletonData,
} from '../lib/types';

export interface TimelineInlineMutation {
  seq: number;
  type: 'patch' | 'remove';
  id: number;
  monthBucket?: string;
  patch?: Partial<MediaItem>;
}

export interface TimelineRevealRequest {
  id: number;
  seq: number;
}

export interface VirtualTimelineProps {
  filter: MediaFilterParams;
  density: GridDensity;
  reloadToken: number;
  inlineMutation?: TimelineInlineMutation | null;
  selectedIds: Set<number>;
  keyboardSelectionEnabled?: boolean;
  onToggleSelect: (id: number, shiftKey: boolean, orderedIds: number[]) => void;
  onSelectMultiple: (ids: number[], selected: boolean) => void;
  onReplaceSelection?: (ids: Set<number>) => void;
  onClearSelection?: () => void;
  onOpenLightbox: (item: MediaItem, orderedItems: MediaItem[]) => void;
  onContextMenuTile?: (
    e: React.MouseEvent,
    item: MediaItem,
    orderedItems: MediaItem[],
  ) => void;
  onBucketsLoaded?: (
    buckets: TimelineBucket[],
    filter: MediaFilterParams,
  ) => void;
  onLoadedItemsChange?: (items: MediaItem[]) => void;
  onTotalCountChange?: (total: number) => void;
  initialAnchor?: ViewportAnchor | null;
  onAnchorChange?: (anchor: ViewportAnchor | null) => void;
  revealMedia?: TimelineRevealRequest | null;
  granularity?: TimelineGranularity;
  onGranularityChange?: (granularity: TimelineGranularity) => void;
  emptyTitle?: string;
  emptySubtitle?: string;
  headerSlot?: React.ReactNode;
  shareToken?: string;
  staticItems?: MediaItem[];
}

const FALLBACK_PAGE_SIZE = 128;
const HEADER_HEIGHT = 44;
const BUCKET_GAP = 14;
const OVERSCAN_PX = 750;
const FALLBACK_MAX_CACHED_PAGES = 36;

function getDensityConfig(
  density: GridDensity,
  width: number,
): { rowHeight: number; gap: number } {
  const isMobile = width < 640;
  if (density === 'compact') {
    return { rowHeight: isMobile ? 110 : 155, gap: 4 };
  }
  if (density === 'comfortable') {
    return { rowHeight: isMobile ? 175 : 265, gap: 8 };
  }
  return { rowHeight: isMobile ? 140 : 210, gap: 6 };
}

function sliceVisibleRows(
  rows: JustifiedRow[],
  bucketBodyTop: number,
  minAbsY: number,
  maxAbsY: number,
): JustifiedRow[] {
  if (rows.length === 0) return [];
  const relMin = minAbsY - bucketBodyTop;
  const relMax = maxAbsY - bucketBodyTop;

  let lo = 0;
  let hi = rows.length - 1;
  let startIdx = rows.length;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].top + rows[mid].height >= relMin) {
      startIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (startIdx >= rows.length) return [];

  const visible: JustifiedRow[] = [];
  for (let i = startIdx; i < rows.length; i++) {
    if (rows[i].top > relMax) break;
    visible.push(rows[i]);
  }
  return visible;
}

interface MediaTileProps {
  item: MediaItem;
  left: number;
  top: number;
  width: number;
  height: number;
  isSelected: boolean;
  isHighlighted?: boolean;
  selectionMode: boolean;
  useBatchThumbCache: boolean;
  onSelect: (id: number, shiftKey: boolean) => void;
  onOpen: (item: MediaItem) => void;
  onContextMenuItem?: (e: React.MouseEvent, item: MediaItem) => void;
  onDragStartItem?: (e: React.DragEvent, id: number) => void;
  shareToken?: string;
}

const MediaTile: React.FC<MediaTileProps> = React.memo(
  ({
    item,
    left,
    top,
    width,
    height,
    isSelected,
    isHighlighted = false,
    selectionMode,
    useBatchThumbCache,
    onSelect,
    onOpen,
    onContextMenuItem,
    onDragStartItem,
    shareToken,
  }) => {
    const subscribeThumb = useCallback(
      (cb: () => void) =>
        useBatchThumbCache ? sharedSmallThumbCache.subscribe(item.id, cb) : () => {},
      [useBatchThumbCache, item.id],
    );

    const cachedBlobUrl = useSyncExternalStore(
      subscribeThumb,
      () =>
        useBatchThumbCache
          ? sharedSmallThumbCache.getObjectUrl(item.id, item.mtimeMs)
          : null,
      () => null,
    );

    const pendingFallback = useSyncExternalStore(
      subscribeThumb,
      () =>
        useBatchThumbCache
          ? sharedSmallThumbCache.isPendingFallback(item.id, item.mtimeMs)
          : true,
      () => false,
    );

    const directUrl = useMemo(
      () => mediaThumbSmUrl(item.id, shareToken, item.mtimeMs),
      [item.id, shareToken, item.mtimeMs],
    );

    const alreadySeenDirect =
      !useBatchThumbCache || pendingFallback
        ? sharedSmallThumbCache.isDirectUrlLoaded(directUrl)
        : false;

    const [directLoaded, setDirectLoaded] = useState(alreadySeenDirect);
    const [hoverPreview, setHoverPreview] = useState(false);
    const hoverTimerRef = useRef<number | null>(null);
    const longPressTimerRef = useRef<number | null>(null);
    const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
    const longPressFiredRef = useRef(false);
    const thumbHashUrl = useMemo(
      () => decodeThumbHashUrl(item.thumbhash),
      [item.thumbhash],
    );

    useEffect(() => {
      setDirectLoaded(sharedSmallThumbCache.isDirectUrlLoaded(directUrl));
    }, [directUrl]);

    useEffect(() => {
      return () => {
        if (hoverTimerRef.current !== null) {
          window.clearTimeout(hoverTimerRef.current);
        }
        if (longPressTimerRef.current !== null) {
          window.clearTimeout(longPressTimerRef.current);
        }
      };
    }, []);

    const cancelLongPress = useCallback(() => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      longPressStartRef.current = null;
    }, []);

    const handleDirectImgRef = useCallback(
      (img: HTMLImageElement | null) => {
        if (img && img.complete && img.naturalWidth > 0) {
          sharedSmallThumbCache.markDirectUrlLoaded(directUrl);
          setDirectLoaded(true);
        }
      },
      [directUrl],
    );

    const shouldUseDirectImg = !useBatchThumbCache || (!cachedBlobUrl && pendingFallback);
    const hasInstantImage = Boolean(cachedBlobUrl) || (shouldUseDirectImg && directLoaded);

    return (
      <div
        data-media-tile="true"
        draggable={!shareToken}
        onMouseEnter={
          item.mediaType === 'video' && !shareToken
            ? () => {
                if (hoverTimerRef.current !== null) {
                  window.clearTimeout(hoverTimerRef.current);
                }
                hoverTimerRef.current = window.setTimeout(() => {
                  setHoverPreview(true);
                }, 280);
              }
            : undefined
        }
        onMouseLeave={
          item.mediaType === 'video' && !shareToken
            ? () => {
                if (hoverTimerRef.current !== null) {
                  window.clearTimeout(hoverTimerRef.current);
                  hoverTimerRef.current = null;
                }
                setHoverPreview(false);
              }
            : undefined
        }
        onDragStart={
          !shareToken && onDragStartItem
            ? (e) => onDragStartItem(e, item.id)
            : undefined
        }
        onContextMenu={
          !shareToken && onContextMenuItem
            ? (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (longPressFiredRef.current) return;
                onContextMenuItem(e, item);
              }
            : undefined
        }
        onTouchStart={
          !shareToken
            ? (e) => {
                if (e.touches.length !== 1 || selectionMode) {
                  cancelLongPress();
                  return;
                }
                longPressFiredRef.current = false;
                longPressStartRef.current = {
                  x: e.touches[0].clientX,
                  y: e.touches[0].clientY,
                };
                if (longPressTimerRef.current !== null) {
                  window.clearTimeout(longPressTimerRef.current);
                }
                longPressTimerRef.current = window.setTimeout(() => {
                  longPressTimerRef.current = null;
                  longPressFiredRef.current = true;
                  if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
                    try {
                      navigator.vibrate(12);
                    } catch {
                      // ignore unsupported vibrate
                    }
                  }
                  onSelect(item.id, false);
                }, 420);
              }
            : undefined
        }
        onTouchMove={
          !shareToken
            ? (e) => {
                if (!longPressStartRef.current || e.touches.length !== 1) {
                  cancelLongPress();
                  return;
                }
                const dx = e.touches[0].clientX - longPressStartRef.current.x;
                const dy = e.touches[0].clientY - longPressStartRef.current.y;
                if (Math.hypot(dx, dy) > 10) {
                  cancelLongPress();
                }
              }
            : undefined
        }
        onTouchEnd={!shareToken ? cancelLongPress : undefined}
        onTouchCancel={!shareToken ? cancelLongPress : undefined}
        className={`group absolute overflow-hidden rounded-lg bg-zinc-200 dark:bg-zinc-800 cursor-pointer select-none transition-transform duration-150 ${
          isSelected
            ? 'ring-3 ring-blue-500 scale-[0.97]'
            : isHighlighted
              ? 'ring-3 ring-blue-400 shadow-lg shadow-blue-500/25 z-10'
              : ''
        }`}
        style={{
          left: `${left}px`,
          top: `${top}px`,
          width: `${width}px`,
          height: `${height}px`,
        }}
        onClick={(e) => {
          if (longPressFiredRef.current) {
            longPressFiredRef.current = false;
            return;
          }
          if (selectionMode || e.metaKey || e.ctrlKey || e.shiftKey) {
            onSelect(item.id, e.shiftKey);
          } else {
            onOpen(item);
          }
        }}
      >
        <button
          type="button"
          aria-label={`${selectionMode ? '选择' : '打开'} ${item.filename}`}
          className="absolute inset-0 h-full w-full focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-[-4px] focus-visible:outline-blue-500"
        >
          {thumbHashUrl && !hasInstantImage && (
            <img
              src={thumbHashUrl}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 w-full h-full object-cover scale-105"
            />
          )}

          {cachedBlobUrl ? (
            <img
              src={cachedBlobUrl}
              alt={item.filename}
              decoding="async"
              onError={() => {
                sharedSmallThumbCache.invalidateMedia(item.id);
              }}
              className="w-full h-full object-cover group-hover:brightness-95"
            />
          ) : shouldUseDirectImg ? (
            <img
              ref={handleDirectImgRef}
              src={directUrl}
              alt={item.filename}
              decoding="async"
              onLoad={() => {
                sharedSmallThumbCache.markDirectUrlLoaded(directUrl);
                setDirectLoaded(true);
              }}
              onError={() => {
                setDirectLoaded(true);
              }}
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

        {hoverPreview && item.mediaType === 'video' && !shareToken && (
          <video
            src={mediaVideoPreviewUrl(item.id, item.mtimeMs)}
            autoPlay
            muted
            loop
            playsInline
            preload="auto"
            className="absolute inset-0 w-full h-full object-cover pointer-events-none"
          />
        )}

        {!shareToken && (
          <button
            type="button"
            aria-label={`选择 ${item.filename}`}
            aria-pressed={isSelected}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(item.id, e.shiftKey);
            }}
            className={`absolute top-2 left-2 w-6 h-6 rounded-full flex items-center justify-center border transition-all ${
              isSelected
                ? 'bg-blue-600 border-blue-600 text-white opacity-100 shadow-sm'
                : selectionMode
                  ? 'bg-black/35 border-white/85 text-transparent opacity-100 hover:bg-black/55'
                  : 'bg-black/35 border-white/80 text-transparent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-black/55'
            }`}
          >
            <Check className="w-3.5 h-3.5 stroke-[3]" />
          </button>
        )}

        <div className="absolute top-2 right-2 flex items-center gap-1 pointer-events-none">
          {item.isMissing && (
            <span className="px-1.5 rounded bg-black/70 text-white text-[10px]">
              原片离线
            </span>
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

interface ActiveMetaFlight {
  controller: AbortController;
  ids: number[];
  minIndex: number;
  maxIndex: number;
}

export const VirtualTimeline: React.FC<VirtualTimelineProps> = ({
  filter,
  density,
  reloadToken,
  inlineMutation,
  selectedIds,
  keyboardSelectionEnabled = false,
  onToggleSelect,
  onSelectMultiple,
  onReplaceSelection,
  onClearSelection,
  onOpenLightbox,
  onContextMenuTile,
  onBucketsLoaded,
  onLoadedItemsChange,
  onTotalCountChange,
  initialAnchor,
  onAnchorChange,
  revealMedia,
  granularity: granularityProp,
  onGranularityChange,
  emptyTitle = '暂无照片或视频',
  emptySubtitle = '请添加本地照片目录，或尝试更换筛选条件',
  headerSlot,
  shareToken,
  staticItems,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const mobileRailRef = useRef<HTMLDivElement>(null);

  const [internalGranularity, setInternalGranularity] =
    useState<TimelineGranularity>('month');
  const activeGranularity: TimelineGranularity =
    granularityProp ?? internalGranularity;
  const setActiveGranularity = useCallback(
    (next: TimelineGranularity) => {
      if (onGranularityChange) onGranularityChange(next);
      else setInternalGranularity(next);
    },
    [onGranularityChange],
  );
  const isYearView = activeGranularity === 'year';
  const apiGroupBy: 'month' | 'day' =
    activeGranularity === 'day' ? 'day' : 'month';

  const [containerWidth, setContainerWidth] = useState(900);
  const [viewportHeight, setViewportHeight] = useState(700);
  const [headerOffset, setHeaderOffset] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);

  const [skeleton, setSkeleton] = useState<TimelineSkeletonData | null>(null);
  const [loadingIndex, setLoadingIndex] = useState(true);
  const [indexError, setIndexError] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [retryIndex, setRetryIndex] = useState(0);
  const [retryPage, setRetryPage] = useState(0);
  const [selectionError, setSelectionError] = useState('');

  // Skeleton mode: loaded MediaItem cache keyed by id (bounded by adaptive budget)
  const [itemsById, setItemsById] = useState<Map<number, MediaItem>>(new Map());
  const itemsByIdRef = useRef(itemsById);
  itemsByIdRef.current = itemsById;

  // Fallback mode (>300k items): bucket-page items + per-page layout cache
  const [fallbackPagesMap, setFallbackPagesMap] = useState<
    Map<string, MediaItem[]>
  >(new Map());
  const fallbackPagesMapRef = useRef(fallbackPagesMap);
  fallbackPagesMapRef.current = fallbackPagesMap;
  const fallbackMeasuredHeightsRef = useRef<Map<string, number>>(new Map());
  const fallbackLayoutCacheRef = useRef<
    WeakMap<MediaItem[], { key: string; layout: ReturnType<typeof computeJustifiedLayout> }>
  >(new WeakMap());
  const fallbackInFlightRef = useRef<Map<string, AbortController>>(new Map());
  const staleFallbackKeysRef = useRef<Set<string>>(new Set());
  const prevFallbackHeightsRef = useRef<Array<{ key: string; top: number; height: number }>>([]);
  const fallbackMonthSelectionsRef = useRef(new Map<string, number[]>());
  const selectionRequestRef = useRef<AbortController | null>(null);
  const lastAnchorMonthRef = useRef<string | null>(null);

  // Skeleton metadata fetch coordination & SWR refresh tracking
  const inFlightMetaIdsRef = useRef<Set<number>>(new Set());
  const activeMetaFlightsRef = useRef<Set<ActiveMetaFlight>>(new Set());
  const staleMetaIdsRef = useRef<Set<number>>(new Set());
  const missingMetaIdsRef = useRef<Set<number>>(new Set());
  const marqueeCleanupRef = useRef<(() => void) | null>(null);
  const fetchGenRef = useRef(0);
  const filterAbortRef = useRef<AbortController | null>(null);
  const prevFilterKeyRef = useRef<string | null>(null);
  const prevApiGroupByRef = useRef<'month' | 'day'>(apiGroupBy);
  const filterRef = useRef(filter);
  filterRef.current = filter;

  // rAF scroll loop + velocity tracker + settle timer
  const scrollRafRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const mobileThumbTimerRef = useRef<number | null>(null);
  const velocityRef = useRef(createScrollVelocityTracker());
  const [isFastScrolling, setIsFastScrolling] = useState(false);
  const scrollDirectionRef = useRef<-1 | 0 | 1>(0);
  const [scrubberActive, setScrubberActive] = useState(false);
  const scrubberActiveRef = useRef(false);
  const [mobileThumbVisible, setMobileThumbVisible] = useState(false);
  const [scrubberLabel, setScrubberLabel] = useState<{
    bucket: string;
    count: number;
    y: number;
  } | null>(null);
  const [railHoverLabel, setRailHoverLabel] = useState<{
    bucket: string;
    count: number;
    y: number;
  } | null>(null);

  // Anchoring across resize, density change, reloadToken SWR, back-nav restore & lightbox reveal
  const pendingAnchorRef = useRef<ViewportAnchor | null>(null);
  const pendingBucketJumpRef = useRef<string | null>(null);
  const initialAnchorAppliedForFilterRef = useRef<string | null>(null);
  const initialAnchorRef = useRef(initialAnchor);
  initialAnchorRef.current = initialAnchor;
  const onAnchorChangeRef = useRef(onAnchorChange);
  onAnchorChangeRef.current = onAnchorChange;
  const onLoadedItemsChangeRef = useRef(onLoadedItemsChange);
  onLoadedItemsChangeRef.current = onLoadedItemsChange;
  const lastReportedAnchorIdRef = useRef<number | null>(null);
  const lastAnchorReportTsRef = useRef(0);

  // Highlight pulse after Lightbox close reveal
  const [highlightedId, setHighlightedId] = useState<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const lastHandledRevealSeqRef = useRef<number>(0);

  const filterKey = useMemo(() => buildFilterQuery(filter), [filter]);
  const useBatchThumbCache = !shareToken && !filter.trashedOnly;
  const isFullSkeletonMode = Boolean(
    skeleton && skeleton.header.mode === 'full' && !skeleton.header.locked,
  );
  const buckets = skeleton?.header.buckets ?? [];

  const abortAllMetaFlights = useCallback(() => {
    for (const flight of Array.from(activeMetaFlightsRef.current)) {
      flight.controller.abort();
      for (const id of flight.ids) inFlightMetaIdsRef.current.delete(id);
    }
    activeMetaFlightsRef.current.clear();
    for (const ctrl of fallbackInFlightRef.current.values()) {
      ctrl.abort();
    }
    fallbackInFlightRef.current.clear();
  }, []);

  // Measure scroller dimensions with rAF coalescing & adaptive LRU refresh
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const apply = () => {
      const w = Math.max(280, el.clientWidth - 40);
      setContainerWidth((prev) => (prev === w ? prev : w));
      setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      sharedSmallThumbCache.refreshAdaptiveBudget();
    };
    apply();
    const ro = new ResizeObserver(() => {
      if (resizeRafRef.current !== null) return;
      resizeRafRef.current = window.requestAnimationFrame(() => {
        resizeRafRef.current = null;
        apply();
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
    };
  }, []);

  // Measure headerSlot offset accurately so canvas coordinates match scrollTop (observe once on mount)
  useEffect(() => {
    const el = headerWrapRef.current;
    if (!el) {
      setHeaderOffset(0);
      return;
    }
    const update = () => {
      const h = el.offsetHeight;
      setHeaderOffset((prev) => (prev === h ? prev : h));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { rowHeight, gap } = useMemo(
    () => getDensityConfig(density, containerWidth),
    [density, containerWidth],
  );
  const gridWidth = Math.max(240, containerWidth - 20);

  // Full numeric geometry layout (runs in ~2-4ms for 100k items, zero tile object allocations)
  const fullLayout = useMemo(() => {
    if (!skeleton || skeleton.header.mode !== 'full') return null;
    return buildTimelineGeometryLayout(
      skeleton.header.buckets,
      skeleton.ratios,
      gridWidth,
      rowHeight,
      gap,
      HEADER_HEIGHT,
      BUCKET_GAP,
    );
  }, [skeleton, gridWidth, rowHeight, gap]);

  const skeletonIds = skeleton?.header.mode === 'full' ? skeleton.ids : null;
  const idToIndex = useMemo(() => {
    if (!skeletonIds) {
      return new Map<number, number>();
    }
    return buildIdIndexMap(skeletonIds);
  }, [skeletonIds]);

  // Capture anchor BEFORE layout geometry changes (resize or density toggle)
  const prevLayoutRef = useRef<{
    layout: typeof fullLayout;
    ids: Uint32Array | null;
    gridWidth: number;
    rowHeight: number;
    gap: number;
  }>({
    layout: null,
    ids: null,
    gridWidth,
    rowHeight,
    gap,
  });

  if (
    fullLayout &&
    prevLayoutRef.current.layout &&
    prevLayoutRef.current.ids &&
    (prevLayoutRef.current.gridWidth !== gridWidth ||
      prevLayoutRef.current.rowHeight !== rowHeight ||
      prevLayoutRef.current.gap !== gap)
  ) {
    if (!pendingAnchorRef.current && scrollRef.current) {
      const prevCanvasY = Math.max(0, scrollRef.current.scrollTop - headerOffset);
      pendingAnchorRef.current = captureViewportAnchor(
        prevLayoutRef.current.layout,
        prevLayoutRef.current.ids,
        prevCanvasY,
      );
    }
  }

  // Apply pending anchor synchronously before browser paint (zero visual jump!)
  useLayoutEffect(() => {
    prevLayoutRef.current = {
      layout: fullLayout,
      ids: skeleton?.ids ?? null,
      gridWidth,
      rowHeight,
      gap,
    };

    if (!fullLayout || !skeleton || !scrollRef.current || isYearView) return;

    // 0. Pending jump to a specific month/day bucket (e.g. drill-down from Year Overview)
    const targetBucket = pendingBucketJumpRef.current;
    if (targetBucket) {
      const span = fullLayout.buckets.find(
        (b) => b.bucket.bucket === targetBucket || b.bucket.bucket.startsWith(targetBucket),
      );
      if (span) {
        pendingBucketJumpRef.current = null;
        pendingAnchorRef.current = null;
        const nextTop = headerOffset + span.top;
        scrollRef.current.scrollTop = nextTop;
        setScrollTop(nextTop);
        return;
      }
    }

    // 1. Restore saved history anchor once when a filter/view first loads its skeleton
    if (
      initialAnchorRef.current &&
      initialAnchorAppliedForFilterRef.current !== filterKey
    ) {
      initialAnchorAppliedForFilterRef.current = filterKey;
      const targetCanvasY = resolveAnchorCanvasY(
        fullLayout,
        idToIndex,
        initialAnchorRef.current,
      );
      if (targetCanvasY !== null) {
        const nextTop = headerOffset + targetCanvasY;
        scrollRef.current.scrollTop = nextTop;
        setScrollTop(nextTop);
        pendingAnchorRef.current = null;
        return;
      }
    }

    // 2. Restore anchor after resize, density change, granularity switch, inline mutation, or SWR reload
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    const targetCanvasY = resolveAnchorCanvasY(fullLayout, idToIndex, anchor);
    if (targetCanvasY !== null) {
      const nextTop = headerOffset + targetCanvasY;
      if (Math.abs(scrollRef.current.scrollTop - nextTop) > 1) {
        scrollRef.current.scrollTop = nextTop;
        setScrollTop(nextTop);
      }
    }
  }, [
    fullLayout,
    skeleton,
    idToIndex,
    gridWidth,
    rowHeight,
    gap,
    headerOffset,
    filterKey,
    isYearView,
  ]);

  // Lightbox close -> scroll to & highlight last viewed photo if off-screen
  useEffect(() => {
    if (!revealMedia || revealMedia.seq === lastHandledRevealSeqRef.current) return;
    if (!fullLayout || !scrollRef.current) return;
    const idx = idToIndex.get(revealMedia.id);
    if (idx === undefined) return;
    lastHandledRevealSeqRef.current = revealMedia.seq;

    const rowIdx = findRowIndexForItem(fullLayout, idx);
    if (rowIdx !== -1) {
      const rowTopAbs = headerOffset + fullLayout.rowTop[rowIdx];
      const rowBottomAbs = rowTopAbs + fullLayout.rowHeight[rowIdx];
      const curTop = scrollRef.current.scrollTop;
      const curBottom = curTop + viewportHeight;
      const alreadyVisible = rowTopAbs >= curTop + 16 && rowBottomAbs <= curBottom - 16;

      if (!alreadyVisible) {
        const centerCanvasY = resolveMediaCenterCanvasY(
          fullLayout,
          idToIndex,
          revealMedia.id,
          viewportHeight,
        );
        if (centerCanvasY !== null) {
          const nextTop = headerOffset + centerCanvasY;
          scrollRef.current.scrollTop = nextTop;
          setScrollTop(nextTop);
        }
      }
    }

    setHighlightedId(revealMedia.id);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId(null);
      highlightTimerRef.current = null;
    }, 1400);
  }, [revealMedia, fullLayout, idToIndex, headerOffset, viewportHeight]);

  // Clear fallback measured heights on layout parameter change
  useEffect(() => {
    fallbackMeasuredHeightsRef.current.clear();
  }, [gridWidth, rowHeight, gap, filterKey]);

  // Apply lightweight inline mutations (star, favorite, notes, rotate/crop dimensions, single trash)
  useEffect(() => {
    if (!inlineMutation) return;

    if (inlineMutation.type === 'patch' && inlineMutation.patch) {
      const patch = inlineMutation.patch;
      setItemsById((prev) => {
        const cur = prev.get(inlineMutation.id);
        if (!cur) return prev;
        const next = new Map(prev);
        next.set(inlineMutation.id, { ...cur, ...patch });
        return next;
      });

      if (patch.mtimeMs !== undefined) {
        sharedSmallThumbCache.invalidateMedia(inlineMutation.id);
      }

      if (patch.width !== undefined && patch.height !== undefined) {
        setSkeleton((prev) => {
          if (!prev || prev.header.mode !== 'full') return prev;
          if (fullLayout && scrollRef.current) {
            pendingAnchorRef.current = captureViewportAnchor(
              fullLayout,
              prev.ids,
              Math.max(0, scrollRef.current.scrollTop - headerOffset),
            );
          }
          const idx = prev.ids.indexOf(inlineMutation.id);
          if (idx === -1) return prev;
          const updated = mutateSkeletonInline(prev, new Map([[inlineMutation.id, idx]]), {
            type: 'patch',
            id: inlineMutation.id,
            width: patch.width,
            height: patch.height,
          });
          return updated ?? prev;
        });
      }

      // Also update fallback map if active
      setFallbackPagesMap((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Map<string, MediaItem[]>();
        for (const [k, list] of prev.entries()) {
          let hit = false;
          const mapped = list.map((it) => {
            if (it.id === inlineMutation.id) {
              hit = true;
              return { ...it, ...patch };
            }
            return it;
          });
          if (hit) changed = true;
          next.set(k, hit ? mapped : list);
        }
        return changed ? next : prev;
      });
      return;
    }

    if (inlineMutation.type === 'remove') {
      sharedSmallThumbCache.invalidateMedia(inlineMutation.id);
      setItemsById((prev) => {
        if (!prev.has(inlineMutation.id)) return prev;
        const next = new Map(prev);
        next.delete(inlineMutation.id);
        return next;
      });

      setSkeleton((prev) => {
        if (!prev) return prev;
        if (prev.header.mode === 'full') {
          if (fullLayout && scrollRef.current) {
            pendingAnchorRef.current = captureViewportAnchor(
              fullLayout,
              prev.ids,
              Math.max(0, scrollRef.current.scrollTop - headerOffset),
            );
          }
          const idx = prev.ids.indexOf(inlineMutation.id);
          if (idx === -1) return prev;
          const updated = mutateSkeletonInline(prev, new Map([[inlineMutation.id, idx]]), {
            type: 'remove',
            id: inlineMutation.id,
          });
          return updated ?? prev;
        }
        const resolvedMonth =
          inlineMutation.monthBucket ??
          [...fallbackPagesMapRef.current.values()]
            .find((rows) => rows.some((row) => row.id === inlineMutation.id))
            ?.find((row) => row.id === inlineMutation.id)?.monthBucket;
        if (!resolvedMonth) return prev;
        return {
          ...prev,
          header: {
            ...prev.header,
            totalCount: Math.max(0, prev.header.totalCount - 1),
            buckets: prev.header.buckets
              .map((b) =>
                b.bucket === resolvedMonth
                  ? { ...b, count: Math.max(0, b.count - 1) }
                  : b,
              )
              .filter((b) => b.count > 0),
          },
        };
      });

      setFallbackPagesMap((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Map<string, MediaItem[]>();
        for (const [k, list] of prev.entries()) {
          const filtered = list.filter((it) => it.id !== inlineMutation.id);
          if (filtered.length !== list.length) {
            changed = true;
            fallbackMeasuredHeightsRef.current.delete(k);
            next.set(k, filtered);
          } else {
            next.set(k, list);
          }
        }
        return changed ? next : prev;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlineMutation?.seq]);

  // Load skeleton (or staticItems) with Stale-While-Revalidate on reloadToken
  useEffect(() => {
    fallbackMonthSelectionsRef.current.clear();
    selectionRequestRef.current?.abort();
    fetchGenRef.current += 1;
    lastAnchorMonthRef.current = null;
    filterAbortRef.current?.abort();
    filterAbortRef.current = new AbortController();
    abortAllMetaFlights();
    setSelectionError('');

    if (staticItems) {
      const built = buildStaticSkeleton(staticItems, apiGroupBy);
      setSkeleton(built.skeleton);
      setItemsById(built.itemsById);
      setLoadingIndex(false);
      setIndexError(false);
      onTotalCountChange?.(built.skeleton.header.totalCount);
      onBucketsLoaded?.(built.skeleton.header.buckets, filterRef.current);
      return;
    }

    setIndexError(false);
    setPageError(false);
    const isFilterChanged = prevFilterKeyRef.current !== filterKey;
    const isGroupByChanged = prevApiGroupByRef.current !== apiGroupBy;
    prevFilterKeyRef.current = filterKey;
    prevApiGroupByRef.current = apiGroupBy;

    if (isFilterChanged) {
      initialAnchorAppliedForFilterRef.current = null;
      pendingAnchorRef.current = null;
      pendingBucketJumpRef.current = null;
      staleMetaIdsRef.current.clear();
      missingMetaIdsRef.current.clear();
      setLoadingIndex(true);
      setItemsById(new Map());
      setFallbackPagesMap(new Map());
      fallbackMeasuredHeightsRef.current.clear();
    } else if (!isYearView && fullLayout && skeleton && scrollRef.current) {
      missingMetaIdsRef.current.clear();
      // SWR reloadToken or month<->day switch: keep exact anchor photo pinned in place
      if (!pendingAnchorRef.current && !pendingBucketJumpRef.current) {
        pendingAnchorRef.current = captureViewportAnchor(
          fullLayout,
          skeleton.ids,
          Math.max(0, scrollRef.current.scrollTop - headerOffset),
        );
      }
    }

    const signal = filterAbortRef.current.signal;
    const activeFilter = filterRef.current;

    api
      .getTimelineSkeleton(activeFilter, signal, apiGroupBy)
      .then((res) => {
        if (signal.aborted) return;
        setSkeleton(res);
        onTotalCountChange?.(res.header.totalCount);
        onBucketsLoaded?.(res.header.buckets, activeFilter);
        setLoadingIndex(false);

        if (isFilterChanged) {
          if (!initialAnchorRef.current && scrollRef.current) {
            scrollRef.current.scrollTop = 0;
            setScrollTop(0);
          }
        } else if (!isGroupByChanged) {
          // SWR reloadToken: keep existing loaded items rendered, mark stale for silent refresh
          if (res.header.mode === 'full') {
            const nextStale = new Set<number>();
            for (const id of itemsByIdRef.current.keys()) {
              nextStale.add(id);
            }
            staleMetaIdsRef.current = nextStale;
            setRetryPage((n) => n + 1);
          } else {
            const nextStalePages = new Set<string>();
            for (const k of fallbackPagesMapRef.current.keys()) {
              nextStalePages.add(k);
            }
            staleFallbackKeysRef.current = nextStalePages;
            fallbackMeasuredHeightsRef.current.clear();
            setRetryPage((n) => n + 1);
          }
        }
      })
      .catch((err) => {
        if ((err as Error).name === 'AbortError' || signal.aborted) return;
        setIndexError(true);
        console.error('Failed loading timeline skeleton:', err);
        setLoadingIndex(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, reloadToken, staticItems, retryIndex, apiGroupBy]);

  useEffect(() => {
    return () => {
      filterAbortRef.current?.abort();
      selectionRequestRef.current?.abort();
      abortAllMetaFlights();
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
      if (mobileThumbTimerRef.current !== null) window.clearTimeout(mobileThumbTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      onLoadedItemsChangeRef.current?.([]);
    };
  }, [abortAllMetaFlights]);

  const canvasScrollTop = Math.max(0, scrollTop - headerOffset);
  const minVisibleY = Math.max(0, canvasScrollTop - OVERSCAN_PX);
  const maxVisibleY = canvasScrollTop + viewportHeight + OVERSCAN_PX;

  // Compute visible rows & buckets in Full Skeleton Mode
  const skeletonViewport = useMemo(() => {
    if (!fullLayout || !skeleton || skeleton.header.mode !== 'full') return null;
    const strictRows = findVisibleRowRange(
      fullLayout,
      canvasScrollTop,
      canvasScrollTop + viewportHeight,
    );
    const overscanRows = findVisibleRowRange(fullLayout, minVisibleY, maxVisibleY);
    const visibleBuckets = findVisibleBucketRange(fullLayout, minVisibleY, maxVisibleY);

    const visibleStartIdx =
      strictRows.startRow < fullLayout.rowCount
        ? fullLayout.rowItemStart[strictRows.startRow]
        : 0;
    const visibleEndIdx =
      strictRows.endRow > strictRows.startRow
        ? fullLayout.rowItemStart[strictRows.endRow]
        : visibleStartIdx;
    const overscanStartIdx =
      overscanRows.startRow < fullLayout.rowCount
        ? fullLayout.rowItemStart[overscanRows.startRow]
        : 0;
    const overscanEndIdx =
      overscanRows.endRow > overscanRows.startRow
        ? fullLayout.rowItemStart[overscanRows.endRow]
        : overscanStartIdx;

    return {
      strictRows,
      overscanRows,
      visibleBuckets,
      visibleStartIdx,
      visibleEndIdx,
      overscanStartIdx,
      overscanEndIdx,
    };
  }, [fullLayout, skeleton, canvasScrollTop, viewportHeight, minVisibleY, maxVisibleY]);

  // Report viewport anchor to parent for Back-navigation history restoration (throttled)
  useEffect(() => {
    if (!onAnchorChangeRef.current || !fullLayout || !skeleton || !isFullSkeletonMode) {
      return;
    }
    const now = performance.now();
    if (now - lastAnchorReportTsRef.current < 160 && !scrubberActive) return;
    const anchor = captureViewportAnchor(fullLayout, skeleton.ids, canvasScrollTop);
    if (!anchor || anchor.mediaId === lastReportedAnchorIdRef.current) return;
    lastReportedAnchorIdRef.current = anchor.mediaId;
    lastAnchorReportTsRef.current = now;
    onAnchorChangeRef.current(anchor);
  }, [fullLayout, skeleton, isFullSkeletonMode, canvasScrollTop, scrubberActive]);

  // Skeleton Mode: velocity-aware metadata + batch thumbnail orchestration
  useEffect(() => {
    if (
      staticItems ||
      isYearView ||
      !isFullSkeletonMode ||
      !skeleton ||
      !skeletonViewport
    ) {
      return;
    }

    const totalCount = skeleton.ids.length;
    if (totalCount === 0) return;

    const centerIndex = Math.floor(
      (skeletonViewport.visibleStartIdx + skeletonViewport.visibleEndIdx) / 2,
    );
    sharedSmallThumbCache.setViewportCenter(centerIndex);

    const plan = computeTimelineFetchPlan({
      visibleStartIdx: skeletonViewport.visibleStartIdx,
      visibleEndIdx: skeletonViewport.visibleEndIdx,
      totalCount,
      direction: scrollDirectionRef.current,
      isScrubbing: scrubberActive,
      isFastScrolling,
    });

    // Cancel off-screen in-flight requests whenever scrubbing, fast-scrolling, or moving far away
    if (!plan.shouldFetch) {
      for (const flight of Array.from(activeMetaFlightsRef.current)) {
        if (
          flight.maxIndex < skeletonViewport.overscanStartIdx ||
          flight.minIndex > skeletonViewport.overscanEndIdx
        ) {
          flight.controller.abort();
          activeMetaFlightsRef.current.delete(flight);
          for (const id of flight.ids) inFlightMetaIdsRef.current.delete(id);
        }
      }
      sharedSmallThumbCache.abortOutsideRange(
        skeletonViewport.overscanStartIdx,
        skeletonViewport.overscanEndIdx,
      );
      return;
    }

    const [visStart, visEnd] = plan.visibleRange;
    const [preStart, preEnd] = plan.prefetchRange;

    // Abort requests strictly outside the extended prefetch window
    for (const flight of Array.from(activeMetaFlightsRef.current)) {
      if (flight.maxIndex < preStart || flight.minIndex > preEnd) {
        flight.controller.abort();
        activeMetaFlightsRef.current.delete(flight);
        for (const id of flight.ids) inFlightMetaIdsRef.current.delete(id);
      }
    }
    sharedSmallThumbCache.abortOutsideRange(preStart, preEnd);

    const gen = fetchGenRef.current;
    const activeFilter = filterRef.current;
    const currentItems = itemsByIdRef.current;
    const staleSet = staleMetaIdsRef.current;
    const missingSet = missingMetaIdsRef.current;

    // Build effective loaded map excluding stale SWR entries, while skipping known-missing IDs to prevent infinite refetch loops
    const freshLoaded =
      staleSet.size === 0 && missingSet.size === 0
        ? currentItems
        : {
            has: (id: number) =>
              missingSet.has(id) || (currentItems.has(id) && !staleSet.has(id)),
          };

    const visibleChunks = collectMissingIdChunks(
      skeleton.ids,
      visStart,
      visEnd,
      freshLoaded as ReadonlyMap<number, MediaItem>,
      inFlightMetaIdsRef.current,
    );
    const prefetchChunks = collectMissingIdChunks(
      skeleton.ids,
      preStart,
      preEnd,
      freshLoaded as ReadonlyMap<number, MediaItem>,
      inFlightMetaIdsRef.current,
    );

    const orderedChunks = [...visibleChunks, ...prefetchChunks];
    const budgets = getAdaptiveClientBudgets();

    for (const chunkIds of orderedChunks) {
      if (chunkIds.length === 0) continue;
      // Deduplicate against already queued chunks in this same effect pass
      const uniqueChunk = chunkIds.filter((id) => !inFlightMetaIdsRef.current.has(id));
      if (uniqueChunk.length === 0) continue;

      let minIdx = Number.MAX_SAFE_INTEGER;
      let maxIdx = 0;
      for (const id of uniqueChunk) {
        inFlightMetaIdsRef.current.add(id);
        const idx = idToIndex.get(id) ?? centerIndex;
        if (idx < minIdx) minIdx = idx;
        if (idx > maxIdx) maxIdx = idx;
      }

      const controller = new AbortController();
      const flight: ActiveMetaFlight = {
        controller,
        ids: uniqueChunk,
        minIndex: minIdx,
        maxIndex: maxIdx,
      };
      activeMetaFlightsRef.current.add(flight);

      api
        .getTimelineItemsByIds(uniqueChunk, activeFilter, controller.signal)
        .then((res) => {
          if (controller.signal.aborted || gen !== fetchGenRef.current) return;
          for (const id of uniqueChunk) staleMetaIdsRef.current.delete(id);

          const returnedById = new Map<number, MediaItem>();
          for (const it of res.items) returnedById.set(it.id, it);

          setItemsById((prev) => {
            const next = new Map(prev);
            for (const id of uniqueChunk) {
              const fresh = returnedById.get(id);
              if (fresh) {
                missingMetaIdsRef.current.delete(id);
                const old = next.get(id);
                if (old && old.mtimeMs !== fresh.mtimeMs) {
                  sharedSmallThumbCache.invalidateMedia(id);
                }
                next.set(id, fresh);
              } else {
                next.delete(id);
                if (missingMetaIdsRef.current.size < 2000) {
                  missingMetaIdsRef.current.add(id);
                }
              }
            }
            const protectedIds = new Set<number>();
            for (let i = preStart; i < preEnd; i++) {
              protectedIds.add(skeleton.ids[i]);
            }
            evictFurthestMetadata(
              next,
              idToIndex,
              centerIndex,
              budgets.metadataMaxEntries,
              protectedIds,
            );
            return next;
          });

          if (useBatchThumbCache && res.items.length > 0) {
            sharedSmallThumbCache.requestBatch(
              res.items.map((it) => ({
                id: it.id,
                mtimeMs: it.mtimeMs,
                timelineIndex: idToIndex.get(it.id) ?? centerIndex,
              })),
            );
          }
        })
        .catch((err) => {
          if (controller.signal.aborted || gen !== fetchGenRef.current) return;
          if ((err as Error).name !== 'AbortError') {
            setPageError(true);
            console.warn('Failed fetching timeline items batch:', err);
          }
        })
        .finally(() => {
          if (activeMetaFlightsRef.current.delete(flight)) {
            for (const id of uniqueChunk) inFlightMetaIdsRef.current.delete(id);
          }
        });
    }

    // Request batch thumbnails for items whose metadata is already loaded in visible + prefetch range
    if (useBatchThumbCache) {
      const thumbBatch: Array<{
        id: number;
        mtimeMs?: number;
        timelineIndex: number;
      }> = [];
      for (let i = visStart; i < visEnd; i++) {
        const id = skeleton.ids[i];
        const it = currentItems.get(id);
        if (it) thumbBatch.push({ id, mtimeMs: it.mtimeMs, timelineIndex: i });
      }
      for (let i = preStart; i < preEnd; i++) {
        if (i >= visStart && i < visEnd) continue;
        const id = skeleton.ids[i];
        const it = currentItems.get(id);
        if (it) thumbBatch.push({ id, mtimeMs: it.mtimeMs, timelineIndex: i });
      }
      if (thumbBatch.length > 0) {
        sharedSmallThumbCache.requestBatch(thumbBatch);
      }
    }
  }, [
    staticItems,
    isYearView,
    isFullSkeletonMode,
    skeleton,
    skeletonViewport,
    idToIndex,
    scrubberActive,
    isFastScrolling,
    useBatchThumbCache,
    retryPage,
  ]);

  // Fallback Mode (>300k items): bucket-page layout with sumAspectRatio estimation & scroll anchoring
  const fallbackBucketPositions = useMemo(() => {
    if (isFullSkeletonMode || !skeleton || skeleton.header.locked) return [];
    const layoutGeomKey = `${gridWidth}:${rowHeight}:${gap}`;
    let currentTop = 0;

    return skeleton.header.buckets.flatMap((bucket) => {
      const pageCount = Math.ceil(bucket.count / FALLBACK_PAGE_SIZE);
      return Array.from({ length: pageCount }, (_, page) => {
        const offset = page * FALLBACK_PAGE_SIZE;
        const key = `${bucket.bucket}/${offset}`;
        const items = fallbackPagesMap.get(key);
        const count = Math.min(FALLBACK_PAGE_SIZE, bucket.count - offset);
        const justifyLast = page < pageCount - 1;

        let layout: ReturnType<typeof computeJustifiedLayout> | null = null;
        if (items) {
          const cached = fallbackLayoutCacheRef.current.get(items);
          const cacheKey = `${layoutGeomKey}:${justifyLast ? 1 : 0}`;
          if (cached && cached.key === cacheKey) {
            layout = cached.layout;
          } else {
            layout = computeJustifiedLayout(
              items,
              gridWidth,
              rowHeight,
              gap,
              justifyLast,
            );
            fallbackLayoutCacheRef.current.set(items, { key: cacheKey, layout });
          }
          fallbackMeasuredHeightsRef.current.set(key, layout.totalHeight);
        }

        const bodyHeight =
          layout?.totalHeight ??
          fallbackMeasuredHeightsRef.current.get(key) ??
          estimateFallbackPageBodyHeight(bucket, count, gridWidth, rowHeight, gap);
        const headerHeight = page === 0 ? HEADER_HEIGHT : 0;
        const height =
          headerHeight + bodyHeight + (page === pageCount - 1 ? BUCKET_GAP : gap);
        const entry = {
          key,
          bucket,
          offset,
          headerHeight,
          top: currentTop,
          height,
          layout,
          items: items ?? null,
        };
        currentTop += height;
        return entry;
      });
    });
  }, [isFullSkeletonMode, skeleton, fallbackPagesMap, gridWidth, rowHeight, gap]);

  // Scroll anchoring in Fallback Mode whenever pages strictly above the viewport change height
  useLayoutEffect(() => {
    if (isFullSkeletonMode || !scrollRef.current) {
      prevFallbackHeightsRef.current = [];
      return;
    }
    const prev = prevFallbackHeightsRef.current;
    const nextSnapshot = fallbackBucketPositions.map((bp) => ({
      key: bp.key,
      top: bp.top,
      height: bp.height,
    }));
    prevFallbackHeightsRef.current = nextSnapshot;

    if (prev.length === 0 || prev.length !== nextSnapshot.length) return;
    const curCanvasTop = Math.max(0, scrollRef.current.scrollTop - headerOffset);
    if (curCanvasTop <= 0) return;

    let deltaAbove = 0;
    for (let i = 0; i < prev.length; i++) {
      if (prev[i].key !== nextSnapshot[i].key) return;
      if (prev[i].top + prev[i].height <= curCanvasTop) {
        deltaAbove += nextSnapshot[i].height - prev[i].height;
      } else {
        break;
      }
    }
    if (Math.abs(deltaAbove) >= 1) {
      const nextTop = Math.max(0, scrollRef.current.scrollTop + deltaAbove);
      scrollRef.current.scrollTop = nextTop;
      setScrollTop(nextTop);
    }
  }, [isFullSkeletonMode, fallbackBucketPositions, headerOffset]);

  const visibleFallbackEntries = useMemo(() => {
    if (isFullSkeletonMode) return [];
    return fallbackBucketPositions.filter(
      (bp) => bp.top + bp.height >= minVisibleY && bp.top <= maxVisibleY,
    );
  }, [isFullSkeletonMode, fallbackBucketPositions, minVisibleY, maxVisibleY]);

  const visibleFallbackKeys = useMemo(
    () => visibleFallbackEntries.map((v) => v.key).join(','),
    [visibleFallbackEntries],
  );

  // Fallback Mode page fetcher with velocity gating & furthest-page eviction
  useEffect(() => {
    if (
      staticItems ||
      isFullSkeletonMode ||
      !visibleFallbackKeys ||
      scrubberActive ||
      isFastScrolling
    ) {
      return;
    }
    const keys = visibleFallbackKeys.split(',').filter(Boolean);
    const keepSet = new Set(keys);
    const activeFilter = filterRef.current;
    const gen = fetchGenRef.current;

    for (const [key, ctrl] of Array.from(fallbackInFlightRef.current.entries())) {
      if (!keepSet.has(key)) {
        ctrl.abort();
        fallbackInFlightRef.current.delete(key);
      }
    }

    for (const bKey of keys) {
      if (
        (fallbackPagesMapRef.current.has(bKey) &&
          !staleFallbackKeysRef.current.has(bKey)) ||
        fallbackInFlightRef.current.has(bKey)
      ) {
        continue;
      }
      const ctrl = new AbortController();
      fallbackInFlightRef.current.set(bKey, ctrl);
      const [month, offset] = bKey.split('/');
      api
        .getBucketMedia(month, activeFilter, ctrl.signal, {
          offset: Number(offset),
        })
        .then((res) => {
          if (ctrl.signal.aborted || gen !== fetchGenRef.current) return;
          fallbackInFlightRef.current.delete(bKey);
          staleFallbackKeysRef.current.delete(bKey);
          setFallbackPagesMap((prev) => {
            const next = new Map(prev);
            next.set(bKey, res.items);
            if (next.size > FALLBACK_MAX_CACHED_PAGES) {
              const centerY = canvasScrollTop + viewportHeight / 2;
              const posByKey = new Map<string, number>();
              for (const bp of fallbackBucketPositions) {
                posByKey.set(bp.key, bp.top + bp.height / 2);
              }
              const evictable = Array.from(next.keys())
                .filter((k) => !keepSet.has(k))
                .sort(
                  (a, b) =>
                    Math.abs((posByKey.get(b) ?? 0) - centerY) -
                    Math.abs((posByKey.get(a) ?? 0) - centerY),
                );
              for (const key of evictable) {
                if (next.size <= FALLBACK_MAX_CACHED_PAGES) break;
                next.delete(key);
              }
            }
            return next;
          });
        })
        .catch((err) => {
          if (ctrl.signal.aborted || gen !== fetchGenRef.current) return;
          fallbackInFlightRef.current.delete(bKey);
          if ((err as Error).name !== 'AbortError') {
            setPageError(true);
            console.warn(`Failed fetching fallback bucket ${bKey}:`, err);
          }
        });
    }
  }, [
    staticItems,
    isFullSkeletonMode,
    visibleFallbackKeys,
    scrubberActive,
    isFastScrolling,
    retryPage,
    canvasScrollTop,
    viewportHeight,
    fallbackBucketPositions,
  ]);

  const totalCanvasHeight = useMemo(() => {
    if (isFullSkeletonMode && fullLayout) return fullLayout.totalHeight;
    if (fallbackBucketPositions.length === 0) return 0;
    const last = fallbackBucketPositions[fallbackBucketPositions.length - 1];
    return last.top + last.height;
  }, [isFullSkeletonMode, fullLayout, fallbackBucketPositions]);

  // Keep parent's loadedItemMapRef synced cleanly
  const orderedLoadedItems = useMemo(() => {
    if (isFullSkeletonMode && skeleton) {
      const out: MediaItem[] = [];
      for (const it of itemsById.values()) out.push(it);
      return out;
    }
    const out: MediaItem[] = [];
    for (const bp of fallbackBucketPositions) {
      if (bp.items) out.push(...bp.items);
    }
    return out;
  }, [isFullSkeletonMode, skeleton, itemsById, fallbackBucketPositions]);

  useEffect(() => {
    onLoadedItemsChange?.(orderedLoadedItems);
  }, [orderedLoadedItems, onLoadedItemsChange]);

  const collectFallbackSelection = useCallback(
    async (months: string[] | null, apply: (ids: number[]) => void) => {
      selectionRequestRef.current?.abort();
      const controller = new AbortController();
      selectionRequestRef.current = controller;
      const { signal } = controller;
      const currentFilter = filterRef.current;
      const ids: number[] = [];
      try {
        const res = await api.getTimelineSelection(
          currentFilter,
          months ? [months[0], months[months.length - 1]] : undefined,
          signal,
        );
        if (signal.aborted) return;
        for (const page of res.buckets) {
          fallbackMonthSelectionsRef.current.set(page.bucket, page.ids);
          for (const id of page.ids) ids.push(id);
        }
        setSelectionError('');
        apply(ids);
      } catch (error) {
        if (!signal.aborted) setSelectionError((error as Error).message);
      } finally {
        if (selectionRequestRef.current === controller) {
          selectionRequestRef.current = null;
        }
      }
    },
    [],
  );

  // Keyboard Cmd+A & Esc selection (instant local in skeleton mode!)
  useEffect(() => {
    if (!keyboardSelectionEnabled || shareToken) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && buckets.length) {
        e.preventDefault();
        if (e.repeat) return;
        if (isFullSkeletonMode && skeleton) {
          onSelectMultiple(Array.from(skeleton.ids), true);
        } else {
          void collectFallbackSelection(null, (ids) => onSelectMultiple(ids, true));
        }
      } else if (e.key === 'Escape') {
        selectionRequestRef.current?.abort();
        if (selectedIds.size) {
          e.preventDefault();
          onClearSelection?.();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    keyboardSelectionEnabled,
    shareToken,
    buckets.length,
    isFullSkeletonMode,
    skeleton,
    collectFallbackSelection,
    selectedIds.size,
    onSelectMultiple,
    onClearSelection,
  ]);

  const getContiguousLoadedRun = useCallback(
    (item: MediaItem): MediaItem[] => {
      if (staticItems) return staticItems;
      if (isFullSkeletonMode && skeleton) {
        const idx = idToIndex.get(item.id);
        if (idx === undefined) return [item];
        const map = itemsByIdRef.current;
        let lo = idx;
        while (lo > 0 && map.has(skeleton.ids[lo - 1])) lo--;
        let hi = idx;
        while (hi < skeleton.ids.length - 1 && map.has(skeleton.ids[hi + 1])) hi++;
        const out: MediaItem[] = [];
        for (let i = lo; i <= hi; i++) {
          const it = map.get(skeleton.ids[i]);
          if (it) out.push(it);
        }
        return out.length > 0 ? out : [item];
      }
      const pageIdx = fallbackBucketPositions.findIndex((page) =>
        page.items?.some((row) => row.id === item.id),
      );
      if (pageIdx === -1) return [item];
      let lo = pageIdx;
      while (lo > 0 && fallbackBucketPositions[lo - 1].items) lo--;
      let hi = pageIdx;
      while (
        hi < fallbackBucketPositions.length - 1 &&
        fallbackBucketPositions[hi + 1].items
      ) {
        hi++;
      }
      const out: MediaItem[] = [];
      for (let i = lo; i <= hi; i++) {
        const pageItems = fallbackBucketPositions[i].items;
        if (pageItems) out.push(...pageItems);
      }
      return out.length > 0 ? out : [item];
    },
    [staticItems, isFullSkeletonMode, skeleton, idToIndex, fallbackBucketPositions],
  );

  const orderedLoadedItemsRef = useRef(orderedLoadedItems);
  orderedLoadedItemsRef.current = orderedLoadedItems;

  const handleSelectTile = useCallback(
    (id: number, shiftKey: boolean) => {
      // Full skeleton mode: instant local range selection across any span of months!
      if (isFullSkeletonMode && skeleton) {
        onToggleSelect(id, shiftKey, shiftKey ? Array.from(skeleton.ids) : []);
        return;
      }

      const loaded = orderedLoadedItemsRef.current;
      const targetItem = loaded.find((it) => it.id === id);
      const targetMonth = targetItem?.monthBucket ?? null;
      if (shiftKey && !staticItems) {
        const anchorMonth = lastAnchorMonthRef.current;
        if (anchorMonth && targetMonth) {
          const aIdx = buckets.findIndex((b) => b.bucket === anchorMonth);
          const bIdx = buckets.findIndex((b) => b.bucket === targetMonth);
          if (aIdx !== -1 && bIdx !== -1) {
            const [lo, hi] = aIdx < bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
            const rangeBuckets = buckets.slice(lo, hi + 1);
            lastAnchorMonthRef.current = targetMonth;
            void collectFallbackSelection(
              rangeBuckets.map((b) => b.bucket),
              (ids) => onToggleSelect(id, true, ids),
            );
            return;
          }
        }
        if (targetMonth) {
          lastAnchorMonthRef.current = targetMonth;
          void collectFallbackSelection([targetMonth], (ids) =>
            onToggleSelect(id, true, ids),
          );
          return;
        }
      }
      if (targetMonth) lastAnchorMonthRef.current = targetMonth;
      selectionRequestRef.current?.abort();
      onToggleSelect(
        id,
        shiftKey,
        loaded.map((it) => it.id),
      );
    },
    [
      isFullSkeletonMode,
      skeleton,
      onToggleSelect,
      staticItems,
      buckets,
      collectFallbackSelection,
    ],
  );

  const handleOpenTile = useCallback(
    (item: MediaItem) => {
      onOpenLightbox(item, getContiguousLoadedRun(item));
    },
    [onOpenLightbox, getContiguousLoadedRun],
  );

  const handleContextMenuTile = useCallback(
    (e: React.MouseEvent, item: MediaItem) => {
      onContextMenuTile?.(e, item, getContiguousLoadedRun(item));
    },
    [onContextMenuTile, getContiguousLoadedRun],
  );

  // Right-hand year markers (accurate for both full skeleton & fallback)
  const yearMarkers = useMemo(() => {
    const seen = new Set<string>();
    const all: Array<{ year: string; fraction: number }> = [];
    if (totalCanvasHeight <= 0) return all;

    if (isFullSkeletonMode && fullLayout) {
      for (const span of fullLayout.buckets) {
        const y = span.bucket.bucket.startsWith('0000~')
          ? '不详'
          : span.bucket.bucket.slice(0, 4);
        if (!seen.has(y)) {
          seen.add(y);
          all.push({ year: y, fraction: span.top / totalCanvasHeight });
        }
      }
    } else {
      for (const bp of fallbackBucketPositions) {
        const y = bp.bucket.bucket.startsWith('0000~')
          ? '不详'
          : bp.bucket.bucket.slice(0, 4);
        if (!seen.has(y)) {
          seen.add(y);
          all.push({ year: y, fraction: bp.top / totalCanvasHeight });
        }
      }
    }

    if (all.length <= 1) return all;
    const minGapFraction = 0.048;
    const out: Array<{ year: string; fraction: number }> = [all[0]];
    for (let i = 1; i < all.length - 1; i++) {
      const prev = out[out.length - 1];
      const last = all[all.length - 1];
      if (
        all[i].fraction - prev.fraction >= minGapFraction &&
        last.fraction - all[i].fraction >= minGapFraction
      ) {
        out.push(all[i]);
      }
    }
    const last = all[all.length - 1];
    if (last.fraction - out[out.length - 1].fraction >= 0.025) {
      out.push(last);
    }
    return out;
  }, [isFullSkeletonMode, fullLayout, fallbackBucketPositions, totalCanvasHeight]);

  // Year overview cards & Year x Month quick-jump matrix (derived with zero extra API calls)
  const yearOverviewGroups = useMemo(() => {
    if (!skeleton || !isYearView) return [];
    return buildYearOverviewGroups(skeleton);
  }, [skeleton, isYearView]);

  const quickJumpYears = useMemo(
    () => buildQuickJumpIndex(buckets),
    [buckets],
  );

  const activeBucketOverlay = useMemo(() => {
    if (isYearView || buckets.length === 0) return null;
    if (isFullSkeletonMode && fullLayout) {
      const info = findActiveBucketAtCanvasY(fullLayout, canvasScrollTop);
      if (!info) return null;
      return {
        bucket: info.span.bucket.bucket,
        count: info.span.bucket.count,
        headerPassed: info.headerPassed,
        itemStart: info.span.itemStart,
        itemEnd: info.span.itemEnd,
      };
    }
    if (fallbackBucketPositions.length === 0) return null;
    let hit = fallbackBucketPositions[0];
    for (const bp of fallbackBucketPositions) {
      if (bp.top + bp.height > canvasScrollTop) {
        hit = bp;
        break;
      }
    }
    const firstPageForBucket =
      fallbackBucketPositions.find((bp) => bp.bucket.bucket === hit.bucket.bucket) ?? hit;
    return {
      bucket: hit.bucket.bucket,
      count: hit.bucket.count,
      headerPassed: canvasScrollTop > firstPageForBucket.top + HEADER_HEIGHT * 0.65,
      itemStart: 0,
      itemEnd: 0,
    };
  }, [isYearView, buckets.length, isFullSkeletonMode, fullLayout, canvasScrollTop, fallbackBucketPositions]);

  const activeOverlayAllSelected = useMemo(() => {
    if (!activeBucketOverlay || !skeleton || !isFullSkeletonMode) return false;
    const len = activeBucketOverlay.itemEnd - activeBucketOverlay.itemStart;
    if (len <= 0 || selectedIds.size < len) return false;
    for (let i = activeBucketOverlay.itemStart; i < activeBucketOverlay.itemEnd; i++) {
      if (!selectedIds.has(skeleton.ids[i])) return false;
    }
    return true;
  }, [activeBucketOverlay, skeleton, isFullSkeletonMode, selectedIds]);

  const handleJumpToBucket = useCallback(
    (targetBucket: string) => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      if (isFullSkeletonMode && fullLayout) {
        const span = fullLayout.buckets.find(
          (b) => b.bucket.bucket === targetBucket || b.bucket.bucket.startsWith(targetBucket),
        );
        if (!span) return;
        const nextTop = headerOffset + span.top;
        scroller.scrollTop = nextTop;
        setScrollTop(nextTop);
        return;
      }
      const bp = fallbackBucketPositions.find(
        (p) => p.bucket.bucket === targetBucket || p.bucket.bucket.startsWith(targetBucket),
      );
      if (!bp) return;
      const nextTop = headerOffset + bp.top;
      scroller.scrollTop = nextTop;
      setScrollTop(nextTop);
    },
    [isFullSkeletonMode, fullLayout, fallbackBucketPositions, headerOffset],
  );

  const handleSwitchGranularity = useCallback(
    (next: TimelineGranularity) => {
      if (next === activeGranularity) return;
      if (!isYearView && fullLayout && skeleton && scrollRef.current) {
        pendingAnchorRef.current = captureViewportAnchor(
          fullLayout,
          skeleton.ids,
          Math.max(0, scrollRef.current.scrollTop - headerOffset),
        );
      }
      setActiveGranularity(next);
    },
    [activeGranularity, isYearView, fullLayout, skeleton, headerOffset, setActiveGranularity],
  );

  const handleDrillDownFromYear = useCallback(
    (bucket: string, firstMediaId: number) => {
      pendingBucketJumpRef.current = bucket;
      if (firstMediaId > 0) {
        pendingAnchorRef.current = {
          mediaId: firstMediaId,
          fallbackIds: [],
          offsetInRow: 0,
        };
      }
      setActiveGranularity('month');
    },
    [setActiveGranularity],
  );

  const handleOpenYearGroup = useCallback(
    (group: YearOverviewGroup) => {
      const targetBucket = group.months[0]?.bucket;
      if (targetBucket) {
        handleDrillDownFromYear(targetBucket, group.firstMediaId);
      } else {
        setActiveGranularity('month');
      }
    },
    [handleDrillDownFromYear, setActiveGranularity],
  );

  const scrollFraction = useMemo(
    () => computeScrollFraction(canvasScrollTop, totalCanvasHeight, viewportHeight),
    [canvasScrollTop, totalCanvasHeight, viewportHeight],
  );

  const resolveRailLabel = (
    clientY: number,
    railEl: HTMLDivElement | null,
  ): {
    targetCanvasY: number;
    bucket: string;
    count: number;
    y: number;
  } | null => {
    if (!railEl || totalCanvasHeight <= 0) return null;
    const rect = railEl.getBoundingClientRect();
    if (rect.height <= 0) return null;
    const frac = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    const clampedY = Math.min(rect.height - 20, Math.max(12, clientY - rect.top));

    if (isFullSkeletonMode && fullLayout) {
      const hit = resolveScrubberTarget(fullLayout, frac, viewportHeight);
      if (!hit) return null;
      return {
        targetCanvasY: hit.targetCanvasY,
        bucket: hit.span.bucket.bucket,
        count: hit.span.bucket.count,
        y: clampedY,
      };
    }

    if (fallbackBucketPositions.length === 0) return null;
    const maxCanvasScroll = Math.max(0, totalCanvasHeight - viewportHeight);
    const targetCanvasY = frac * maxCanvasScroll;
    let target = fallbackBucketPositions[fallbackBucketPositions.length - 1];
    for (const bp of fallbackBucketPositions) {
      if (bp.top + bp.height >= targetCanvasY) {
        target = bp;
        break;
      }
    }
    return {
      targetCanvasY: target.top,
      bucket: target.bucket.bucket,
      count: target.bucket.count,
      y: clampedY,
    };
  };

  const jumpToRailPosition = (
    clientY: number,
    railEl: HTMLDivElement | null = railRef.current,
  ) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const resolved = resolveRailLabel(clientY, railEl);
    if (!resolved) return;

    const nextTop = headerOffset + resolved.targetCanvasY;
    scroller.scrollTop = nextTop;
    setScrollTop(nextTop);
    setScrubberLabel({
      bucket: resolved.bucket,
      count: resolved.count,
      y: resolved.y,
    });
  };

  // Native scroll handler: rAF-coalesced + velocity tracker + fast-scroll settle timer
  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const nextTop = e.currentTarget.scrollTop;
      const sample = recordScrollSample(
        velocityRef.current,
        nextTop,
        performance.now(),
        viewportHeight,
      );
      scrollDirectionRef.current = sample.direction;

      // Show mobile edge scrubber handle briefly while scrolling on compact viewports only
      if (containerWidth < 640) {
        setMobileThumbVisible(true);
        if (mobileThumbTimerRef.current !== null) {
          window.clearTimeout(mobileThumbTimerRef.current);
        }
        mobileThumbTimerRef.current = window.setTimeout(() => {
          mobileThumbTimerRef.current = null;
          setMobileThumbVisible(false);
        }, 1400);
      }

      if (sample.isFastScrolling) {
        setIsFastScrolling(true);
        if (settleTimerRef.current !== null) {
          window.clearTimeout(settleTimerRef.current);
        }
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = null;
          setIsFastScrolling(false);
        }, 80);
      } else if (sample.screensPerSec < 1.2 && settleTimerRef.current !== null) {
        // Clear fast-scroll immediately once user slows down so continuous slow browsing loads normally
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
        setIsFastScrolling(false);
      }

      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        if (scrollRef.current) {
          setScrollTop(scrollRef.current.scrollTop);
        }
      });
    },
    [viewportHeight, containerWidth],
  );

  const selectionMode = selectedIds.size > 0;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const fullLayoutRef = useRef(fullLayout);
  fullLayoutRef.current = fullLayout;
  const skeletonRef = useRef(skeleton);
  skeletonRef.current = skeleton;
  const fallbackPositionsRef = useRef(fallbackBucketPositions);
  fallbackPositionsRef.current = fallbackBucketPositions;
  const onReplaceSelectionRef = useRef(onReplaceSelection);
  onReplaceSelectionRef.current = onReplaceSelection;

  const [marqueeRect, setMarqueeRect] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    return () => {
      marqueeCleanupRef.current?.();
      marqueeCleanupRef.current = null;
    };
  }, []);

  const handleMouseDownMarquee = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0 || shareToken || !onReplaceSelectionRef.current) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest('button, a, input, textarea, select') ||
        (target?.closest('[data-media-tile="true"]') && !e.altKey)
      ) {
        return;
      }

      marqueeCleanupRef.current?.();
      const startRect = canvas.getBoundingClientRect();
      const startX = e.clientX - startRect.left;
      const startY = e.clientY - startRect.top;
      const additive = e.shiftKey || e.metaKey || e.ctrlKey;
      const baseIds = additive
        ? new Set(selectedIdsRef.current)
        : new Set<number>();
      let activated = false;
      let rafId: number | null = null;
      let latestEv: MouseEvent | null = null;
      let lastCommitted: Set<number> = selectedIdsRef.current;

      const processMove = () => {
        rafId = null;
        const ev = latestEv;
        const curCanvas = canvasRef.current;
        if (!ev || !curCanvas) return;
        const rect = curCanvas.getBoundingClientRect();
        const curX = ev.clientX - rect.left;
        const curY = ev.clientY - rect.top;

        if (!activated && Math.hypot(curX - startX, curY - startY) < 6) {
          return;
        }
        activated = true;

        const minX = Math.min(startX, curX);
        const maxX = Math.max(startX, curX);
        const minY = Math.min(startY, curY);
        const maxY = Math.max(startY, curY);

        setMarqueeRect({
          left: Math.max(0, minX),
          top: Math.max(0, minY),
          width: Math.max(0, maxX - Math.max(0, minX)),
          height: Math.max(0, maxY - Math.max(0, minY)),
        });

        const nextSet = new Set(baseIds);
        const curFullLayout = fullLayoutRef.current;
        const curSkel = skeletonRef.current;
        if (curFullLayout && curSkel && curSkel.header.mode === 'full') {
          const hitIds = intersectMarqueeInLayout(
            curFullLayout,
            curSkel.ids,
            curSkel.ratios,
            minX,
            maxX,
            minY,
            maxY,
          );
          for (const id of hitIds) nextSet.add(id);
        } else {
          for (const bp of fallbackPositionsRef.current) {
            if (bp.top + bp.height < minY || bp.top > maxY || !bp.layout) continue;
            for (const row of bp.layout.rows) {
              const absRowTop = bp.top + bp.headerHeight + row.top;
              const absRowBottom = absRowTop + row.height;
              if (absRowBottom < minY || absRowTop > maxY) continue;
              for (const box of row.boxes) {
                if (box.left + box.width >= minX && box.left <= maxX) {
                  nextSet.add(box.item.id);
                }
              }
            }
          }
        }
        let changed = nextSet.size !== lastCommitted.size;
        if (!changed) {
          for (const id of nextSet) {
            if (!lastCommitted.has(id)) {
              changed = true;
              break;
            }
          }
        }
        if (changed) {
          lastCommitted = nextSet;
          onReplaceSelectionRef.current?.(nextSet);
        }
      };

      const onMouseMove = (ev: MouseEvent) => {
        latestEv = ev;
        if (rafId === null) {
          rafId = window.requestAnimationFrame(processMove);
        }
      };

      const cleanup = () => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };

      const onMouseUp = () => {
        cleanup();
        marqueeCleanupRef.current = null;
        setMarqueeRect(null);
      };

      marqueeCleanupRef.current = cleanup;
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [shareToken],
  );

  const handleDragStartItem = useCallback((e: React.DragEvent, id: number) => {
    const sel = selectedIdsRef.current;
    const ids = sel.has(id) && sel.size > 0 ? Array.from(sel) : [id];
    e.dataTransfer.setData(
      'application/x-lumina-media-ids',
      JSON.stringify(ids),
    );
    e.dataTransfer.effectAllowed = 'copyMove';
  }, []);

  // Pre-materialize only visible rows for Full Skeleton Mode
  const renderedSkeletonRows = useMemo(() => {
    if (!isFullSkeletonMode || !fullLayout || !skeleton || !skeletonViewport) {
      return [];
    }
    const { startRow, endRow } = skeletonViewport.overscanRows;
    const boxes: ReturnType<typeof materializeRowBoxes> = [];
    for (let r = startRow; r < endRow; r++) {
      const rowBoxes = materializeRowBoxes(fullLayout, skeleton.ids, skeleton.ratios, r);
      for (let i = 0; i < rowBoxes.length; i++) {
        boxes.push(rowBoxes[i]);
      }
    }
    return boxes;
  }, [isFullSkeletonMode, fullLayout, skeleton, skeletonViewport]);

  const renderedSkeletonBuckets = useMemo(() => {
    if (!isFullSkeletonMode || !fullLayout || !skeletonViewport) return [];
    const { startBucket, endBucket } = skeletonViewport.visibleBuckets;
    return fullLayout.buckets.slice(startBucket, endBucket);
  }, [isFullSkeletonMode, fullLayout, skeletonViewport]);

  const activeBubble = scrubberActive ? scrubberLabel : railHoverLabel;
  const showScrubberRail = !isYearView && buckets.length > 2;
  const showMobileScrubber =
    showScrubberRail && totalCanvasHeight > viewportHeight * 1.25;

  return (
    <div className="relative flex-1 min-h-0 flex">
      {!isYearView && activeBucketOverlay && (
        <TimelineDateOverlay
          visible={activeBucketOverlay.headerPassed}
          activeBucket={activeBucketOverlay.bucket}
          activeCount={activeBucketOverlay.count}
          isDayMode={activeGranularity === 'day'}
          canSelectGroup={
            !shareToken &&
            isFullSkeletonMode &&
            activeBucketOverlay.itemEnd > activeBucketOverlay.itemStart
          }
          allGroupSelected={activeOverlayAllSelected}
          onToggleSelectGroup={() => {
            if (!skeleton || !isFullSkeletonMode) return;
            const ids = Array.from(
              skeleton.ids.subarray(
                activeBucketOverlay.itemStart,
                activeBucketOverlay.itemEnd,
              ),
            );
            onSelectMultiple(ids, !activeOverlayAllSelected);
          }}
          quickJumpYears={quickJumpYears}
          onJumpToBucket={handleJumpToBucket}
        />
      )}

      <div
        ref={scrollRef}
        onMouseDown={isYearView ? undefined : handleMouseDownMarquee}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-4 sm:px-6 pb-28 md:pb-16 select-none"
      >
        <div ref={headerWrapRef}>{headerSlot}</div>
        {pageError && (
          <button
            type="button"
            onClick={() => {
              setPageError(false);
              setRetryPage((n) => n + 1);
            }}
            className="mt-3 mb-2 px-3.5 py-2 rounded-xl text-xs font-medium bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 text-amber-800 dark:text-amber-200 hover:bg-amber-100"
          >
            加载时间线失败，点击重试
          </button>
        )}
        {selectionError && (
          <div
            role="alert"
            className="mt-3 mb-2 px-3.5 py-2 rounded-xl text-xs bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-500/30 text-red-600 dark:text-red-300"
          >
            {selectionError}
          </div>
        )}

        {indexError ? (
          <button
            className="my-6 p-3 text-sm underline"
            onClick={() => {
              setLoadingIndex(true);
              setRetryIndex((n) => n + 1);
            }}
          >
            时间线加载失败，点击重试
          </button>
        ) : loadingIndex ? (
          <div className="py-10 grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-2 animate-pulse">
            {Array.from({ length: 15 }).map((_, idx) => (
              <div
                key={idx}
                className="aspect-[4/3] rounded-lg bg-zinc-200 dark:bg-zinc-800"
              />
            ))}
          </div>
        ) : buckets.length === 0 ? (
          <div className="py-24 flex flex-col items-center justify-center text-center text-zinc-500 dark:text-zinc-400">
            <div className="w-16 h-16 rounded-2xl bg-zinc-100 dark:bg-zinc-800/80 flex items-center justify-center mb-4">
              <Film className="w-7 h-7 text-zinc-400" />
            </div>
            <div className="text-base font-medium text-zinc-700 dark:text-zinc-200">
              {emptyTitle}
            </div>
            <div className="text-xs mt-1.5 max-w-sm">{emptySubtitle}</div>
          </div>
        ) : isYearView ? (
          <TimelineYearOverview
            groups={yearOverviewGroups}
            useBatchThumbCache={useBatchThumbCache}
            shareToken={shareToken}
            onOpenYear={handleOpenYearGroup}
            onOpenMonth={handleDrillDownFromYear}
          />
        ) : (
          <div
            ref={canvasRef}
            className="relative w-full"
            style={{ height: `${totalCanvasHeight}px` }}
          >
            {marqueeRect && marqueeRect.width > 2 && marqueeRect.height > 2 && (
              <div
                className="absolute z-30 border-2 border-blue-500 bg-blue-500/15 rounded-xs pointer-events-none"
                style={{
                  left: `${marqueeRect.left}px`,
                  top: `${marqueeRect.top}px`,
                  width: `${marqueeRect.width}px`,
                  height: `${marqueeRect.height}px`,
                }}
              />
            )}

            {isFullSkeletonMode && skeleton ? (
              <>
                {renderedSkeletonBuckets.map((span) => {
                  let allSelected = span.itemEnd > span.itemStart;
                  if (allSelected && selectedIds.size < span.itemEnd - span.itemStart) {
                    allSelected = false;
                  } else if (allSelected) {
                    for (let i = span.itemStart; i < span.itemEnd; i++) {
                      if (!selectedIds.has(skeleton.ids[i])) {
                        allSelected = false;
                        break;
                      }
                    }
                  }

                  return (
                    <div
                      key={span.bucket.bucket}
                      className="absolute left-0 right-0 flex items-center justify-between group"
                      style={{
                        top: `${span.top}px`,
                        height: `${HEADER_HEIGHT}px`,
                      }}
                    >
                      <div className="flex items-center gap-2.5">
                        <h2 className="text-sm sm:text-base font-semibold tracking-tight">
                          {formatMonthLabel(span.bucket.bucket)}
                        </h2>
                        <span className="text-xs text-zinc-400 tabular-nums">
                          {span.bucket.count} 项
                        </span>
                      </div>

                      {!shareToken && span.itemEnd > span.itemStart && (
                        <button
                          type="button"
                          onClick={() => {
                            const monthIds = Array.from(
                              skeleton.ids.subarray(span.itemStart, span.itemEnd),
                            );
                            onSelectMultiple(monthIds, !allSelected);
                          }}
                          className={`text-xs px-2.5 py-1 rounded-lg transition-opacity ${
                            allSelected
                              ? 'opacity-100 bg-blue-50 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300'
                              : selectionMode
                                ? 'opacity-100 bg-zinc-100/80 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300'
                                : 'opacity-0 group-hover:opacity-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500'
                          }`}
                        >
                          {span.bucket.bucket.includes('~')
                            ? allSelected
                              ? '取消全选'
                              : '全选本组'
                            : activeGranularity === 'day'
                              ? allSelected
                                ? '取消本日全选'
                                : '全选本日'
                              : allSelected
                                ? '取消本月全选'
                                : '全选本月'}
                        </button>
                      )}
                    </div>
                  );
                })}

                {renderedSkeletonRows.map((box) => {
                  const item = itemsById.get(box.id);
                  if (!item) {
                    const isSelected = selectedIds.has(box.id);
                    return (
                      <div
                        key={box.id}
                        data-media-tile="true"
                        className={`absolute overflow-hidden rounded-lg bg-zinc-200/80 dark:bg-zinc-800/80 ${
                          isSelected ? 'ring-3 ring-blue-500 scale-[0.97]' : ''
                        }`}
                        style={{
                          left: `${box.left}px`,
                          top: `${box.top}px`,
                          width: `${box.width}px`,
                          height: `${box.height}px`,
                        }}
                      />
                    );
                  }
                  return (
                    <MediaTile
                      key={item.id}
                      item={item}
                      left={box.left}
                      top={box.top}
                      width={box.width}
                      height={box.height}
                      isSelected={selectedIds.has(item.id)}
                      isHighlighted={highlightedId === item.id}
                      selectionMode={selectionMode}
                      useBatchThumbCache={useBatchThumbCache}
                      onSelect={handleSelectTile}
                      onOpen={handleOpenTile}
                      onContextMenuItem={
                        onContextMenuTile ? handleContextMenuTile : undefined
                      }
                      onDragStartItem={handleDragStartItem}
                      shareToken={shareToken}
                    />
                  );
                })}
              </>
            ) : (
              visibleFallbackEntries.map((bp) => {
                const items = bp.items;
                const layout = bp.layout;
                const monthIds =
                  fallbackMonthSelectionsRef.current.get(bp.bucket.bucket) ??
                  (items?.length === bp.bucket.count
                    ? items.map((it) => it.id)
                    : []);
                const allBucketSelected =
                  monthIds.length > 0 &&
                  monthIds.every((id) => selectedIds.has(id));
                const visibleRows = layout
                  ? sliceVisibleRows(
                      layout.rows,
                      bp.top + bp.headerHeight,
                      minVisibleY,
                      maxVisibleY,
                    )
                  : [];

                return (
                  <section
                    key={bp.key}
                    className="absolute left-0 right-0"
                    style={{
                      top: `${bp.top}px`,
                      height: `${bp.height}px`,
                    }}
                  >
                    {bp.headerHeight > 0 && (
                      <div
                        className="flex items-center justify-between group"
                        style={{ height: `${HEADER_HEIGHT}px` }}
                      >
                        <div className="flex items-center gap-2.5">
                          <h2 className="text-sm sm:text-base font-semibold tracking-tight">
                            {formatMonthLabel(bp.bucket.bucket)}
                          </h2>
                          <span className="text-xs text-zinc-400 tabular-nums">
                            {bp.bucket.count} 项
                          </span>
                        </div>

                        {!shareToken && items && items.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              void collectFallbackSelection(
                                [bp.bucket.bucket],
                                (ids) =>
                                  onSelectMultiple(
                                    ids,
                                    !ids.every((id) =>
                                      selectedIdsRef.current.has(id),
                                    ),
                                  ),
                              )
                            }
                            className={`text-xs px-2.5 py-1 rounded-lg transition-opacity ${
                              allBucketSelected
                                ? 'opacity-100 bg-blue-50 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300'
                                : selectionMode
                                  ? 'opacity-100 bg-zinc-100/80 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300'
                                  : 'opacity-0 group-hover:opacity-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500'
                            }`}
                          >
                            {bp.bucket.bucket.includes('~')
                              ? allBucketSelected
                                ? '取消全选'
                                : '全选本组'
                              : allBucketSelected
                                ? '取消本月全选'
                                : '全选本月'}
                          </button>
                        )}
                      </div>
                    )}

                    {layout ? (
                      <div
                        className="relative"
                        style={{ height: `${layout.totalHeight}px` }}
                      >
                        {visibleRows.map((row) =>
                          row.boxes.map((box) => (
                            <MediaTile
                              key={box.item.id}
                              item={box.item}
                              left={box.left}
                              top={row.top}
                              width={box.width}
                              height={box.height}
                              isSelected={selectedIds.has(box.item.id)}
                              isHighlighted={highlightedId === box.item.id}
                              selectionMode={selectionMode}
                              useBatchThumbCache={false}
                              onSelect={handleSelectTile}
                              onOpen={handleOpenTile}
                              onContextMenuItem={
                                onContextMenuTile
                                  ? handleContextMenuTile
                                  : undefined
                              }
                              onDragStartItem={handleDragStartItem}
                              shareToken={shareToken}
                            />
                          )),
                        )}
                      </div>
                    ) : (
                      <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5 opacity-40">
                        {Array.from({
                          length: Math.min(10, bp.bucket.count),
                        }).map((_, i) => (
                          <div
                            key={i}
                            className="aspect-[4/3] rounded-lg bg-zinc-200 dark:bg-zinc-800"
                          />
                        ))}
                      </div>
                    )}
                  </section>
                );
              })
            )}
          </div>
        )}
      </div>

      {showScrubberRail && (
        <div
          ref={railRef}
          data-timeline-scrubber="desktop"
          className="hidden sm:flex w-11 shrink-0 relative flex-col justify-between py-4 select-none cursor-ns-resize border-l border-zinc-200/50 dark:border-zinc-800/50 bg-white/50 dark:bg-[#0f1115]/50"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            scrubberActiveRef.current = true;
            setScrubberActive(true);
            jumpToRailPosition(e.clientY, railRef.current);
          }}
          onPointerMove={(e) => {
            if (scrubberActiveRef.current) {
              jumpToRailPosition(e.clientY, railRef.current);
            } else {
              const hovered = resolveRailLabel(e.clientY, railRef.current);
              setRailHoverLabel(
                hovered
                  ? { bucket: hovered.bucket, count: hovered.count, y: hovered.y }
                  : null,
              );
            }
          }}
          onPointerLeave={() => {
            if (!scrubberActiveRef.current) setRailHoverLabel(null);
          }}
          onPointerUp={() => {
            scrubberActiveRef.current = false;
            setScrubberActive(false);
            setScrubberLabel(null);
          }}
          onPointerCancel={() => {
            scrubberActiveRef.current = false;
            setScrubberActive(false);
            setScrubberLabel(null);
          }}
        >
          {/* Live current scroll-position indicator pill */}
          <div
            data-scrubber-thumb="true"
            className={`absolute left-0.5 w-1.5 h-5 rounded-full transition-colors pointer-events-none ${
              scrubberActive
                ? 'bg-blue-600 shadow-sm shadow-blue-500/40 scale-y-110'
                : 'bg-blue-500/80 dark:bg-blue-400/80'
            }`}
            style={{
              top: `calc(${2 + scrollFraction * 94}% - 10px)`,
            }}
          />

          {!scrubberActive && railHoverLabel && (
            <div
              className="absolute left-0.5 w-1.5 h-1.5 rounded-full bg-zinc-400 dark:bg-zinc-500 pointer-events-none"
              style={{ top: `${railHoverLabel.y - 3}px` }}
            />
          )}

          {yearMarkers.map((ym) => (
            <div
              key={ym.year}
              className="absolute right-1.5 text-[10px] font-medium text-zinc-400 tabular-nums pointer-events-none"
              style={{
                top: `calc(${Math.min(94, Math.max(2, ym.fraction * 100))}%)`,
              }}
            >
              {ym.year}
            </div>
          ))}

          {activeBubble && (
            <div
              data-scrubber-bubble="true"
              className="absolute right-13 z-40 px-3 py-1.5 rounded-xl bg-zinc-900/95 text-white dark:bg-zinc-100/95 dark:text-zinc-900 shadow-lg text-xs font-medium whitespace-nowrap pointer-events-none -translate-y-1/2"
              style={{ top: `${activeBubble.y}px` }}
            >
              {formatMonthLabel(activeBubble.bucket)} · {activeBubble.count} 项
            </div>
          )}
        </div>
      )}

      {/* Mobile auto-hiding edge touch scrubber */}
      {showMobileScrubber && (
        <div
          ref={mobileRailRef}
          data-timeline-scrubber="mobile"
          className="sm:hidden absolute top-3 bottom-18 right-0 w-10 z-20 pointer-events-none select-none"
        >
          <div
            role="slider"
            aria-label="快速时间轴滑块"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(scrollFraction * 100)}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              scrubberActiveRef.current = true;
              setScrubberActive(true);
              setMobileThumbVisible(true);
              jumpToRailPosition(e.clientY, mobileRailRef.current);
            }}
            onPointerMove={(e) => {
              if (!scrubberActiveRef.current) return;
              jumpToRailPosition(e.clientY, mobileRailRef.current);
            }}
            onPointerUp={() => {
              scrubberActiveRef.current = false;
              setScrubberActive(false);
              setScrubberLabel(null);
            }}
            onPointerCancel={() => {
              scrubberActiveRef.current = false;
              setScrubberActive(false);
              setScrubberLabel(null);
            }}
            className={`absolute right-0 w-7 h-11 rounded-l-xl border border-r-0 border-zinc-200/90 dark:border-zinc-700/90 bg-white/92 dark:bg-zinc-900/92 backdrop-blur-md shadow-lg flex items-center justify-center text-zinc-600 dark:text-zinc-300 touch-none transition-opacity duration-200 -translate-y-1/2 ${
              scrubberActive || mobileThumbVisible
                ? 'opacity-100 pointer-events-auto'
                : 'opacity-0 pointer-events-none'
            }`}
            style={{
              top: `${Math.min(94, Math.max(6, scrollFraction * 100))}%`,
            }}
          >
            <ChevronsUpDown className="w-3.5 h-3.5" />
          </div>

          {scrubberActive && scrubberLabel && (
            <div
              data-mobile-scrubber-bubble="true"
              className="absolute right-11 z-40 px-3 py-1.5 rounded-xl bg-zinc-900/95 text-white dark:bg-zinc-100/95 dark:text-zinc-900 shadow-lg text-xs font-semibold whitespace-nowrap pointer-events-none -translate-y-1/2"
              style={{ top: `${scrubberLabel.y}px` }}
            >
              {formatMonthLabel(scrubberLabel.bucket)} · {scrubberLabel.count} 项
            </div>
          )}
        </div>
      )}

      {/* Floating bottom-centered glass Year / Month / Day segmented pill */}
      {!loadingIndex && !indexError && buckets.length > 0 && (
        <div
          role="tablist"
          aria-label="时间轴分组粒度"
          data-timeline-granularity-bar="true"
          className="absolute bottom-16 md:bottom-5 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-0.5 p-1 rounded-full bg-white/88 dark:bg-zinc-900/88 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-700/80 shadow-lg"
        >
          {(
            [
              { id: 'year', label: '年' },
              { id: 'month', label: '月' },
              { id: 'day', label: '日' },
            ] as Array<{ id: TimelineGranularity; label: string }>
          ).map((opt) => {
            const active = activeGranularity === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => handleSwitchGranularity(opt.id)}
                className={`px-3.5 py-1 rounded-full text-xs font-medium transition-all ${
                  active
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
