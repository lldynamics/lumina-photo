import type { Dispatch, SetStateAction } from 'react';
import { api, ApiHttpError } from '../../lib/api';
import { sharedSmallThumbCache } from '../../lib/thumbCache';
import {
  collectMissingIdChunks,
  computeTimelineFetchPlan,
  evictFurthestMetadata,
  getAdaptiveClientBudgets,
} from '../../lib/timelineScheduler';
import type { MediaFilterParams, MediaItem } from '../../lib/types';

interface ActiveMetaFlight {
  controller: AbortController;
  ids: Set<number>;
  minIndex: number;
  maxIndex: number;
}

interface LoadOptions {
  ids: Uint32Array;
  viewport: {
    visibleStartIdx: number;
    visibleEndIdx: number;
    overscanStartIdx: number;
    overscanEndIdx: number;
  };
  idToIndex: ReadonlyMap<number, number>;
  direction: -1 | 0 | 1;
  isScrubbing: boolean;
  isFastScrolling: boolean;
  activeFilter: MediaFilterParams;
  currentItems: ReadonlyMap<number, MediaItem>;
  useBatchThumbCache: boolean;
  isCurrent: () => boolean;
  handleLocked: () => void;
  setPageError: (failed: boolean) => void;
  setItemsById: Dispatch<SetStateAction<Map<number, MediaItem>>>;
}

// Each mounted timeline owns its own requests. A cancelled request must never
// release an ID reserved by a newer request for the same media.
export function createTimelineMetadataLoader() {
  const flights = new Set<ActiveMetaFlight>();
  const pending = new Set<number>();
  const missing = new Set<number>();
  let stale = new Set<number>();

  function release(flight: ActiveMetaFlight) {
    if (flights.delete(flight)) {
      for (const id of flight.ids) pending.delete(id);
    }
  }

  // Detach only this ID from older batches. Their completion must not
  // overwrite an edit, schedule a stale thumbnail or release a newer read.
  function supersede(id: number) {
    stale.delete(id);
    missing.delete(id);
    if (!pending.delete(id)) return false;
    for (const flight of flights) flight.ids.delete(id);
    return true;
  }

  function abort(keepRange?: [number, number]) {
    for (const flight of flights) {
      if (keepRange && flight.maxIndex >= keepRange[0] && flight.minIndex < keepRange[1]) continue;
      flight.controller.abort();
      release(flight);
    }
  }

  function load({
    ids,
    viewport,
    idToIndex,
    direction,
    isScrubbing,
    isFastScrolling,
    activeFilter,
    currentItems,
    useBatchThumbCache,
    isCurrent,
    handleLocked,
    setPageError,
    setItemsById,
  }: LoadOptions) {
    const totalCount = ids.length;
    if (totalCount === 0) return;

    const centerIndex = Math.floor((viewport.visibleStartIdx + viewport.visibleEndIdx) / 2);
    sharedSmallThumbCache.setViewportCenter(centerIndex);

    const plan = computeTimelineFetchPlan({
      visibleStartIdx: viewport.visibleStartIdx,
      visibleEndIdx: viewport.visibleEndIdx,
      totalCount,
      direction,
      isScrubbing,
      isFastScrolling,
    });

    if (!plan.shouldFetch) {
      abort([viewport.overscanStartIdx, viewport.overscanEndIdx]);
      sharedSmallThumbCache.abortOutsideRange(viewport.overscanStartIdx, viewport.overscanEndIdx);
      return;
    }

    const [visStart, visEnd] = plan.visibleRange;
    const [preStart, preEnd] = plan.prefetchRange;
    abort([preStart, preEnd]);
    sharedSmallThumbCache.abortOutsideRange(preStart, preEnd);

    const freshLoaded =
      stale.size === 0 && missing.size === 0
        ? currentItems
        : { has: (id: number) => missing.has(id) || (currentItems.has(id) && !stale.has(id)) };

    // Reserve visible IDs first, then fill gaps in the prefetch range.
    const budgets = getAdaptiveClientBudgets();
    let protectedIds: Set<number> | undefined;
    const request = (uniqueChunk: number[]) => {
      protectedIds ??= new Set(ids.subarray(preStart, preEnd));

      let minIdx = Number.MAX_SAFE_INTEGER;
      let maxIdx = 0;
      for (const id of uniqueChunk) {
        pending.add(id);
        const idx = idToIndex.get(id) ?? centerIndex;
        if (idx < minIdx) minIdx = idx;
        if (idx > maxIdx) maxIdx = idx;
      }

      const controller = new AbortController();
      const flight: ActiveMetaFlight = {
        controller,
        ids: new Set(uniqueChunk),
        minIndex: minIdx,
        maxIndex: maxIdx,
      };
      flights.add(flight);

      api
        .getTimelineItemsByIds(uniqueChunk, activeFilter, controller.signal)
        .then((res) => {
          if (controller.signal.aborted || !isCurrent() || !flight.ids.size) return;
          const accepted = Array.from(flight.ids);
          const returned = res.items.filter(it => flight.ids.has(it.id));
          const returnedById = new Map<number, MediaItem>(returned.map((it) => [it.id, it]));

          for (const id of accepted) {
            stale.delete(id);
            const fresh = returnedById.get(id);
            if (fresh) {
              missing.delete(id);
              const old = currentItems.get(id);
              if (old && old.mtimeMs !== fresh.mtimeMs) sharedSmallThumbCache.invalidateMedia(id);
            } else if (missing.size < 2000) missing.add(id);
          }

          setItemsById((prev) => {
            const next = new Map(prev);
            for (const id of accepted) {
              const fresh = returnedById.get(id);
              if (fresh) next.set(id, fresh);
              else next.delete(id);
            }
            evictFurthestMetadata(
              next,
              idToIndex,
              centerIndex,
              budgets.metadataMaxEntries,
              protectedIds,
            );
            return next;
          });

          if (useBatchThumbCache && returned.length > 0) {
            sharedSmallThumbCache.requestBatch(
              returned.map((it) => ({
                id: it.id,
                mtimeMs: it.mtimeMs,
                timelineIndex: idToIndex.get(it.id) ?? centerIndex,
              })),
              { persist: useBatchThumbCache },
            );
          }
        })
        .catch((err) => {
          if (controller.signal.aborted || !isCurrent()) return;
          if (err instanceof ApiHttpError && (err.folderLocked || err.status === 423)) {
            handleLocked();
            return;
          }
          if ((err as Error).name !== 'AbortError') {
            setPageError(true);
            console.warn('Failed fetching timeline items batch:', err);
          }
        })
        .finally(() => release(flight));
    };
    for (const [start, end] of [plan.visibleRange, plan.prefetchRange]) {
      for (const chunk of collectMissingIdChunks(ids, start, end, freshLoaded, pending)) {
        request(chunk);
      }
    }

    if (useBatchThumbCache) {
      const thumbBatch: Array<{ id: number; mtimeMs?: number; timelineIndex: number }> = [];
      const appendThumbRange = (start: number, end: number, skipStart = -1, skipEnd = -1) => {
        for (let i = start; i < end; i++) {
          if (i >= skipStart && i < skipEnd) continue;
          const id = ids[i];
          const it = currentItems.get(id);
          if (it) thumbBatch.push({ id, mtimeMs: it.mtimeMs, timelineIndex: i });
        }
      };
      appendThumbRange(visStart, visEnd);
      appendThumbRange(preStart, preEnd, visStart, visEnd);
      if (thumbBatch.length > 0) {
        sharedSmallThumbCache.requestBatch(thumbBatch, { persist: useBatchThumbCache });
      }
    }
  }

  return {
    load,
    abort,
    supersede,
    reset() {
      stale.clear();
      missing.clear();
    },
    retryMissing() {
      missing.clear();
    },
    markStale(ids: Iterable<number>) {
      stale = new Set(ids);
    },
  };
}
