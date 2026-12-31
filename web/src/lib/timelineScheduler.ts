import type { MediaItem } from './types';

export const FAST_SCROLL_SCREENS_PER_SEC = 2.5;
export const FAST_SCROLL_SETTLE_MS = 80;
export const METADATA_CHUNK_SIZE = 128;

export interface ScrollVelocityTracker {
  lastY: number;
  lastTs: number;
  velocityPxPerSec: number;
  direction: -1 | 0 | 1;
}

export function createScrollVelocityTracker(): ScrollVelocityTracker {
  return {
    lastY: 0,
    lastTs: 0,
    velocityPxPerSec: 0,
    direction: 0,
  };
}

export function recordScrollSample(
  tracker: ScrollVelocityTracker,
  scrollY: number,
  nowMs: number,
  viewportHeight: number,
): {
  velocityPxPerSec: number;
  screensPerSec: number;
  direction: -1 | 0 | 1;
  isFastScrolling: boolean;
} {
  const dt = nowMs - tracker.lastTs;
  const dy = scrollY - tracker.lastY;

  if (tracker.lastTs === 0 || dt <= 0 || dt > 250) {
    tracker.lastY = scrollY;
    tracker.lastTs = nowMs;
    tracker.velocityPxPerSec = 0;
    if (Math.abs(dy) > 1) {
      tracker.direction = dy > 0 ? 1 : -1;
    }
    return {
      velocityPxPerSec: 0,
      screensPerSec: 0,
      direction: tracker.direction,
      isFastScrolling: false,
    };
  }

  const instantVel = (dy / dt) * 1000;
  // Exponential smoothing to ignore single-tick jitter while tracking real flicks
  tracker.velocityPxPerSec = tracker.velocityPxPerSec * 0.45 + instantVel * 0.55;
  if (Math.abs(dy) > 1) {
    tracker.direction = dy > 0 ? 1 : -1;
  }
  tracker.lastY = scrollY;
  tracker.lastTs = nowMs;

  const safeViewport = Math.max(300, viewportHeight);
  const screensPerSec = Math.abs(tracker.velocityPxPerSec) / safeViewport;
  return {
    velocityPxPerSec: tracker.velocityPxPerSec,
    screensPerSec,
    direction: tracker.direction,
    isFastScrolling: screensPerSec >= FAST_SCROLL_SCREENS_PER_SEC,
  };
}

export interface TimelineFetchPlan {
  shouldFetch: boolean;
  settleDelayMs: number;
  /** High-priority item index span currently visible in the viewport */
  visibleRange: [number, number];
  /** Extended item index span including 1-screen directional prefetch */
  prefetchRange: [number, number];
}

export function computeTimelineFetchPlan(params: {
  visibleStartIdx: number;
  visibleEndIdx: number;
  totalCount: number;
  direction: -1 | 0 | 1;
  isScrubbing: boolean;
  isFastScrolling: boolean;
}): TimelineFetchPlan {
  const {
    visibleStartIdx,
    visibleEndIdx,
    totalCount,
    direction,
    isScrubbing,
    isFastScrolling,
  } = params;
  const clampedStart = Math.max(0, Math.min(totalCount, visibleStartIdx));
  const clampedEnd = Math.max(clampedStart, Math.min(totalCount, visibleEndIdx));
  const visibleCount = Math.max(24, clampedEnd - clampedStart);

  if (isScrubbing) {
    return {
      shouldFetch: false,
      settleDelayMs: 0,
      visibleRange: [clampedStart, clampedEnd],
      prefetchRange: [clampedStart, clampedEnd],
    };
  }

  if (isFastScrolling) {
    return {
      shouldFetch: false,
      settleDelayMs: FAST_SCROLL_SETTLE_MS,
      visibleRange: [clampedStart, clampedEnd],
      prefetchRange: [clampedStart, clampedEnd],
    };
  }

  // Normal scrolling / idle: prefetch ~1 screen in scroll direction + ~0.25 screen behind
  const ahead = visibleCount;
  const behind = Math.ceil(visibleCount * 0.25);
  let prefetchStart: number;
  let prefetchEnd: number;
  if (direction < 0) {
    prefetchStart = Math.max(0, clampedStart - ahead);
    prefetchEnd = Math.min(totalCount, clampedEnd + behind);
  } else {
    prefetchStart = Math.max(0, clampedStart - behind);
    prefetchEnd = Math.min(totalCount, clampedEnd + ahead);
  }

  return {
    shouldFetch: clampedEnd > clampedStart,
    settleDelayMs: 0,
    visibleRange: [clampedStart, clampedEnd],
    prefetchRange: [prefetchStart, prefetchEnd],
  };
}

/**
 * Splits missing item IDs within [start, end) into aligned chunks for GET /api/timeline/items.
 */
export function collectMissingIdChunks(
  ids: Uint32Array,
  startIdx: number,
  endIdx: number,
  loadedItems: Pick<ReadonlyMap<number, MediaItem>, 'has'>,
  inFlightIds: ReadonlySet<number>,
  chunkSize = METADATA_CHUNK_SIZE,
): number[][] {
  const missing: number[] = [];
  const lo = Math.max(0, startIdx);
  const hi = Math.min(ids.length, endIdx);
  for (let i = lo; i < hi; i++) {
    const id = ids[i];
    if (!loadedItems.has(id) && !inFlightIds.has(id)) {
      missing.push(id);
    }
  }
  if (missing.length === 0) return [];
  const chunks: number[][] = [];
  for (let i = 0; i < missing.length; i += chunkSize) {
    chunks.push(missing.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Evicts cached MediaItem metadata furthest from viewportCenterIndex when exceeding maxEntries.
 */
export function evictFurthestMetadata(
  cache: Map<number, MediaItem>,
  idToIndex: ReadonlyMap<number, number>,
  viewportCenterIndex: number,
  maxEntries: number,
  protectedIds?: ReadonlySet<number>,
): boolean {
  if (cache.size <= maxEntries) return false;
  const scored: Array<{ id: number; distance: number }> = [];
  for (const id of cache.keys()) {
    if (protectedIds?.has(id)) continue;
    const idx = idToIndex.get(id);
    const distance =
      idx === undefined ? Number.MAX_SAFE_INTEGER : Math.abs(idx - viewportCenterIndex);
    scored.push({ id, distance });
  }
  scored.sort((a, b) => b.distance - a.distance);
  // Leave room for upcoming batches instead of sorting the entire cache for
  // every page. Small caches still evict only the exact excess.
  const target = maxEntries >= 64 ? Math.floor(maxEntries * 0.85) : maxEntries;
  const toRemove = cache.size - target;
  let removed = 0;
  for (let i = 0; i < scored.length && removed < toRemove; i++) {
    cache.delete(scored[i].id);
    removed += 1;
  }
  return removed > 0;
}

export function getAdaptiveClientBudgets(): {
  thumbMaxBytes: number;
  thumbMaxEntries: number;
  metadataMaxEntries: number;
} {
  if (typeof window === 'undefined') {
    return {
      thumbMaxBytes: 64 * 1024 * 1024,
      thumbMaxEntries: 4000,
      metadataMaxEntries: 8000,
    };
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  const isCompactOrLowMem =
    window.innerWidth < 768 ||
    (typeof nav.deviceMemory === 'number' && nav.deviceMemory <= 4);
  if (isCompactOrLowMem) {
    return {
      thumbMaxBytes: 20 * 1024 * 1024,
      thumbMaxEntries: 1400,
      metadataMaxEntries: 2500,
    };
  }
  return {
    thumbMaxBytes: 64 * 1024 * 1024,
    thumbMaxEntries: 4000,
    metadataMaxEntries: 8000,
  };
}
