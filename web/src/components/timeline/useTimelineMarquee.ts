import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { computeJustifiedLayout } from '../../lib/justifiedLayout';
import {
  intersectMarqueeInLayout,
  type TimelineGeometryLayout,
} from '../../lib/timelineLayoutEngine';
import type {
  MediaItem,
  TimelineBucket,
  TimelineSkeletonData,
} from '../../lib/types';

export interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FallbackBucketPosition {
  key: string;
  bucket: TimelineBucket;
  offset: number;
  headerHeight: number;
  top: number;
  height: number;
  layout: ReturnType<typeof computeJustifiedLayout> | null;
  items: MediaItem[] | null;
}

interface UseTimelineMarqueeOptions {
  canvasRef: React.RefObject<HTMLDivElement | null>;
  shareToken?: string;
  selectedIdsRef: React.RefObject<Set<number>>;
  onReplaceSelectionRef: React.RefObject<((ids: Set<number>) => void) | undefined>;
  fullLayoutRef: React.RefObject<TimelineGeometryLayout | null>;
  skeletonRef: React.RefObject<TimelineSkeletonData | null>;
  fallbackPositionsRef: React.RefObject<FallbackBucketPosition[]>;
}

export function useTimelineMarquee({
  canvasRef,
  shareToken,
  selectedIdsRef,
  onReplaceSelectionRef,
  fullLayoutRef,
  skeletonRef,
  fallbackPositionsRef,
}: UseTimelineMarqueeOptions) {
  const marqueeCleanupRef = useRef<(() => void) | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);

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
        window.removeEventListener('blur', onMouseUp);
      };

      const onMouseUp = () => {
        cleanup();
        marqueeCleanupRef.current = null;
        setMarqueeRect(null);
      };

      marqueeCleanupRef.current = cleanup;
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
      window.addEventListener('blur', onMouseUp);
    },
    [
      canvasRef,
      fallbackPositionsRef,
      fullLayoutRef,
      onReplaceSelectionRef,
      selectedIdsRef,
      shareToken,
      skeletonRef,
    ],
  );

  return { marqueeRect, handleMouseDownMarquee };
}
