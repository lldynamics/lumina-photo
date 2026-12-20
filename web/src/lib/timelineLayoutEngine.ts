import {
  clampAspectRatio,
  dequantizeAspectRatio,
  quantizeAspectRatio,
} from '../../../server/src/timelineBinary';
import type { JustifiedLayoutResult } from './justifiedLayout';
import type {
  MediaItem,
  TimelineBucket,
  TimelineSkeletonData,
} from './types';

export interface BucketLayoutSpan {
  bucketIndex: number;
  bucket: TimelineBucket;
  itemStart: number;
  itemEnd: number;
  rowStart: number;
  rowEnd: number;
  top: number;
  bodyTop: number;
  bodyHeight: number;
  height: number;
}

export interface TimelineGeometryLayout {
  containerWidth: number;
  targetRowHeight: number;
  gap: number;
  headerHeight: number;
  bucketGap: number;
  totalHeight: number;
  rowCount: number;
  buckets: BucketLayoutSpan[];
  /** Length rowCount + 1; row r spans global item indices [rowItemStart[r], rowItemStart[r + 1]) */
  rowItemStart: Uint32Array;
  /** Length rowCount; absolute Y relative to canvas top */
  rowTop: Float64Array;
  /** Length rowCount; exact height in px */
  rowHeight: Float32Array;
  /** Length rowCount; bit 0 = isLastRow */
  rowFlags: Uint8Array;
  /** Length rowCount; index into this layout’s non-empty bucket spans */
  rowBucketIndex: Uint32Array;
}

export interface MaterializedTileBox {
  globalIndex: number;
  id: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportAnchor {
  mediaId: number;
  /** Fallback neighbors in case mediaId is removed during reload */
  fallbackIds: number[];
  offsetInRow: number;
  rowHeight?: number;
}

interface FallbackPage {
  key: string;
  top: number;
  height: number;
  headerHeight: number;
  layout: JustifiedLayoutResult | null;
}

interface FallbackAnchor {
  key: string;
  bodyFraction: number;
  mediaId?: number;
  offsetInRow: number;
  rowHeight?: number;
}

/** A taller viewport can clamp an ordinary row to the bottom mid-fold.
 * Keep its original anchor until the user actually changes position. */
export function timelineReflowTarget<T extends { mediaId?: number }>(
  previous: { anchor?: T | null; scrollTop?: number } | null,
  scrollTop: number,
  headerOffset: number,
  atEnd: boolean,
  capture: (canvasY: number) => T | null,
): T | 'end' | null {
  if (previous?.anchor?.mediaId !== undefined && previous.scrollTop !== undefined &&
      Math.abs(previous.scrollTop - scrollTop) < 1) return previous.anchor;
  if (atEnd) return 'end';
  if (scrollTop <= 0 || scrollTop < headerOffset) return null;
  return capture(scrollTop - headerOffset);
}

function projectRowOffset(offset: number, from: number | undefined, to: number) {
  // Negative offsets belong to a fixed-size title or gap.
  return from && offset > 0 ? offset / from * to : offset;
}

export function captureFallbackAnchor(pages: FallbackPage[], canvasY: number): FallbackAnchor | null {
  const page = pages.find(p => canvasY >= p.top && canvasY < p.top + p.height);
  if (!page) return null;
  const localY = canvasY - page.top - page.headerHeight;
  const row = page.layout?.rows.find(r => r.top + r.height > localY);
  return {
    key: page.key,
    bodyFraction: localY / Math.max(1, page.height - page.headerHeight),
    mediaId: row?.boxes[0]?.item.id,
    offsetInRow: localY - (row?.top ?? 0),
    rowHeight: row?.height,
  };
}

export function resolveFallbackAnchorY(pages: FallbackPage[], anchor: FallbackAnchor): number | null {
  const page = pages.find(p => p.key === anchor.key);
  if (!page) return null;
  const bodyTop = page.top + page.headerHeight;
  if (anchor.bodyFraction < 0) return bodyTop + anchor.offsetInRow;
  const row = page.layout?.rows.find(r => r.boxes.some(box => box.item.id === anchor.mediaId));
  if (row) return bodyTop + row.top + projectRowOffset(anchor.offsetInRow, anchor.rowHeight, row.height);
  // A page may still be a placeholder or have been evicted from the cache.
  return bodyTop + anchor.bodyFraction * (page.height - page.headerHeight);
}

const ROW_FLAG_IS_LAST = 1;

/**
 * Pure numeric, zero per-tile object allocation layout pass over a full timeline skeleton.
 * Computes exact justified row breaks & bucket coordinates for 100k+ items in ~2–4 ms.
 */
export function buildTimelineGeometryLayout(
  buckets: TimelineBucket[],
  ratios: Uint16Array,
  containerWidth: number,
  targetRowHeight: number,
  gap: number,
  headerHeight: number,
  bucketGap: number,
): TimelineGeometryLayout {
  const safeWidth = Math.max(100, containerWidth);
  if (buckets.length === 0 || ratios.length === 0) {
    return {
      containerWidth: safeWidth,
      targetRowHeight,
      gap,
      headerHeight,
      bucketGap,
      totalHeight: 0,
      rowCount: 0,
      buckets: [],
      rowItemStart: new Uint32Array(1),
      rowTop: new Float64Array(0),
      rowHeight: new Float32Array(0),
      rowFlags: new Uint8Array(0),
      rowBucketIndex: new Uint32Array(0),
    };
  }

  // Estimate initial row capacity generously to minimize TypedArray growth copies
  const estPerRow = Math.max(1, Math.floor(safeWidth / Math.max(40, targetRowHeight * 1.15)));
  let rowCap = Math.max(64, Math.ceil(ratios.length / estPerRow) + buckets.length * 2);
  let rowItemStart = new Uint32Array(rowCap + 1);
  let rowTop = new Float64Array(rowCap);
  let rowHeight = new Float32Array(rowCap);
  let rowFlags = new Uint8Array(rowCap);
  let rowBucketIndex = new Uint32Array(rowCap);
  let rowCount = 0;

  const ensureRowCap = () => {
    if (rowCount < rowCap) return;
    const nextCap = rowCap * 2;
    const nextStart = new Uint32Array(nextCap + 1);
    nextStart.set(rowItemStart);
    const nextTop = new Float64Array(nextCap);
    nextTop.set(rowTop);
    const nextHeight = new Float32Array(nextCap);
    nextHeight.set(rowHeight);
    const nextFlags = new Uint8Array(nextCap);
    nextFlags.set(rowFlags);
    const nextBucketIdx = new Uint32Array(nextCap);
    nextBucketIdx.set(rowBucketIndex);
    rowItemStart = nextStart;
    rowTop = nextTop;
    rowHeight = nextHeight;
    rowFlags = nextFlags;
    rowBucketIndex = nextBucketIdx;
    rowCap = nextCap;
  };

  const bucketSpans: BucketLayoutSpan[] = [];
  let cursor = 0;
  let currentY = 0;

  for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
    const bucket = buckets[bIdx];
    const itemStart = cursor;
    const itemEnd = Math.min(ratios.length, cursor + bucket.count);
    cursor = itemEnd;
    if (itemEnd <= itemStart) continue;

    const bucketTop = currentY;
    const bodyTop = bucketTop + headerHeight;
    const rowStart = rowCount;
    let bodyY = 0;

    let pendingStart = itemStart;
    let pendingCount = 0;
    let sumAr = 0;

    const flushRow = (endIdx: number, isLastRow: boolean) => {
      if (pendingCount <= 0) return;
      const totalGap = gap * (pendingCount - 1);
      const availWidth = Math.max(100, safeWidth - totalGap);
      let rh = availWidth / sumAr;
      if (isLastRow) {
        rh = Math.min(targetRowHeight * 1.15, rh);
        if (rh < targetRowHeight * 0.75) {
          rh = targetRowHeight;
        }
      }

      ensureRowCap();
      rowItemStart[rowCount] = pendingStart;
      rowTop[rowCount] = bodyTop + bodyY;
      rowHeight[rowCount] = rh;
      rowFlags[rowCount] = isLastRow ? ROW_FLAG_IS_LAST : 0;
      rowBucketIndex[rowCount] = bucketSpans.length;
      rowCount += 1;

      bodyY += rh + gap;
      pendingStart = endIdx;
      pendingCount = 0;
      sumAr = 0;
    };

    for (let i = itemStart; i < itemEnd; i++) {
      const ar = dequantizeAspectRatio(ratios[i]);
      sumAr += ar;
      pendingCount += 1;
      const totalGap = gap * (pendingCount - 1);
      if (sumAr * targetRowHeight + totalGap >= safeWidth) {
        flushRow(i + 1, false);
      }
    }

    if (pendingCount > 0) {
      flushRow(itemEnd, true);
    }

    const bodyHeight = Math.max(0, bodyY - gap);
    const height = headerHeight + bodyHeight + bucketGap;
    bucketSpans.push({
      bucketIndex: bIdx,
      bucket,
      itemStart,
      itemEnd,
      rowStart,
      rowEnd: rowCount,
      top: bucketTop,
      bodyTop,
      bodyHeight,
      height,
    });
    currentY += height;
  }

  rowItemStart[rowCount] = cursor;

  return {
    containerWidth: safeWidth,
    targetRowHeight,
    gap,
    headerHeight,
    bucketGap,
    totalHeight: currentY,
    rowCount,
    buckets: bucketSpans,
    rowItemStart: rowItemStart.subarray(0, rowCount + 1),
    rowTop: rowTop.subarray(0, rowCount),
    rowHeight: rowHeight.subarray(0, rowCount),
    rowFlags: rowFlags.subarray(0, rowCount),
    rowBucketIndex: rowBucketIndex.subarray(0, rowCount),
  };
}

/**
 * Binary search visible rows intersecting [minY, maxY] in O(log R).
 */
export function findVisibleRowRange(
  layout: TimelineGeometryLayout,
  minY: number,
  maxY: number,
): { startRow: number; endRow: number } {
  const n = layout.rowCount;
  if (n === 0 || maxY < 0) return { startRow: 0, endRow: 0 };

  let lo = 0;
  let hi = n - 1;
  let startRow = n;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.rowTop[mid] + layout.rowHeight[mid] >= minY) {
      startRow = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (startRow >= n) return { startRow: n, endRow: n };

  lo = startRow;
  hi = n - 1;
  let endRow = startRow;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.rowTop[mid] <= maxY) {
      endRow = mid + 1;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { startRow, endRow };
}

/**
 * Binary search visible buckets intersecting [minY, maxY] in O(log B).
 */
export function findVisibleBucketRange(
  layout: TimelineGeometryLayout,
  minY: number,
  maxY: number,
): { startBucket: number; endBucket: number } {
  const buckets = layout.buckets;
  const n = buckets.length;
  if (n === 0 || maxY < 0) return { startBucket: 0, endBucket: 0 };

  let lo = 0;
  let hi = n - 1;
  let startBucket = n;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (buckets[mid].top + buckets[mid].height >= minY) {
      startBucket = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (startBucket >= n) return { startBucket: n, endBucket: n };

  lo = startBucket;
  hi = n - 1;
  let endBucket = startBucket;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (buckets[mid].top <= maxY) {
      endBucket = mid + 1;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { startBucket, endBucket };
}

/**
 * Materializes exact pixel coordinates for only the tiles in a single row.
 * Coordinates are relative to canvas top (`top` is absolute canvas Y, `left` is 0..containerWidth).
 */
export function materializeRowBoxes(
  layout: TimelineGeometryLayout,
  ids: Uint32Array,
  ratios: Uint16Array,
  rowIndex: number,
): MaterializedTileBox[] {
  const itemStart = layout.rowItemStart[rowIndex];
  const itemEnd = layout.rowItemStart[rowIndex + 1];
  const count = itemEnd - itemStart;
  if (count <= 0) return [];

  const rh = layout.rowHeight[rowIndex];
  const top = layout.rowTop[rowIndex];
  const isLastRow = (layout.rowFlags[rowIndex] & ROW_FLAG_IS_LAST) !== 0;
  const gap = layout.gap;
  const containerWidth = layout.containerWidth;

  const boxes: MaterializedTileBox[] = new Array(count);
  let left = 0;
  for (let i = 0; i < count; i++) {
    const globalIndex = itemStart + i;
    const ar = dequantizeAspectRatio(ratios[globalIndex]);
    let w = ar * rh;
    if (!isLastRow && i === count - 1) {
      w = Math.max(24, containerWidth - left);
    }
    boxes[i] = {
      globalIndex,
      id: ids[globalIndex],
      left,
      top,
      width: w,
      height: rh,
    };
    left += w + gap;
  }
  return boxes;
}

export function buildIdIndexMap(ids: Uint32Array): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 0; i < ids.length; i++) {
    map.set(ids[i], i);
  }
  return map;
}

export function findRowIndexForItem(
  layout: TimelineGeometryLayout,
  globalIndex: number,
): number {
  const n = layout.rowCount;
  if (n === 0 || globalIndex < 0) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = layout.rowItemStart[mid];
    const end = layout.rowItemStart[mid + 1];
    if (globalIndex < start) {
      hi = mid - 1;
    } else if (globalIndex >= end) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

export function captureViewportAnchor(
  layout: TimelineGeometryLayout,
  ids: Uint32Array,
  canvasScrollY: number,
): ViewportAnchor | null {
  if (layout.rowCount === 0 || ids.length === 0) return null;
  const targetY = Math.max(0, canvasScrollY);
  let lo = 0;
  let hi = layout.rowCount - 1;
  let rowIdx = layout.rowCount - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.rowTop[mid] + layout.rowHeight[mid] > targetY) {
      rowIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  const itemIdx = layout.rowItemStart[rowIdx];
  if (itemIdx >= ids.length) return null;
  const mediaId = ids[itemIdx];
  const fallbackIds: number[] = [];
  for (let d = 1; d <= 6; d++) {
    if (itemIdx + d < ids.length) fallbackIds.push(ids[itemIdx + d]);
    if (itemIdx - d >= 0) fallbackIds.push(ids[itemIdx - d]);
  }
  return {
    mediaId,
    fallbackIds,
    offsetInRow: targetY - layout.rowTop[rowIdx],
    rowHeight: layout.rowHeight[rowIdx],
  };
}

export function resolveAnchorCanvasY(
  layout: TimelineGeometryLayout,
  idToIndex: Map<number, number>,
  anchor: ViewportAnchor,
): number | null {
  let idx = idToIndex.get(anchor.mediaId);
  if (idx === undefined) {
    for (const candidate of anchor.fallbackIds) {
      const hit = idToIndex.get(candidate);
      if (hit !== undefined) {
        idx = hit;
        break;
      }
    }
  }
  if (idx === undefined) return null;
  const rowIdx = findRowIndexForItem(layout, idx);
  if (rowIdx === -1) return null;
  const offset = projectRowOffset(anchor.offsetInRow, anchor.rowHeight, layout.rowHeight[rowIdx]);
  return Math.max(0, layout.rowTop[rowIdx] + offset);
}

export function resolveMediaCenterCanvasY(
  layout: TimelineGeometryLayout,
  idToIndex: Map<number, number>,
  mediaId: number,
  viewportHeight: number,
): number | null {
  const idx = idToIndex.get(mediaId);
  if (idx === undefined) return null;
  const rowIdx = findRowIndexForItem(layout, idx);
  if (rowIdx === -1) return null;
  const rowCenter = layout.rowTop[rowIdx] + layout.rowHeight[rowIdx] / 2;
  return Math.max(0, rowCenter - viewportHeight / 2);
}

export function intersectMarqueeInLayout(
  layout: TimelineGeometryLayout,
  ids: Uint32Array,
  ratios: Uint16Array,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): number[] {
  const { startRow, endRow } = findVisibleRowRange(layout, minY, maxY);
  const selected: number[] = [];
  for (let r = startRow; r < endRow; r++) {
    const boxes = materializeRowBoxes(layout, ids, ratios, r);
    for (const box of boxes) {
      if (box.left + box.width >= minX && box.left <= maxX) {
        selected.push(box.id);
      }
    }
  }
  return selected;
}

/**
 * Accurate height estimator for >300k fallback bucket pagination using sumAspectRatio.
 */
export function estimateFallbackPageBodyHeight(
  bucket: TimelineBucket,
  pageItemCount: number,
  gridWidth: number,
  rowHeight: number,
  gap: number,
): number {
  const safeWidth = Math.max(100, gridWidth);
  const avgAr =
    bucket.sumAspectRatio && bucket.count > 0
      ? bucket.sumAspectRatio / bucket.count
      : 1.35;
  const totalWidth = pageItemCount * (avgAr * rowHeight + gap);
  const estRows = Math.max(1, Math.ceil(totalWidth / safeWidth));
  return estRows * rowHeight + Math.max(0, estRows - 1) * gap;
}

export function timelineGroupKey(item: Pick<MediaItem, 'dayBucket' | 'monthBucket' | 'estimatedDate'>, groupBy: 'month' | 'day') {
  return groupBy === 'day' && !item.estimatedDate ? item.dayBucket : item.monthBucket;
}

/**
 * Builds an in-memory skeleton directly from static items (e.g. PublicShareView).
 */
export function buildStaticSkeleton(
  staticItems: MediaItem[],
  groupBy: 'month' | 'day' = 'month',
): {
  skeleton: TimelineSkeletonData;
  itemsById: Map<number, MediaItem>;
} {
  const groups = new Map<string, MediaItem[]>();
  const itemsById = new Map<number, MediaItem>();
  for (const item of staticItems) {
    itemsById.set(item.id, item);
    const key = timelineGroupKey(item, groupBy);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const sortedEntries = Array.from(groups.entries()).sort((a, b) =>
    b[0].localeCompare(a[0]),
  );

  const buckets: TimelineBucket[] = [];
  const ids = new Uint32Array(staticItems.length);
  const ratios = new Uint16Array(staticItems.length);
  let pos = 0;

  for (const [bucket, items] of sortedEntries) {
    let photoCount = 0;
    let videoCount = 0;
    let latestTs = items[0]?.takenAtTs ?? 0;
    let earliestTs = items[0]?.takenAtTs ?? 0;
    let sumAr = 0;

    for (const it of items) {
      ids[pos] = it.id;
      const q = quantizeAspectRatio(it.width, it.height);
      ratios[pos] = q;
      pos += 1;
      sumAr += q / 1000;
      if (it.mediaType === 'video') videoCount += 1;
      else photoCount += 1;
      if (it.takenAtTs > latestTs) latestTs = it.takenAtTs;
      if (it.takenAtTs < earliestTs) earliestTs = it.takenAtTs;
    }

    buckets.push({
      bucket,
      count: items.length,
      photoCount,
      videoCount,
      latestTakenAtTs: latestTs,
      earliestTakenAtTs: earliestTs,
      sumAspectRatio: sumAr,
    });
  }

  return {
    skeleton: {
      header: {
        version: 1,
        mode: 'full',
        totalCount: pos,
        buckets,
      },
      ids: ids.subarray(0, pos),
      ratios: ratios.subarray(0, pos),
    },
    itemsById,
  };
}

/**
 * Applies an inline single-item removal or aspect-ratio update to a full skeleton
 * without re-fetching from the server.
 */
export function mutateSkeletonInline(
  skeleton: TimelineSkeletonData,
  idToIndex: Map<number, number>,
  mutation: {
    type: 'patch' | 'remove';
    id: number;
    width?: number;
    height?: number;
    mediaType?: 'photo' | 'video';
  },
): TimelineSkeletonData | null {
  if (skeleton.header.mode !== 'full') return null;
  const idx = idToIndex.get(mutation.id);
  if (idx === undefined) return null;

  if (mutation.type === 'patch') {
    if (mutation.width === undefined || mutation.height === undefined) {
      return null;
    }
    const nextQ = quantizeAspectRatio(mutation.width, mutation.height);
    if (skeleton.ratios[idx] === nextQ) return null;
    const nextRatios = new Uint16Array(skeleton.ratios);
    nextRatios[idx] = nextQ;
    return {
      header: skeleton.header,
      ids: skeleton.ids,
      ratios: nextRatios,
    };
  }

  // Remove item at idx and decrement its owning bucket count
  const oldLen = skeleton.ids.length;
  const nextIds = new Uint32Array(oldLen - 1);
  nextIds.set(skeleton.ids.subarray(0, idx), 0);
  nextIds.set(skeleton.ids.subarray(idx + 1), idx);

  const nextRatios = new Uint16Array(oldLen - 1);
  nextRatios.set(skeleton.ratios.subarray(0, idx), 0);
  nextRatios.set(skeleton.ratios.subarray(idx + 1), idx);

  const removedAspect = dequantizeAspectRatio(skeleton.ratios[idx]);
  const nextBuckets: TimelineBucket[] = [];
  let offset = 0;
  for (const b of skeleton.header.buckets) {
    const start = offset;
    const end = offset + b.count;
    offset = end;
    if (idx >= start && idx < end) {
      if (b.count > 1) {
        const nextCount = b.count - 1;
        let nextPhotoCount: number | undefined;
        let nextVideoCount: number | undefined;
        if (mutation.mediaType === 'photo') {
          nextPhotoCount =
            b.photoCount !== undefined
              ? Math.min(nextCount, Math.max(0, b.photoCount - 1))
              : undefined;
          nextVideoCount =
            b.videoCount !== undefined
              ? Math.min(nextCount - (nextPhotoCount ?? 0), Math.max(0, b.videoCount))
              : undefined;
        } else if (mutation.mediaType === 'video') {
          nextVideoCount =
            b.videoCount !== undefined
              ? Math.min(nextCount, Math.max(0, b.videoCount - 1))
              : undefined;
          nextPhotoCount =
            b.photoCount !== undefined
              ? Math.min(nextCount - (nextVideoCount ?? 0), Math.max(0, b.photoCount))
              : undefined;
        } else {
          nextPhotoCount =
            b.photoCount !== undefined
              ? Math.min(nextCount, Math.max(0, b.photoCount - (b.videoCount === 0 ? 1 : 0)))
              : undefined;
          nextVideoCount =
            b.videoCount !== undefined
              ? Math.min(nextCount - (nextPhotoCount ?? 0), Math.max(0, b.videoCount - (b.photoCount === 0 ? 1 : 0)))
              : undefined;
        }
        nextBuckets.push({
          ...b,
          count: nextCount,
          ...(nextPhotoCount !== undefined ? { photoCount: nextPhotoCount } : {}),
          ...(nextVideoCount !== undefined ? { videoCount: nextVideoCount } : {}),
          ...(b.sumAspectRatio !== undefined
            ? { sumAspectRatio: Math.max(0, b.sumAspectRatio - removedAspect) }
            : {}),
        });
      }
    } else {
      nextBuckets.push(b);
    }
  }

  return {
    header: {
      ...skeleton.header,
      totalCount: oldLen - 1,
      buckets: nextBuckets,
    },
    ids: nextIds,
    ratios: nextRatios,
  };
}

export function removeFallbackItem(
  prev: TimelineSkeletonData,
  item: Pick<MediaItem, 'monthBucket' | 'dayBucket' | 'estimatedDate' | 'mediaType'> & Partial<Pick<MediaItem, 'width' | 'height'>>,
  groupBy: 'month' | 'day',
): TimelineSkeletonData {
  const key = timelineGroupKey(item, groupBy);
  const index = prev.header.buckets.findIndex(b => b.bucket === key);
  if (index < 0) return prev;
  const buckets = prev.header.buckets.slice();
  const current = buckets[index];
  if (current.count <= 1) buckets.splice(index, 1);
  else {
    const field = item.mediaType === 'video' ? 'videoCount' : 'photoCount';
    const next = { ...current, count: current.count - 1, [field]: Math.max(0, current[field] - 1) };
    if (current.sumAspectRatio !== undefined) {
      const ratio = item.width === undefined || item.height === undefined
        ? current.sumAspectRatio / current.count : clampAspectRatio(item.width, item.height);
      next.sumAspectRatio = Math.max(0, current.sumAspectRatio - ratio);
    }
    buckets[index] = next;
  }
  return {
    ...prev,
    header: {
      ...prev.header,
      totalCount: Math.max(0, prev.header.totalCount - 1),
      buckets,
    },
  };
}

// Deleting a row moves all subsequent offsets in its bucket. A cached page
// can be filtered in place only if it held the entire bucket before removal.
export function removeFromFallbackPages<T extends { id: number }>(
  pages: Map<string, T[]>, bucket: string, previousCount: number, id: number,
) {
  let next = pages;
  for (const [key, rows] of pages) {
    if (!key.startsWith(bucket + '/')) continue;
    if (next === pages) next = new Map(pages);
    if (key === bucket + '/0' && rows.length === previousCount && rows.length > 1 && rows.some(row => row.id === id)) {
      next.set(key, rows.filter(row => row.id !== id));
    } else {
      next.delete(key);
    }
  }
  return next;
}
