import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  quantizeAspectRatio,
  type DecodedThumbBatchItem,
} from '../../server/src/timelineBinary.ts';
import type { TimelineSkeletonData } from '../src/lib/types.ts';
import { mediaVideoUrl } from '../src/lib/format.ts';
import { batchCatalogChange, catalogResources, type CatalogResource } from '../src/lib/catalogRefresh.ts';
import { ResourceRefresh } from '../src/lib/resourceRefresh.ts';
import { SmallThumbCache } from '../src/lib/thumbCache.ts';
import {
  buildIdIndexMap,
  mutateSkeletonInline,
} from '../src/lib/timelineLayoutEngine.ts';

describe('Audit v6 Frontend Cache, Layout Mutation & Service Worker Regressions', () => {
  it('refreshes affected catalog resources once and drops queued or stale responses on access changes', async () => {
    const requests = new ResourceRefresh<CatalogResource>();
    const dispatched: CatalogResource[] = [];
    const observe = (key: CatalogResource) => dispatched.push(key);
    const favorite = catalogResources(batchCatalogChange('favorite'), { updated: ['stats'] });
    assert.deepEqual(favorite, ['smartAlbums', 'memories', 'timeline']);
    assert(!catalogResources('files').some(key => key === 'albums' || key === 'tags'));
    requests.enqueue(favorite, observe);
    requests.enqueue(catalogResources('thumbnails'), observe);
    await Promise.resolve();
    assert.deepEqual(dispatched, ['smartAlbums', 'memories', 'timeline', 'folders']);

    let resolve!: (value: number) => void;
    const applied: number[] = [];
    const old = requests.load('stats', () => new Promise<number>(done => { resolve = done; }),
      value => applied.push(value), error => assert.fail(String(error)));
    requests.enqueue(catalogResources('all'), observe);
    requests.cancelAll();
    resolve(1);
    await old;
    assert.deepEqual(applied, []);
    assert.equal(dispatched.length, 4);
  });

  it('does not let an aborted flight finally() clear a replacement flight inFlightIds entry', async () => {
    const flightResolvers: Array<{
      resolve: (items: DecodedThumbBatchItem[]) => void;
      reject: (err: Error) => void;
    }> = [];
    let urlSeq = 0;

    const cache = new SmallThumbCache({
      maxBytes: 1024 * 1024,
      maxEntries: 100,
      createObjectUrl: () => `blob:thumb-${++urlSeq}`,
      revokeObjectUrl: () => {},
      fetchBatch: () =>
        new Promise<DecodedThumbBatchItem[]>((resolve, reject) => {
          flightResolvers.push({ resolve, reject });
        }),
    });

    // Launch flight 1 for media 42 at index 1000
    cache.requestBatch([{ id: 42, mtimeMs: 100, timelineIndex: 1000 }]);
    assert.equal(cache.getStats().inFlightCount, 1);

    // Scroll far away so flight 1 is aborted immediately and removed from activeFlights & inFlightIds
    cache.abortOutsideRange(0, 50);
    assert.equal(cache.getStats().inFlightCount, 0);

    // Launch flight 2 for media 42 at index 10 before flight 1's promise settles
    cache.requestBatch([{ id: 42, mtimeMs: 100, timelineIndex: 10 }]);
    assert.equal(cache.getStats().inFlightCount, 1);
    assert.equal(flightResolvers.length, 2);

    // Now settle aborted flight 1 — its .finally() MUST NOT wipe flight 2's inFlightIds entry
    flightResolvers[0].reject(new Error('aborted'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      cache.getStats().inFlightCount,
      1,
      'aborted flight must not clear replacement flight in-flight marker',
    );

    // Calling requestBatch again while flight 2 is still in flight must NOT spawn a duplicate 3rd fetch
    cache.requestBatch([{ id: 42, mtimeMs: 100, timelineIndex: 10 }]);
    assert.equal(flightResolvers.length, 2);

    // Resolve flight 2 and verify cache populated cleanly
    flightResolvers[1].resolve([
      { id: 42, mtimeMs: 100, status: 'ok', bytes: new Uint8Array([1, 2, 3, 4]) },
    ]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(cache.getStats().inFlightCount, 0);
    assert.ok(cache.getObjectUrl(42, 100));
  });

  it('protects mounted subscribers during LRU eviction and notifies them if last-resort eviction occurs', () => {
    const revoked: string[] = [];
    let urlSeq = 0;
    const cache = new SmallThumbCache({
      maxBytes: 20, // tiny budget to force eviction
      maxEntries: 2,
      createObjectUrl: () => `blob:u-${++urlSeq}`,
      revokeObjectUrl: (u) => revoked.push(u),
    });
    cache.setViewportCenter(10);

    let sub1Notified = 0;
    const unsub1 = cache.subscribe(1, () => {
      sub1Notified += 1;
    });

    // Insert subscribed id=1 (mounted) and unsubscribed id=2 (unmounted)
    cache.put(1, 100, new Uint8Array(10), 10);
    cache.put(2, 100, new Uint8Array(10), 11);
    assert.equal(cache.getStats().entryCount, 2);

    // Inserting id=3 (unmounted) exceeds maxEntries=2: unmounted id=2 must be evicted BEFORE mounted id=1!
    cache.put(3, 100, new Uint8Array(10), 12);
    assert.ok(cache.getObjectUrl(1, 100), 'mounted subscriber id=1 must survive ahead of unmounted entries');
    assert.equal(cache.getObjectUrl(2, 100), null, 'unmounted id=2 should be evicted first');
    assert.equal(sub1Notified, 0);

    // Subscribe to id=3 and id=4, touch id=3 so id=1 is the oldest mounted entry,
    // then insert id=4 to trigger last-resort eviction of oldest mounted id=1
    const unsub3 = cache.subscribe(3, () => {});
    const unsub4 = cache.subscribe(4, () => {});
    assert.ok(cache.getObjectUrl(3, 100));
    cache.put(4, 100, new Uint8Array(10), 13);
    assert.equal(cache.getObjectUrl(1, 100), null);
    assert.ok(sub1Notified >= 1, 'evicted mounted subscriber must be notified to avoid holding a revoked blob URL');
    assert.ok(revoked.length >= 2);

    unsub1();
    unsub3();
    unsub4();
  });

  it('tracks pending/denied by mediaId for Year Overview (mtimeMs=undefined) and expires transient error fallbacks', async () => {
    let callCount = 0;
    const cache = new SmallThumbCache({
      maxBytes: 1024 * 1024,
      maxEntries: 100,
      createObjectUrl: () => 'blob:ok',
      revokeObjectUrl: () => {},
      fetchBatch: async (ids) => {
        callCount += 1;
        if (callCount === 1) {
          return [
            { id: ids[0], mtimeMs: 999999, status: 'pending', bytes: null },
            { id: ids[1], mtimeMs: 0, status: 'denied', bytes: null },
          ];
        }
        throw new Error('network down');
      },
    });

    // Request without mtimeMs (as TimelineYearOverview does)
    cache.requestBatch([
      { id: 10, timelineIndex: 0 },
      { id: 11, timelineIndex: 1 },
    ]);
    await new Promise((r) => setTimeout(r, 10));

    // Pending & denied must match when queried with mtimeMs=undefined OR matching mtimeMs
    assert.equal(cache.isPendingFallback(10), true);
    assert.equal(cache.isPendingFallback(10, 999999), true);
    assert.equal(cache.isDenied(11), true);

    // Transient network error marks pending temporarily
    cache.requestBatch([{ id: 12, mtimeMs: 500, timelineIndex: 2 }]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(cache.isPendingFallback(12, 500), true);
  });

  it('updates photoCount, videoCount, and sumAspectRatio cleanly on mutateSkeletonInline remove', () => {
    const ar1 = quantizeAspectRatio(1600, 800); // 2.0
    const ar2 = quantizeAspectRatio(800, 800); // 1.0
    const skeleton: TimelineSkeletonData = {
      header: {
        version: 1,
        mode: 'full',
        totalCount: 2,
        buckets: [
          {
            bucket: '2025-07',
            count: 2,
            photoCount: 2,
            videoCount: 0,
            latestTakenAtTs: 2000,
            earliestTakenAtTs: 1000,
            sumAspectRatio: 3.0,
          },
        ],
      },
      ids: new Uint32Array([101, 102]),
      ratios: new Uint16Array([ar1, ar2]),
    };

    const idToIndex = buildIdIndexMap(skeleton.ids);
    const next = mutateSkeletonInline(skeleton, idToIndex, { type: 'remove', id: 101 });
    assert.ok(next);
    assert.equal(next.header.totalCount, 1);
    assert.equal(next.header.buckets.length, 1);
    assert.equal(next.header.buckets[0].count, 1);
    assert.equal(next.header.buckets[0].photoCount, 1);
    assert.equal(next.header.buckets[0].videoCount, 0);
    assert.ok(Math.abs((next.header.buckets[0].sumAspectRatio ?? 0) - 1.0) < 0.01);

    // Mixed photo+video bucket decrements the exact removed mediaType
    const mixed: TimelineSkeletonData = {
      header: {
        version: 1,
        mode: 'full',
        totalCount: 2,
        buckets: [
          {
            bucket: '2025-07',
            count: 2,
            photoCount: 1,
            videoCount: 1,
            latestTakenAtTs: 2000,
            earliestTakenAtTs: 1000,
            sumAspectRatio: 3.0,
          },
        ],
      },
      ids: new Uint32Array([201, 202]),
      ratios: new Uint16Array([ar1, ar2]),
    };
    const mixedMap = buildIdIndexMap(mixed.ids);
    const afterPhotoRemoved = mutateSkeletonInline(mixed, mixedMap, {
      type: 'remove',
      id: 201,
      mediaType: 'photo',
    });
    assert.ok(afterPhotoRemoved);
    assert.equal(afterPhotoRemoved.header.buckets[0].photoCount, 0);
    assert.equal(afterPhotoRemoved.header.buckets[0].videoCount, 1);

    const afterVideoRemoved = mutateSkeletonInline(mixed, mixedMap, {
      type: 'remove',
      id: 202,
      mediaType: 'video',
    });
    assert.ok(afterVideoRemoved);
    assert.equal(afterVideoRemoved.header.buckets[0].photoCount, 1);
    assert.equal(afterVideoRemoved.header.buckets[0].videoCount, 0);
  });

  it('service worker uses event.waitUntil for cache writes, handles offline /assets/ cleanly, and never caches /s/ share nav', async () => {
    const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    const origin = 'https://lumina.test';
    const listeners = new Map<string, (event: unknown) => void>();
    const cachedMap = new Map<string, Response>();
    let fetchImpl: (req: Request) => Promise<Response> = async () =>
      new Response('<!doctype html><html><body>app</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });

    runInNewContext(worker, {
      self: {
        location: { origin },
        addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb),
      },
      URL,
      Response,
      caches: {
        match: async (req: Request | string) => {
          const key = typeof req === 'string' ? req : new URL(req.url).pathname;
          return cachedMap.get(key)?.clone();
        },
        open: async () => ({
          put: async (req: Request | string, res: Response) => {
            const key = typeof req === 'string' ? req : new URL(req.url).pathname;
            cachedMap.set(key, res);
          },
          keys: async () =>
            Array.from(cachedMap.keys()).map((k) => new Request(`${origin}${k}`)),
          delete: async (req: Request) => cachedMap.delete(new URL(req.url).pathname),
        }),
      },
      fetch: (req: Request) => fetchImpl(req),
    });

    const runFetch = async (request: Request) => {
      const waitUntilPromises: Array<Promise<unknown>> = [];
      const result = Promise.withResolvers<Response>();
      listeners.get('fetch')!({
        request,
        respondWith: result.resolve,
        waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p),
      });
      const response = await result.promise;
      await Promise.all(waitUntilPromises);
      return { response, waitUntilCount: waitUntilPromises.length };
    };

    // Navigate to / caches HTML under '/' via waitUntil
    const navHomeReq = new Request(`${origin}/`);
    Object.defineProperty(navHomeReq, 'mode', { value: 'navigate' });
    const homeRes = await runFetch(navHomeReq);
    assert.equal(homeRes.response.status, 200);
    assert.equal(homeRes.waitUntilCount, 1);
    assert.ok(cachedMap.has('/'));

    // Navigate to /s/secret-token MUST NOT overwrite or cache under '/'
    cachedMap.clear();
    const navShareReq = new Request(`${origin}/s/secret-token`);
    Object.defineProperty(navShareReq, 'mode', { value: 'navigate' });
    const shareRes = await runFetch(navShareReq);
    assert.equal(shareRes.response.status, 200);
    assert.equal(cachedMap.size, 0);

    // Offline /assets/ fetch fails cleanly with 503 instead of rejecting
    fetchImpl = async () => {
      throw new TypeError('offline');
    };
    const assetRes = await runFetch(new Request(`${origin}/assets/chunk-abc.js`));
    assert.equal(assetRes.response.status, 503);
  });

  it('appends access=2 on both transcoded and direct private video URLs while omitting it on public share links', () => {
    assert.equal(mediaVideoUrl(7, true), '/api/media/7/video?transcode=1&access=2');
    assert.equal(mediaVideoUrl(7, false), '/api/media/7/video?access=2');
    assert.equal(mediaVideoUrl(7, true, 'tok_abc'), '/api/public/shares/tok_abc/media/7/video?transcode=1');
  });
});
