import { parsePeriodKey } from '../../../server/src/dateEstimate';
import { formatMonthLabel } from './format';
import type {
  BucketLayoutSpan,
  TimelineGeometryLayout,
} from './timelineLayoutEngine';
import type { TimelineBucket, TimelineSkeletonData } from './types';

export interface YearOverviewMonth {
  bucket: string;
  shortLabel: string;
  label: string;
  count: number;
  firstMediaId: number;
}

export interface YearOverviewGroup {
  yearKey: string;
  label: string;
  totalCount: number;
  photoCount: number;
  videoCount: number;
  coverIds: number[];
  firstMediaId: number;
  months: YearOverviewMonth[];
}

export interface QuickJumpMonthEntry {
  monthKey: string;
  shortLabel: string;
  targetBucket: string;
  count: number;
}

export interface QuickJumpYearGroup {
  yearKey: string;
  label: string;
  totalCount: number;
  months: QuickJumpMonthEntry[];
}

export interface ActiveBucketInfo {
  span: BucketLayoutSpan;
  headerPassed: boolean;
}

/** Both a full layout and the first placeholder page of a bucket have a top,
 * even before the first media ID is available. */
export function bucketScrollTop(
  spans: readonly Pick<BucketLayoutSpan, 'bucket' | 'top'>[], key: string, headerOffset: number,
): number | null {
  const span = spans.find(s => s.bucket.count > 0 && (s.bucket.bucket === key || s.bucket.bucket.startsWith(key + '-')));
  return span ? headerOffset + span.top : null;
}

function classifyBucketYear(bucketKey: string): {
  yearKey: string;
  yearLabel: string;
  monthKey: string;
  monthShortLabel: string;
} {
  const period = parsePeriodKey(bucketKey);
  if (period) {
    if (period.startYear === null) {
      return {
        yearKey: 'unknown',
        yearLabel: '年份不详',
        monthKey: bucketKey,
        monthShortLabel: formatMonthLabel(bucketKey),
      };
    }
    const yStr = String(period.startYear).padStart(4, '0');
    return {
      yearKey: yStr,
      yearLabel: `${yStr}年`,
      monthKey: bucketKey,
      monthShortLabel: formatMonthLabel(bucketKey),
    };
  }

  const ymMatch = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(bucketKey);
  if (ymMatch) {
    const yStr = ymMatch[1];
    const mNum = Number(ymMatch[2]);
    return {
      yearKey: yStr,
      yearLabel: `${yStr}年`,
      monthKey: `${yStr}-${ymMatch[2]}`,
      monthShortLabel: `${mNum}月`,
    };
  }

  return {
    yearKey: bucketKey.slice(0, 4) || 'other',
    yearLabel: bucketKey,
    monthKey: bucketKey,
    monthShortLabel: bucketKey,
  };
}

/**
 * Evenly samples up to `maxCount` distinct representative IDs from [start, end)
 * so year collage cards highlight photos across the whole year rather than one burst.
 */
function sampleSpreadIds(
  ids: Uint32Array,
  start: number,
  end: number,
  maxCount = 4,
): number[] {
  const len = end - start;
  if (len <= 0) return [];
  if (len <= maxCount) {
    return Array.from(ids.subarray(start, end));
  }
  const out: number[] = [];
  const step = (len - 1) / (maxCount - 1);
  for (let i = 0; i < maxCount; i++) {
    const idx = start + Math.round(i * step);
    const id = ids[idx];
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Derives Year Overview cards directly from an already-loaded month/day skeleton
 * with zero additional backend queries.
 */
export function buildYearOverviewGroups(
  skeleton: TimelineSkeletonData,
): YearOverviewGroup[] {
  const buckets = skeleton.header.buckets;
  if (buckets.length === 0) return [];

  const groups: Array<{
    yearKey: string;
    label: string;
    totalCount: number;
    photoCount: number;
    videoCount: number;
    firstItemIndex: number;
    itemRanges: Array<[number, number]>;
    monthsMap: Map<string, YearOverviewMonth>;
    months: YearOverviewMonth[];
  }> = [];
  const byYear = new Map<string, (typeof groups)[number]>();

  let cursor = 0;
  for (const b of buckets) {
    const start = cursor;
    const end = cursor + b.count;
    cursor = end;
    if (b.count <= 0) continue;

    const info = classifyBucketYear(b.bucket);
    let group = byYear.get(info.yearKey);
    if (!group) {
      group = {
        yearKey: info.yearKey,
        label: info.yearLabel,
        totalCount: 0,
        photoCount: 0,
        videoCount: 0,
        firstItemIndex: start,
        itemRanges: [],
        monthsMap: new Map(),
        months: [],
      };
      byYear.set(info.yearKey, group);
      groups.push(group);
    }

    group.totalCount += b.count;
    group.photoCount += b.photoCount;
    group.videoCount += b.videoCount;
    group.itemRanges.push([start, end]);

    const firstId = start < skeleton.ids.length ? skeleton.ids[start] : 0;
    const existingMonth = group.monthsMap.get(info.monthKey);
    if (existingMonth) {
      existingMonth.count += b.count;
    } else {
      const mEntry: YearOverviewMonth = {
        bucket: b.bucket,
        shortLabel: info.monthShortLabel,
        label: formatMonthLabel(info.monthKey),
        count: b.count,
        firstMediaId: firstId,
      };
      group.monthsMap.set(info.monthKey, mEntry);
      group.months.push(mEntry);
    }
  }

  return groups.map((g) => {
    // Collect representative cover IDs evenly spread across the year's ranges
    const coverIds: number[] = [];
    if (skeleton.ids.length > 0) {
      if (g.itemRanges.length === 1) {
        const [s, e] = g.itemRanges[0];
        coverIds.push(...sampleSpreadIds(skeleton.ids, s, e, 4));
      } else {
        // Pick across distinct buckets first for visual variety across months
        const rangeCount = g.itemRanges.length;
        const picks = Math.min(4, rangeCount);
        const step = picks > 1 ? (rangeCount - 1) / (picks - 1) : 0;
        for (let i = 0; i < picks; i++) {
          const [s, e] = g.itemRanges[Math.round(i * step)];
          if (s < e && s < skeleton.ids.length) {
            const id = skeleton.ids[s];
            if (!coverIds.includes(id)) coverIds.push(id);
          }
        }
        // Top up to 4 if year has <4 buckets but >=4 items
        for (const [s, e] of g.itemRanges) {
          if (coverIds.length >= 4) break;
          for (let idx = s; idx < e && coverIds.length < 4; idx++) {
            if (idx < skeleton.ids.length && !coverIds.includes(skeleton.ids[idx])) {
              coverIds.push(skeleton.ids[idx]);
            }
          }
        }
      }
    }

    const firstMediaId =
      g.firstItemIndex < skeleton.ids.length ? skeleton.ids[g.firstItemIndex] : 0;

    return {
      yearKey: g.yearKey,
      label: g.label,
      totalCount: g.totalCount,
      photoCount: g.photoCount,
      videoCount: g.videoCount,
      coverIds,
      firstMediaId,
      months: g.months,
    };
  });
}

/**
 * Builds a Year x Month quick-jump matrix from either month-grouped or day-grouped buckets.
 */
export function buildQuickJumpIndex(
  buckets: TimelineBucket[],
): QuickJumpYearGroup[] {
  const years: QuickJumpYearGroup[] = [];
  const byYear = new Map<string, QuickJumpYearGroup>();
  const byYearMonth = new Map<string, QuickJumpMonthEntry>();

  for (const b of buckets) {
    if (b.count <= 0) continue;
    const info = classifyBucketYear(b.bucket);
    let yGroup = byYear.get(info.yearKey);
    if (!yGroup) {
      yGroup = {
        yearKey: info.yearKey,
        label: info.yearLabel,
        totalCount: 0,
        months: [],
      };
      byYear.set(info.yearKey, yGroup);
      years.push(yGroup);
    }
    yGroup.totalCount += b.count;

    const ymCompound = `${info.yearKey}::${info.monthKey}`;
    const existing = byYearMonth.get(ymCompound);
    if (existing) {
      existing.count += b.count;
    } else {
      const entry: QuickJumpMonthEntry = {
        monthKey: info.monthKey,
        shortLabel: info.monthShortLabel,
        targetBucket: b.bucket,
        count: b.count,
      };
      byYearMonth.set(ymCompound, entry);
      yGroup.months.push(entry);
    }
  }

  return years;
}

/**
 * Finds the active bucket at the top of the viewport and whether its inline header
 * has scrolled out of view (so the floating glass date pill should appear).
 */
export function findActiveBucketAtCanvasY(
  layout: TimelineGeometryLayout,
  canvasScrollY: number,
): ActiveBucketInfo | null {
  return activeBucketHeader(layout.buckets, canvasScrollY, layout.headerHeight);
}

/** Use the actual header starts in both full and paginated layouts. On a long
 * canvas the browser can round a requested scroll position down by 1–2 CSS
 * pixels, even when the new header is visually flush with the viewport. */
export function activeBucketHeader<T extends { top: number }>(
  bList: readonly T[], canvasScrollY: number, headerHeight: number,
): { span: T; headerPassed: boolean } | null {
  if (bList.length === 0) return null;
  const y = Math.max(0, canvasScrollY);
  let lo = 0;
  let hi = bList.length - 1;
  let hitIdx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bList[mid].top <= y + 2) {
      hitIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const hit = bList[hitIdx];
  const next = hitIdx + 1 < bList.length ? bList[hitIdx + 1] : null;
  const nextHeaderInPillZone =
    next !== null && next.top - y >= -4 && next.top - y < 56;
  const headerPassed =
    y > hit.top + headerHeight * 0.65 && !nextHeaderInPillZone;
  return { span: hit, headerPassed };
}

export function computeScrollFraction(
  canvasScrollY: number,
  totalHeight: number,
  viewportHeight: number,
): number {
  const maxScroll = Math.max(0, totalHeight - viewportHeight);
  if (maxScroll <= 0) return 0;
  return Math.min(1, Math.max(0, canvasScrollY / maxScroll));
}

export function resolveScrubberTarget(
  layout: TimelineGeometryLayout,
  fraction: number,
  viewportHeight: number,
): { targetCanvasY: number; span: BucketLayoutSpan } | null {
  const bList = layout.buckets;
  if (bList.length === 0 || layout.totalHeight <= 0) return null;
  const clamped = Math.min(1, Math.max(0, fraction));
  const maxScroll = Math.max(0, layout.totalHeight - viewportHeight);
  const targetCanvasY = clamped * maxScroll;

  let lo = 0;
  let hi = bList.length - 1;
  let targetSpan = bList[bList.length - 1];
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bList[mid].top + bList[mid].height >= targetCanvasY) {
      targetSpan = bList[mid];
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  return { targetCanvasY, span: targetSpan };
}
