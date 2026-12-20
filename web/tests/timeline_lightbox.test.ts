import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LightboxActions } from '../src/components/lightbox/LightboxActions.tsx';
import { enqueueMediaEdit, pendingMarks } from '../src/components/lightbox/mediaEdits.ts';
import { removeFallbackItem, removeFromFallbackPages } from '../src/lib/timelineLayoutEngine.ts';
import type { TimelineSkeletonData } from '../src/lib/types.ts';
import { activeBucketHeader, bucketScrollTop, buildYearOverviewGroups } from '../src/lib/timelineNavigation.ts';
import { logicalScrollTop, MAX_CANVAS_HEIGHT, timelineScrollRange } from '../src/lib/timelineScroll.ts';

test('remeasuring a placeholder while pinned at End recomputes the visible last page at the same scrollTop', () => {
  const viewport = 728;
  const header = 196;
  const padding = 64;
  const old = timelineScrollRange(41_500_000, viewport, header);
  const measured = timelineScrollRange(41_492_000, viewport, header);
  const physicalEnd = MAX_CANVAS_HEIGHT - viewport + header + padding;
  const previous = { range: old, native: physicalEnd, top: old.toLogical(physicalEnd) };
  const bottom = 41_492_000 - viewport + header + padding;
  assert.equal(logicalScrollTop(measured, physicalEnd, previous, bottom + viewport), bottom);
  assert.equal(logicalScrollTop(measured, physicalEnd, previous), bottom);
  const target = 41_105_000.25;
  const rounded = Math.round(measured.toNative(target));
  const top = logicalScrollTop(measured, rounded, previous, target);
  assert.equal(top, target);
  assert.equal(logicalScrollTop(measured, rounded, { range: measured, native: rounded, top }), target);
});

test('large timelines reach the final month without scaling tiles or losing offsets to the browser height limit', () => {
  const viewport = 728;
  const header = 258;
  for (const height of [0, 750, MAX_CANVAS_HEIGHT, MAX_CANVAS_HEIGHT + 1, 41_508_300, 215_887_351]) {
    const range = timelineScrollRange(height, viewport, header);
    assert.equal(range.compressed, height > MAX_CANVAS_HEIGHT);
    assert.equal(range.canvasHeight, Math.min(height, MAX_CANVAS_HEIGHT));
    assert.equal(range.toNative(header - 1), header - 1);
    assert.equal(range.toLogical(header), header);
    const end = Math.max(0, height - viewport);
    const last = Math.max(0, range.canvasHeight - viewport);
    let previous = -1;
    for (const fraction of [0, 0.11, 0.5, 0.991, 0.999, 1]) {
      const top = header + fraction * end;
      const native = range.toNative(top);
      assert.ok(native >= previous && native <= header + last);
      if (!range.compressed) assert.equal(native, top);
      assert.ok(Math.abs(range.toLogical(native) - top) < 0.000001);
      const shift = top - native;
      const row = top + 170;
      assert.ok(Math.abs(row - shift - native - 170) < 0.000001, 'rendered offset stays in CSS pixels');
      assert.ok(Math.abs(native + 170 + shift - row) < 0.000001, 'marquee selects the rendered row');
      previous = native;
    }
    assert.equal(range.toNative(header + end + 64), header + last + 64);
    assert.equal(range.toLogical(header + last + 64), header + end + 64);
  }
});

test('a rounded jump near the end of a 20M-pixel canvas uses the visible month, including the last bucket', () => {
  const headers = [{ top: 0, name: '2019-12' }, { top: 20_300_000, name: '2010-02' },
    { top: 20_479_997.4, name: '2010-01' }];
  assert.equal(activeBucketHeader([], 10, 44), null);
  assert.deepEqual(activeBucketHeader(headers, 20_479_996, 44), { span: headers[2], headerPassed: false });
  assert.deepEqual(activeBucketHeader(headers, headers[2].top - 24, 44), { span: headers[1], headerPassed: false });
  assert.deepEqual(activeBucketHeader(headers, headers[2].top - 80, 44), { span: headers[1], headerPassed: true });
  assert.deepEqual(activeBucketHeader(headers, headers[2].top + 300, 44), { span: headers[2], headerPassed: true });
});

test('year and month drill-down reach the first fallback page without a media ID in a 300k+ timeline', () => {
  const bucket = (key:string,count:number) => ({
    bucket:key,count,photoCount:count,videoCount:0,earliestTakenAtTs:0,latestTakenAtTs:0,
  });
  const buckets = [bucket('2026-10',300000),bucket('2025-12',256),bucket('2025-09',1)];
  const years = buildYearOverviewGroups({
    header:{version:1,mode:'fallback',totalCount:300257,buckets},ids:new Uint32Array(),ratios:new Uint16Array(),
  });
  assert.equal(years[1].firstMediaId,0);
  const pages = [
    {bucket:buckets[0],top:0}, {bucket:buckets[1],top:1250000},
    {bucket:buckets[1],top:1255000}, {bucket:buckets[2],top:1260000},
  ];
  assert.equal(bucketScrollTop(pages,years[1].months[0].bucket,74),1250074);
  assert.equal(bucketScrollTop(pages,years[1].months[1].bucket,74),1260074);
  assert.equal(bucketScrollTop(pages,'2025',0),1250000);
  assert.equal(bucketScrollTop(pages,'2026-10',0),0);
  assert.equal(bucketScrollTop(pages,'2025-01',74),null);
});

test('one photo saves edits in order, including after a failure, without blocking other photos', async () => {
  const queue = new Map<number, Promise<unknown>>();
  const calls: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = enqueueMediaEdit(queue, 1, async () => {
    calls.push(1);
    await gate;
    throw new Error('rejected edit');
  });
  const failed = assert.rejects(first, /rejected edit/);
  const second = enqueueMediaEdit(queue, 1, async () => { calls.push(2); return 'saved'; });
  const third = enqueueMediaEdit(queue, 1, async () => { calls.push(3); });
  await enqueueMediaEdit(queue, 2, async () => { calls.push(4); });
  assert.deepEqual(calls, [1, 4]);
  assert.deepEqual([...queue.keys()], [1]);
  release();
  await failed;
  assert.equal(await second, 'saved');
  await third;
  assert.deepEqual(calls, [1, 4, 2, 3]);
  assert.equal(queue.size, 0);
});

test('pending toggles and zero ratings remain scoped to the current photo and revert when rejected', () => {
  const item = { id: 7, isFavorite: false, isOrganized: true, rating: 3 };
  const first = { id: 7, patch: { isFavorite: true, rating: 5 } };
  const pending = [first, { id: 8, patch: { isOrganized: false } }];
  assert.deepEqual(pendingMarks(item, pending), { isFav: true, isOrg: true, rating: 5, savingMeta: true });
  assert.deepEqual(pendingMarks(item, [...pending, { id: 7, patch: { isFavorite: false, rating: 0 } }]),
    { isFav: false, isOrg: true, rating: 0, savingMeta: true });
  assert.deepEqual(pendingMarks(item, pending.slice(1)), { isFav: false, isOrg: true, rating: 3, savingMeta: false });
});

test('lightbox rotation is initially inside the collapsed compact actions below the toolbar', () => {
  const markup = renderToStaticMarkup(createElement(LightboxActions, {
    children: createElement('button', { title: '旋转' }),
  }));
  assert.match(markup, /aria-expanded="false"[^>]*aria-label="更多照片操作"/);
  assert.match(markup, /role="group"[^>]*class="hidden lg:flex [^"]*max-lg:top-full[^"]*"><button title="旋转"/);
});

test('fallback removal uses the lightbox day or estimated period even after page eviction', () => {
  const exact = { dayBucket: '2026-01-05', monthBucket: '2026-01', estimatedDate: null, mediaType: 'photo' as const };
  const estimated = { ...exact, monthBucket: '1980-1989', estimatedDate: { startYear: 1980, endYear: 1989, season: null, basis: null } };
  const bucket = (key: string) => ({ bucket: key, count: 1, photoCount: 1, videoCount: 0, earliestTakenAtTs: 0, latestTakenAtTs: 0 });
  const data: TimelineSkeletonData = {
    header: { version: 1, mode: 'fallback', totalCount: 3, buckets: [
      { ...bucket(exact.dayBucket), count: 2, videoCount: 1 }, bucket(estimated.monthBucket),
    ] },
    ids: new Uint32Array(), ratios: new Uint16Array(),
  };
  const after = removeFallbackItem(data, exact, 'day');
  assert.equal(after.header.totalCount, 2);
  assert.deepEqual(after.header.buckets[0], { ...bucket(exact.dayBucket), photoCount: 0, videoCount: 1 });
  assert.deepEqual(removeFallbackItem(after, estimated, 'day').header.buckets, [after.header.buckets[0]]);
  assert.equal(removeFallbackItem(data, exact, 'month'), data);
  assert.equal(data.header.buckets[0].count, 2);
  data.header.buckets[0].sumAspectRatio = 3.5;
  const resized = removeFallbackItem(data, { ...exact, width: 150, height: 100 }, 'day');
  assert.equal(resized.header.buckets[0].sumAspectRatio, 2);
  assert.equal(removeFallbackItem(data, exact, 'day').header.buckets[0].sumAspectRatio, 1.75);
  assert.equal(data.header.buckets[0].sumAspectRatio, 3.5);
});

test('removing one of 129 items invalidates shifted pages even after eviction, leaving other buckets intact', () => {
  const first = Array.from({ length: 128 }, (_, i) => ({ id: i + 1 }));
  const last = [{ id: 129 }];
  const earlier = [{ id: 130 }, { id: 131 }];
  const pages = new Map([['2024-02/0', first], ['2024-02/128', last], ['2024-01/0', earlier]]);
  const updated = removeFromFallbackPages(pages, '2024-02', 129, 1);
  assert.deepEqual([...updated.keys()], ['2024-01/0']);
  assert.equal(updated.get('2024-01/0'), earlier);
  assert.equal(pages.size, 3);
  assert.equal(first.length, 128);
  assert.deepEqual(removeFromFallbackPages(pages, '2024-01', 2, 131).get('2024-01/0'), [{ id: 130 }]);
  pages.delete('2024-02/0');
  assert.deepEqual(removeFromFallbackPages(pages, '2024-02', 129, 1), updated);
});
