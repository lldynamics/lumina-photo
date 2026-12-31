import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MediaTile } from '../src/components/timeline/MediaTile';
import { Field } from '../src/components/shared/ui';
import { cropArea } from '../src/lib/adjustPreview';
import { api, ApiHttpError } from '../src/lib/api';
import { family, familyReadKey, lastSeen, markSeen, pendingItems } from '../src/lib/family';
import { overviewTotals, periodFilter } from '../src/lib/insights';
import {
  defaults, encodeEntry, initialAdjustments, orderedSections, pinDigest, pullReplica, reviewConflict, sections,
  syncKey, validateReceipt, valueFor, type Entry,
} from '../src/lib/mobileSync';
import type { MediaItem } from '../src/lib/types';

const photo = { sourceVersion:'a'.repeat(64), id: 7, mediaType: 'photo', mtimeMs: 1730251709872.25, fileSize: 287160 } as MediaItem;
const video = { ...photo, id: 10, mediaType: 'video' } as MediaItem;

test('single choice exposes only the open action while a multi-select tile still has a pressed state', () => {
  const tile = {
    item: { ...photo, filename: '湖畔.jpg' }, left: 0, top: 0, width: 80, height: 80,
    tabStop: true, isSelected: false, selectionMode: false, useBatchThumbCache: false, onOpen: () => {},
  };
  const single = renderToStaticMarkup(createElement(MediaTile, tile));
  assert.match(single, /aria-label="打开 湖畔.jpg"/);
  assert.doesNotMatch(single, /aria-pressed|aria-label="选择|draggable="true"/);
  const multi = renderToStaticMarkup(createElement(MediaTile, { ...tile, selectionMode: true, isSelected: true, onSelect: () => {} }));
  assert.match(multi, /aria-pressed="true"/);
  assert.match(multi, /aria-label="选择 湖畔.jpg"/);
  assert.equal(multi.match(/<button\b/g)?.length,1);
  assert.equal(multi.match(/aria-label="选择 湖畔.jpg"/g)?.length,1);
  const available = renderToStaticMarkup(createElement(MediaTile,{...tile,onSelect:()=>{}}));
  assert.match(available,/aria-label="打开 湖畔.jpg"/);
  assert.match(available,/aria-label="选择 湖畔.jpg"/);
  assert.equal(available.match(/tabindex="0"/gi)?.length, 1);
  assert.equal(available.match(/tabindex="-1"/gi)?.length, 1);
  assert.match(available, /aria-keyshortcuts="Space"/);
  const next = renderToStaticMarkup(createElement(MediaTile, { ...tile, tabStop: false, onSelect: () => {} }));
  assert.equal(next.match(/tabindex="-1"/gi)?.length, 2);
});

test('fields label native controls, keep existing ids and distinguish repeated form rows', () => {
  const form = renderToStaticMarkup(createElement('form',{},
    ...['图标分类','媒体类型','最低评分','最近天数窗口','包含标签'].map((label,i) =>
      createElement(Field,{key:i,label,children:createElement('select',{id:i===0?'icon':undefined})}))));
  const labels = Array.from(form.matchAll(/<label[^>]*for="([^"]+)"/g),m=>m[1]);
  const controls = Array.from(form.matchAll(/<select[^>]*id="([^"]+)"/g),m=>m[1]);
  assert.equal(labels[0],'icon');
  assert.equal(new Set(labels).size,5);
  assert.deepEqual(controls,labels);
});

test('faces on one photo stay distinct when paging, reassigning, splitting and setting the cover', async t => {
  const requests: [string, string, unknown][] = [];
  const faces = [{ id: 13, mediaId: 7 }, { id: 21, mediaId: 7 }];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push([url, init.method ?? 'GET', init.body ? JSON.parse(String(init.body)) : null]);
    return Response.json(init.method ? { moved: 2, personId: 8 } : { faces, more: false });
  });
  const result = await api.personFaces(3, 11);
  await api.updatePerson(3, { coverFaceId: result.faces[0].id });
  await api.moveFaces(3, [result.faces[1].id], { targetPersonId: 8 });
  await api.moveFaces(3, result.faces.map(f => f.id), { newPersonName: '晚风' });
  assert.deepEqual(requests, [
    ['/api/people/3/faces?after=11', 'GET', null],
    ['/api/people/3', 'PATCH', { coverFaceId: 13 }],
    ['/api/people/3/move', 'POST', { faceIds: [21], targetPersonId: 8 }],
    ['/api/people/3/move', 'POST', { faceIds: [13, 21], newPersonName: '晚风' }],
  ]);
});

test('permission changes and stale corrections surface the server error without retrying writes', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (url: string) => url.startsWith('/api/people/')
    ? Response.json({ error: '人物记录已变化' }, { status: 409 })
    : Response.json({ error: '没有添加权限' }, { status: 403 }));
  await assert.rejects(api.moveFaces(3, [13, 21], { targetPersonId: 8 }),
    err => err instanceof ApiHttpError && err.status === 409 && err.message === '人物记录已变化');
  await assert.rejects(family.add(2, [42]),
    err => err instanceof ApiHttpError && err.status === 403 && err.message === '没有添加权限');
  assert.equal(request.mock.callCount(), 2);
});

test('family selection skips existing items and preserves the first occurrence in selection order', () => {
  const ids = [5, 1, 3, 1, 7, 2, 5];
  assert.deepEqual(pendingItems(ids, [2, 5]), [1, 3, 7]);
  assert.deepEqual(pendingItems(new Set(ids), ids), []);
  assert.deepEqual(ids, [5, 1, 3, 1, 7, 2, 5]);
});

test('family read cursor never regresses or crosses account and album boundaries', () => {
  const key = familyReadKey(4, 5);
  const store = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (k: string) => store.get(k), setItem: (k: string, value: string) => store.set(k, value),
    } });
    markSeen(key, 15);
    markSeen(key, 11);
    assert.equal(lastSeen(key), 15);
    assert.equal(lastSeen(familyReadKey(5, 5)), 0);
    assert.equal(lastSeen(familyReadKey(4, 4)), 0);
    assert.deepEqual([...store.values()], ['15']);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('blocked'); } });
    markSeen(key, 20);
    assert.equal(lastSeen(key), 0);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('overview includes undated files in totals and combines photo and video rows by month', () => {
  const totals = overviewTotals([
    { month: '2026-02', type: 'photo', count: 4, bytes: 1100 },
    { month: '2026-02', type: 'video', count: 2, bytes: 900 },
    { month: '2026-01', type: 'photo', count: 1, bytes: 45 },
    { month: '2024-02', type: 'photo', count: 2, bytes: 205 },
    { month: 'unknown', type: 'photo', count: 2, bytes: 50 },
  ]);
  assert.deepEqual(totals.years, ['2026', '2024']);
  assert.deepEqual(totals.months[0], { month: '2026-02', photo: 4, video: 2, count: 6, bytes: 2000 });
  assert.deepEqual([totals.photo, totals.video, totals.count, totals.bytes], [9, 2, 11, 2300]);
  assert.equal(overviewTotals([]).count, 0);
});

test('drilling down uses inclusive calendar dates, including leap days and historical years', () => {
  for (const [month, last] of [['2024-02', '29'], ['1900-02', '28'], ['0096-02', '29'], ['2025-12', '31']]) {
    assert.deepEqual(periodFilter(month), { dateFrom: month + '-01', dateTo: month + '-' + last });
  }
  assert.deepEqual(periodFilter('2024-02-29'), { dateFrom: '2024-02-29', dateTo: '2024-02-29' });
  for (const invalid of ['unknown', '2023-02-29', '2026-13', '2026-10-00', '2024-00-99']) assert.equal(periodFilter(invalid), null);
});

test('mobile layout keeps unknown sections, adds missing defaults and uses SHA-256 for pin identities', () => {
  const ordered = orderedSections('我的相册|手机新分区||我的相册');
  assert.deepEqual(ordered.slice(0, 2), ['我的相册', '手机新分区']);
  assert.equal(ordered.length, sections.length + 1);
  assert.deepEqual(orderedSections(''), sections);
  for (const id of ['favorites', 'a43', 'f1:沿途/湖畔']) {
    assert.equal(pinDigest(id), createHash('sha256').update(id, 'utf8').digest('hex'));
  }
  const pins = [pinDigest('favorites'), pinDigest('unavailable')];
  const entry = encodeEntry('layout', { order: '最近项目', pins, hidden: '' }, null, 3);
  assert.deepEqual(entry, { kind: 'layout', item: 0, revision: 3,
    payload: JSON.stringify({ hidden: '', order: '最近项目', pins }) });
});

test('adjustments from earlier versions inherit neutral controls and preserve source file identity', () => {
  const old = { turn: 1, crop: 0.6, exposure: -0.5, ratio: '方形', filter: '鲜明', x: 0.2, y: 0.4 };
  const entry: Entry = { kind: 'adjust', item: photo.id, revision: 3, payload: JSON.stringify(old) };
  const adjusted = valueFor(entry, 'adjust');
  assert.deepEqual(adjusted, { ...initialAdjustments, ...old });
  const encoded = encodeEntry('adjust', adjusted, photo, 3);
  assert.deepEqual(JSON.parse(encoded.payload), {
    ...old, brightness: 0, contrast: 1, saturation: 1, warmth: 0, vertical: 0, horizontal: 0,
    angle: 0, flipH: false, flipV: false, highlights: 0, shadows: 0, sharpness: 0, vignette: 0,
  });
  const free = { ...adjusted, ratio: '自由', cropHeight: 0.65, flipV: true, highlights: 0.25 };
  assert.deepEqual(JSON.parse(encodeEntry('adjust', free, photo, 3).payload), free);
  assert.deepEqual([encoded.item, encoded.mtime, encoded.bytes, encoded.revision], [7, photo.mtimeMs, photo.fileSize, 3]);
  assert.deepEqual(Object.keys(JSON.parse(encoded.payload)), Object.keys(adjusted).sort());
  assert.throws(() => valueFor(entry, 'wall'), /类型不匹配/);
  assert.equal(valueFor(undefined, 'adjust').turn, 0);
});

test('review edits preserve ignored groups including empty arrays', () => {
  for (const groups of [{ kept: [], ignored: [] }, { kept: [], ignored: [pinDigest('i')] }]) {
    const entry = encodeEntry('review', { ...groups, pending: false }, photo, 0);
    const changed = encodeEntry('review', { ...valueFor(entry, 'review'), pending: true }, photo, 1);
    assert.deepEqual(JSON.parse(changed.payload), { ...groups, pending: true });
  }
});

test('iPhone keeper takes priority over pending, so a contradictory change needs an explicit choice', () => {
  const original = { kept: [pinDigest('k')], ignored: [pinDigest('i')], pending: false };
  const existing = encodeEntry('review', original, photo, 4);
  const conflict = { ...valueFor(existing, 'review'), pending: true };
  assert.equal(reviewConflict(conflict), true);
  assert.throws(() => encodeEntry('review', conflict, photo, 4), /优先保留/);
  const change = encodeEntry('review', { ...conflict, kept: [] }, photo, 4);
  assert.deepEqual(valueFor(change, 'review'), { ...original, pending: true, kept: [] });
  assert.deepEqual(valueFor(existing, 'review'), original);
});

test('sync rejects missing or incompatible sources and oversized layouts', () => {
  assert.throws(() => encodeEntry('wall', defaults.wall, null, 0), /不可用/);
  assert.throws(() => encodeEntry('wall', defaults.wall, { ...photo, isMissing: true }, 0), /不可用/);
  assert.throws(() => encodeEntry('wall', defaults.wall, { ...photo, mtimeMs: NaN }, 0), /不可用/);
  assert.throws(() => encodeEntry('adjust', defaults.adjust, video, 0), /类型与文件不符/);
  assert.throws(() => encodeEntry('progress', defaults.progress, photo, 0), /类型与文件不符/);
  assert.throws(() => encodeEntry('layout', defaults.layout, photo, 0), /类型与文件不符/);
  assert.throws(() => encodeEntry('layout', { ...defaults.layout, pins: Array(250).fill('a'.repeat(64)) }, null, 0), /超过/);
});

test('replica follows revision pages, keeps a single wall position and rebuilds from visible items', async () => {
  const wall = encodeEntry('wall', defaults.wall, photo, 2);
  const newer = encodeEntry('wall', { source: 'all' }, video, 9);
  const progress = encodeEntry('progress', { seconds: 1.5 }, video, 10);
  const cursors: number[] = [];
  const replica = await pullReplica(async after => {
    cursors.push(after);
    return after === 0 ? { changes: [wall], photos: [photo], more: true, readonly: false } :
      { changes: [newer, progress], photos: [video], more: false, readonly: true };
  });
  assert.deepEqual(cursors, [0, 2]);
  assert.equal(replica.records.size, 2);
  assert.equal(replica.readonly, true);
  assert.equal(replica.records.get(syncKey('wall', photo.id)), newer);
  assert.equal(replica.records.get(syncKey('progress', video.id)), progress);
  assert.equal(replica.photos.get(video.id), video);
  const refreshed = await pullReplica(async () => ({ changes: [], photos: [], more: false, readonly: true }));
  assert.equal(refreshed.records.size, 0);
  assert.equal(refreshed.photos.size, 0);
});

test('sync stops on a stuck cursor and rejects malformed or unrelated confirmations', async () => {
  const entry = encodeEntry('review', defaults.review, photo, 5);
  const page = { photos: [photo], readonly: false, more: true };
  await assert.rejects(pullReplica(async () => ({ ...page, changes: [] })), /后续/);
  await assert.rejects(pullReplica(async () => ({ ...page, changes: [entry] })), /版本异常/);
  const ack = { kind: entry.kind, item: entry.item, revision: 8, conflict: false };
  assert.equal(validateReceipt(entry, [ack]).conflict, false);
  assert.equal(validateReceipt(entry, [{ ...ack, conflict: true }]).conflict, true);
  assert.throws(() => validateReceipt(entry, []), /未确认/);
  assert.throws(() => validateReceipt(entry, [ack, ack]), /未确认/);
  assert.throws(() => validateReceipt(entry, [{ ...ack, item: 42 }]), /未确认/);
  assert.throws(() => validateReceipt(entry, [{ ...ack, revision: -1 }]), /未确认/);
});

test('free crop preserves independent height at the bottom right corner', () => {
  assert.deepEqual(cropArea(800, 600, { ...initialAdjustments, ratio: '自由', crop: 0.5, cropHeight: 0.75, x: 1, y: 1 }),
    { width: 400, height: 450, left: 400, top: 150, fullWidth: 800, fullHeight: 600 });
});

test('preview crops in rotated coordinates and uses a top-origin offset at every aspect ratio', () => {
  assert.deepEqual(cropArea(400, 300, { ...initialAdjustments, turn: 1, ratio: '方形', crop: 0.5, x: 1, y: 0 }),
    { width: 150, height: 150, left: 150, top: 0, fullWidth: 300, fullHeight: 400 });
  for (const turn of [0, 1, 2, 3]) for (const ratio of ['横幅', '竖幅', '方形', '原比例']) {
    const rect = cropArea(600, 400, { ...initialAdjustments, turn, ratio, crop: 0.95, x: 0.2, y: 0.9 });
    const expected = ratio === '横幅' ? 16 / 9 : ratio === '竖幅' ? 0.75 : ratio === '方形' ? 1 : rect.fullWidth / rect.fullHeight;
    assert.ok(Math.abs(rect.width / rect.height - expected) < 1e-9);
    assert.ok(rect.left >= 0 && rect.top >= 0 && rect.left + rect.width <= rect.fullWidth && rect.top + rect.height <= rect.fullHeight);
  }
});

test('a first draft sends both indexed identities and overview lists estimated years', () => {
  const item = {...photo, sourceVersion:'a'.repeat(64), contentKey:'b'.repeat(64)};
  assert.throws(() => encodeEntry('adjust', defaults.adjust, {...item,sourceVersion:undefined}, 0), /原件版本/);
  const change = encodeEntry('adjust', defaults.adjust, item, 0);
  assert.equal(change.sourceVersion,item.sourceVersion);
  assert.equal(change.contentKey,item.contentKey);
  const month = '1984~1988~winter';
  assert.deepEqual(periodFilter(month),{overviewBucket:month});
  assert.deepEqual(overviewTotals([{month,count:1,type:'photo',bytes:8}]).years,['1988','1987','1986','1985','1984']);
  assert.deepEqual(overviewTotals([
    { month:'0001~9999~winter',count:1,type:'photo',bytes:8 },
    { month:'1985-02',count:2,type:'video',bytes:200 },
  ]).years, ['9999', '1985', '0001']);
});
