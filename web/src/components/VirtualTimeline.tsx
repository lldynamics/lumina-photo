import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Film } from 'lucide-react';
import { api, ApiHttpError, buildFilterQuery } from '../lib/api';
import { computeJustifiedLayout } from '../lib/justifiedLayout';
import type { SelectionOrderLoader } from '../lib/mobileOrganize';
import type { TimelineGranularity } from '../lib/preferences';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import {
  buildIdIndexMap,
  timelineGroupKey,
  removeFallbackItem,
  removeFromFallbackPages,
  buildStaticSkeleton,
  buildTimelineGeometryLayout,
  captureFallbackAnchor,
  captureViewportAnchor,
  estimateFallbackPageBodyHeight,
  findRowIndexForItem,
  findVisibleBucketRange,
  findVisibleRowRange,
  materializeRowBoxes,
  mutateSkeletonInline,
  resolveAnchorCanvasY,
  resolveFallbackAnchorY,
  resolveMediaCenterCanvasY,
  timelineReflowTarget,
  type TimelineGeometryLayout,
  type ViewportAnchor,
} from '../lib/timelineLayoutEngine';
import {
  activeBucketHeader,
  bucketScrollTop,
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
import { TimelineCanvas } from './timeline/TimelineCanvas';
import { logicalScrollTop, timelineScrollRange } from '../lib/timelineScroll';
import { TimelineScrubberOverlays, type ScrubberLabelState } from './timeline/TimelineScrubberOverlays';
import { useTimelineMarquee } from './timeline/useTimelineMarquee';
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
  removedItem?: Pick<MediaItem, 'monthBucket' | 'dayBucket' | 'estimatedDate' | 'mediaType' | 'width' | 'height'>;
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
  selectionModeOverride?: boolean;
  browseOnly?: boolean;
  keyboardSelectionEnabled?: boolean;
  onSelectionKey?: (key: string, items: MediaItem[], run: MediaItem[]) => void;
  onToggleSelect: (id: number, shiftKey: boolean, orderedIds: number[]) => void;
  onSelectMultiple: (ids: number[], selected: boolean) => void;
  onReplaceSelection?: (ids: Set<number>) => void;
  onClearSelection?: () => void;
  onOpenLightbox: (item: MediaItem, orderedItems: MediaItem[]) => void;
  onContextMenuTile?: (e: React.MouseEvent, item: MediaItem, orderedItems: MediaItem[]) => void;
  onBucketsLoaded?: (buckets: TimelineBucket[], filter: MediaFilterParams, groupBy: 'month' | 'day') => void;
  onLoadedItemsChange?: (items: MediaItem[]) => void;
  onOrderedIdsChange?: (ids: ArrayLike<number>, load?: SelectionOrderLoader) => void;
  onTotalCountChange?: (total: number) => void;
  initialAnchor?: ViewportAnchor | null;
  onAnchorChange?: (anchor: ViewportAnchor | null) => void;
  revealMedia?: TimelineRevealRequest | null;
  granularity?: TimelineGranularity;
  onGranularityChange?: (granularity: TimelineGranularity) => void;
  emptyState?: React.ReactNode;
  emptyTitle?: string;
  emptySubtitle?: string;
  headerSlot?: React.ReactNode;
  shareToken?: string;
  staticItems?: MediaItem[];
  onFolderLocked?: () => void;
}

const FALLBACK_PAGE_SIZE = 128;
const HEADER_HEIGHT = 44;
const BUCKET_GAP = 14;
const OVERSCAN_PX = 750;
const FALLBACK_MAX_CACHED_PAGES = 36;

interface ActiveMetaFlight {
  controller: AbortController;
  ids: number[];
  minIndex: number;
  maxIndex: number;
}

function getDensityConfig(density: GridDensity, width: number): { rowHeight: number; gap: number } {
  // A sidebar or a fold can move the grid across 640px in either direction.
  // Interpolate the existing row sizes instead of jumping a whole density step.
  const progress = Math.max(0, Math.min(1, (width - 640) / 320));
  if (density === 'compact') return { rowHeight: Math.round(110 + 45 * progress), gap: 4 };
  if (density === 'comfortable') return { rowHeight: Math.round(175 + 90 * progress), gap: 8 };
  return { rowHeight: Math.round(140 + 70 * progress), gap: 6 };
}

function abortMetaFlights(
  flights: Set<ActiveMetaFlight>,
  inFlightIds: Set<number>,
  keepRange: [number, number] | null,
) {
  for (const flight of Array.from(flights)) {
    const out = !keepRange || flight.maxIndex < keepRange[0] || flight.minIndex > keepRange[1];
    if (!out) continue;
    flight.controller.abort();
    flights.delete(flight);
    for (const id of flight.ids) inFlightIds.delete(id);
  }
}

function mutateFullSkeleton(
  prev: TimelineSkeletonData,
  fullLayout: TimelineGeometryLayout | null,
  scrollTop: number | null,
  headerOffset: number,
  idToIndexMap: Map<number, number>,
  pendingAnchorRef: React.MutableRefObject<ViewportAnchor | null>,
  mutation: { type: 'patch'; id: number; width: number; height: number } | { type: 'remove'; id: number; mediaType?: 'photo' | 'video' },
): TimelineSkeletonData {
  if (fullLayout && scrollTop !== null) {
    pendingAnchorRef.current = captureViewportAnchor(fullLayout, prev.ids, Math.max(0, scrollTop - headerOffset));
  }
  const cachedIdx = idToIndexMap.get(mutation.id);
  const idx = cachedIdx !== undefined && prev.ids[cachedIdx] === mutation.id ? cachedIdx : prev.ids.indexOf(mutation.id);
  if (idx === -1) return prev;
  return mutateSkeletonInline(prev, new Map([[mutation.id, idx]]), mutation) ?? prev;
}

function clearTimer(ref: React.MutableRefObject<number | null>) {
  if (ref.current !== null) {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

export const VirtualTimeline: React.FC<VirtualTimelineProps> = ({
  filter,
  density,
  reloadToken,
  inlineMutation,
  selectedIds,
  selectionModeOverride = false,
  browseOnly = false,
  keyboardSelectionEnabled = false,
  onSelectionKey,
  onToggleSelect,
  onSelectMultiple,
  onReplaceSelection,
  onClearSelection,
  onOpenLightbox,
  onContextMenuTile,
  onBucketsLoaded,
  onLoadedItemsChange,
  onOrderedIdsChange,
  onTotalCountChange,
  initialAnchor,
  onAnchorChange,
  revealMedia,
  granularity: granularityProp,
  onGranularityChange,
  emptyState,
  emptyTitle = '暂无照片或视频',
  emptySubtitle = '请添加本地照片目录，或尝试更换筛选条件',
  headerSlot,
  shareToken,
  staticItems,
  onFolderLocked,
}) => {
  const onFolderLockedRef = useRef(onFolderLocked);
  onFolderLockedRef.current = onFolderLocked;
  const lockedNotifiedFilterRef = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const mobileRailRef = useRef<HTMLDivElement>(null);

  const [internalGranularity, setInternalGranularity] = useState<TimelineGranularity>('month');
  const activeGranularity: TimelineGranularity = granularityProp ?? internalGranularity;
  const setActiveGranularity = useCallback(
    (next: TimelineGranularity) => (onGranularityChange ? onGranularityChange(next) : setInternalGranularity(next)),
    [onGranularityChange],
  );
  const isYearView = activeGranularity === 'year';
  const apiGroupBy: 'month' | 'day' = activeGranularity === 'day' ? 'day' : 'month';

  const [gridWidth, setGridWidth] = useState(900);
  const [viewportHeight, setViewportHeight] = useState(700);
  const [headerOffset, setHeaderOffset] = useState(0);
  const [scroll, setScroll] = useState({ top: 0, native: 0 });
  const scrollTop = scroll.top;
  const scrollRange = useRef(timelineScrollRange(0, 0, 0));
  const lastScroll = useRef({ ...scroll, range: scrollRange.current });

  const [skeleton, setSkeleton] = useState<TimelineSkeletonData | null>(null);
  const [loadingIndex, setLoadingIndex] = useState(true);
  const [indexError, setIndexError] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [retryIndex, setRetryIndex] = useState(0);
  const [retryPage, setRetryPage] = useState(0);
  const [selectionError, setSelectionError] = useState('');

  const [itemsById, setItemsById] = useState<Map<number, MediaItem>>(new Map());
  const itemsByIdRef = useRef(itemsById);
  itemsByIdRef.current = itemsById;

  const [fallbackPagesMap, setFallbackPagesMap] = useState<Map<string, MediaItem[]>>(new Map());
  const fallbackPagesMapRef = useRef(fallbackPagesMap);
  fallbackPagesMapRef.current = fallbackPagesMap;
  const fallbackMeasuredHeightsRef = useRef(new Map<string, { geometry: string; height: number }>());
  const fallbackLayoutCacheRef = useRef<WeakMap<MediaItem[], { key: string; layout: ReturnType<typeof computeJustifiedLayout> }>>(new WeakMap());
  const fallbackInFlightRef = useRef<Map<string, AbortController>>(new Map());
  const staleFallbackKeysRef = useRef<Set<string>>(new Set());
  const fallbackMonthSelectionsRef = useRef(new Map<string, number[]>());
  const firstThumb = useRef<{ start: number; ready: boolean } | null>(null);
  const selectionRequestRef = useRef<AbortController | null>(null);
  const lastAnchorBucketRef = useRef<string | null>(null);

  const inFlightMetaIdsRef = useRef<Set<number>>(new Set());
  const activeMetaFlightsRef = useRef<Set<ActiveMetaFlight>>(new Set());
  const staleMetaIdsRef = useRef<Set<number>>(new Set());
  const missingMetaIdsRef = useRef<Set<number>>(new Set());
  const fetchGenRef = useRef(0);
  const filterAbortRef = useRef<AbortController | null>(null);
  const prevFilterKeyRef = useRef<string | null>(null);
  const committedFilterKeyRef = useRef<string | null>(null);
  const pendingResetScrollRef = useRef(false);
  const prevApiGroupByRef = useRef<'month' | 'day'>(apiGroupBy);
  const filterRef = useRef(filter);
  filterRef.current = filter;

  const scrollRafRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const mobileThumbTimerRef = useRef<number | null>(null);
  const velocityRef = useRef(createScrollVelocityTracker());
  const [isFastScrolling, setIsFastScrolling] = useState(false);
  const scrollDirectionRef = useRef<-1 | 0 | 1>(0);
  const [scrubberActive, setScrubberActive] = useState(false);
  const [mobileThumbVisible, setMobileThumbVisible] = useState(false);
  const [scrubberLabel, setScrubberLabel] = useState<ScrubberLabelState | null>(null);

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

  const [highlightedId, setHighlightedId] = useState<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const lastHandledRevealSeqRef = useRef<number>(0);

  const filterKey = useMemo(() => buildFilterQuery(filter), [filter]);
  const useBatchThumbCache = !shareToken && !filter.trashedOnly;
  const isFullSkeletonMode = Boolean(skeleton && skeleton.header.mode === 'full' && !skeleton.header.locked);
  const buckets = skeleton?.header.buckets ?? [];

  const atEndRef = useRef(false);
  const logicalTop = useCallback((el: HTMLDivElement) =>
    logicalScrollTop(scrollRange.current, el.scrollTop, lastScroll.current), []);

  const rememberScroll = useCallback((el: HTMLDivElement, requested?: number) => {
    atEndRef.current = el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
    const range = scrollRange.current;
    const native = el.scrollTop;
    const top = logicalScrollTop(range, native, lastScroll.current, requested);
    const previous = lastScroll.current;
    lastScroll.current = { top, native, range };
    if (previous.top !== top || previous.native !== native) setScroll({ top, native });
  }, []);

  const applyScrollTop = useCallback((nextTop: number) => {
    if (!scrollRef.current) return;
    const target = scrollRange.current.toNative(nextTop);
    if (Math.abs(scrollRef.current.scrollTop - target) >= 0.5) scrollRef.current.scrollTop = target;
    rememberScroll(scrollRef.current, nextTop);
  }, [rememberScroll]);

  const abortAllMetaFlights = useCallback(() => {
    abortMetaFlights(activeMetaFlightsRef.current, inFlightMetaIdsRef.current, null);
    for (const ctrl of fallbackInFlightRef.current.values()) ctrl.abort();
    fallbackInFlightRef.current.clear();
  }, []);

  const handleLocked = useCallback(() => {
    fetchGenRef.current++;
    filterAbortRef.current?.abort();
    selectionRequestRef.current?.abort();
    abortAllMetaFlights();
    firstThumb.current = null;
    setSkeleton(null);
    setItemsById(new Map());
    setFallbackPagesMap(new Map());
    setLoadingIndex(false);
    onTotalCountChange?.(0);
    if (lockedNotifiedFilterRef.current !== filterKey) {
      lockedNotifiedFilterRef.current = filterKey;
      onFolderLockedRef.current?.();
    }
  }, [abortAllMetaFlights, filterKey, onTotalCountChange]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const apply = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      const style = getComputedStyle(el);
      const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      setGridWidth(Math.max(100, Math.floor(width)));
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
      if (resizeRafRef.current !== null) window.cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    };
  }, []);

  useEffect(() => {
    const el = headerWrapRef.current;
    if (!el) return setHeaderOffset(0);
    const update = () => setHeaderOffset((prev) => (prev === el.offsetHeight ? prev : el.offsetHeight));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { rowHeight, gap } = useMemo(() => getDensityConfig(density, gridWidth), [density, gridWidth]);

  const fullLayout = useMemo(() => {
    if (!skeleton || skeleton.header.mode !== 'full') return null;
    return buildTimelineGeometryLayout(skeleton.header.buckets, skeleton.ratios, gridWidth, rowHeight, gap, HEADER_HEIGHT, BUCKET_GAP);
  }, [skeleton, gridWidth, rowHeight, gap]);

  const skeletonIds = skeleton?.header.mode === 'full' ? skeleton.ids : null;
  const idToIndex = useMemo(() => (skeletonIds ? buildIdIndexMap(skeletonIds) : new Map<number, number>()), [skeletonIds]);
  const idToIndexRef = useRef(idToIndex);
  idToIndexRef.current = idToIndex;

  const prevLayoutRef = useRef<{ layout: TimelineGeometryLayout; headerOffset: number; ids: Uint32Array } | null>(null);
  const resizeAnchorRef = useRef<{ anchor: ViewportAnchor; scrollTop: number } | null>(null);
  const applyPendingBucketJump = useCallback((spans: Parameters<typeof bucketScrollTop>[0]) => {
    const key = pendingBucketJumpRef.current;
    if (!key) return false;
    pendingBucketJumpRef.current = null;
    const top = bucketScrollTop(spans, key, headerOffset);
    if (top === null) return false;
    pendingAnchorRef.current = null;
    initialAnchorAppliedForFilterRef.current = filterKey;
    applyScrollTop(top);
    return true;
  }, [filterKey, headerOffset, applyScrollTop]);

  useLayoutEffect(() => {
    const prev = prevLayoutRef.current;
    const lastResize = resizeAnchorRef.current;
    resizeAnchorRef.current = null;
    prevLayoutRef.current = null;
    if (!fullLayout || !skeleton || !scrollRef.current || isYearView) return;
    prevLayoutRef.current = { layout: fullLayout, ids: skeleton.ids, headerOffset };

    if (applyPendingBucketJump(fullLayout.buckets)) return;

    if (initialAnchorRef.current && initialAnchorAppliedForFilterRef.current !== filterKey) {
      initialAnchorAppliedForFilterRef.current = filterKey;
      const targetCanvasY = resolveAnchorCanvasY(fullLayout, idToIndex, initialAnchorRef.current);
      if (targetCanvasY !== null) {
        pendingAnchorRef.current = null;
        applyScrollTop(headerOffset + targetCanvasY);
        return;
      }
    }

    // Use the last committed position. The browser may already have clamped
    // scrollTop to the shorter canvas by the time this effect runs.
    let anchor = pendingAnchorRef.current;
    const reflow = !anchor && prev && prev.ids === skeleton.ids;
    if (reflow) {
      const target = timelineReflowTarget(lastResize, scrollTop, prev.headerOffset, atEndRef.current,
        y => captureViewportAnchor(prev.layout, prev.ids, y));
      if (target === 'end') return applyScrollTop(scrollRange.current.toLogical(
        scrollRef.current.scrollHeight - scrollRef.current.clientHeight));
      anchor = target;
    }
    if (!anchor) return;
    pendingAnchorRef.current = null;
    const targetCanvasY = resolveAnchorCanvasY(fullLayout, idToIndex, anchor);
    if (targetCanvasY !== null) {
      const nextTop = headerOffset + targetCanvasY;
      if (scrollRange.current.compressed || Math.abs(scrollRef.current.scrollTop - nextTop) > 1) applyScrollTop(nextTop);
      if (reflow) resizeAnchorRef.current = { anchor, scrollTop: logicalTop(scrollRef.current) };
    }
  }, [fullLayout, skeleton, idToIndex, headerOffset, viewportHeight, filterKey, isYearView, applyScrollTop, applyPendingBucketJump]);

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
      const curTop = logicalTop(scrollRef.current);
      if (rowTopAbs < curTop + 16 || rowBottomAbs > curTop + viewportHeight - 16) {
        const centerCanvasY = resolveMediaCenterCanvasY(fullLayout, idToIndex, revealMedia.id, viewportHeight);
        if (centerCanvasY !== null) applyScrollTop(headerOffset + centerCanvasY);
      }
    }

    setHighlightedId(revealMedia.id);
    clearTimer(highlightTimerRef);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId(null);
      highlightTimerRef.current = null;
    }, 1400);
  }, [revealMedia, fullLayout, idToIndex, headerOffset, viewportHeight, applyScrollTop]);

  useEffect(() => {
    if (!inlineMutation) return;

    const updateFallbackPages = (mapEntry: (k: string, list: MediaItem[]) => MediaItem[] | null) => {
      setFallbackPagesMap((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Map<string, MediaItem[]>();
        for (const [k, list] of prev.entries()) {
          const updated = mapEntry(k, list);
          if (updated) {
            changed = true;
            next.set(k, updated);
          } else {
            next.set(k, list);
          }
        }
        return changed ? next : prev;
      });
    };

    if (inlineMutation.type === 'patch' && inlineMutation.patch) {
      const patch = inlineMutation.patch;
      setItemsById((prev) => {
        const cur = prev.get(inlineMutation.id);
        if (!cur) return prev;
        const next = new Map(prev);
        next.set(inlineMutation.id, { ...cur, ...patch });
        return next;
      });

      if (patch.mtimeMs !== undefined) sharedSmallThumbCache.invalidateMedia(inlineMutation.id);

      if (patch.width !== undefined && patch.height !== undefined) {
        const w = patch.width;
        const h = patch.height;
        setSkeleton((prev) =>
          prev?.header.mode === 'full'
            ? mutateFullSkeleton(prev, fullLayout, scrollRef.current && logicalTop(scrollRef.current), headerOffset, idToIndexRef.current, pendingAnchorRef, {
                type: 'patch', id: inlineMutation.id, width: w, height: h,
              })
            : prev,
        );
      }

      updateFallbackPages((_k, list) => {
        let hit = false;
        const mapped = list.map((it) => {
          if (it.id === inlineMutation.id) {
            hit = true;
            return { ...it, ...patch };
          }
          return it;
        });
        return hit ? mapped : null;
      });
      return;
    }

    if (inlineMutation.type === 'remove') {
      const removed = itemsByIdRef.current.get(inlineMutation.id) ??
        [...fallbackPagesMapRef.current.values()].find(rows => rows.some(r => r.id === inlineMutation.id))
          ?.find(r => r.id === inlineMutation.id) ?? inlineMutation.removedItem;
      const removedMediaType = removed?.mediaType;
      if (removed && skeleton?.header.mode === 'fallback') {
        const key = timelineGroupKey(removed, apiGroupBy);
        const previousCount = skeleton.header.buckets.find(b => b.bucket === key)?.count ?? 0;
        selectionRequestRef.current?.abort();
        const cache = fallbackMonthSelectionsRef.current;
        const ids = cache.get(key);
        if (ids) cache.set(key, ids.filter(id => id !== inlineMutation.id));
        for (const [page, request] of fallbackInFlightRef.current) {
          if (!page.startsWith(key + '/')) continue;
          request.abort();
          fallbackInFlightRef.current.delete(page);
        }
        for (const page of fallbackMeasuredHeightsRef.current.keys()) {
          if (page.startsWith(key + '/')) fallbackMeasuredHeightsRef.current.delete(page);
        }
        setFallbackPagesMap(prev => removeFromFallbackPages(prev, key, previousCount, inlineMutation.id));
        // Page keys can stay identical even though their offsets now point at different items.
        setRetryPage(n => n + 1);
      }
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
          return mutateFullSkeleton(prev, fullLayout, scrollRef.current && logicalTop(scrollRef.current), headerOffset, idToIndexRef.current, pendingAnchorRef, {
            type: 'remove', id: inlineMutation.id, mediaType: removedMediaType,
          });
        }
        return removed ? removeFallbackItem(prev, removed, apiGroupBy) : prev;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlineMutation?.seq]);

  useEffect(() => {
    fallbackMonthSelectionsRef.current.clear();
    selectionRequestRef.current?.abort();
    fetchGenRef.current += 1;
    lastAnchorBucketRef.current = null;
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
      onBucketsLoaded?.(built.skeleton.header.buckets, filterRef.current, apiGroupBy);
      return;
    }

    setIndexError(false);
    setPageError(false);
    const isFilterChanged = prevFilterKeyRef.current !== filterKey;
    const isGroupByChanged = prevApiGroupByRef.current !== apiGroupBy;
    prevFilterKeyRef.current = filterKey;
    prevApiGroupByRef.current = apiGroupBy;

    if (isFilterChanged) {
      pendingResetScrollRef.current = true;
      initialAnchorAppliedForFilterRef.current = null;
      pendingAnchorRef.current = null;
      pendingBucketJumpRef.current = null;
      staleMetaIdsRef.current.clear();
      missingMetaIdsRef.current.clear();
      sharedSmallThumbCache.abortAllInFlight();
      setSkeleton(null);
      setLoadingIndex(true);
      setItemsById(new Map());
      setFallbackPagesMap(new Map());
      staleFallbackKeysRef.current.clear();
      fallbackMeasuredHeightsRef.current.clear();
    } else if (isGroupByChanged) {
      setFallbackPagesMap(new Map());
      staleFallbackKeysRef.current.clear();
      fallbackMeasuredHeightsRef.current.clear();
      if (!isYearView && fullLayout && skeleton && committedFilterKeyRef.current === filterKey && scrollRef.current) {
        missingMetaIdsRef.current.clear();
        if (!pendingAnchorRef.current && !pendingBucketJumpRef.current) {
          pendingAnchorRef.current = captureViewportAnchor(fullLayout, skeleton.ids, Math.max(0, logicalTop(scrollRef.current) - headerOffset));
        }
      }
    } else if (!isYearView && fullLayout && skeleton && committedFilterKeyRef.current === filterKey && scrollRef.current) {
      missingMetaIdsRef.current.clear();
      if (!pendingAnchorRef.current && !pendingBucketJumpRef.current) {
        pendingAnchorRef.current = captureViewportAnchor(fullLayout, skeleton.ids, Math.max(0, logicalTop(scrollRef.current) - headerOffset));
      }
    }

    const { signal } = filterAbortRef.current;
    const activeFilter = filterRef.current;
    const timing = { start: performance.now(), ready: false };
    firstThumb.current = timing;

    api
      .getTimelineSkeleton(activeFilter, signal, apiGroupBy)
      .then((res) => {
        if (signal.aborted) return;
        timing.ready = true;
        if (res.header.locked) {
          handleLocked();
          return;
        }
        lockedNotifiedFilterRef.current = null;
        committedFilterKeyRef.current = filterKey;
        if (!res.header.totalCount) firstThumb.current = null;
        setSkeleton(res);
        onTotalCountChange?.(res.header.totalCount);
        onBucketsLoaded?.(res.header.buckets, activeFilter, apiGroupBy);
        setLoadingIndex(false);

        if (pendingResetScrollRef.current) {
          pendingResetScrollRef.current = false;
          if (!initialAnchorRef.current && scrollRef.current) applyScrollTop(0);
        } else if (!isGroupByChanged) {
          if (res.header.mode === 'full') {
            staleMetaIdsRef.current = new Set(itemsByIdRef.current.keys());
          } else {
            staleFallbackKeysRef.current = new Set(fallbackPagesMapRef.current.keys());
            fallbackMeasuredHeightsRef.current.clear();
          }
          setRetryPage((n) => n + 1);
        }
      })
      .catch((err) => {
        if ((err as Error).name === 'AbortError' || signal.aborted) return;
        if (err instanceof ApiHttpError && (err.folderLocked || err.status === 423)) {
          handleLocked();
          return;
        }
        setIndexError(true);
        console.error('Failed loading timeline skeleton:', err);
        setLoadingIndex(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, reloadToken, staticItems, retryIndex, apiGroupBy]);

  useEffect(() => () => {
    filterAbortRef.current?.abort();
    selectionRequestRef.current?.abort();
    abortAllMetaFlights();
    if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
    clearTimer(settleTimerRef);
    clearTimer(mobileThumbTimerRef);
    clearTimer(highlightTimerRef);
    onLoadedItemsChangeRef.current?.([]);
  }, [abortAllMetaFlights]);

  const canvasScrollTop = Math.max(0, scrollTop - headerOffset);
  const minVisibleY = Math.max(0, canvasScrollTop - OVERSCAN_PX);
  const maxVisibleY = canvasScrollTop + viewportHeight + OVERSCAN_PX;

  const skeletonViewport = useMemo(() => {
    if (!fullLayout || !skeleton || skeleton.header.mode !== 'full') return null;
    const strictRows = findVisibleRowRange(fullLayout, canvasScrollTop, canvasScrollTop + viewportHeight);
    const overscanRows = findVisibleRowRange(fullLayout, minVisibleY, maxVisibleY);
    const visibleBuckets = findVisibleBucketRange(fullLayout, minVisibleY, maxVisibleY);
    const spanIndices = (rows: { startRow: number; endRow: number }) => {
      const start = rows.startRow < fullLayout.rowCount ? fullLayout.rowItemStart[rows.startRow] : 0;
      const end = rows.endRow > rows.startRow ? fullLayout.rowItemStart[rows.endRow] : start;
      return [start, end] as const;
    };
    const [visibleStartIdx, visibleEndIdx] = spanIndices(strictRows);
    const [overscanStartIdx, overscanEndIdx] = spanIndices(overscanRows);
    return { strictRows, overscanRows, visibleBuckets, visibleStartIdx, visibleEndIdx, overscanStartIdx, overscanEndIdx };
  }, [fullLayout, skeleton, canvasScrollTop, viewportHeight, minVisibleY, maxVisibleY]);

  useEffect(() => {
    if (!onAnchorChangeRef.current || !fullLayout || !skeleton || !isFullSkeletonMode) return;
    const now = performance.now();
    if (now - lastAnchorReportTsRef.current < 160 && !scrubberActive) return;
    const anchor = captureViewportAnchor(fullLayout, skeleton.ids, canvasScrollTop);
    if (!anchor || anchor.mediaId === lastReportedAnchorIdRef.current) return;
    lastReportedAnchorIdRef.current = anchor.mediaId;
    lastAnchorReportTsRef.current = now;
    onAnchorChangeRef.current(anchor);
  }, [fullLayout, skeleton, isFullSkeletonMode, canvasScrollTop, scrubberActive]);

  useEffect(() => {
    if (staticItems || isYearView || !isFullSkeletonMode || !skeleton || !skeletonViewport || committedFilterKeyRef.current !== filterKey) return;
    const totalCount = skeleton.ids.length;
    if (totalCount === 0) return;

    const centerIndex = Math.floor((skeletonViewport.visibleStartIdx + skeletonViewport.visibleEndIdx) / 2);
    sharedSmallThumbCache.setViewportCenter(centerIndex);

    const plan = computeTimelineFetchPlan({
      visibleStartIdx: skeletonViewport.visibleStartIdx,
      visibleEndIdx: skeletonViewport.visibleEndIdx,
      totalCount,
      direction: scrollDirectionRef.current,
      isScrubbing: scrubberActive,
      isFastScrolling,
    });

    if (!plan.shouldFetch) {
      abortMetaFlights(activeMetaFlightsRef.current, inFlightMetaIdsRef.current, [
        skeletonViewport.overscanStartIdx,
        skeletonViewport.overscanEndIdx,
      ]);
      sharedSmallThumbCache.abortOutsideRange(skeletonViewport.overscanStartIdx, skeletonViewport.overscanEndIdx);
      return;
    }

    const [visStart, visEnd] = plan.visibleRange;
    const [preStart, preEnd] = plan.prefetchRange;
    abortMetaFlights(activeMetaFlightsRef.current, inFlightMetaIdsRef.current, [preStart, preEnd]);
    sharedSmallThumbCache.abortOutsideRange(preStart, preEnd);

    const gen = fetchGenRef.current;
    const activeFilter = filterRef.current;
    const currentItems = itemsByIdRef.current;
    const staleSet = staleMetaIdsRef.current;
    const missingSet = missingMetaIdsRef.current;
    const freshLoaded =
      staleSet.size === 0 && missingSet.size === 0
        ? currentItems
        : { has: (id: number) => missingSet.has(id) || (currentItems.has(id) && !staleSet.has(id)) };

    const orderedChunks = [
      ...collectMissingIdChunks(skeleton.ids, visStart, visEnd, freshLoaded as ReadonlyMap<number, MediaItem>, inFlightMetaIdsRef.current),
      ...collectMissingIdChunks(skeleton.ids, preStart, preEnd, freshLoaded as ReadonlyMap<number, MediaItem>, inFlightMetaIdsRef.current),
    ];
    const budgets = getAdaptiveClientBudgets();

    for (const chunkIds of orderedChunks) {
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
      const flight: ActiveMetaFlight = { controller, ids: uniqueChunk, minIndex: minIdx, maxIndex: maxIdx };
      activeMetaFlightsRef.current.add(flight);

      api
        .getTimelineItemsByIds(uniqueChunk, activeFilter, controller.signal)
        .then((res) => {
          if (controller.signal.aborted || gen !== fetchGenRef.current) return;
          for (const id of uniqueChunk) staleMetaIdsRef.current.delete(id);
          const returnedById = new Map<number, MediaItem>(res.items.map((it) => [it.id, it]));

          setItemsById((prev) => {
            const next = new Map(prev);
            for (const id of uniqueChunk) {
              const fresh = returnedById.get(id);
              if (fresh) {
                missingMetaIdsRef.current.delete(id);
                const old = next.get(id);
                if (old && old.mtimeMs !== fresh.mtimeMs) sharedSmallThumbCache.invalidateMedia(id);
                next.set(id, fresh);
              } else {
                next.delete(id);
                if (missingMetaIdsRef.current.size < 2000) missingMetaIdsRef.current.add(id);
              }
            }
            const protectedIds = new Set<number>();
            for (let i = preStart; i < preEnd; i++) protectedIds.add(skeleton.ids[i]);
            evictFurthestMetadata(next, idToIndex, centerIndex, budgets.metadataMaxEntries, protectedIds);
            return next;
          });

          if (useBatchThumbCache && res.items.length > 0) {
            sharedSmallThumbCache.requestBatch(
              res.items.map((it) => ({ id: it.id, mtimeMs: it.mtimeMs, timelineIndex: idToIndex.get(it.id) ?? centerIndex })),
              { persist: !shareToken && !activeFilter.trashedOnly },
            );
          }
        })
        .catch((err) => {
          if (controller.signal.aborted || gen !== fetchGenRef.current) return;
          if (err instanceof ApiHttpError && (err.folderLocked || err.status === 423)) {
            handleLocked();
            return;
          }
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

    if (useBatchThumbCache) {
      const thumbBatch: Array<{ id: number; mtimeMs?: number; timelineIndex: number }> = [];
      const appendThumbRange = (start: number, end: number, skipStart = -1, skipEnd = -1) => {
        for (let i = start; i < end; i++) {
          if (i >= skipStart && i < skipEnd) continue;
          const id = skeleton.ids[i];
          const it = currentItems.get(id);
          if (it) thumbBatch.push({ id, mtimeMs: it.mtimeMs, timelineIndex: i });
        }
      };
      appendThumbRange(visStart, visEnd);
      appendThumbRange(preStart, preEnd, visStart, visEnd);
      if (thumbBatch.length > 0) {
        sharedSmallThumbCache.requestBatch(thumbBatch, { persist: !shareToken && !activeFilter.trashedOnly });
      }
    }
  }, [staticItems, isYearView, isFullSkeletonMode, skeleton, skeletonViewport, idToIndex, scrubberActive, isFastScrolling, useBatchThumbCache, retryPage]);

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
            layout = computeJustifiedLayout(items, gridWidth, rowHeight, gap, justifyLast);
            fallbackLayoutCacheRef.current.set(items, { key: cacheKey, layout });
          }
          fallbackMeasuredHeightsRef.current.set(key, { geometry: layoutGeomKey, height: layout.totalHeight });
        }

        const measured = fallbackMeasuredHeightsRef.current.get(key);
        const bodyHeight =
          layout?.totalHeight ??
          (measured?.geometry === layoutGeomKey ? measured.height : undefined) ??
          estimateFallbackPageBodyHeight(bucket, count, gridWidth, rowHeight, gap);
        const headerHeight = page === 0 ? HEADER_HEIGHT : 0;
        const height = headerHeight + bodyHeight + (page === pageCount - 1 ? BUCKET_GAP : gap);
        const entry = { key, bucket, offset, headerHeight, top: currentTop, height, layout, items: items ?? null };
        currentTop += height;
        return entry;
      });
    });
  }, [isFullSkeletonMode, skeleton, fallbackPagesMap, gridWidth, rowHeight, gap]);

  const prevFallbackRef = useRef<{
    pages: typeof fallbackBucketPositions;
    headerOffset: number;
    filterKey: string;
    anchor?: ReturnType<typeof captureFallbackAnchor>;
    scrollTop?: number;
  } | null>(null);
  useLayoutEffect(() => {
    const prev = prevFallbackRef.current;
    prevFallbackRef.current = null;
    const scroller = scrollRef.current;
    if (!scroller || isYearView || !fallbackBucketPositions.length) return;
    const next = { pages: fallbackBucketPositions, headerOffset, filterKey };
    prevFallbackRef.current = next;
    if (applyPendingBucketJump(next.pages)) return;
    if (!prev || prev.filterKey !== filterKey) return;
    const anchor = timelineReflowTarget(prev, scrollTop, prev.headerOffset, atEndRef.current,
      y => captureFallbackAnchor(prev.pages, y));
    if (anchor === 'end') return applyScrollTop(scrollRange.current.toLogical(scroller.scrollHeight - scroller.clientHeight));
    if (!anchor) return;
    const target = resolveFallbackAnchorY(next.pages, anchor);
    if (target === null) return;
    const nextTop = headerOffset + target;
    if (scrollRange.current.compressed || Math.abs(scroller.scrollTop - nextTop) >= 1) applyScrollTop(nextTop);
    prevFallbackRef.current = { ...next, anchor, scrollTop: logicalTop(scroller) };
  }, [fallbackBucketPositions, headerOffset, viewportHeight, filterKey, isYearView, applyScrollTop, applyPendingBucketJump]);

  const visibleFallbackEntries = useMemo(
    () => (isFullSkeletonMode ? [] : fallbackBucketPositions.filter((bp) => bp.top + bp.height >= minVisibleY && bp.top <= maxVisibleY)),
    [isFullSkeletonMode, fallbackBucketPositions, minVisibleY, maxVisibleY],
  );
  const visibleFallbackKeys = useMemo(() => visibleFallbackEntries.map((v) => v.key).join(','), [visibleFallbackEntries]);

  const fallbackScrollMetaRef = useRef({ canvasScrollTop: 0, viewportHeight: 700, positions: fallbackBucketPositions });
  fallbackScrollMetaRef.current = { canvasScrollTop, viewportHeight, positions: fallbackBucketPositions };

  useEffect(() => {
    if (staticItems || isFullSkeletonMode || !visibleFallbackKeys || scrubberActive || isFastScrolling || committedFilterKeyRef.current !== filterKey) return;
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
      if ((fallbackPagesMapRef.current.has(bKey) && !staleFallbackKeysRef.current.has(bKey)) || fallbackInFlightRef.current.has(bKey)) continue;
      const ctrl = new AbortController();
      fallbackInFlightRef.current.set(bKey, ctrl);
      const [month, offset] = bKey.split('/');
      api
        .getBucketMedia(month, activeFilter, ctrl.signal, { offset: Number(offset) })
        .then((res) => {
          if (ctrl.signal.aborted || gen !== fetchGenRef.current) return;
          fallbackInFlightRef.current.delete(bKey);
          staleFallbackKeysRef.current.delete(bKey);
          setFallbackPagesMap((prev) => {
            const next = new Map(prev);
            next.set(bKey, res.items);
            if (next.size > FALLBACK_MAX_CACHED_PAGES) {
              const { canvasScrollTop: curTop, viewportHeight: curVh, positions } = fallbackScrollMetaRef.current;
              const centerY = curTop + curVh / 2;
              const posByKey = new Map(positions.map((bp) => [bp.key, bp.top + bp.height / 2]));
              const evictable = Array.from(next.keys())
                .filter((k) => !keepSet.has(k))
                .sort((a, b) => Math.abs((posByKey.get(b) ?? 0) - centerY) - Math.abs((posByKey.get(a) ?? 0) - centerY));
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
          if (err instanceof ApiHttpError && (err.folderLocked || err.status === 423)) {
            handleLocked();
            return;
          }
          if ((err as Error).name !== 'AbortError') {
            setPageError(true);
            console.warn(`Failed fetching fallback bucket ${bKey}:`, err);
          }
        });
    }
  }, [staticItems, isFullSkeletonMode, visibleFallbackKeys, scrubberActive, isFastScrolling, retryPage, filterKey, reloadToken]);

  const bucketSpans: ReadonlyArray<{ bucket: TimelineBucket; top: number; height: number }> = useMemo(
    () => (isFullSkeletonMode && fullLayout ? fullLayout.buckets : fallbackBucketPositions),
    [isFullSkeletonMode, fullLayout, fallbackBucketPositions],
  );

  const totalCanvasHeight = useMemo(() => {
    if (isFullSkeletonMode && fullLayout) return fullLayout.totalHeight;
    if (fallbackBucketPositions.length === 0) return 0;
    const last = fallbackBucketPositions[fallbackBucketPositions.length - 1];
    return last.top + last.height;
  }, [isFullSkeletonMode, fullLayout, fallbackBucketPositions]);

  const range = useMemo(() => timelineScrollRange(isYearView ? 0 : totalCanvasHeight, viewportHeight, headerOffset),
    [isYearView, totalCanvasHeight, viewportHeight, headerOffset]);
  scrollRange.current = range;
  const canvasOffset = range.compressed ? scroll.top - scroll.native : 0;
  const canvasOffsetRef = useRef(canvasOffset);
  canvasOffsetRef.current = canvasOffset;

  const orderedLoadedItems = useMemo(() => {
    if (isFullSkeletonMode && skeleton) return Array.from(itemsById.values());
    const out: MediaItem[] = [];
    for (const bp of fallbackBucketPositions) if (bp.items) out.push(...bp.items);
    return out;
  }, [isFullSkeletonMode, skeleton, itemsById, fallbackBucketPositions]);

  useEffect(() => {
    onLoadedItemsChange?.(orderedLoadedItems);
  }, [orderedLoadedItems, onLoadedItemsChange]);

  const collectFallbackSelection = useCallback(async (months: string[] | null, apply: (ids: number[]) => void) => {
    selectionRequestRef.current?.abort();
    const controller = new AbortController();
    selectionRequestRef.current = controller;
    const { signal } = controller;
    const ids: number[] = [];
    try {
      const res = await api.getTimelineSelection(
        filterRef.current,
        months ? [months[0], months[months.length - 1]] : undefined,
        signal, apiGroupBy,
      );
      if (signal.aborted) return;
      for (const page of res.buckets) {
        fallbackMonthSelectionsRef.current.set(page.bucket, page.ids);
        for (const id of page.ids) ids.push(id);
      }
      setSelectionError('');
      apply(ids);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiHttpError && (error.folderLocked || error.status === 423)) handleLocked();
      else setSelectionError((error as Error).message);
    } finally {
      if (selectionRequestRef.current === controller) selectionRequestRef.current = null;
    }
  }, [apiGroupBy, handleLocked]);

  const getContiguousLoadedRun = useCallback(
    (item: MediaItem): MediaItem[] => {
      if (staticItems) return staticItems;
      const expand = (len: number, at: number, hasAt: (i: number) => MediaItem | MediaItem[] | undefined): MediaItem[] => {
        let lo = at;
        let hi = at;
        while (lo > 0 && hasAt(lo - 1)) lo--;
        while (hi < len - 1 && hasAt(hi + 1)) hi++;
        const out: MediaItem[] = [];
        for (let i = lo; i <= hi; i++) {
          const val = hasAt(i);
          if (Array.isArray(val)) out.push(...val);
          else if (val) out.push(val);
        }
        return out.length > 0 ? out : [item];
      };
      if (isFullSkeletonMode && skeleton) {
        const idx = idToIndex.get(item.id);
        if (idx === undefined) return [item];
        const map = itemsByIdRef.current;
        return expand(skeleton.ids.length, idx, (i) => map.get(skeleton.ids[i]));
      }
      const pageIdx = fallbackBucketPositions.findIndex((page) => page.items?.some((row) => row.id === item.id));
      if (pageIdx === -1) return [item];
      return expand(fallbackBucketPositions.length, pageIdx, (i) => fallbackBucketPositions[i].items ?? undefined);
    },
    [staticItems, isFullSkeletonMode, skeleton, idToIndex, fallbackBucketPositions],
  );

  const orderedLoadedItemsRef = useRef(orderedLoadedItems);
  orderedLoadedItemsRef.current = orderedLoadedItems;

  useEffect(() => {
    if (!keyboardSelectionEnabled || shareToken || browseOnly) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.isComposing || e.defaultPrevented || target?.isContentEditable || target?.closest('input, textarea, select, [role="textbox"]') ||
          document.querySelector('[role="dialog"], [role="menu"]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && buckets.length) {
        e.preventDefault();
        if (e.repeat) return;
        if (isFullSkeletonMode && skeleton) onSelectMultiple(Array.from(skeleton.ids), true);
        else void collectFallbackSelection(null, (ids) => onSelectMultiple(ids, true));
      } else if (onSelectionKey && selectedIds.size && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey &&
          /^(f|[0-5]|x|c|enter)$/i.test(e.key)) {
        const key = e.key.toLowerCase();
        if (key === 'enter' && !target?.closest('[data-media-tile]') && target?.closest('button, a, [role="button"]')) return;
        e.preventDefault();
        if (e.repeat) return;
        const items = orderedLoadedItemsRef.current.filter(item => selectedIds.has(item.id));
        onSelectionKey(key, items, items.length ? getContiguousLoadedRun(items[0]) : []);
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
  }, [keyboardSelectionEnabled, shareToken, browseOnly, buckets.length, isFullSkeletonMode, skeleton, collectFallbackSelection, selectedIds, onSelectionKey, getContiguousLoadedRun, onSelectMultiple, onClearSelection]);

  const loadSelectionOrder = useCallback<SelectionOrderLoader>(async (signal,selected) => {
    const known = orderedLoadedItemsRef.current.filter(item => selected.has(item.id));
    const keys = new Set(known.map(item => timelineGroupKey(item,apiGroupBy)));
    const endpoints = buckets.filter(bucket => keys.has(bucket.bucket));
    // Endpoints can outlive cached pages. Ask for the whole order if one of
    // their buckets is no longer known, otherwise only fetch the span.
    const span = known.length === selected.size && endpoints.length && endpoints.length === keys.size
      ? buckets.slice(buckets.indexOf(endpoints[0]),buckets.indexOf(endpoints[endpoints.length-1])+1)
      : buckets;
    if (!span.length || committedFilterKeyRef.current !== filterKey) throw new Error('时间线正在刷新，请稍后再试');
    const result = await api.getTimelineSelection(filterRef.current,[span[0].bucket,span[span.length-1].bucket],signal,apiGroupBy);
    if (result.buckets.length !== span.length || result.buckets.some((page,i) =>
      page.bucket !== span[i].bucket || page.ids.length !== span[i].count)) {
      throw new Error('时间线已变化，请刷新后重新选择');
    }
    return result.buckets.flatMap(page => page.ids);
  },[apiGroupBy,buckets,filterKey]);

  useEffect(() => {
    if (shareToken || !onOrderedIdsChange) return;
    if (isFullSkeletonMode && skeleton) {
      onOrderedIdsChange(skeleton.ids);
    } else {
      onOrderedIdsChange(orderedLoadedItems.map((it) => it.id),staticItems ? undefined : loadSelectionOrder);
    }
  }, [shareToken, onOrderedIdsChange, isFullSkeletonMode, skeleton, orderedLoadedItems,staticItems,loadSelectionOrder]);
  useEffect(() => () => onOrderedIdsChange?.([]),[onOrderedIdsChange]);

  const handleSelectTile = useCallback(
    (id: number, shiftKey: boolean) => {
      if (isFullSkeletonMode && skeleton) {
        onToggleSelect(id, shiftKey, shiftKey ? Array.from(skeleton.ids) : []);
        return;
      }
      const loaded = orderedLoadedItemsRef.current;
      const target = loaded.find(it => it.id === id);
      const targetBucket = target ? timelineGroupKey(target, apiGroupBy) : null;
      if (shiftKey && !staticItems && targetBucket) {
        const anchorBucket = lastAnchorBucketRef.current;
        const aIdx = anchorBucket ? buckets.findIndex((b) => b.bucket === anchorBucket) : -1;
        const bIdx = buckets.findIndex((b) => b.bucket === targetBucket);
        const range =
          aIdx !== -1 && bIdx !== -1
            ? buckets.slice(Math.min(aIdx, bIdx), Math.max(aIdx, bIdx) + 1).map((b) => b.bucket)
            : [targetBucket];
        lastAnchorBucketRef.current = targetBucket;
        void collectFallbackSelection(range, (ids) => onToggleSelect(id, true, ids));
        return;
      }
      if (targetBucket) lastAnchorBucketRef.current = targetBucket;
      selectionRequestRef.current?.abort();
      onToggleSelect(id, shiftKey, loaded.map((it) => it.id));
    },
    [isFullSkeletonMode, skeleton, onToggleSelect, staticItems, buckets, collectFallbackSelection, apiGroupBy],
  );

  const handleOpenTile = useCallback((item: MediaItem) => onOpenLightbox(item, getContiguousLoadedRun(item)), [onOpenLightbox, getContiguousLoadedRun]);
  const handleContextMenuTile = useCallback((e: React.MouseEvent, item: MediaItem) => onContextMenuTile?.(e, item, getContiguousLoadedRun(item)), [onContextMenuTile, getContiguousLoadedRun]);

  const yearMarkers = useMemo(() => {
    const seen = new Set<string>();
    const all: Array<{ year: string; fraction: number }> = [];
    if (totalCanvasHeight <= 0) return all;
    for (const span of bucketSpans) {
      const y = span.bucket.bucket.startsWith('0000~') ? '不详' : span.bucket.bucket.slice(0, 4);
      if (!seen.has(y)) {
        seen.add(y);
        all.push({ year: y, fraction: span.top / totalCanvasHeight });
      }
    }
    if (all.length <= 1) return all;
    const minGapFraction = 0.048;
    const last = all[all.length - 1];
    const out = [all[0]];
    for (let i = 1; i < all.length - 1; i++) {
      if (all[i].fraction - out[out.length - 1].fraction >= minGapFraction && last.fraction - all[i].fraction >= minGapFraction) {
        out.push(all[i]);
      }
    }
    if (last.fraction - out[out.length - 1].fraction >= 0.025) out.push(last);
    return out;
  }, [bucketSpans, totalCanvasHeight]);

  const yearOverviewGroups = useMemo(() => (skeleton && isYearView ? buildYearOverviewGroups(skeleton) : []), [skeleton, isYearView]);
  const quickJumpYears = useMemo(() => buildQuickJumpIndex(buckets), [buckets]);
  const fallbackHeaders = useMemo(() => fallbackBucketPositions.filter(page => page.offset === 0), [fallbackBucketPositions]);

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
    const hit = activeBucketHeader(fallbackHeaders, canvasScrollTop, HEADER_HEIGHT);
    if (!hit) return null;
    return {
      bucket: hit.span.bucket.bucket,
      count: hit.span.bucket.count,
      headerPassed: hit.headerPassed,
      itemStart: 0,
      itemEnd: 0,
    };
  }, [isYearView, buckets.length, isFullSkeletonMode, fullLayout, canvasScrollTop, fallbackHeaders]);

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
      const top = bucketScrollTop(bucketSpans, targetBucket, headerOffset);
      if (top !== null) applyScrollTop(top);
    },
    [bucketSpans, headerOffset, applyScrollTop],
  );

  const handleSwitchGranularity = useCallback(
    (next: TimelineGranularity) => {
      if (next === activeGranularity) return;
      if (!isYearView && fullLayout && skeleton && scrollRef.current) {
        pendingAnchorRef.current = captureViewportAnchor(fullLayout, skeleton.ids, Math.max(0, logicalTop(scrollRef.current) - headerOffset));
      }
      setActiveGranularity(next);
    },
    [activeGranularity, isYearView, fullLayout, skeleton, headerOffset, setActiveGranularity],
  );

  const handleDrillDownFromYear = useCallback(
    (bucket: string, firstMediaId: number) => {
      pendingBucketJumpRef.current = bucket;
      if (firstMediaId > 0) pendingAnchorRef.current = { mediaId: firstMediaId, fallbackIds: [], offsetInRow: 0 };
      setActiveGranularity('month');
    },
    [setActiveGranularity],
  );

  const handleOpenYearGroup = useCallback(
    (group: YearOverviewGroup) => {
      const targetBucket = group.months[0]?.bucket;
      if (targetBucket) handleDrillDownFromYear(targetBucket, group.firstMediaId);
      else setActiveGranularity('month');
    },
    [handleDrillDownFromYear, setActiveGranularity],
  );

  const scrollFraction = useMemo(() => computeScrollFraction(canvasScrollTop, totalCanvasHeight, viewportHeight), [canvasScrollTop, totalCanvasHeight, viewportHeight]);

  const resolveRailLabel = (clientY: number, railEl: HTMLDivElement | null) => {
    if (!railEl || totalCanvasHeight <= 0) return null;
    const rect = railEl.getBoundingClientRect();
    if (rect.height <= 0) return null;
    const frac = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    const y = Math.min(rect.height - 20, Math.max(12, clientY - rect.top));

    if (isFullSkeletonMode && fullLayout) {
      const hit = resolveScrubberTarget(fullLayout, frac, viewportHeight);
      return hit ? { targetCanvasY: hit.targetCanvasY, bucket: hit.span.bucket.bucket, count: hit.span.bucket.count, y } : null;
    }
    if (fallbackBucketPositions.length === 0) return null;
    const targetCanvasY = frac * Math.max(0, totalCanvasHeight - viewportHeight);
    const target =
      fallbackBucketPositions.find((bp) => bp.top + bp.height >= targetCanvasY) ??
      fallbackBucketPositions[fallbackBucketPositions.length - 1];
    return { targetCanvasY: target.top, bucket: target.bucket.bucket, count: target.bucket.count, y };
  };

  const jumpToRailPosition = (clientY: number, railEl: HTMLDivElement | null = railRef.current) => {
    const resolved = resolveRailLabel(clientY, railEl);
    if (!resolved) return;
    applyScrollTop(headerOffset + resolved.targetCanvasY);
    setScrubberLabel({ bucket: resolved.bucket, count: resolved.count, y: resolved.y });
  };

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const sample = recordScrollSample(velocityRef.current, logicalTop(e.currentTarget), performance.now(), viewportHeight);
      scrollDirectionRef.current = sample.direction;

      if (gridWidth < 640) {
        setMobileThumbVisible(true);
        clearTimer(mobileThumbTimerRef);
        mobileThumbTimerRef.current = window.setTimeout(() => {
          mobileThumbTimerRef.current = null;
          setMobileThumbVisible(false);
        }, 1400);
      }

      if (sample.isFastScrolling) {
        setIsFastScrolling(true);
        clearTimer(settleTimerRef);
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = null;
          setIsFastScrolling(false);
        }, 80);
      } else if (sample.screensPerSec < 1.2 && settleTimerRef.current !== null) {
        clearTimer(settleTimerRef);
        setIsFastScrolling(false);
      }

      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        // A native height clamp can fire before ResizeObserver commits the new layout.
        if (scrollRef.current?.clientHeight === viewportHeight) rememberScroll(scrollRef.current);
      });
    },
    [viewportHeight, gridWidth, rememberScroll],
  );

  const canSelect = !shareToken && !browseOnly;
  const selectionMode = canSelect && (selectionModeOverride || selectedIds.size > 0);
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const fullLayoutRef = useRef(fullLayout);
  fullLayoutRef.current = fullLayout;
  const skeletonRef = useRef(skeleton);
  skeletonRef.current = skeleton;
  const fallbackPositionsRef = useRef(fallbackBucketPositions);
  fallbackPositionsRef.current = fallbackBucketPositions;
  const onReplaceSelectionRef = useRef(onReplaceSelection);
  onReplaceSelectionRef.current = canSelect ? onReplaceSelection : undefined;

  const { marqueeRect, handleMouseDownMarquee } = useTimelineMarquee({
    scrollRef, canvasRef, canvasOffsetRef, shareToken, selectedIdsRef, onReplaceSelectionRef, fullLayoutRef, skeletonRef, fallbackPositionsRef,
  });

  const handleDragStartItem = useCallback((e: React.DragEvent, id: number) => {
    const sel = selectedIdsRef.current;
    const ids = sel.has(id) && sel.size > 0 ? Array.from(sel) : [id];
    e.dataTransfer.setData('application/x-lumina-media-ids', JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'copyMove';
  }, []);

  const renderedSkeletonRows = useMemo(() => {
    if (!isFullSkeletonMode || !fullLayout || !skeleton || !skeletonViewport) return [];
    const { startRow, endRow } = skeletonViewport.overscanRows;
    const boxes: ReturnType<typeof materializeRowBoxes> = [];
    for (let r = startRow; r < endRow; r++) {
      boxes.push(...materializeRowBoxes(fullLayout, skeleton.ids, skeleton.ratios, r));
    }
    return boxes;
  }, [isFullSkeletonMode, fullLayout, skeleton, skeletonViewport]);

  const renderedSkeletonBuckets = useMemo(() => {
    if (!isFullSkeletonMode || !fullLayout || !skeletonViewport) return [];
    return fullLayout.buckets.slice(skeletonViewport.visibleBuckets.startBucket, skeletonViewport.visibleBuckets.endBucket);
  }, [isFullSkeletonMode, fullLayout, skeletonViewport]);

  // A search keyboard can leave only a few pixels for the embedded timeline.
  const roomForOverlays = viewportHeight >= 144;
  const showScrubberRail = roomForOverlays && !isYearView && buckets.length > 2;
  const showMobileScrubber = showScrubberRail && totalCanvasHeight > viewportHeight * 1.25;

  return (
    <div className="relative flex-1 min-h-0 flex overflow-clip">
      {roomForOverlays && !isYearView && activeBucketOverlay && (
        <TimelineDateOverlay
          visible={activeBucketOverlay.headerPassed}
          activeBucket={activeBucketOverlay.bucket}
          activeCount={activeBucketOverlay.count}
          isDayMode={activeGranularity === 'day'}
          canSelectGroup={canSelect && isFullSkeletonMode && activeBucketOverlay.itemEnd > activeBucketOverlay.itemStart}
          allGroupSelected={activeOverlayAllSelected}
          onToggleSelectGroup={() => {
            if (!skeleton || !isFullSkeletonMode) return;
            onSelectMultiple(
              Array.from(skeleton.ids.subarray(activeBucketOverlay.itemStart, activeBucketOverlay.itemEnd)),
              !activeOverlayAllSelected,
            );
          }}
          quickJumpYears={quickJumpYears}
          onJumpToBucket={handleJumpToBucket}
        />
      )}

      <div
        ref={scrollRef}
        data-scroll-container="true"
        onLoadCapture={event => {
          const timing = firstThumb.current;
          const image = event.target;
          if (!timing?.ready || !(image instanceof HTMLImageElement) || !image.hasAttribute('data-timeline-thumb')) return;
          const bounds = image.getBoundingClientRect();
          const view = event.currentTarget.getBoundingClientRect();
          if (bounds.bottom <= view.top || bounds.top >= view.bottom) return;
          firstThumb.current = null;
          performance.clearMeasures('lumina.timeline.firstVisibleThumbnail');
          performance.measure('lumina.timeline.firstVisibleThumbnail', { start: timing.start });
        }}
        onMouseDown={isYearView ? undefined : handleMouseDownMarquee}
        onKeyDown={event => {
          // A native animated Home/End can be interrupted when a placeholder
          // resolves mid-flight. Jump once and let reflow pin the endpoint.
          if (!range.compressed || event.defaultPrevented || event.shiftKey || event.altKey ||
              event.ctrlKey || event.metaKey || (event.key !== 'Home' && event.key !== 'End')) return;
          const el = event.currentTarget;
          if (event.target !== el && !canvasRef.current?.contains(event.target as Node)) return;
          if ((event.target as Element).closest('input,textarea,select,[contenteditable="true"]')) return;
          event.preventDefault();
          applyScrollTop(event.key === 'Home' ? 0 : range.toLogical(el.scrollHeight - el.clientHeight));
        }}
        onScroll={handleScroll}
        className="flex-1 min-w-0 overflow-y-auto [overflow-anchor:none] px-3 sm:px-4 lg:px-6 pb-16 select-none"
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
          <div role="alert" className="mt-3 mb-2 px-3.5 py-2 rounded-xl text-xs bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-500/30 text-red-600 dark:text-red-300">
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
              <div key={idx} className="aspect-[4/3] rounded-lg bg-zinc-200 dark:bg-zinc-800" />
            ))}
          </div>
        ) : buckets.length === 0 ? (
          <div className="py-24 flex flex-col items-center justify-center text-center text-zinc-500 dark:text-zinc-400">
            <div className="w-16 h-16 rounded-2xl bg-zinc-100 dark:bg-zinc-800/80 flex items-center justify-center mb-4">
              <Film className="w-7 h-7 text-zinc-400" />
            </div>
            {emptyState ?? <>
              <div className="text-base font-medium text-zinc-700 dark:text-zinc-200">{emptyTitle}</div>
              <div className="text-sm mt-1.5 max-w-sm">{emptySubtitle}</div>
            </>}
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
          <TimelineCanvas
            canvasRef={canvasRef}
            totalCanvasHeight={range.canvasHeight}
            canvasOffset={canvasOffset}
            compressed={range.compressed}
            headerHeight={HEADER_HEIGHT}
            marqueeRect={marqueeRect}
            isFullSkeletonMode={isFullSkeletonMode}
            skeleton={skeleton}
            renderedSkeletonBuckets={renderedSkeletonBuckets}
            renderedSkeletonRows={renderedSkeletonRows}
            visibleFallbackEntries={visibleFallbackEntries}
            itemsById={itemsById}
            selectedIds={selectedIds}
            selectedIdsRef={selectedIdsRef}
            fallbackMonthSelectionsRef={fallbackMonthSelectionsRef}
            highlightedId={highlightedId}
            selectionMode={selectionMode}
            useBatchThumbCache={useBatchThumbCache}
            isDayGranularity={activeGranularity === 'day'}
            shareToken={shareToken}
            viewportTop={canvasScrollTop}
            minVisibleY={minVisibleY}
            maxVisibleY={maxVisibleY}
            hasContextMenu={Boolean(onContextMenuTile)}
            onSelectMultiple={onSelectMultiple}
            onCollectFallbackSelection={collectFallbackSelection}
            onSelectTile={canSelect ? handleSelectTile : undefined}
            onOpenTile={handleOpenTile}
            onContextMenuTile={handleContextMenuTile}
            onDragStartItem={handleDragStartItem}
          />
        )}
      </div>

      <TimelineScrubberOverlays
        showScrubberRail={showScrubberRail}
        railRef={railRef}
        showMobileScrubber={showMobileScrubber}
        mobileRailRef={mobileRailRef}
        scrubberActive={scrubberActive}
        setScrubberActive={setScrubberActive}
        scrubberLabel={scrubberLabel}
        setScrubberLabel={setScrubberLabel}
        scrollFraction={scrollFraction}
        yearMarkers={yearMarkers}
        mobileThumbVisible={mobileThumbVisible}
        setMobileThumbVisible={setMobileThumbVisible}
        jumpToRailPosition={jumpToRailPosition}
        resolveRailLabel={resolveRailLabel}
        showGranularityBar={roomForOverlays && !loadingIndex && !indexError && buckets.length > 0}
        activeGranularity={activeGranularity}
        onSwitchGranularity={handleSwitchGranularity}
      />
    </div>
  );
};
