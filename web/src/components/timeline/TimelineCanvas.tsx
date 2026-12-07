import React from 'react';
import type { JustifiedRow } from '../../lib/justifiedLayout';
import type {
  BucketLayoutSpan,
  MaterializedTileBox,
} from '../../lib/timelineLayoutEngine';
import type { MediaItem, TimelineSkeletonData } from '../../lib/types';
import { MediaTile } from './MediaTile';
import { TimelineBucketHeader } from './TimelineBucketHeader';
import type {
  FallbackBucketPosition,
  MarqueeRect,
} from './useTimelineMarquee';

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

interface TimelineCanvasProps {
  canvasRef: React.RefObject<HTMLDivElement | null>;
  totalCanvasHeight: number;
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
  minVisibleY: number;
  maxVisibleY: number;
  hasContextMenu: boolean;
  onSelectMultiple: (ids: number[], selected: boolean) => void;
  onCollectFallbackSelection: (
    buckets: string[],
    cb: (ids: number[]) => void,
  ) => Promise<void>;
  onSelectTile: (id: number, shiftKey: boolean) => void;
  onOpenTile: (item: MediaItem) => void;
  onContextMenuTile: (e: React.MouseEvent, item: MediaItem) => void;
  onDragStartItem: (e: React.DragEvent, id: number) => void;
}

export const TimelineCanvas: React.FC<TimelineCanvasProps> = ({
  canvasRef,
  totalCanvasHeight,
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
  return (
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
              <TimelineBucketHeader
                key={span.bucket.bucket}
                bucket={span.bucket.bucket}
                count={span.bucket.count}
                headerHeight={headerHeight}
                top={span.top}
                showSelectButton={!shareToken && span.itemEnd > span.itemStart}
                allSelected={allSelected}
                selectionMode={selectionMode}
                isDayGranularity={isDayGranularity}
                onToggleSelect={() => {
                  const monthIds = Array.from(
                    skeleton.ids.subarray(span.itemStart, span.itemEnd),
                  );
                  onSelectMultiple(monthIds, !allSelected);
                }}
              />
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
                onSelect={onSelectTile}
                onOpen={onOpenTile}
                onContextMenuItem={hasContextMenu ? onContextMenuTile : undefined}
                onDragStartItem={onDragStartItem}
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
                <TimelineBucketHeader
                  bucket={bp.bucket.bucket}
                  count={bp.bucket.count}
                  headerHeight={bp.headerHeight}
                  showSelectButton={!shareToken && Boolean(items && items.length > 0)}
                  allSelected={allBucketSelected}
                  selectionMode={selectionMode}
                  isDayGranularity={false}
                  onToggleSelect={() =>
                    void onCollectFallbackSelection(
                      [bp.bucket.bucket],
                      (ids) =>
                        onSelectMultiple(
                          ids,
                          !ids.every((id) => selectedIdsRef.current.has(id)),
                        ),
                    )
                  }
                />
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
                        onSelect={onSelectTile}
                        onOpen={onOpenTile}
                        onContextMenuItem={
                          hasContextMenu ? onContextMenuTile : undefined
                        }
                        onDragStartItem={onDragStartItem}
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
  );
};
