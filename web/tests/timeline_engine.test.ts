import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decodeThumbBatchBinary,
  decodeTimelineSkeletonBinary,
  encodeThumbBatchBinary,
  encodeTimelineSkeletonBinary,
  quantizeAspectRatio,
} from '../../shared/timelineBinary.ts';
import { computeJustifiedLayout } from '../src/lib/justifiedLayout.ts';
import { formatMonthLabel } from '../src/lib/format.ts';
import { normalizeUserPreferences } from '../src/lib/preferences.ts';
import {
  buildQuickJumpIndex,
  buildYearOverviewGroups,
  computeScrollFraction,
  findActiveBucketAtCanvasY,
  resolveScrubberTarget,
} from '../src/lib/timelineNavigation.ts';
import {
  buildIdIndexMap,
  buildStaticSkeleton,
  buildTimelineGeometryLayout,
  captureFallbackAnchor,
  captureViewportAnchor,
  estimateFallbackPageBodyHeight,
  findVisibleBucketRange,
  findVisibleRowRange,
  intersectMarqueeInLayout,
  materializeRowBoxes,
  mutateSkeletonInline,
  resolveAnchorCanvasY,
  resolveFallbackAnchorY,
  resolveMediaCenterCanvasY,
  timelineReflowTarget,
} from '../src/lib/timelineLayoutEngine.ts';
import {
  collectMissingIdChunks,
  computeTimelineFetchPlan,
  createScrollVelocityTracker,
  evictFurthestMetadata,
  recordScrollSample,
} from '../src/lib/timelineScheduler.ts';
import { SmallThumbCache } from '../src/lib/thumbCache.ts';
import { contiguousTimelineItems, orderedTimelineItems } from '../src/components/timeline/loadedMedia.ts';
import { buildYearMarkers, getDensityConfig, layoutFallbackPages, type LayoutCache, type PageHeights } from '../src/components/timeline/timelineLayout.ts';
import type { MediaItem, TimelineBucket, TimelineSkeletonHeader } from '../src/lib/types.ts';

function makeMediaItem(
  id: number,
  width = 1600,
  height = 1200,
  monthBucket = '2025-08',
): MediaItem {
  return {
    id,
    libraryId: 1,
    filename: `IMG_${id}.jpg`,
    mediaType: 'photo',
    width,
    height,
    durationMs: null,
    takenAt: `${monthBucket}-01T10:00:00.000Z`,
    takenAtTs: Date.parse(`${monthBucket}-01T10:00:00.000Z`) + id * 1000,
    monthBucket,
    dayBucket: `${monthBucket}-01`,
    thumbhash: null,
    thumbReady: true,
    hasLivePhoto: false,
    isFavorite: false,
    rating: 0,
    isOrganized: false,
    isScreenshot: false,
    fileSize: 2048,
    mtimeMs: 1700000000000 + id,
    deletedAt: null,
  };
}

describe('Timeline Binary Codec, Zero-Allocation Layout Engine & Thumb LRU', () => {
  it('keeps selection in timeline order but stops lightbox navigation at unloaded gaps', () => {
    const [a, b, c, stale] = [1, 2, 3, 4].map(id => makeMediaItem(id));
    const ids = Uint32Array.of(2, 1, 9, 3);
    const index = new Map(Array.from(ids, (id, i) => [id, i] as const));
    const items = new Map([c, a, stale, b].map(item => [item.id, item]));
    const pages = [{ items: [b] }, { items: [a] }, { items: null }, { items: [c] }];
    for (const mode of [ids, null]) {
      assert.deepEqual(orderedTimelineItems(mode ? index : null, items, pages), [b, a, c]);
      assert.deepEqual(contiguousTimelineItems(a, mode, index, items, pages), [b, a]);
      assert.deepEqual(contiguousTimelineItems(c, mode, index, items, pages), [c]);
      assert.deepEqual(contiguousTimelineItems(stale, mode, index, items, pages), [stale]);
    }
  });

  it('reuses fallback page heights only for matching geometry and labels each year once', () => {
    const items = Array.from({ length: 129 }, (_, i) => makeMediaItem(i + 1));
    const { skeleton } = buildStaticSkeleton(items);
    const [bucket] = skeleton.header.buckets;
    const rows = items.slice(0, 128);
    const pages = new Map([[`${bucket.bucket}/0`, rows]]);
    const cache: LayoutCache = new WeakMap();
    const heights: PageHeights = new Map();
    const layout = (width: number) => {
      const { rowHeight, gap } = getDensityConfig('standard', width);
      return layoutFallbackPages([bucket], pages, width, rowHeight, gap, cache, heights);
    };
    const first = layout(640);
    assert.equal(first.length, 2);
    assert.equal(first[1].offset, 128);
    assert.equal(first[1].headerHeight, 0);
    assert.ok(first[0].layout);
    assert.equal(layout(640)[0].layout, first[0].layout);
    pages.clear();
    assert.equal(layout(640)[1].top, first[1].top);
    assert.notEqual(layout(1040)[1].top, first[1].top);
    pages.set(first[0].key, rows);
    assert.notEqual(layout(1040)[0].layout, first[0].layout);
    assert.deepEqual(buildYearMarkers([...first, { bucket: { ...bucket, bucket: '0000~' }, top: 9000 }], 10000),
      [{ year: '2025', fraction: 0 }, { year: '不详', fraction: 0.9 }]);
  });

  it('round-trips binary timeline skeleton across header alignment paddings and fallback mode', () => {
    for (const padLen of [0, 1, 2, 3]) {
      const bucketName = `2025-0${padLen + 1}`;
      const ids = new Uint32Array([101, 102, 103, 104]);
      const ratios = new Uint16Array([
        quantizeAspectRatio(4000, 3000),
        quantizeAspectRatio(3000, 4000),
        quantizeAspectRatio(1600, 900),
        quantizeAspectRatio(0, 0),
      ]);
      const header: TimelineSkeletonHeader = {
        version: 1,
        mode: 'full',
        totalCount: 4,
        buckets: [
          {
            bucket: bucketName + 'x'.repeat(padLen),
            count: 4,
            photoCount: 4,
            videoCount: 0,
            latestTakenAtTs: 2000,
            earliestTakenAtTs: 1000,
            sumAspectRatio: 5.19,
          },
        ],
      };

      const encoded = encodeTimelineSkeletonBinary(header, ids, ratios);
      const ab = encoded.buffer.slice(
        encoded.byteOffset,
        encoded.byteOffset + encoded.byteLength,
      ) as ArrayBuffer;
      const decoded = decodeTimelineSkeletonBinary(ab);
      assert.equal(decoded.header.mode, 'full');
      assert.equal(decoded.header.totalCount, 4);
      assert.deepEqual(Array.from(decoded.ids), [101, 102, 103, 104]);
      assert.deepEqual(Array.from(decoded.ratios), Array.from(ratios));
    }

    // Fallback mode encodes buckets without binary arrays
    const fbEncoded = encodeTimelineSkeletonBinary(
      {
        version: 1,
        mode: 'fallback',
        totalCount: 500_000,
        buckets: [
          {
            bucket: '2025-08',
            count: 500_000,
            photoCount: 500_000,
            videoCount: 0,
            latestTakenAtTs: 2000,
            earliestTakenAtTs: 1000,
            sumAspectRatio: 620_000,
          },
        ],
      },
      new Uint32Array(0),
      new Uint16Array(0),
    );
    const fbDecoded = decodeTimelineSkeletonBinary(
      fbEncoded.buffer.slice(
        fbEncoded.byteOffset,
        fbEncoded.byteOffset + fbEncoded.byteLength,
      ) as ArrayBuffer,
    );
    assert.equal(fbDecoded.header.mode, 'fallback');
    assert.equal(fbDecoded.ids.length, 0);
    assert.equal(fbDecoded.ratios.length, 0);
  });

  it('round-trips binary batch thumbnail packs with mixed ok/pending/denied/missing statuses', () => {
    const p1 = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3]);
    const p2 = new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 8]);
    const encoded = encodeThumbBatchBinary(
      [
        { id: 1, mtimeMs: 111, byteLength: p1.byteLength, status: 'ok' },
        { id: 2, mtimeMs: 222, byteLength: 0, status: 'pending' },
        { id: 3, mtimeMs: 0, byteLength: 0, status: 'denied' },
        { id: 4, mtimeMs: 444, byteLength: p2.byteLength, status: 'ok' },
        { id: 5, mtimeMs: 0, byteLength: 0, status: 'missing' },
      ],
      [p1, p2],
    );
    const decoded = decodeThumbBatchBinary(
      encoded.buffer.slice(
        encoded.byteOffset,
        encoded.byteOffset + encoded.byteLength,
      ) as ArrayBuffer,
    );
    assert.equal(decoded.length, 5);
    assert.equal(decoded[0].status, 'ok');
    assert.deepEqual(Array.from(decoded[0].bytes ?? []), Array.from(p1));
    assert.equal(decoded[1].status, 'pending');
    assert.equal(decoded[1].bytes, null);
    assert.equal(decoded[2].status, 'denied');
    assert.equal(decoded[3].status, 'ok');
    assert.deepEqual(Array.from(decoded[3].bytes ?? []), Array.from(p2));
    assert.equal(decoded[4].status, 'missing');
  });

  it('matches computeJustifiedLayout geometry and runs 100k-item layout cleanly in milliseconds', () => {
    const items = [
      makeMediaItem(1, 1600, 1200),
      makeMediaItem(2, 1200, 1600),
      makeMediaItem(3, 1920, 1080),
      makeMediaItem(4, 1080, 1920),
      makeMediaItem(5, 1600, 1200),
      makeMediaItem(6, 1600, 1200),
      makeMediaItem(7, 1600, 1200),
    ];
    const legacy = computeJustifiedLayout(items, 960, 210, 6, false);
    const { skeleton } = buildStaticSkeleton(items);
    const engine = buildTimelineGeometryLayout(
      skeleton.header.buckets,
      skeleton.ratios,
      960,
      210,
      6,
      44,
      14,
    );

    assert.equal(engine.rowCount, legacy.rows.length);
    for (let r = 0; r < engine.rowCount; r++) {
      assert.ok(Math.abs(engine.rowHeight[r] - legacy.rows[r].height) < 0.5);
      const boxes = materializeRowBoxes(engine, skeleton.ids, skeleton.ratios, r);
      assert.equal(boxes.length, legacy.rows[r].boxes.length);
      for (let i = 0; i < boxes.length; i++) {
        assert.ok(Math.abs(boxes[i].left - legacy.rows[r].boxes[i].left) < 1);
        assert.ok(Math.abs(boxes[i].width - legacy.rows[r].boxes[i].width) < 1);
      }
    }

    // 100,000-photo layout benchmark across 100 months
    const COUNT = 100_000;
    const MONTHS = 100;
    const perMonth = COUNT / MONTHS;
    const buckets: TimelineBucket[] = [];
    const ids = new Uint32Array(COUNT);
    const ratios = new Uint16Array(COUNT);
    const sampleRatios = [750, 1333, 1500, 1778, 563, 1000];
    for (let m = 0; m < MONTHS; m++) {
      const year = 2026 - Math.floor(m / 12);
      const mon = String(12 - (m % 12)).padStart(2, '0');
      buckets.push({
        bucket: `${year}-${mon}`,
        count: perMonth,
        photoCount: perMonth,
        videoCount: 0,
        latestTakenAtTs: 1000,
        earliestTakenAtTs: 500,
      });
    }
    for (let i = 0; i < COUNT; i++) {
      ids[i] = i + 1;
      ratios[i] = sampleRatios[i % sampleRatios.length];
    }

    const t0 = performance.now();
    const bigLayout = buildTimelineGeometryLayout(buckets, ratios, 1280, 210, 6, 44, 14);
    const elapsedMs = performance.now() - t0;
    assert.equal(bigLayout.buckets.length, MONTHS);
    assert.ok(bigLayout.rowCount > 15_000);
    assert.ok(elapsedMs < 250, `100k numeric layout took ${elapsedMs.toFixed(1)}ms`);

    const midY = bigLayout.totalHeight * 0.5;
    const visRows = findVisibleRowRange(bigLayout, midY, midY + 900);
    assert.ok(visRows.endRow > visRows.startRow);
    const visBuckets = findVisibleBucketRange(bigLayout, midY, midY + 900);
    assert.ok(visBuckets.endBucket > visBuckets.startBucket);
  });

  it('keeps the same part of a photo row visible when folding to a shorter row', () => {
    const { skeleton } = buildStaticSkeleton(Array.from({ length: 80 }, (_, i) => makeMediaItem(i + 1)));
    const layout = (width: number, height: number) =>
      buildTimelineGeometryLayout(skeleton.header.buckets, skeleton.ratios, width, height, 6, 44, 14);
    const expanded = layout(672, 210);
    const folded = layout(352, 140);
    const index = buildIdIndexMap(skeleton.ids);
    const anchor = captureViewportAnchor(expanded, skeleton.ids, expanded.rowTop[4] + expanded.rowHeight[4] * 0.9);
    assert.ok(anchor);
    const y = resolveAnchorCanvasY(folded, index, anchor);
    assert.ok(y !== null);
    const row = findVisibleRowRange(folded, y, y).startRow;
    assert.ok(materializeRowBoxes(folded, skeleton.ids, skeleton.ratios, row).some(box => box.id === anchor.mediaId));
    assert.ok(Math.abs((y - folded.rowTop[row]) / folded.rowHeight[row] - 0.9) < 0.001);
    const header = captureViewportAnchor(expanded, skeleton.ids, 12);
    assert.ok(header);
    assert.equal(resolveAnchorCanvasY(folded, index, header), 12);
  });

  it('distinguishes a temporarily clamped row from intentionally scrolling to the end', () => {
    const row = { mediaId: 587, offsetInRow: 56 };
    const intermediate = { anchor: row, scrollTop: 20062 };
    const capture = (offsetInRow: number) => ({ mediaId: 581, offsetInRow });
    assert.equal(timelineReflowTarget(intermediate, 20062, 180, true, capture), row);
    assert.equal(timelineReflowTarget(intermediate, 20062.5, 180, true, capture), row);
    assert.equal(timelineReflowTarget(intermediate, 20120, 180, true, capture), 'end');
    assert.deepEqual(timelineReflowTarget(intermediate, 19860, 180, false, capture), capture(19680));
    assert.equal(timelineReflowTarget(intermediate, 0, 180, false, capture), null);
    assert.equal(timelineReflowTarget(null, 24116, 180, true, capture), 'end');
  });

  it('anchors within a loaded fallback page across folding and placeholder height changes', () => {
    const items = Array.from({ length: 40 }, (_, i) => makeMediaItem(i + 81, i % 3 ? 1600 : 900));
    const page = (width: number, top: number) => {
      const layout = computeJustifiedLayout(items, width, 140, 6);
      return { key: '2025-08/0', top, headerHeight: 44, layout, height: layout.totalHeight + 58 };
    };
    const folded = page(442, 3900);
    const expanded = page(627, 2600);
    const row = folded.layout.rows[6];
    const y = folded.top + folded.headerHeight + row.top + row.height * 0.75;
    const anchor = captureFallbackAnchor([folded], y);
    assert.ok(anchor);
    const nextY = resolveFallbackAnchorY([expanded], anchor);
    assert.ok(nextY !== null);
    const target = expanded.layout.rows.find(r => r.boxes.some(box => box.item.id === row.boxes[0].item.id));
    assert.ok(target);
    assert.ok(Math.abs(nextY - expanded.top - expanded.headerHeight - target.top - target.height * 0.75) < 0.01);
    assert.equal(resolveFallbackAnchorY([folded], anchor), y);
    assert.equal(resolveFallbackAnchorY([{ ...expanded, key: '2025-07/0' }], anchor), null);
    const header = captureFallbackAnchor([folded], folded.top + 12);
    assert.ok(header);
    assert.equal(resolveFallbackAnchorY([expanded], header), expanded.top + 12);
    const unloaded = { ...folded, layout: null, height: 1044 };
    const estimated = captureFallbackAnchor([unloaded], unloaded.top + 544);
    assert.ok(estimated);
    assert.equal(resolveFallbackAnchorY([{ ...unloaded, height: 2044 }], estimated), unloaded.top + 1044);
  });

  it('preserves exact mediaId anchor across resize, density switch, inline mutations & marquee', () => {
    const items = Array.from({ length: 60 }, (_, idx) =>
      makeMediaItem(idx + 1, idx % 2 === 0 ? 1600 : 1200, idx % 2 === 0 ? 1200 : 1600, idx < 30 ? '2025-09' : '2025-08'),
    );
    const { skeleton } = buildStaticSkeleton(items);
    const idMap = buildIdIndexMap(skeleton.ids);

    const desktopLayout = buildTimelineGeometryLayout(
      skeleton.header.buckets,
      skeleton.ratios,
      1200,
      210,
      6,
      44,
      14,
    );
    const midY = desktopLayout.totalHeight * 0.45;
    const anchor = captureViewportAnchor(desktopLayout, skeleton.ids, midY);
    assert.ok(anchor);

    // Switch density to comfortable and shrink width -> anchor resolves to exact row containing same mediaId
    const narrowComfortLayout = buildTimelineGeometryLayout(
      skeleton.header.buckets,
      skeleton.ratios,
      720,
      265,
      8,
      44,
      14,
    );
    const resolvedY = resolveAnchorCanvasY(narrowComfortLayout, idMap, anchor);
    assert.ok(resolvedY !== null);
    const afterAnchor = captureViewportAnchor(
      narrowComfortLayout,
      skeleton.ids,
      resolvedY,
    );
    assert.equal(afterAnchor?.mediaId, anchor.mediaId);

    // Center reveal for Lightbox close
    const centerY = resolveMediaCenterCanvasY(narrowComfortLayout, idMap, 45, 700);
    assert.ok(centerY !== null && centerY >= 0);

    // Inline remove falls back to neighbor seamlessly
    const removedSkeleton = mutateSkeletonInline(skeleton, idMap, {
      type: 'remove',
      id: anchor.mediaId,
    });
    assert.ok(removedSkeleton);
    assert.equal(removedSkeleton.header.totalCount, 59);
    const nextLayout = buildTimelineGeometryLayout(
      removedSkeleton.header.buckets,
      removedSkeleton.ratios,
      720,
      265,
      8,
      44,
      14,
    );
    const fallbackY = resolveAnchorCanvasY(
      nextLayout,
      buildIdIndexMap(removedSkeleton.ids),
      anchor,
    );
    assert.ok(fallbackY !== null);

    // Marquee selects across unloaded tiles accurately
    const firstRowBox = materializeRowBoxes(desktopLayout, skeleton.ids, skeleton.ratios, 0)[0];
    const hit = intersectMarqueeInLayout(
      desktopLayout,
      skeleton.ids,
      skeleton.ratios,
      firstRowBox.left + 2,
      firstRowBox.left + firstRowBox.width - 2,
      firstRowBox.top + 2,
      firstRowBox.top + firstRowBox.height - 2,
    );
    assert.deepEqual(hit, [firstRowBox.id]);

    // Fallback page estimator accounts for portrait vs landscape sumAspectRatio
    const portraitEst = estimateFallbackPageBodyHeight(
      { bucket: '2025-08', count: 100, photoCount: 100, videoCount: 0, latestTakenAtTs: 1, earliestTakenAtTs: 1, sumAspectRatio: 75 },
      100,
      1000,
      200,
      6,
    );
    const landscapeEst = estimateFallbackPageBodyHeight(
      { bucket: '2025-08', count: 100, photoCount: 100, videoCount: 0, latestTakenAtTs: 1, earliestTakenAtTs: 1, sumAspectRatio: 180 },
      100,
      1000,
      200,
      6,
    );
    assert.ok(landscapeEst > portraitEst * 1.8);
  });

  it('schedules velocity-aware fetches, directional prefetch & furthest-item metadata eviction', () => {
    const tracker = createScrollVelocityTracker();
    recordScrollSample(tracker, 0, 1000, 800);
    const slow = recordScrollSample(tracker, 120, 1100, 800); // 1200px/s -> 0.55*1200 = 660px/s < 2.5 screens
    assert.equal(slow.isFastScrolling, false);
    assert.equal(slow.direction, 1);

    const fast = recordScrollSample(tracker, 1500, 1150, 800); // huge flick > 2.5 screens/s
    assert.equal(fast.isFastScrolling, true);

    const scrubPlan = computeTimelineFetchPlan({
      visibleStartIdx: 100,
      visibleEndIdx: 140,
      totalCount: 5000,
      direction: 1,
      isScrubbing: true,
      isFastScrolling: false,
    });
    assert.equal(scrubPlan.shouldFetch, false);

    const downPlan = computeTimelineFetchPlan({
      visibleStartIdx: 100,
      visibleEndIdx: 140,
      totalCount: 5000,
      direction: 1,
      isScrubbing: false,
      isFastScrolling: false,
    });
    assert.equal(downPlan.shouldFetch, true);
    assert.equal(downPlan.prefetchRange[0], 90);
    assert.equal(downPlan.prefetchRange[1], 180);

    const upPlan = computeTimelineFetchPlan({
      visibleStartIdx: 100,
      visibleEndIdx: 140,
      totalCount: 5000,
      direction: -1,
      isScrubbing: false,
      isFastScrolling: false,
    });
    assert.equal(upPlan.prefetchRange[0], 60);
    assert.equal(upPlan.prefetchRange[1], 150);

    // Chunk collection skips loaded & in-flight items
    const ids = new Uint32Array([1, 2, 3, 4, 5, 6]);
    const loaded = new Map<number, MediaItem>([[2, makeMediaItem(2)]]);
    const inFlight = new Set<number>([4]);
    assert.deepEqual(
      collectMissingIdChunks(ids, 0, 6, loaded, inFlight, 2),
      [[1, 3], [5, 6]],
    );

    // Furthest eviction keeps items near viewport center
    const metaCache = new Map<number, MediaItem>();
    const idxMap = new Map<number, number>();
    for (let i = 0; i < 10; i++) {
      metaCache.set(i + 1, makeMediaItem(i + 1));
      idxMap.set(i + 1, i * 100);
    }
    evictFurthestMetadata(metaCache, idxMap, 500, 4);
    assert.equal(metaCache.size, 4);
    assert.ok(metaCache.has(6)); // index 500
    assert.ok(!metaCache.has(1)); // index 0 (furthest)
  });

  it('enforces byte-budgeted furthest-first LRU eviction, mtime invalidation & clearAll security wipe', async () => {
    const revoked: string[] = [];
    let seq = 0;
    const cache = new SmallThumbCache({
      maxBytes: 200,
      maxEntries: 50,
      batchSize: 2,
      createObjectUrl: (b) => `blob:test-${++seq}-${b.byteLength}`,
      revokeObjectUrl: (u) => revoked.push(u),
      fetchBatch: async (ids) =>
        ids.map((id) =>
          id === 99
            ? { id, mtimeMs: 100, status: 'pending', bytes: null }
            : { id, mtimeMs: 100, status: 'ok', bytes: new Uint8Array(90) },
        ),
    });

    cache.setViewportCenter(500);
    // Insert far entry (index 0, 90B), near entry (index 500, 90B), another near entry (index 505, 90B -> total 270 > 200)
    const uFar = cache.put(1, 100, new Uint8Array(90), 0);
    cache.put(2, 100, new Uint8Array(90), 500);
    cache.put(3, 100, new Uint8Array(90), 505);

    assert.equal(cache.getObjectUrl(1, 100), null, 'Far item must be evicted first');
    assert.ok(revoked.includes(uFar), 'Evicted blob URL must be revoked immediately');
    assert.ok(cache.getObjectUrl(2, 100), 'Near item must remain cached');
    assert.ok(cache.getObjectUrl(3, 100), 'Near item must remain cached');

    // Updating mtime revokes old version
    const oldUrl2 = cache.getObjectUrl(2, 100)!;
    const newUrl2 = cache.put(2, 200, new Uint8Array(80), 500);
    assert.notEqual(newUrl2, oldUrl2);
    assert.ok(revoked.includes(oldUrl2));
    assert.equal(cache.getObjectUrl(2, 100), null);
    assert.equal(cache.getObjectUrl(2, 200), newUrl2);

    // Batch fetch marks pending IDs cleanly & caches ok IDs
    cache.requestBatch([
      { id: 10, mtimeMs: 100, timelineIndex: 510 },
      { id: 99, mtimeMs: 100, timelineIndex: 511 },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(cache.getObjectUrl(10, 100));
    assert.equal(cache.isPendingFallback(99, 100), true);

    // clearAll revokes every remaining URL and resets stats to zero
    const beforeClearRevoked = revoked.length;
    cache.clearAll();
    assert.equal(cache.getStats().entryCount, 0);
    assert.equal(cache.getStats().totalBytes, 0);
    assert.ok(revoked.length > beforeClearRevoked);
  });

  it('derives year overview cards, quick-jump matrix, day labels, sticky header state & scrubber math', () => {
    // Day formatting with deterministic UTC weekday
    assert.equal(formatMonthLabel('2025-08-15'), '2025年8月15日 周五');
    assert.equal(formatMonthLabel('2025-08'), '2025年8月');

    // Granularity preference normalization
    assert.equal(normalizeUserPreferences({ timelineGranularity: 'day' }).timelineGranularity, 'day');
    assert.equal(normalizeUserPreferences({ timelineGranularity: 'year' }).timelineGranularity, 'year');
    assert.equal(
      normalizeUserPreferences({ timelineGranularity: 'invalid' as unknown as 'month' }).timelineGranularity,
      'month',
    );

    const items = [
      { ...makeMediaItem(1, 1600, 1200, '2025-11'), dayBucket: '2025-11-20' },
      { ...makeMediaItem(2, 1600, 1200, '2025-11'), dayBucket: '2025-11-18' },
      { ...makeMediaItem(3, 1600, 1200, '2025-06'), dayBucket: '2025-06-05' },
      { ...makeMediaItem(4, 1600, 1200, '2025-02'), dayBucket: '2025-02-01' },
      { ...makeMediaItem(5, 1600, 1200, '2024-08'), dayBucket: '2024-08-10' },
      {
        ...makeMediaItem(6, 1600, 1200, '0000~0000~winter'),
        dayBucket: '1970-01-01',
        estimatedDate: { startYear: null, endYear: null, season: 'winter' as const },
      },
    ];

    // Static skeleton supports day grouping while keeping estimated periods intact
    const dayBuilt = buildStaticSkeleton(items, 'day');
    assert.deepEqual(
      dayBuilt.skeleton.header.buckets.map((b) => b.bucket),
      ['2025-11-20', '2025-11-18', '2025-06-05', '2025-02-01', '2024-08-10', '0000~0000~winter'],
    );

    // Year overview folds days into years & months with spread cover IDs
    const years = buildYearOverviewGroups(dayBuilt.skeleton);
    assert.equal(years.length, 3);
    assert.equal(years[0].yearKey, '2025');
    assert.equal(years[0].totalCount, 4);
    assert.equal(years[0].coverIds.length, 4);
    assert.deepEqual(
      years[0].months.map((m) => [m.shortLabel, m.count]),
      [
        ['11月', 2],
        ['6月', 1],
        ['2月', 1],
      ],
    );
    assert.equal(years[2].yearKey, 'unknown');
    assert.equal(years[2].label, '年份不详');

    // Quick-jump matrix folds day buckets into month entries targeting latest day of month
    const qj = buildQuickJumpIndex(dayBuilt.skeleton.header.buckets);
    assert.equal(qj[0].yearKey, '2025');
    assert.equal(qj[0].months[0].monthKey, '2025-11');
    assert.equal(qj[0].months[0].targetBucket, '2025-11-20');
    assert.equal(qj[0].months[0].count, 2);

    // Sticky active bucket detection + scrubber fraction resolution
    const layout = buildTimelineGeometryLayout(
      dayBuilt.skeleton.header.buckets,
      dayBuilt.skeleton.ratios,
      900,
      210,
      6,
      44,
      14,
    );
    const atTop = findActiveBucketAtCanvasY(layout, 0);
    assert.equal(atTop?.span.bucket.bucket, '2025-11-20');
    assert.equal(atTop?.headerPassed, false);

    const passedFirstHeader = findActiveBucketAtCanvasY(layout, 40);
    assert.equal(passedFirstHeader?.span.bucket.bucket, '2025-11-20');
    assert.equal(passedFirstHeader?.headerPassed, true);

    // Hide floating pill when next bucket's inline heading enters the top 56px overlap zone
    const nearNextHeader = findActiveBucketAtCanvasY(
      layout,
      layout.buckets[1].top - 24,
    );
    assert.equal(nearNextHeader?.headerPassed, false);

    assert.equal(computeScrollFraction(0, layout.totalHeight, 500), 0);
    assert.equal(computeScrollFraction(layout.totalHeight, layout.totalHeight, 500), 1);
    const midHit = resolveScrubberTarget(layout, 0.5, 500);
    assert.ok(midHit !== null);
    assert.ok(midHit.targetCanvasY > 0);
  });
});
