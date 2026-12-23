import { edgeScroll } from '../../lib/tileNavigation';
import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { computeJustifiedLayout } from '../../lib/justifiedLayout';
import { intersectMarqueeInLayout, type TimelineGeometryLayout } from '../../lib/timelineLayoutEngine';
import type { MediaItem, TimelineBucket, TimelineSkeletonData } from '../../lib/types';
import { observeViewportChanges } from '../../lib/viewport';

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

function setsEqual(a: Set<number>, b: Set<number>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export function useTimelineMarquee({
  scrollRef,
  canvasRef,
  canvasOffsetRef,
  shareToken,
  selectedIdsRef,
  onReplaceSelectionRef,
  fullLayoutRef,
  skeletonRef,
  fallbackPositionsRef,
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  canvasRef: React.RefObject<HTMLDivElement | null>;
  canvasOffsetRef: React.RefObject<number>;
  shareToken?: string;
  selectedIdsRef: React.RefObject<Set<number>>;
  onReplaceSelectionRef: React.RefObject<((ids: Set<number>) => void) | undefined>;
  fullLayoutRef: React.RefObject<TimelineGeometryLayout | null>;
  skeletonRef: React.RefObject<TimelineSkeletonData | null>;
  fallbackPositionsRef: React.RefObject<FallbackBucketPosition[]>;
}) {
  const marqueeCleanupRef = useRef<(() => void) | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);

  useEffect(() => () => {
    marqueeCleanupRef.current?.();
    marqueeCleanupRef.current = null;
  }, []);

  const handleMouseDownMarquee = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0 || shareToken || !onReplaceSelectionRef.current) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const target = e.target as HTMLElement | null;
      if (
        (target?.closest('button, a, input, textarea, select') && !(e.altKey && target.closest('[data-media-tile]'))) ||
        (target?.closest('[data-media-tile="true"]') && !e.altKey)
      ) {
        return;
      }

      // Alt-drag starts on a photo. Suppress the browser's competing native file drag.
      if (e.altKey) e.preventDefault();
      marqueeCleanupRef.current?.();
      const startRect = canvas.getBoundingClientRect();
      const startX = e.clientX - startRect.left;
      const startY = e.clientY - startRect.top + canvasOffsetRef.current;
      const baseIds = e.shiftKey || e.metaKey || e.ctrlKey ? new Set(selectedIdsRef.current) : new Set<number>();
      let activated = false;
      let rafId: number | null = null;
      let latestEv: MouseEvent | null = null;
      let lastCommitted = selectedIdsRef.current;

      const processMove = () => {
        rafId = null;
        const ev = latestEv;
        const curCanvas = canvasRef.current;
        if (!ev || !curCanvas) return;
        const rect = curCanvas.getBoundingClientRect();
        const curX = ev.clientX - rect.left;
        const curY = ev.clientY - rect.top + canvasOffsetRef.current;
        if (!activated && Math.hypot(curX - startX, curY - startY) < 6) return;
        activated = true;
        const scroller = scrollRef.current;
        if (scroller) {
          const bounds = scroller.getBoundingClientRect();
          const edge = Math.min(64, bounds.height / 4);
          const delta = edgeScroll(ev.clientY, bounds.top, bounds.bottom, edge);
          const before = scroller.scrollTop;
          if (delta) scroller.scrollTop += delta;
          if (before !== scroller.scrollTop) rafId = window.requestAnimationFrame(processMove);
        }

        const minX = Math.min(startX, curX);
        const maxX = Math.max(startX, curX);
        const minY = Math.min(startY, curY);
        const maxY = Math.max(startY, curY);
        const clampedLeft = Math.max(0, minX);
        setMarqueeRect({
          left: clampedLeft,
          top: Math.max(0, minY),
          width: Math.max(0, maxX - clampedLeft),
          height: Math.max(0, maxY - Math.max(0, minY)),
        });

        const nextSet = new Set(baseIds);
        const curFullLayout = fullLayoutRef.current;
        const curSkel = skeletonRef.current;
        if (curFullLayout && curSkel && curSkel.header.mode === 'full') {
          for (const id of intersectMarqueeInLayout(curFullLayout, curSkel.ids, curSkel.ratios, minX, maxX, minY, maxY)) {
            nextSet.add(id);
          }
        } else {
          for (const bp of fallbackPositionsRef.current) {
            if (bp.top + bp.height < minY || bp.top > maxY || !bp.layout) continue;
            for (const row of bp.layout.rows) {
              const absRowTop = bp.top + bp.headerHeight + row.top;
              if (absRowTop + row.height < minY || absRowTop > maxY) continue;
              for (const box of row.boxes) {
                if (box.left + box.width >= minX && box.left <= maxX) nextSet.add(box.item.id);
              }
            }
          }
        }
        if (!setsEqual(nextSet, lastCommitted)) {
          lastCommitted = nextSet;
          onReplaceSelectionRef.current?.(nextSet);
        }
      };

      const onMouseMove = (ev: MouseEvent) => {
        latestEv = ev;
        if (rafId === null) rafId = window.requestAnimationFrame(processMove);
      };

      const cleanup = () => {
        stopObserving();
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        rafId = null;
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        window.removeEventListener('blur', onMouseUp);
      };

      const onMouseUp = () => {
        cleanup();
        marqueeCleanupRef.current = null;
        setMarqueeRect(null);
      };

      const stopObserving = observeViewportChanges(onMouseUp);
      marqueeCleanupRef.current = cleanup;
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
      window.addEventListener('blur', onMouseUp);
    },
    [scrollRef, canvasRef, canvasOffsetRef, fallbackPositionsRef, fullLayoutRef, onReplaceSelectionRef, selectedIdsRef, shareToken, skeletonRef],
  );

  return { marqueeRect, handleMouseDownMarquee };
}
