import React from 'react';
import { adjacentTile } from '../../lib/tileNavigation';
import type { JustifiedRow } from '../../lib/justifiedLayout';
import type { BucketLayoutSpan, MaterializedTileBox } from '../../lib/timelineLayoutEngine';
import type { MediaItem, TimelineSkeletonData } from '../../lib/types';
import { MediaTile } from './MediaTile';
import { TimelineBucketHeader } from './TimelineBucketHeader';
import type { FallbackBucketPosition, MarqueeRect } from './useTimelineMarquee';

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
  const visible: JustifiedRow[] = [];
  for (let i = startIdx; i < rows.length && rows[i].top <= relMax; i++) {
    visible.push(rows[i]);
  }
  return visible;
}

interface TimelineCanvasProps {
  canvasRef: React.RefObject<HTMLDivElement | null>;
  totalCanvasHeight: number;
  canvasOffset: number;
  compressed: boolean;
  revealTile: (top: number, height: number) => void;
  headerHeight: number;
  marqueeRect: MarqueeRect | null;
  isFullSkeletonMode: boolean;
  skeleton: TimelineSkeletonData | null;
  renderedSkeletonBuckets: BucketLayoutSpan[];
  renderedSkeletonRows: MaterializedTileBox[];
  visibleFallbackEntries: FallbackBucketPosition[];
  itemsById: Map<number, MediaItem>;
  selectedIds: Set<number>;
  selectedIdsRef: React.RefObject<Set<number>>;
  fallbackMonthSelectionsRef: React.RefObject<Map<string, number[]>>;
  highlightedId: number | null;
  selectionMode: boolean;
  useBatchThumbCache: boolean;
  isDayGranularity: boolean;
  shareToken?: string;
  viewportTop: number;
  minVisibleY: number;
  maxVisibleY: number;
  hasContextMenu: boolean;
  onSelectMultiple: (ids: number[], selected: boolean) => void;
  onCollectFallbackSelection: (buckets: string[], cb: (ids: number[]) => void) => Promise<void>;
  onSelectTile?: (id: number, shiftKey: boolean) => void;
  onOpenTile: (item: MediaItem) => void;
  onContextMenuTile: (e: React.MouseEvent, item: MediaItem) => void;
  onDragStartItem: (e: React.DragEvent, id: number) => void;
}

export const TimelineCanvas: React.FC<TimelineCanvasProps> = React.memo(({
  canvasRef,
  totalCanvasHeight,
  canvasOffset,
  compressed,
  revealTile,
  headerHeight,
  marqueeRect,
  isFullSkeletonMode,
  skeleton,
  renderedSkeletonBuckets,
  renderedSkeletonRows,
  visibleFallbackEntries,
  itemsById,
  selectedIds,
  selectedIdsRef,
  fallbackMonthSelectionsRef,
  highlightedId,
  selectionMode,
  useBatchThumbCache,
  isDayGranularity,
  shareToken,
  viewportTop,
  minVisibleY,
  maxVisibleY,
  hasContextMenu,
  onSelectMultiple,
  onCollectFallbackSelection,
  onSelectTile,
  onOpenTile,
  onContextMenuTile,
  onDragStartItem,
}) => {
  const [focusedId, setFocusedId] = React.useState<number>();
  const entries = visibleFallbackEntries.map(bp => ({
    ...bp, visibleRows: bp.layout ? sliceVisibleRows(bp.layout.rows, bp.top + bp.headerHeight, minVisibleY, maxVisibleY) : [],
  }));
  const boxes = isFullSkeletonMode ? renderedSkeletonRows.filter(box => itemsById.has(box.id))
    : entries.flatMap(bp => bp.visibleRows.flatMap(row => row.boxes.map(box => ({
      id: box.item.id, left: box.left, top: bp.top + bp.headerHeight + row.top, width: box.width, height: row.height,
    }))));
  const tabStop = boxes.find(box => box.id === focusedId)?.id
    ?? boxes.find(box => box.top + box.height > viewportTop)?.id ?? boxes[0]?.id;
  const renderTile = (
    item: MediaItem,
    left: number,
    top: number,
    width: number,
    height: number,
    batchCache: boolean,
  ) => (
    <MediaTile
      key={item.id}
      item={item}
      left={left}
      top={top}
      width={width}
      height={height}
      tabStop={item.id === tabStop}
      isSelected={selectedIds.has(item.id)}
      isHighlighted={highlightedId === item.id}
      selectionMode={selectionMode}
      useBatchThumbCache={batchCache}
      onSelect={onSelectTile}
      onOpen={onOpenTile}
      onContextMenuItem={hasContextMenu ? onContextMenuTile : undefined}
      onDragStartItem={onDragStartItem}
      shareToken={shareToken}
    />
  );

  const handleToggleSkeletonBucket = React.useCallback(
    (_bucket: string, allSelected: boolean, itemStart?: number, itemEnd?: number) => {
      if (!skeleton || itemStart === undefined || itemEnd === undefined) return;
      onSelectMultiple(Array.from(skeleton.ids.subarray(itemStart, itemEnd)), !allSelected);
    },
    [skeleton, onSelectMultiple],
  );

  const handleToggleFallbackBucket = React.useCallback(
    (bucket: string) => {
      void onCollectFallbackSelection([bucket], (ids) =>
        onSelectMultiple(ids, !ids.every((id) => selectedIdsRef.current.has(id))),
      );
    },
    [onCollectFallbackSelection, onSelectMultiple, selectedIdsRef],
  );

  return (
    <div ref={canvasRef} className="relative w-full [contain:layout_style]" role="group" aria-label="时间线照片"
      onFocus={event => {
        const id = (event.target as HTMLElement).dataset.tileId;
        if (id) setFocusedId(Number(id));
      }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        const id = (event.target as HTMLElement).dataset.tileId;
        if (!id || !event.key.startsWith('Arrow')) return;
        event.preventDefault();
        const next = adjacentTile(boxes, Number(id), event.key);
        if (next === undefined) return;
        const button = event.currentTarget.querySelector<HTMLButtonElement>(`[data-tile-id="${next}"]`);
        button?.focus({ preventScroll: true });
        if (compressed) {
          const box = boxes.find(candidate => candidate.id === next);
          if (box) revealTile(box.top, box.height);
        } else button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }}
      style={{ height: `${totalCanvasHeight}px`, overflow: compressed ? 'clip' : undefined }}>
      {marqueeRect && marqueeRect.width > 2 && marqueeRect.height > 2 && (
        <div
          className="absolute z-30 border-2 border-[var(--lumina-accent)] bg-teal-500/15 rounded-xs pointer-events-none"
          style={{
            left: `${marqueeRect.left}px`,
            top: `${marqueeRect.top - canvasOffset}px`,
            width: `${marqueeRect.width}px`,
            height: `${marqueeRect.height}px`,
          }}
        />
      )}

      {isFullSkeletonMode && skeleton ? (
        <>
          {renderedSkeletonBuckets.map((span) => {
            const count = span.itemEnd - span.itemStart;
            let allSelected = count > 0 && selectedIds.size >= count;
            for (let i = span.itemStart; allSelected && i < span.itemEnd; i++) {
              if (!selectedIds.has(skeleton.ids[i])) allSelected = false;
            }
            return (
              <TimelineBucketHeader
                key={span.bucket.bucket}
                bucket={span.bucket.bucket}
                count={span.bucket.count}
                headerHeight={headerHeight}
                top={span.top - canvasOffset}
                itemStart={span.itemStart}
                itemEnd={span.itemEnd}
                showSelectButton={!!onSelectTile && count > 0}
                allSelected={allSelected}
                selectionMode={selectionMode}
                isDayGranularity={isDayGranularity}
                onToggleSelect={handleToggleSkeletonBucket}
              />
            );
          })}

          {renderedSkeletonRows.map((box) => {
            const item = itemsById.get(box.id);
            if (item) return renderTile(item, box.left, box.top - canvasOffset, box.width, box.height, useBatchThumbCache);
            return (
              <div
                key={box.id}
                data-media-tile="true"
                className={`absolute overflow-hidden rounded-[var(--lumina-tile-radius)] lumina-skeleton ${
                  selectedIds.has(box.id) ? 'ring-3 ring-[var(--lumina-accent)] scale-[0.96]' : ''
                }`}
                style={{ left: `${box.left}px`, top: `${box.top - canvasOffset}px`, width: `${box.width}px`, height: `${box.height}px` }}
              />
            );
          })}
        </>
      ) : (
        entries.map((bp) => {
          const { items, layout } = bp;
          const monthIds =
            fallbackMonthSelectionsRef.current.get(bp.bucket.bucket) ??
            (items?.length === bp.bucket.count ? items.map((it) => it.id) : []);
          const allBucketSelected = monthIds.length > 0 && monthIds.every((id) => selectedIds.has(id));
          const { visibleRows } = bp;

          return (
            <section
              key={bp.key}
              className="absolute left-0 right-0"
              style={{ top: `${bp.top - canvasOffset}px`, height: `${bp.height}px` }}
            >
              {bp.headerHeight > 0 && (
                <TimelineBucketHeader
                  bucket={bp.bucket.bucket}
                  count={bp.bucket.count}
                  headerHeight={bp.headerHeight}
                  showSelectButton={!!onSelectTile && Boolean(items && items.length > 0)}
                  allSelected={allBucketSelected}
                  selectionMode={selectionMode}
                  isDayGranularity={isDayGranularity}
                  onToggleSelect={handleToggleFallbackBucket}
                />
              )}

              {layout ? (
                <div className="relative" style={{ height: `${layout.totalHeight}px` }}>
                  {visibleRows.map((row) =>
                    row.boxes.map((box) => renderTile(box.item, box.left, row.top, box.width, box.height, false)),
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5 opacity-60">
                  {Array.from({ length: Math.min(10, bp.bucket.count) }).map((_, i) => (
                    <div key={i} className="aspect-[4/3] rounded-[var(--lumina-tile-radius)] lumina-skeleton" />
                  ))}
                </div>
              )}
            </section>
          );
        })
      )}
    </div>
  );
});

TimelineCanvas.displayName = 'TimelineCanvas';
