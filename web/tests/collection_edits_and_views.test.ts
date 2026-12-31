import assert from 'node:assert/strict';
import { test } from 'node:test';
import { family } from '../src/lib/family';
import { buildTimelineGeometryLayout } from '../src/lib/timelineLayoutEngine';
import { catalogResources } from '../src/lib/catalogRefresh';
import { intersectToolbarFilter } from '../src/lib/timelineFilter';
import { api, buildFilterQuery } from '../src/lib/api';
import { createBatchLock, removeSemanticItems, updateDuplicateOrder } from '../src/lib/batchActions';
import type { DuplicateMediaItem, MediaItem } from '../src/lib/types';

test('batch date and purge requests submit the exact checks returned by each preview', async t => {
  const signal = new AbortController().signal;
  const expectedEditPages = ['a'.repeat(64), 'b'.repeat(64)];
  const mediaIds = Array.from({ length: 257 }, (_, i) => 257 - i);
  const calls: Array<[string, unknown]> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    calls.push([url, JSON.parse(String(init.body))]);
    if (url.endsWith('/preview')) {
      assert.equal(init.signal, signal);
      return Response.json(url.includes('purge') ? { planId: 'receipt', count: 2, bytes: 42 } : { expectedEditPages });
    }
    return Response.json({ ok: true });
  });
  const date = await api.previewBatchDate(mediaIds, signal);
  await api.batchDate({ mediaIds, mode: 'offset', offsetMinutes: 60, expectedEditPages: date.expectedEditPages });
  const purge = await api.previewPurge('all_trashed', signal);
  await api.purgeMedia({ mediaIds: 'all_trashed', confirm: true, planId: purge.planId });
  assert.deepEqual(calls, [
    ['/api/media/batch-date/preview', { mediaIds }],
    ['/api/media/batch-date', { mediaIds, mode: 'offset', offsetMinutes: 60, expectedEditPages, requireAll: true,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }],
    ['/api/media/purge/preview', { mediaIds: 'all_trashed' }],
    ['/api/media/purge', { mediaIds: 'all_trashed', confirm: true, planId: 'receipt' }],
  ]);
});

test('only capture date edits include the browser time zone', async t => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ok:true});
  });
  const takenAt = '2025-12-31T16:01:00.000Z';
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const base = { mediaIds:[1], expectedEditPages:['b'.repeat(64)] };
  await api.updateMedia(1, {takenAt});
  await api.updateMedia(1, {rating:5});
  await api.batchDate({...base,mode:'set',takenAt});
  await api.batchDate({...base,mode:'keep',locationName:'杭州'});
  assert.deepEqual(calls, [
    {takenAt,timeZone}, {rating:5},
    {...base,mode:'set',takenAt,timeZone,requireAll:true},
    {...base,mode:'keep',locationName:'杭州',requireAll:true},
  ]);
});

test('map filters retain the full precision of a single point and the named-only view flag', () => {
  const box = {minLat:-30.001000123,maxLat:-30.001000123,minLng:120.001000123,maxLng:120.001000123};
  const query = new URLSearchParams(buildFilterQuery(box));
  for (const [key,value] of Object.entries(box)) assert.equal(Number(query.get(key)),value);
  assert.equal(new URLSearchParams(buildFilterQuery({namedLocationOnly:true})).get('namedLocationOnly'),'1');
});

test('comparison favorite takes precedence over rating, timestamp and ID in cleanup suggestions', () => {
  const items = [8,3,4].map(id=>({id,isFavorite:false,rating:id === 8 ? 5 : 3,takenAtTs:1} as DuplicateMediaItem));
  const original = [{items,quickHash:'fixture',fileSize:123,count:3}];
  const favorite = updateDuplicateOrder(original,4,{isFavorite:true});
  assert.deepEqual(favorite[0].items.map(i=>i.id),[4,8,3]);
  assert.deepEqual(original[0].items.map(i=>i.id),[8,3,4]);
  const reversed = updateDuplicateOrder(favorite,4,{isFavorite:false});
  assert.deepEqual(reversed[0].items.map(i=>i.id),[8,3,4]);
});

test('undo waits behind a batch even if it fails, while duplicate normal clicks stay ignored', async () => {
  const busy = {current:false};
  const calls: string[] = [];
  const run = createBatchLock(busy, value => calls.push(value ? 'busy' : 'free'));
  const gate = Promise.withResolvers<void>();
  const first = run(async () => { calls.push('edit'); await gate.promise; throw Error('stale edit'); });
  const undo = run(async () => { calls.push('undo'); return 2; }, true);
  assert.equal(await run(async () => calls.push('duplicate')), undefined);
  assert.deepEqual(calls,['busy','edit']);
  gate.resolve();
  await assert.rejects(first,/stale edit/);
  assert.equal(await undo,2);
  assert.deepEqual(calls,['busy','edit','undo','free']);
  assert.equal(busy.current,false);
});

test('semantic results, selection order and export omit only the IDs in the actual trash receipt', () => {
  const result = {query:'sun',model:'fixture',indexedCount:12,totalPhotos:24,elapsedMs:5,
    items:[7,3,6,1].map(id => ({media:{id} as MediaItem,score:id/10}))};
  const removed = new Set([7,6,42]);
  const visible = removeSemanticItems(result,removed);
  assert.deepEqual(visible.items.map(({media})=>media.id),[3,1]);
  assert.deepEqual(visible.items.map(i=>i.score),[0.3,0.1]);
  assert.equal(visible.items.length,2);
  assert.equal(removeSemanticItems(visible,removed),visible);
  assert.equal(result.items.length,4);
});

test('unavailable saved rules stay empty until a visible smart album is resolved', () => {
  assert.equal(intersectToolbarFilter(undefined, {}, 'smartAlbum').matchNone, true);
  assert.deepEqual(intersectToolbarFilter({}, {}, 'smartAlbum'), {});
  assert.deepEqual(intersectToolbarFilter(undefined, {}, 'all'), { allPhotosView: true });
});

test('privacy recovery refreshes the tree without requesting another copy of the locked timeline', () => {
  const resources = catalogResources('folderLocked');
  assert.ok(resources.includes('folders'));
  assert.ok(!resources.includes('timeline'));
});

test('geometry rows refer to the populated spans even when the source buckets have gaps', () => {
  const buckets = [0, 1, 0, 1].map((count, i) => ({
    bucket: '2024-0' + (4 - i), count, photoCount: count, videoCount: 0, latestTakenAtTs: 10, earliestTakenAtTs: 1,
  }));
  const layout = buildTimelineGeometryLayout(buckets, new Uint16Array([1024, 1024]), 400, 150, 3, 28, 12);
  assert.deepEqual([...layout.rowBucketIndex], [0, 1]);
  assert.deepEqual(layout.buckets.map(b => b.bucketIndex), [1, 3]);
  assert.equal(layout.buckets[layout.rowBucketIndex[1]].bucket, buckets[3]);
});

test('family summaries and items follow separate cursors, including ties and legacy responses', async (t) => {
  const signal = new AbortController().signal;
  const urls: string[] = [];
  const pages = [
    { albums: [{ id: 9, ids: [], itemCount: 3 }], nextBefore: 9 },
    { albums: [{ id: 3, ids: [8] }] },
    { ids: [10, 7], next: { ts: 50, id: 7 } },
    { ids: [7, 5], next: null },
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    urls.push(url);
    assert.equal(init.signal, signal);
    return Response.json(pages.shift());
  });
  const { albums } = await family.albums(signal);
  assert.deepEqual(albums.map(a => a.id), [9, 3]);
  assert.deepEqual(await family.itemIds(albums[0], signal), [10, 7, 5]);
  assert.deepEqual(await family.itemIds(albums[1], signal), [8]);
  assert.deepEqual(urls, ['/api/family?summary=1', '/api/family?summary=1&before=9',
    '/api/family/9/items', '/api/family/9/items?beforeTs=50&beforeId=7']);
});

test('family requests stop if a page repeats its cursor', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    assert.ok(++requests <= 4);
    return Response.json({ albums: [], nextBefore: 3, ids: [], next: { ts: 5, id: 1 } });
  });
  const signal = new AbortController().signal;
  await assert.rejects(family.albums(signal), /相册分页位置无效/);
  await assert.rejects(family.itemIds({
    id: 1, role: 'read', ids: [], coverId: null, members: [], name: 'test', itemCount: 4,
  }, signal), /照片分页位置无效/);
  assert.equal(requests, 4);
});

test('a 100k family album opens with one bounded ID request', async t => {
  const urls:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    urls.push(url);
    return Response.json({page:0,ids:Array.from({length:60},(_,i)=>100000-i)});
  });
  const ids = await family.pageIds({id:9,name:'Family',role:'owner',ids:[],itemCount:100000,coverId:null,members:[]},0,new AbortController().signal);
  assert.equal(ids.length,60);
  assert.deepEqual(urls,['/api/family/9/items?page=0']);
});
