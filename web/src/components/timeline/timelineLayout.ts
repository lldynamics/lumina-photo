import { computeJustifiedLayout } from '../../lib/justifiedLayout';
import { estimateFallbackPageBodyHeight } from '../../lib/timelineLayoutEngine';
import type { GridDensity, MediaItem, TimelineBucket } from '../../lib/types';

const FALLBACK_PAGE_SIZE = 128;
export const HEADER_HEIGHT = 44;
export const BUCKET_GAP = 14;

export function getDensityConfig(
  density: GridDensity,
  width: number,
): { rowHeight: number; gap: number } {
  // A sidebar or a fold can move the grid across 640px in either direction.
  // Interpolate the existing row sizes instead of jumping a whole density step.
  const progress = Math.max(0, Math.min(1, (width - 640) / 320));
  if (density === 'compact') return { rowHeight: Math.round(110 + 45 * progress), gap: 4 };
  if (density === 'comfortable') return { rowHeight: Math.round(175 + 90 * progress), gap: 8 };
  return { rowHeight: Math.round(140 + 70 * progress), gap: 6 };
}

export type LayoutCache = WeakMap<
  MediaItem[],
  { key: string; layout: ReturnType<typeof computeJustifiedLayout> }
>;
export type PageHeights = Map<string, { geometry: string; height: number }>;

export function layoutFallbackPages(
  buckets: readonly TimelineBucket[],
  fallbackPagesMap: ReadonlyMap<string, MediaItem[]>,
  gridWidth: number,
  rowHeight: number,
  gap: number,
  cache: LayoutCache,
  heights: PageHeights,
) {
  const layoutGeomKey = `${gridWidth}:${rowHeight}:${gap}`;
  let currentTop = 0;

  return buckets.flatMap((bucket) => {
    const pageCount = Math.ceil(bucket.count / FALLBACK_PAGE_SIZE);
    return Array.from({ length: pageCount }, (_, page) => {
      const offset = page * FALLBACK_PAGE_SIZE;
      const key = `${bucket.bucket}/${offset}`;
      const items = fallbackPagesMap.get(key);
      const count = Math.min(FALLBACK_PAGE_SIZE, bucket.count - offset);
      const justifyLast = page < pageCount - 1;

      let layout: ReturnType<typeof computeJustifiedLayout> | null = null;
      if (items) {
        const cached = cache.get(items);
        const cacheKey = `${layoutGeomKey}:${justifyLast ? 1 : 0}`;
        if (cached && cached.key === cacheKey) {
          layout = cached.layout;
        } else {
          layout = computeJustifiedLayout(items, gridWidth, rowHeight, gap, justifyLast);
          cache.set(items, { key: cacheKey, layout });
        }
        heights.set(key, { geometry: layoutGeomKey, height: layout.totalHeight });
      }

      const measured = heights.get(key);
      const bodyHeight =
        layout?.totalHeight ??
        (measured?.geometry === layoutGeomKey ? measured.height : undefined) ??
        estimateFallbackPageBodyHeight(bucket, count, gridWidth, rowHeight, gap);
      const headerHeight = page === 0 ? HEADER_HEIGHT : 0;
      const height = headerHeight + bodyHeight + (page === pageCount - 1 ? BUCKET_GAP : gap);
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
}

export function buildYearMarkers(
  bucketSpans: ReadonlyArray<{ bucket: TimelineBucket; top: number }>,
  totalCanvasHeight: number,
) {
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
    if (
      all[i].fraction - out[out.length - 1].fraction >= minGapFraction &&
      last.fraction - all[i].fraction >= minGapFraction
    ) {
      out.push(all[i]);
    }
  }
  if (last.fraction - out[out.length - 1].fraction >= 0.025) out.push(last);
  return out;
}
