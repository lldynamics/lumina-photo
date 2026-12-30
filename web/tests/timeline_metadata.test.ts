import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createTimelineMetadataLoader } from '../src/components/timeline/timelineMetadata';
import { api } from '../src/lib/api';
import type { MediaItem } from '../src/lib/types';
import { photo } from './fixtures/media';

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
