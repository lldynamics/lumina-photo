import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LightboxActions } from '../src/components/lightbox/LightboxActions.tsx';
import { enqueueMediaEdit, pendingMarks } from '../src/components/lightbox/mediaEdits.ts';
import { removeFallbackItem, removeFromFallbackPages } from '../src/lib/timelineLayoutEngine.ts';
import type { TimelineSkeletonData } from '../src/lib/types.ts';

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
