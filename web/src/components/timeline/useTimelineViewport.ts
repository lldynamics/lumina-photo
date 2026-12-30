import { useEffect, useMemo, useRef } from 'react';
import {
  captureViewportAnchor,
  findVisibleBucketRange,
  findVisibleRowRange,
  materializeRowBoxes,
  type TimelineGeometryLayout,
  type ViewportAnchor,
} from '../../lib/timelineLayoutEngine';
import type { TimelineSkeletonData } from '../../lib/types';

const OVERSCAN_PX = 750;

interface ViewportParameters {
  fullLayout: TimelineGeometryLayout | null;
  skeleton: TimelineSkeletonData | null;
  scrollTop: number;
  headerOffset: number;
  viewportHeight: number;
  isFullSkeletonMode: boolean;
  scrubberActive: boolean;
  onAnchorChange?: (anchor: ViewportAnchor | null) => void;
}

export function useTimelineViewport({
  fullLayout,
  skeleton,
  scrollTop,
  headerOffset,
  viewportHeight,
  isFullSkeletonMode,
  scrubberActive,
  onAnchorChange,
}: ViewportParameters) {
  const onAnchorChangeRef = useRef(onAnchorChange);
  onAnchorChangeRef.current = onAnchorChange;
  const lastReportedAnchorIdRef = useRef<number | null>(null);
  const lastAnchorReportTsRef = useRef(0);

  const canvasScrollTop = Math.max(0, scrollTop - headerOffset);
  const minVisibleY = Math.max(0, canvasScrollTop - OVERSCAN_PX);
  const maxVisibleY = canvasScrollTop + viewportHeight + OVERSCAN_PX;

  const prevSkeletonViewportRef = useRef<{
    layout: typeof fullLayout;
    skeleton: typeof skeleton;
    strictRows: { startRow: number; endRow: number };
    overscanRows: { startRow: number; endRow: number };
    visibleBuckets: { startBucket: number; endBucket: number };
    visibleStartIdx: number;
    visibleEndIdx: number;
    overscanStartIdx: number;
    overscanEndIdx: number;
  } | null>(null);

  const skeletonViewport = useMemo(() => {
    if (!fullLayout || !skeleton || skeleton.header.mode !== 'full') {
      prevSkeletonViewportRef.current = null;
      return null;
    }
    const strictRows = findVisibleRowRange(
      fullLayout,
      canvasScrollTop,
      canvasScrollTop + viewportHeight,
    );
    const overscanRows = findVisibleRowRange(fullLayout, minVisibleY, maxVisibleY);
    const visibleBuckets = findVisibleBucketRange(fullLayout, minVisibleY, maxVisibleY);
    const spanIndices = (rows: { startRow: number; endRow: number }) => {
      const start =
        rows.startRow < fullLayout.rowCount ? fullLayout.rowItemStart[rows.startRow] : 0;
      const end = rows.endRow > rows.startRow ? fullLayout.rowItemStart[rows.endRow] : start;
      return [start, end] as const;
    };
    const [visibleStartIdx, visibleEndIdx] = spanIndices(strictRows);
    const [overscanStartIdx, overscanEndIdx] = spanIndices(overscanRows);
    const prev = prevSkeletonViewportRef.current;
    if (
      prev &&
      prev.layout === fullLayout &&
      prev.skeleton === skeleton &&
      prev.strictRows.startRow === strictRows.startRow &&
      prev.strictRows.endRow === strictRows.endRow &&
      prev.overscanRows.startRow === overscanRows.startRow &&
      prev.overscanRows.endRow === overscanRows.endRow &&
      prev.visibleBuckets.startBucket === visibleBuckets.startBucket &&
      prev.visibleBuckets.endBucket === visibleBuckets.endBucket &&
      prev.visibleStartIdx === visibleStartIdx &&
      prev.visibleEndIdx === visibleEndIdx &&
      prev.overscanStartIdx === overscanStartIdx &&
      prev.overscanEndIdx === overscanEndIdx
    ) {
      return prev;
    }
    const next = {
      layout: fullLayout,
      skeleton,
      strictRows,
      overscanRows,
      visibleBuckets,
      visibleStartIdx,
      visibleEndIdx,
      overscanStartIdx,
      overscanEndIdx,
    };
    prevSkeletonViewportRef.current = next;
    return next;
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
    return fullLayout.buckets.slice(
      skeletonViewport.visibleBuckets.startBucket,
      skeletonViewport.visibleBuckets.endBucket,
    );
  }, [isFullSkeletonMode, fullLayout, skeletonViewport]);

  return {
    canvasScrollTop,
    minVisibleY,
    maxVisibleY,
    skeletonViewport,
    renderedSkeletonBuckets,
    renderedSkeletonRows,
  };
}
