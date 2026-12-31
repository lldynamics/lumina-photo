import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createTimelineMetadataLoader } from '../src/components/timeline/timelineMetadata';
import { api } from '../src/lib/api';
import type { MediaItem } from '../src/lib/types';
import { photo } from './fixtures/media';
import { evictFurthestMetadata } from '../src/lib/timelineScheduler';

test('eviction leaves headroom for subsequent batches while protecting the viewport', () => {
  const ordered = Array.from({ length: 101 }, (_, i) => i);
  const cache = new Map(ordered.map(id => [id, photo(id)]));
  const index = new Map(ordered.map(id => [id, id]));
  assert.ok(evictFurthestMetadata(cache, index, 0, 100, new Set([100])));
  assert.equal(cache.size, 85);
  assert.ok(cache.has(100) && cache.has(83) && !cache.has(84));
  cache.set(84, photo(84));
  assert.equal(evictFurthestMetadata(cache, index, 0, 100), false);
});

test('an older page cannot roll back an inline edit, resurrect a removed item or prefetch its thumbnail', async t => {
  const { sharedSmallThumbCache } = await import('../src/lib/thumbCache');
  const prefetched: number[] = [];
  t.mock.method(sharedSmallThumbCache, 'requestBatch', (items: MediaItem[]) => {
    prefetched.push(...items.map(item => item.id));
  });
  let finish!: () => void;
  t.mock.method(api, 'getTimelineItemsByIds', () => new Promise(resolve => {
    finish = () => resolve({ items: [photo(1), photo(2), photo(3)] });
  }));
  const loader = createTimelineMetadataLoader();
  let currentItems = new Map([[1, photo(1)], [2, photo(2)]]);
  loader.markStale([1, 2]);
  loader.load({
    ids: new Uint32Array([1, 2, 3]),
    viewport: { visibleStartIdx: 0, visibleEndIdx: 3, overscanStartIdx: 0, overscanEndIdx: 3 },
    idToIndex: new Map([[1, 0], [2, 1], [3, 2]]),
    direction: 1, isScrubbing: false, isFastScrolling: false, activeFilter: {},
    currentItems, useBatchThumbCache: true, isCurrent: () => true,
    handleLocked: () => assert.fail(), setPageError: () => assert.fail(),
    setItemsById: updater => { currentItems = typeof updater === 'function' ? updater(currentItems) : updater; },
  });
  prefetched.length = 0;
  loader.supersede(1);
  loader.supersede(2);
  currentItems = new Map([[1, photo(1, { isFavorite: true })]]);
  finish();
  await setImmediate();
  assert.equal(currentItems.get(1)?.isFavorite, true);
  assert.ok(!currentItems.has(2) && currentItems.has(3));
  assert.deepEqual(prefetched, [3]);
});

test('visible metadata takes priority and late completions cannot release or replace a new reservation', async (t) => {
  const requests: { ids: number[]; signal: AbortSignal; finish: (items: MediaItem[]) => void }[] =
    [];
  t.mock.method(
    api,
    'getTimelineItemsByIds',
    (ids: number[], _filter: unknown, signal: AbortSignal) =>
      new Promise((resolve) => {
        requests.push({ ids, signal, finish: (items) => resolve({ items }) });
      }),
  );
  const loader = createTimelineMetadataLoader();
  let currentItems = new Map<number, MediaItem>();
  const ids = new Uint32Array([1, 2, 3, 4, 5]);
  let generation = 0;
  function load() {
    const captured = generation;
    loader.load({
      ids,
      viewport: { visibleStartIdx: 1, visibleEndIdx: 3, overscanStartIdx: 0, overscanEndIdx: 5 },
      idToIndex: new Map(Array.from(ids, (id, i) => [id, i])),
      direction: 1,
      isScrubbing: false,
      isFastScrolling: false,
      activeFilter: {},
      currentItems,
      useBatchThumbCache: false,
      isCurrent: () => generation === captured,
      handleLocked: () => assert.fail('unexpected folder lock'),
      setPageError: () => assert.fail('unexpected error'),
      setItemsById: (updater) => {
        currentItems = typeof updater === 'function' ? updater(currentItems) : updater;
      },
    });
  }
  load();
  assert.deepEqual(
    requests.map((r) => r.ids),
    [
      [2, 3],
      [1, 4, 5],
    ],
  );
  loader.abort();
  loader.reset();
  generation++;
  load();
  assert.ok(requests[0].signal.aborted && requests[1].signal.aborted);
  requests[0].finish([photo(2, { filename: 'old.jpg' })]);
  requests[1].finish([photo(4)]);
  await setImmediate();
  assert.equal(currentItems.size, 0);
  load();
  assert.equal(requests.length, 4);
  requests[2].finish([photo(2), photo(3)]);
  requests[3].finish([photo(1), photo(5)]);
  await setImmediate();
  assert.equal(currentItems.get(2)?.filename, 'photo-2.jpg');
  assert.equal(currentItems.has(4), false);
  load();
  assert.equal(requests.length, 4);
  loader.retryMissing();
  loader.markStale([2]);
  load();
  assert.deepEqual(
    requests.slice(4).map((r) => r.ids),
    [[2], [4]],
  );
  generation++;
  requests[4].finish([photo(2, { filename: 'stale.jpg' })]);
  requests[5].finish([photo(4)]);
  await setImmediate();
  assert.equal(currentItems.get(2)?.filename, 'photo-2.jpg');
  assert.equal(currentItems.has(4), false);
});
