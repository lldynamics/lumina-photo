import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { openCatalogReader, openDatabase, withTransaction } from '../src/db/connection.js';
import { backfillShortSearchIndex, shortSearchReady } from '../src/db/mediaFts.js';
import {
  getBucketPage, getLibraryStats, getMediaItemsByIds, getOnThisDayMemoriesWithFallback, getSmartAlbumsWithCounts, getTimelineBuckets,
  getTimelineSelection, getTimelineSkeleton, syncMediaFtsBatch,
} from '../src/db/queries.js';
import { buildWhereClause } from '../src/db/queryFilters.js';
import { applyTimelineSizeBounds, clearMonthlySummaries } from '../src/db/timelineQueries.js';
import { timelineMatches } from '../src/db/timelineMatches.js';
import { decodeTimelineSkeletonBinary } from '../src/timelineBinary.js';
import { SkeletonReader, timelineReaderTimings } from '../src/db/skeletonReader.js';
import type { Timings } from '../src/services/performanceMonitor.js';
import { initSchema } from '../src/db/schema.js';
import { folderPrivacyKey } from '../src/media/folderPrivacy.js';
import { registerTimelineRoutes } from '../src/routes/timeline.js';
import type { MediaFilterParams } from '../src/types.js';

const date = '2025-06-12T08:00:00.000Z';

function fixture(t: TestContext, file = ':memory:') {
  const db = openDatabase(file);
  t.after(() => db.close());
  initSchema(db);
  const lib = db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (?, ?, ?, ?)');
  lib.run(1, 'First', '/fixture-a', date);
  lib.run(2, 'Second', '/fixture-b', date);
  const insert = db.prepare(`
    INSERT INTO media (id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
      file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'jpg', 'photo', 'image/jpeg', 50, 0, ?, ?, '2025-06', '2025-06-12', ?, ?, ?)
  `);
  function add(id: number, name: string, folder = '', library = 1, notes = '') {
    insert.run(id, library, `${folder}/${id}.jpg`, folder, name, date, Date.parse(date) + id, notes, date, date);
  }
  return { db, add };
}

test('day selection and paging retain the wall index order without a temporary sort', t => {
  const { db, add } = fixture(t);
  add(1, 'a.jpg'); add(2, 'b.jpg');
  const prepare = t.mock.method(db, 'prepare');
  const day = '2025-06-12';
  const page = getBucketPage(db, day, {}, { limit: 1, offset: 0, previous: false, idsOnly: true });
  assert.deepEqual(page.ids, [2]);
  assert.deepEqual(getTimelineSelection(db, {}, [day, day], 'day').buckets[0].ids, [2, 1]);
  for (const [pattern, params] of [['LIMIT ? OFFSET ?', [day, 2, 0]], ['ORDER BY bucket DESC', [day, day]]] as const) {
    const sql = prepare.mock.calls.find(call => call.arguments[0].includes(pattern))?.arguments[0];
    assert.ok(sql);
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => row.detail).join(' ');
    assert.match(plan, /idx_media_wall_capture/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  }
});

test('nearby memories group across a New Year and refresh thumbnails independently', t => {
  const { db, add } = fixture(t);
  for (const [i, day] of ['2023-01-02','2023-12-31','2024-01-02','2024-12-31'].entries()) {
    add(i+1, 'a.jpg');
    db.prepare('UPDATE media SET day_bucket=? WHERE id=?').run(day, i+1);
  }
  const read = () => getOnThisDayMemoriesWithFallback(db, new Date(2025,0,1));
  const initial = read();
  assert.equal(initial.isNearbyFallback, true);
  assert.deepEqual(initial.memories.map(group => [group.year, ...group.items.map(item => item.id)]), [[2024,3,2],[2023,1]]);
  assert.equal(initial.memories[0].items[0].thumbReady, false);
  db.exec('UPDATE media SET thumb_ready=1 WHERE id=3');
  assert.equal(read().memories[0].items[0].thumbReady, true);
  const dec = getOnThisDayMemoriesWithFallback(db, new Date(2024,11,30));
  assert.deepEqual(dec.memories.map(group => [group.year, ...group.items.map(item => item.id)]), [[2023,3,2],[2022,1]]);
});

test('album and group membership invalidate skeleton validators independently of media', async t => {
  const { db, add } = fixture(t);
  add(1, 'a.jpg');
  const app = Fastify();
  t.after(() => app.close());
  registerTimelineRoutes(app, db);
  const request = (key: string, etag?: string) => app.inject({
    url: '/api/timeline/skeleton?' + key + '=1', headers: etag ? { 'if-none-match': etag } : {},
  });
  for (const [key, change] of [
    ['outsideAlbumsOnly', `INSERT INTO albums(id,name,created_at,updated_at) VALUES(1,'a','','');
      INSERT INTO album_media VALUES(1,1,'')`],
    ['groupPhotosOnly', `INSERT INTO media_faces(media_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at)
      VALUES(1,0,0,1,1,1,X'00',''),(1,0,0,1,1,1,X'00','')`],
  ]) {
    const first = await request(key);
    assert.equal(first.statusCode, 200);
    const etag = String(first.headers.etag);
    assert.equal((await request(key, etag)).statusCode, 304);
    db.exec(change);
    assert.equal((await request(key, etag)).statusCode, 200);
  }
});

test('skeleton retries reconsider persistence when a folder becomes excluded during a worker read', async t => {
  const { db, add } = fixture(t);
  add(1, 'a.jpg', 'private');
  const app = Fastify();
  t.after(() => app.close());
  registerTimelineRoutes(app, db);
  t.mock.method(SkeletonReader.prototype, 'read', async () => {
    await setImmediate();
    db.exec("INSERT OR IGNORE INTO folder_privacy VALUES(1,'private',1,NULL,NULL,'')");
    return null;
  });
  const result = await app.inject('/api/timeline/skeleton?libraryId=1&folderPath=private');
  assert.equal(result.statusCode, 200);
  assert.deepEqual([...decodeTimelineSkeletonBinary(Uint8Array.from(result.rawPayload).buffer).ids], [1]);
  assert.equal(result.headers['cache-control'], 'private, no-store');
  assert.equal(result.headers.etag, undefined);
});

test('skeleton drops bytes when visibility changes during compression, including the raw fallback', async t => {
  const { db, add } = fixture(t);
  for (let id = 1; id <= 250; id++) add(id, 'a.jpg', 'private');
  add(251, 'public.jpg');
  let sessionValid = true;
  let calls = 0;
  t.mock.method(zlib, 'gzip', (data: Buffer, _options: unknown, finish: (error: Error | null, bytes?: Buffer) => void) => {
    if (++calls === 1) {
      db.exec("INSERT INTO folder_privacy VALUES(1,'private',1,NULL,NULL,'')");
      finish(null, zlib.gzipSync(data));
    } else {
      sessionValid = false;
      finish(new Error('compression unavailable'));
    }
  });
  const app = Fastify();
  t.after(() => app.close());
  registerTimelineRoutes(app, db, undefined, () => sessionValid);
  const request = () => app.inject({ url: '/api/timeline/skeleton', headers: { 'accept-encoding': 'gzip' } });
  const response = await request();
  assert.equal(response.statusCode, 200);
  const body = response.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(response.rawPayload) : response.rawPayload;
  assert.deepEqual([...decodeTimelineSkeletonBinary(Uint8Array.from(body).buffer).ids], [251]);
  db.exec('DELETE FROM folder_privacy');
  const expired = await request();
  assert.equal(expired.statusCode, 401);
  assert.equal(expired.headers.etag, undefined);
  assert.equal(calls, 2);
});

test('smart albums do not expose person and tag references visible only inside locked folders', t => {
  const { db, add } = fixture(t);
  add(1, 'a.jpg', 'private'); add(2, 'b.jpg');
  db.exec(`INSERT INTO people(id,name,created_at,updated_at) VALUES(1,'p','','');
    INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at)
      VALUES(1,1,0,0,1,1,1,X'00','');
    INSERT INTO tags(id,path,color,created_at) VALUES(1,'parent/child',NULL,'');
    INSERT INTO media_tags VALUES(1,1);
    INSERT INTO smart_albums(name,filter_json,created_at,updated_at)
      VALUES('person','{"personId":1}','',''),('tag','{"tagPath":"parent"}','','')`);
  const names = () => getSmartAlbumsWithCounts(db).map(album => album.name).filter(name => /^(tag|person)$/.test(name));
  assert.deepEqual(names(), ['person','tag']);
  db.exec("INSERT INTO folder_privacy VALUES(1,'private',0,'hash',NULL,'')");
  assert.deepEqual(names(), []);
  db.exec("INSERT INTO media_tags VALUES(1,2)");
  assert.deepEqual(names(), ['tag']);
});

test('short index retries transient busy after rollback and aborts a blocked BEGIN', async t => {
  const { db, add } = fixture(t);
  add(1, '京都.jpg');
  syncMediaFtsBatch(db, [1]);
  const prepare = db.prepare.bind(db);
  let busy = true;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (busy && sql.includes('UPDATE media_fts_short_state SET cursor')) {
      busy = false;
      throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
    }
    return prepare(sql);
  });
  await backfillShortSearchIndex(db);
  assert.equal(busy, false);
  assert.equal(shortSearchReady(db), true);
  db.exec('UPDATE media_fts_short_state SET ready=0');
  const abort = new AbortController();
  const exec = db.exec.bind(db);
  let attempts = 0;
  t.mock.method(db, 'exec', (sql: string) => {
    if (sql === 'BEGIN IMMEDIATE') {
      attempts++;
      abort.abort();
      throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
    }
    return exec(sql);
  });
  await backfillShortSearchIndex(db, abort.signal);
  assert.equal(attempts, 1);
  assert.equal(shortSearchReady(db), false);
});

test('monthly timeline shares only unchanged, equally scoped reads and returns independent buckets', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lumina-bucket-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'photos.db');
  const { db, add } = fixture(t, file);
  add(1, 'a.jpg', 'visible');
  add(2, 'b.jpg', 'other', 2);
  add(3, 'c.jpg', 'private');
  db.exec('UPDATE media SET width=1,height=1');
  const prepare = db.prepare.bind(db);
  let summaries = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('AS sum_ar')) summaries++;
    return prepare(sql);
  });
  const first = getTimelineBuckets(db);
  first.buckets[0].count = -1;
  first.totalCount = 0;
  assert.equal(getTimelineBuckets(db).buckets[0].count, 3);
  assert.equal(summaries, 1);
  assert.equal(getTimelineBuckets(db, { allowedLibraryIds: [1] }).totalCount, 2);
  assert.equal(getTimelineBuckets(db, { allowedLibraryIds: [2] }).totalCount, 1);
  assert.equal(getTimelineBuckets(db, { allowedLibraryIds: [] }).totalCount, 0);
  db.exec("INSERT INTO folder_privacy VALUES (1, 'private', 0, 'hash', NULL, 'now')");
  assert.equal(getTimelineBuckets(db).totalCount, 2);
  const folder = { libraryId: 1, folderPath: 'private' };
  assert.equal(getTimelineBuckets(db, { ...folder, unlockedFolderKeys: [folderPrivacyKey(1, 'private')] }).totalCount, 1);
  assert.equal(getTimelineBuckets(db, folder).totalCount, 0);
  db.exec('BEGIN');
  db.exec("UPDATE media SET deleted_at='now' WHERE id=1");
  assert.equal(getTimelineBuckets(db).totalCount, 1);
  db.exec('ROLLBACK');
  db.exec("UPDATE media SET width=2, height=1 WHERE id=2");
  assert.equal(getTimelineBuckets(db).totalCount, 2);
  assert.equal(getTimelineBuckets(db).buckets[0].sumAspectRatio, 3);
  const other = openDatabase(file);
  t.after(() => other.close());
  other.exec("UPDATE media SET month_bucket='2025-07' WHERE id=2");
  assert.deepEqual(getTimelineBuckets(db).buckets.map(row => row.bucket), ['2025-07', '2025-06']);
  assert.equal(getTimelineBuckets(db, { favoriteOnly: true }).totalCount, 0);
  db.exec('UPDATE media SET is_favorite=1 WHERE id=2');
  assert.equal(getTimelineBuckets(db, { favoriteOnly: true }).totalCount, 1);
});

test('monthly cache bounds the number of scopes, skips moving dates and releases summaries on shutdown', async t => {
  const { db, add } = fixture(t);
  add(1,'test.jpg','visible');
  const prepare = db.prepare.bind(db);
  let scans = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('AS sum_ar')) scans++;
    return prepare(sql);
  });
  for (let i = 0; i < 9; i++) getTimelineBuckets(db,{location:'zone-'+i});
  assert.equal(scans,9);
  getTimelineBuckets(db,{location:'zone-8'});
  assert.equal(scans,9);
  getTimelineBuckets(db,{location:'zone-0'});
  assert.equal(scans,10);
  getTimelineBuckets(db,{recentDays:3});
  getTimelineBuckets(db,{recentDays:3});
  assert.equal(scans,12);
  getTimelineBuckets(db,{location:'zone-8'});
  assert.equal(scans,12);
  clearMonthlySummaries(db);
  getTimelineBuckets(db,{location:'zone-8'});
  assert.equal(scans,13);
  const app = Fastify();
  registerTimelineRoutes(app,db);
  await app.close();
  getTimelineBuckets(db,{location:'zone-8'});
  assert.equal(scans,14);
});

test('All Photos follows folder boundaries without changing search, collections or global exclusions', t => {
  const { db, add } = fixture(t);
  add(1, '旅行.jpg', 'work');
  add(2, '旅行.jpg', 'work/child');
  add(3, '旅行.jpg', 'workshop');
  add(4, '旅行.jpg', 'work', 2);
  add(5, '旅行.jpg', 'work/excluded');
  add(6, '旅行.jpg', 'work/locked');
  db.exec(`
    UPDATE media SET is_favorite=1, rating=5;
    INSERT INTO folder_privacy VALUES (1,'work',2,NULL,NULL,'now'),
      (1,'work/excluded',1,NULL,NULL,'now'), (1,'work/locked',0,'hash',NULL,'now');
    INSERT INTO albums (id, name, created_at, updated_at) VALUES (1, 'Album', 'now', 'now');
    INSERT INTO album_media (album_id,media_id,added_at) SELECT 1,id,'now' FROM media;
  `);
  syncMediaFtsBatch(db, [1, 2, 3, 4, 5, 6]);
  const ids = (filter: MediaFilterParams) => [...getTimelineSkeleton(db, filter).ids];
  const home = { allPhotosView: true, minRating: 4, mediaType: 'photo' } as const;
  assert.deepEqual(ids(home), [4, 3]);
  assert.deepEqual(ids({ ...home, allowedLibraryIds: [1] }), [3]);
  assert.equal(getTimelineSkeleton(db, home, 1, 'day').header.totalCount, 2);
  assert.deepEqual(getMediaItemsByIds(db, [1, 2, 3, 4], home).map(item => item.id), [3, 4]);
  assert.deepEqual(getBucketPage(db, '2025-06', home, { limit: 10, offset: 0, previous: false, idsOnly: true }).ids, [4, 3]);
  for (const filter of [{ search: '旅行' }, { ...home, search: '旅行' }, { favoriteOnly: true }, { inboxOnly: true }, { albumId: 1 }]) {
    assert.deepEqual(ids(filter), [4, 3, 2, 1]);
  }
  assert.deepEqual(ids({ libraryId: 1, folderPath: 'work', includeSubfolders: true }), [2, 1]);
  const stats = getLibraryStats(db, [1]);
  assert.equal(stats.allPhotosCount, 1);
  assert.equal(stats.totalMedia, 3);
  assert.equal(stats.favoriteCount, 3);
  for (const day of [12, 13]) {
    const date = new Date(2026, 5, day);
    assert.equal(getOnThisDayMemoriesWithFallback(db, date, [1]).memories[0].count, 3);
    assert.equal(getOnThisDayMemoriesWithFallback(db, date, [1], true).memories[0].count, 1);
  }
});

test('old FTS data stays searchable during resumable backfill, with the same short-term matches and scope', async (t) => {
  const { db, add } = fixture(t);
  withTransaction(db, () => {
    add(1, '京都站.jpg', '', 1, '猫_%');
    add(2, '京都.jpg', 'vault');
    add(3, '京都.jpg', '', 2);
    add(4, '京.jpg', '', 1, '都');
    add(5, 'ocr.jpg');
    add(6, '𠮷野.jpg');
    add(7, 'citation.jpg', '', 1, '京都');
    for (let id = 8; id <= 520; id++) add(id, 'Photo.jpg');
    db.prepare('INSERT INTO media_ai_state (media_id, ocr_text, updated_at) VALUES (5, ?, ?)').run('京都猫', date);
    db.prepare('INSERT INTO folder_privacy (library_id, folder_path, lock_passcode_hash, updated_at) VALUES (1, ?, ?, ?)')
      .run('vault', 'fixture-lock', date);
    syncMediaFtsBatch(db, Array.from({ length: 520 }, (_, index) => index + 1));
  });
  db.exec('DROP TRIGGER lumina_remove_short_search; DROP TABLE media_fts_short; DROP TABLE media_fts_short_state; PRAGMA user_version = 0');
  initSchema(db);
  assert(!shortSearchReady(db));

  const ids = (filter: MediaFilterParams) => getTimelineSelection(db, filter).buckets.flatMap(bucket => bucket.ids);
  const filters = [
    { search: '京' }, { search: '京都' }, { search: '京都 猫' }, { search: '猫_%' },
    { search: '𠮷野' }, { search: '京都站' }, { search: '都' },
    { search: '京都', allowedLibraryIds: [1] },
    { search: '京都', allowedLibraryIds: [2] },
    { search: '京都', allowedLibraryIds: [] },
    { search: '京都', libraryId: 1, folderPath: 'vault' },
    { search: '京都', libraryId: 1, folderPath: 'vault', unlockedFolderKeys: [folderPrivacyKey(1, 'vault')] },
  ];
  const before = filters.map(ids);
  assert.deepEqual(before[1], [7, 5, 3, 1]);
  assert.deepEqual(before[7], [7, 5, 1]);
  assert.deepEqual(before[10], []);
  assert.deepEqual(before[11], [2]);

  await backfillShortSearchIndex(db, undefined, async () => {
    assert.equal(db.isTransaction, false);
    return false;
  });
  assert.equal(db.prepare('SELECT cursor FROM media_fts_short_state').get()?.cursor, null);
  assert(!shortSearchReady(db));

  const abort = new AbortController();
  const partial = backfillShortSearchIndex(db, abort.signal);
  await setImmediate();
  abort.abort();
  await partial;
  assert.equal(db.prepare('SELECT cursor FROM media_fts_short_state').get()?.cursor, 512);
  assert(!shortSearchReady(db));
  assert.deepEqual(filters.map(ids), before);

  // Updates to both visited and pending documents must be reflected after the resume.
  db.exec("UPDATE media SET notes = '京都猫' WHERE id IN (510, 520)");
  syncMediaFtsBatch(db, [510, 520]);
  const expected = filters.map(ids);
  await backfillShortSearchIndex(db);
  assert(shortSearchReady(db));
  assert.deepEqual(filters.map(ids), expected);
  assert.deepEqual(ids({ search: '𠮷野' }), [6]);

  db.exec("UPDATE media_ai_state SET ocr_text = '东京' WHERE media_id = 5");
  syncMediaFtsBatch(db, [5]);
  assert.deepEqual(ids({ search: '东京' }), [5]);
  assert(!ids({ search: '京都' }).includes(5));
  db.exec('DELETE FROM media WHERE id = 5');
  assert.deepEqual(ids({ search: '东京' }), []);
});

test('smart counts and scoped timeline validators survive unrelated writes and invalidate on real changes', async (t) => {
  const { db, add } = fixture(t);
  add(1, '京都.jpg');
  add(2, '京都.jpg', '', 2);
  syncMediaFtsBatch(db, [1, 2]);
  db.prepare('INSERT INTO smart_albums (name, filter_json, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('Kyoto favorites', JSON.stringify({ search: '京都', favoriteOnly: true }), date, date);
  const app = Fastify();
  t.after(() => app.close());
  registerTimelineRoutes(app, db);
  const url = '/api/timeline/skeleton?favorite=1&search=%E4%BA%AC%E9%83%BD';
  const request = (etag?: string) => app.inject({ url, headers: etag ? { 'if-none-match': etag } : {} });
  const prepare = db.prepare.bind(db);
  let scans = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('SELECT COUNT(*) AS cnt FROM media m')) scans++;
    return prepare(sql);
  });
  const favorites = () => getSmartAlbumsWithCounts(db).find(album => album.name === 'Kyoto favorites')?.itemCount;
  assert.equal(favorites(), 0);
  const empty = await request();
  assert.equal(empty.statusCode, 200);
  const readCount = scans;
  db.exec("INSERT INTO app_settings VALUES ('test_unrelated', '1', '2025-06-12'); UPDATE media SET thumb_ready = 1");
  assert.equal(favorites(), 0);
  assert.equal(scans, readCount);
  assert.equal((await request(empty.headers.etag as string)).statusCode, 304);

  db.exec('UPDATE media SET is_favorite = 1 WHERE id = 1');
  assert.equal(favorites(), 1);
  const favorite = await request(empty.headers.etag as string);
  assert.equal(favorite.statusCode, 200);
  db.exec("UPDATE media SET filename = '东京.jpg' WHERE id = 1");
  syncMediaFtsBatch(db, [1]);
  assert.equal(favorites(), 0);
  const changed = await request(favorite.headers.etag as string);
  assert.equal(changed.statusCode, 200);
  db.prepare('INSERT INTO folder_privacy (library_id, folder_path, is_excluded, updated_at) VALUES (2, ?, 1, ?)')
    .run('', date);
  assert.equal((await request(changed.headers.etag as string)).statusCode, 200);
});

async function largeSearchFixture(t: TestContext, file?: string) {
  const { db, add } = fixture(t, file);
  const ids = Array.from({ length: 2400 }, (_, i) => 300001 + i);
  withTransaction(db, () => {
    for (const id of ids) {
      add(id, id % 10 === 0 ? 'other.jpg' : '旅行-trip.jpg', id % 11 === 0 ? 'vault' : '', id % 13 === 0 ? 2 : 1);
    }
    syncMediaFtsBatch(db, ids);
  });
  await backfillShortSearchIndex(db);
  return { db, add };
}

test('large indexed searches share candidates across pages but always reapply scope and exact limits', async t => {
  const { db } = await largeSearchFixture(t);
  const prepare = db.prepare.bind(db);
  let builds = 0;
  let probes = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('group_concat(rowid) AS ids')) builds++;
    if (sql.includes('LIMIT 1 OFFSET ?')) probes++;
    return prepare(sql);
  });
  const search = '旅行';
  const all = getTimelineBuckets(db, { search });
  assert.equal(all.totalCount, 2160);
  db.prepare('INSERT INTO folder_privacy (library_id, folder_path, lock_passcode_hash, updated_at) VALUES (1, ?, ?, ?)')
    .run('vault', 'fixture-lock', date);
  const filter = { search, allowedLibraryIds: [1], minFileSizeBytes: 50 };
  const expected = getTimelineSelection(db, filter).buckets[0].ids;
  assert(expected.length < all.totalCount && expected.length > 1000);
  const full = getTimelineSkeleton(db, filter, expected.length);
  assert.deepEqual([...full.ids], expected);
  const summary = getTimelineSkeleton(db, filter, expected.length - 1);
  assert.equal(summary.header.mode, 'fallback');
  assert.equal(summary.header.totalCount, expected.length);
  assert.equal(summary.ids.length, 0);
  const options = { limit: 37, offset: 0, previous: false, idsOnly: true };
  const first = getBucketPage(db, '2025-06', filter, options);
  assert.deepEqual(first.ids, expected.slice(0, 37));
  const cursor = first.nextCursor!.split(':').map(Number) as [number, number];
  assert.deepEqual(getBucketPage(db, '2025-06', filter, { ...options, cursor }).ids, expected.slice(37, 74));
  assert.deepEqual(getBucketPage(db, '2025-06', filter, { ...options, offset: 37 }).ids, expected.slice(37, 74));
  assert.deepEqual(getBucketPage(db, '2025-06', { search, allowedLibraryIds: [] }, options).ids, []);
  assert.equal(builds, 1);
  assert.equal(probes, 0);
  for (const term of ['trip', '旅行 trip', '旅行 _', '行']) {
    const scoped = { ...filter, search: term };
    const reference = getTimelineSelection(db, scoped).buckets.flatMap(b => b.ids);
    assert.deepEqual([...getTimelineSkeleton(db, scoped).ids], reference);
  }
});

test('large timeline searches respect FTS edits, rollback, deletion and IDs beyond the flag budget', async t => {
  const { db, add } = await largeSearchFixture(t);
  const count = () => getTimelineBuckets(db, { search: '旅行' }).totalCount;
  const rename = (id: number) => {
    db.prepare("UPDATE media SET filename='other.jpg' WHERE id=?").run(id);
    syncMediaFtsBatch(db, [id]);
  };
  assert.equal(count(), 2160);
  db.exec('BEGIN');
  rename(300001);
  rename(300002);
  assert.equal(count(), 2158);
  db.exec('ROLLBACK');
  assert.equal(count(), 2160);
  rename(300003);
  assert.equal(count(), 2159);
  db.exec('DELETE FROM media WHERE id=300004');
  assert.equal(count(), 2158);
  add(3_000_000, '旅行.jpg');
  syncMediaFtsBatch(db, [3_000_000]);
  assert.equal(count(), 2159);
  assert.equal(getTimelineSkeleton(db, { search: '旅行' }).ids[0], 3_000_000);
});

test('the first page reuses worker matches only for an unchanged catalog', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lumina-search-page-'));
  const { db } = await largeSearchFixture(t, path.join(dir, 'catalog.db'));
  const reader = new SkeletonReader(db);
  t.after(async () => {
    await reader.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepare = db.prepare.bind(db);
  let builds = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('group_concat(rowid) AS ids')) builds++;
    return prepare(sql);
  });
  const page = (search: string) => getBucketPage(db, '2025-06', { search, allowedLibraryIds: [1] },
    { limit: 20, offset: 0, previous: false, idsOnly: true }).ids;
  assert.ok(await reader.read('unchanged', { search: '旅行' }, 10, 'month'));
  const original = page('旅行')!;
  assert.deepEqual(original, getTimelineSelection(db, { search: '旅行', allowedLibraryIds: [1] }).buckets[0].ids.slice(0, 20));
  assert.equal(builds, 0);

  const pending = reader.read('changed', { search: '旅' }, 10, 'month');
  db.prepare("UPDATE media SET filename='other.jpg' WHERE id=?").run(original[0]);
  syncMediaFtsBatch(db, [original[0]]);
  assert.ok(await pending);
  assert.deepEqual(page('旅')!.slice(0, 19), original.slice(1));
  assert.equal(builds, 1);
});

test('standalone pages reuse a single indexed lookup and preserve scoped order in both directions', async t => {
  const { db } = await largeSearchFixture(t);
  db.prepare('INSERT INTO folder_privacy (library_id, folder_path, lock_passcode_hash, updated_at) VALUES (1, ?, ?, ?)')
    .run('vault', 'fixture-lock', date);
  const prepare = db.prepare.bind(db);
  let builds = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('group_concat(rowid) AS ids')) builds++;
    return prepare(sql);
  });
  const filter = { allowedLibraryIds: [1], minFileSizeBytes: 50, search: '旅行' };
  const opts = { limit: 128, offset: 0, previous: false, idsOnly: false };
  const expected = getTimelineSelection(db, filter).buckets[0].ids;
  assert.ok(expected.length > 384);
  for (const offset of [0, 128, 256, expected.length - 128]) {
    const page = getBucketPage(db, '2025-06', filter, { ...opts, offset });
    const ids = expected.slice(offset, offset + 128);
    assert.deepEqual(page.items!.map(item => item.id), ids);
    assert.equal(page.nextCursor, offset + 128 < expected.length ? `${Date.parse(date) + ids[127]}:${ids[127]}` : null);
  }
  const reverse = getBucketPage(db, '2025-06-12', filter, { ...opts, idsOnly: true, previous: true });
  assert.deepEqual(reverse.ids, expected.slice(-128));
  assert.equal(builds, 1);
});

test('bucket pages and monthly counts preserve mixed media fields with and without SQLite array rows', t => {
  const { db, add } = fixture(t);
  add(1, 'photo.jpg');
  add(2, 'clip.mov', '', 2);
  db.exec(`UPDATE media SET media_type='video', width=1080, height=1920, duration_ms=1523,
    thumbhash='hash', thumb_ready=1, missing_since='2025-07-01', live_photo_rel_path='movie.mov',
    rating=4, is_screenshot=1, is_favorite=1, file_size=10001, mtime_ms=777, location_name='Tokyo' WHERE id=2`);
  const expected = getMediaItemsByIds(db, [2, 1]);
  const counts = (filter: MediaFilterParams) => {
    const { count, photoCount, videoCount } = getTimelineBuckets(db, filter).buckets[0];
    return [count, photoCount, videoCount];
  };
  assert.deepEqual(counts({}), [2, 1, 1]);
  assert.deepEqual(counts({ allowedLibraryIds: [2] }), [1, 0, 1]);
  assert.deepEqual(counts({ mediaType: 'photo' }), [1, 1, 0]);
  const check = () => {
    const opts = { limit: 1, offset: 0, previous: false, idsOnly: false };
    const full = getBucketPage(db, '2025-06', {}, { ...opts, limit: expected.length });
    assert.deepEqual(full.items, expected);
    assert.equal(full.nextCursor, null);
    const page = getBucketPage(db, '2025-06', {}, opts);
    assert.deepEqual(page.items, expected.slice(0, 1));
    assert.equal(page.nextCursor, getBucketPage(db, '2025-06', {}, { ...opts, idsOnly: true }).nextCursor);
    assert.deepEqual(getBucketPage(db, '2025-06', {}, { ...opts, offset: 1 }).items, expected.slice(1));
  };
  check();
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (sql: string) => {
    const stmt = prepare(sql);
    Object.defineProperty(stmt, 'setReturnArrays', { value: undefined });
    return stmt;
  });
  check();
});

test('adjacent pages seek only within the same ordered search, scope and revision', async t => {
  const { db } = await largeSearchFixture(t);
  db.exec('UPDATE media SET taken_at_ts = 12345');
  const prepare = db.prepare.bind(db);
  let seeks = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('(m.taken_at_ts, m.id)')) seeks++;
    return prepare(sql);
  });
  const read = (offset: number, filter: MediaFilterParams = {}, previous = false, idsOnly = false) => {
    const scoped = { search: '旅行', ...filter };
    const ids = getTimelineSelection(db, scoped).buckets[0].ids;
    const page = getBucketPage(db, '2025-06', scoped, { limit: 20, offset, previous, idsOnly });
    const start = previous ? ids.length - offset - 20 : offset;
    const expected = ids.slice(start, start + 20);
    assert.deepEqual(page.ids ?? page.items!.map(item => item.id), expected);
    assert.equal(page.nextCursor, '12345:' + (previous ? expected[0] : expected.at(-1)));
  };
  read(0);
  read(20, {}, false, true);
  read(40, {}, true);
  read(60, {}, true);
  assert.equal(seeks, 2);
  read(80, { allowedLibraryIds: [2] }, true);
  read(100, { allowedLibraryIds: [1] }, true);
  read(0);
  db.prepare('INSERT INTO folder_privacy (library_id, folder_path, is_excluded, updated_at) VALUES (1, ?, 1, ?)').run('vault', date);
  read(20);
  db.exec('UPDATE media SET taken_at_ts=22222 WHERE id=300001');
  read(40);
  db.exec(`INSERT INTO albums (id, name, created_at, updated_at) VALUES (1, 'test', 'now', 'now');
           INSERT INTO album_media SELECT 1, id, 'now' FROM media`);
  read(0, { albumId: 1 });
  db.exec('DELETE FROM album_media WHERE media_id=300001');
  read(20, { albumId: 1 });
  db.exec('DELETE FROM album_media');
  read(0, { outsideAlbumsOnly: true });
  db.exec("INSERT INTO album_media VALUES (1,300001,'now')");
  read(20, { outsideAlbumsOnly: true });
  db.exec(`INSERT INTO media_faces(media_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at)
    SELECT id,0,0,1,1,1,X'00','' FROM media CROSS JOIN (SELECT 1 UNION ALL SELECT 2) WHERE id<300101`);
  read(0, { groupPhotosOnly: true });
  db.exec('DELETE FROM media_faces WHERE media_id=300001');
  read(20, { groupPhotosOnly: true });
  assert.equal(seeks, 2);
});

test('dense FTS ranges preserve a missing ID and revert to exact row checks for multiple holes', async t => {
  const { db, add } = fixture(t);
  const ids = Array.from({ length: 5000 }, (_, i) => 300001 + i);
  withTransaction(db, () => {
    add(300000, 'other.jpg');
    for (const id of ids) add(id, '旅行-trip.jpg', '', id % 11 ? 1 : 2);
    syncMediaFtsBatch(db, [300000, ...ids]);
  });
  await backfillShortSearchIndex(db);
  const prepare = db.prepare.bind(db);
  let builds = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('group_concat(rowid) AS ids')) builds++;
    return prepare(sql);
  });
  const filter = { search: '旅行', allowedLibraryIds: [1] };
  const options = { limit: 128, offset: 0, previous: false, idsOnly: true };
  const visible = ids.filter(id => id % 11).reverse();
  assert.deepEqual(getBucketPage(db, '2025-06', filter, options).ids, visible.slice(0, 128));
  assert.deepEqual([...getTimelineSkeleton(db, filter).ids], visible);
  assert.equal(builds, 0);

  // A hole outside both 2048-row samples must not be silently filled.
  db.prepare("UPDATE media SET filename='other.jpg' WHERE id=302501").run();
  syncMediaFtsBatch(db, [302501]);
  const changed = visible.filter(id => id !== 302501);
  assert.equal(changed.length, visible.length - 1);
  assert.deepEqual(getBucketPage(db, '2025-06', filter, options).ids, changed.slice(0, 128));
  assert.deepEqual([...getTimelineSkeleton(db, filter).ids], changed);
  assert.equal(builds, 0);

  db.prepare("UPDATE media SET filename='other.jpg' WHERE id=302502").run();
  syncMediaFtsBatch(db, [302502]);
  assert.deepEqual([...getTimelineSkeleton(db, filter).ids], changed.filter(id => id !== 302502));
  assert.equal(builds, 1);
});

test('alternating searches reuse two bounded entries and recheck visibility and index revisions', async t => {
  const { db, add } = await largeSearchFixture(t);
  const prepare = db.prepare.bind(db);
  let builds = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('group_concat(rowid) AS ids')) builds++;
    return prepare(sql);
  });
  const read = (search: string, library: number) => {
    const filter = { search, allowedLibraryIds: [library] };
    const expected = getTimelineSelection(db, filter).buckets.flatMap(b => b.ids);
    assert.deepEqual([...getTimelineSkeleton(db, filter).ids], expected);
  };
  read('旅', 1);
  read('旅行', 2);
  read('旅', 2);
  read('行', 1);
  read('旅', 1);
  read('旅行', 1);
  assert.equal(builds, 4);

  // Only one of these two arrays fits in the byte budget after a sparse insert.
  add(1_500_000, '旅行.jpg');
  syncMediaFtsBatch(db, [1_500_000]);
  read('旅', 1);
  read('旅行', 1);
  read('旅', 1);
  assert.equal(builds, 7);
});

test('idle timeline releases both caches without changing the response or validator', async t => {
  const { db } = await largeSearchFixture(t);
  const app = Fastify();
  registerTimelineRoutes(app, db);
  t.after(() => app.close());
  await app.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const prepare = db.prepare.bind(db);
  let builds = 0, summaries = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('group_concat(rowid) AS ids')) builds++;
    if (sql.includes('AS photo_count')) summaries++;
    return prepare(sql);
  });
  const url = '/api/timeline/skeleton?maxItems=1&search=' + encodeURIComponent('旅行');
  const first = await app.inject(url);
  assert.equal(first.statusCode, 200);
  assert.equal(summaries, 1);
  assert.deepEqual((await app.inject(url)).rawPayload, first.rawPayload);
  assert.equal(summaries, 1);
  t.mock.timers.tick(60_001);
  const afterIdle = await app.inject(url);
  assert.deepEqual(afterIdle.rawPayload, first.rawPayload);
  assert.equal(afterIdle.headers.etag, first.headers.etag);
  assert.equal(summaries, 2);
  assert.equal(builds, 2);
});

test('timeline statements release bound flags on success and on query failure', async t => {
  const { db } = await largeSearchFixture(t);
  const prepare = db.prepare.bind(db);
  let opened = 0, closed = 0, fail = false;
  t.mock.method(db, 'prepare', (sql: string) => {
    const stmt = prepare(sql) as ReturnType<typeof prepare> & { close?: () => void };
    if (!sql.includes('FROM media m WHERE') || !sql.includes('m.taken_at_ts')) return stmt;
    opened++;
    const close = stmt.close?.bind(stmt);
    stmt.close = () => { closed++; close?.(); };
    if (fail) t.mock.method(stmt, 'all', () => { throw new Error('page failure'); });
    return stmt;
  });
  const filter = { search: '旅行' };
  const read = () => getBucketPage(db, '2025-06', filter, { limit: 128, offset: 0, idsOnly: true, previous: false });
  assert.equal(getTimelineBuckets(db, filter).totalCount, 2160);
  assert.equal(getTimelineSkeleton(db, filter).ids.length, 2160);
  assert.equal(read().ids!.length, 128);
  assert.equal(opened, 3);
  assert.equal(closed, opened);
  fail = true;
  assert.throws(read, /page failure/);
  assert.equal(closed, opened);
});

test('sparse candidates cross range boundaries and failed reads release only their own snapshot', async t => {
  const { db, add } = fixture(t);
  const base = 300001;
  const ids = [...Array.from({ length: 2100 }, (_, i) => base + i * 2),
    base + 65535, base + 65536, base + 65536 * 3, 2 ** 21];
  withTransaction(db, () => {
    for (const id of ids) add(id, '旅行.jpg', '', id === base + 65536 * 3 ? 2 : 1);
    syncMediaFtsBatch(db, ids);
  });
  await backfillShortSearchIndex(db);
  const filter = { search: '旅行', allowedLibraryIds: [1] };
  const expected = getTimelineSelection(db, filter).buckets[0].ids;
  const prepare = db.prepare.bind(db);
  let fail = true;
  t.mock.method(db, 'prepare', (sql: string) => {
    const stmt = prepare(sql);
    if (fail && sql.includes('group_concat(rowid) AS ids')) {
      const get = stmt.get.bind(stmt);
      let reads = 0;
      t.mock.method(stmt, 'get', (...args: Parameters<typeof get>) => {
        if (++reads === 2) throw new Error('range failure');
        return get(...args);
      });
    }
    return stmt;
  });
  assert.throws(() => getTimelineSkeleton(db, filter), /range failure/);
  assert.equal(db.isTransaction, false);
  withTransaction(db, () => {
    assert.throws(() => getTimelineSkeleton(db, filter), /range failure/);
    assert.equal(db.isTransaction, true);
  });
  fail = false;
  assert.deepEqual([...getTimelineSkeleton(db, filter).ids], expected);
});

test('a short startup lock is tolerated before switching to WAL', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'lumina-startup-'));
  const file = path.join(root, 'catalog.db');
  const locker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData);
    db.exec('CREATE TABLE fixture (id INTEGER); BEGIN EXCLUSIVE; INSERT INTO fixture VALUES (1)');
    parentPort.postMessage('locked');
    setTimeout(() => {
      db.exec('COMMIT');
      db.close();
    }, 150);
  `, { eval: true, workerData: file });
  t.after(async () => {
    await locker.terminate();
    await rm(root, { recursive: true, force: true });
  });
  await once(locker, 'message');
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    assert.equal(db.prepare('SELECT id FROM fixture').get()?.id, 1);
  } finally {
    db.close();
  }
});

test('startup seeks pending GPS rows after migration and preserves manual locations and the backfill cursor', t => {
  const { db, add } = fixture(t);
  for (let id = 1; id <= 6; id++) add(id, 'photo.jpg');
  db.exec(`
    UPDATE media SET gps_lat=31.2304, gps_lng=121.4737;
    UPDATE media SET manual_location=1 WHERE id=2;
    UPDATE media SET location_name='custom' WHERE id=3;
    UPDATE media SET gps_lng=NULL WHERE id=4;
    UPDATE media SET deleted_at='removed' WHERE id=5;
    INSERT OR REPLACE INTO app_settings (key,value,updated_at) VALUES ('offline_geocode_cursor','1','now');
    DROP INDEX IF EXISTS idx_media_pending_geocode;
    PRAGMA user_version = 0;
  `);
  const prepare = db.prepare.bind(db);
  let probes = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.startsWith('SELECT id, gps_lat, gps_lng FROM media')) {
      const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(1);
      assert(plan.some(row => String(row.detail).includes('idx_media_pending_geocode')));
      assert(!plan.some(row => String(row.detail).includes('TEMP B-TREE')));
      probes++;
    }
    return prepare(sql);
  });
  initSchema(db);
  assert.deepEqual(db.prepare('SELECT location_name FROM media ORDER BY id').all().map(r => r.location_name),
    [null, null, 'custom', null, '中国 · 上海', '中国 · 上海']);
  assert.equal(db.prepare("SELECT value FROM app_settings WHERE key='offline_geocode_cursor'").get()?.value, '6');
  assert.deepEqual(getTimelineSelection(db, { search: '上海' }).buckets.flatMap(bucket => bucket.ids), [6]);
  initSchema(db);
  assert.equal(probes, 2);
  assert.equal(db.prepare('SELECT location_name FROM media WHERE id=1').get()?.location_name, null);
});

test('dense matches use compact bounds across the worker, including a single gap and scoped cursor reads', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'lumina-dense-'));
  const { db, add } = fixture(t, path.join(root, 'catalog.db'));
  const ids = Array.from({ length: 5000 }, (_, i) => 300001 + i);
  withTransaction(db, () => {
    add(ids[0] - 1, 'none.jpg');
    for (const id of ids) add(id, '旅行-trip.jpg', id % 19 === 0 ? 'vault' : '', id % 13 === 0 ? 2 : 1);
    add(ids.at(-1)! + 1, 'none.jpg');
    syncMediaFtsBatch(db, [ids[0] - 1, ...ids, ids.at(-1)! + 1]);
    db.prepare('INSERT INTO folder_privacy (library_id, folder_path, lock_passcode_hash, updated_at) VALUES (1, ?, ?, ?)')
      .run('vault', 'fixture', date);
  });
  await backfillShortSearchIndex(db);
  const reader = new SkeletonReader(db);
  t.after(async () => {
    await reader.close();
    await rm(root, { recursive: true, force: true });
  });
  const prepare = db.prepare.bind(db);
  let rangeQueries = 0, rebuilt = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('m.id BETWEEN ? AND ?')) rangeQueries++;
    if (sql.includes('LIMIT 2 OFFSET ?')) rebuilt++;
    return prepare(sql);
  });
  for (const missing of [false, true]) {
    if (missing) {
      db.exec("UPDATE media SET filename='none.jpg' WHERE id=302501");
      syncMediaFtsBatch(db, [302501]);
    }
    for (const search of ['旅行', 'trip']) {
      const filter = { search, minFileSizeBytes: 50, allowedLibraryIds: [1] };
      const expected = ids.filter(id => id % 13 && id % 19 && (!missing || id !== 302501)).reverse();
      assert.ok(await reader.read(search + missing, filter, 10, 'month'));
      const opts = { limit: 128, offset: 2048, previous: false, idsOnly: true };
      const page = getBucketPage(db, '2025-06', filter, opts);
      assert.deepEqual(page.ids, expected.slice(2048, 2176));
      const cursor = page.nextCursor!.split(':').map(Number) as [number, number];
      assert.deepEqual(getBucketPage(db, '2025-06', filter, { ...opts, offset: 0, cursor }).ids, expected.slice(2176, 2304));
      assert.deepEqual([...getTimelineSkeleton(db, filter).ids], expected);
    }
  }
  assert(rangeQueries >= 12);
  assert.equal(rebuilt, 0);
});

test('broad size filters keep timeline order beyond 64 exclusions and bound the work for narrow ranges', t => {
  const { db } = fixture(t);
  db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<16384)
    INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
      file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    SELECT n,1,n||'.jpg','','trip.jpg','jpg','photo','image/jpeg',n,1,'2025-06-12',n,
      '2025-06','2025-06-12','now','now' FROM seq`);
  withTransaction(db, () => {
    function check(n: number, excluded: number, useExclusion: boolean) {
      for (const size of [{ minFileSizeBytes: excluded + 1 }, { maxFileSizeBytes: n - excluded }]) {
        const where = buildWhereClause(db);
        applyTimelineSizeBounds(db, where, size);
        assert.equal(where.sql.includes('NOT IN'), useExclusion, JSON.stringify(size));
        const actual = db.prepare('SELECT id FROM media m ' + where.sql + ' ORDER BY id').all(...where.params);
        assert.equal(actual.length, n - excluded);
        assert.equal(actual[0]?.id, size.minFileSizeBytes ?? 1);
        assert.equal(actual.at(-1)?.id, size.maxFileSizeBytes ?? n);
      }
    }
    check(16384, 65, true);
    check(16384, 4096, true);
    check(16384, 4097, false);
    db.exec("UPDATE media SET deleted_at='now' WHERE id>1000");
    check(1000, 250, true);
    check(1000, 251, false);
    check(1000, 999, false);
    // Do not round the effective bound through a JS Number.
    db.exec('UPDATE media SET file_size=9007199254740993 WHERE id=1000');
    const large = buildWhereClause(db);
    applyTimelineSizeBounds(db, large, { minFileSizeBytes: 9007199254740992 });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media m ' + large.sql).get(...large.params)?.n, 1);
  });
});

test('full timeline reads reuse only equivalent filters in the same snapshot', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lumina-full-'));
  const file = path.join(dir, 'catalog.db');
  const { db, add } = fixture(t, file);
  const ids = Array.from({ length: 15_000 }, (_, i) => i + 20001);
  withTransaction(db, () => {
    for (const id of ids) add(id, '旅行.jpg', id === 20003 ? 'private' : '', id === 20002 ? 2 : 1);
    syncMediaFtsBatch(db, ids);
  });
  await backfillShortSearchIndex(db);
  const worker = new Worker(new URL('../src/db/skeletonWorker.mjs', import.meta.url), {
    workerData: { path: file, source: true },
    env: { ...process.env, LUMINA_PERF_INTERVAL_MS: '1000' },
  });
  t.after(async () => {
    await worker.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  const check = async (filter: MediaFilterParams, hit = false, groupBy: 'month' | 'day' = 'month', maxItems = 300_000) => {
    const { minFileSizeBytes, maxFileSizeBytes, ...scope } = filter;
    const size = minFileSizeBytes || maxFileSizeBytes ? { minFileSizeBytes, maxFileSizeBytes } : undefined;
    const where = buildWhereClause(db, scope);
    worker.postMessage({ key: 'test', where, size, maxItems, groupBy, wantMatches: true });
    const [{ bytes, timings, matches }] = await once(worker, 'message');
    assert.equal(timings.workerRead?.count ?? 0, Number(!hit), 'avoid rebuilding an equivalent full response');
    assert.equal(timings.fullHit?.count ?? 0, Number(hit));
    assert.equal(timings.summaryHit, undefined);
    assert.equal(matches, undefined);
    const expected = getTimelineSkeleton(db, filter, maxItems, groupBy);
    assert.equal(expected.header.mode, 'full');
    assert.deepEqual(decodeTimelineSkeletonBinary(bytes.buffer), expected);
    if (expected.header.buckets.length > 14_000) assert(bytes.byteLength > 2 * 1024 * 1024);
    bytes.fill(0); // callers must not own the retained bytes
    return expected.header.totalCount;
  };
  const filter = { search: '旅行', minFileSizeBytes: 1 };
  assert.equal(await check(filter), ids.length);
  await check({ ...filter, minFileSizeBytes: 2 }, true);
  await check({ ...filter, minFileSizeBytes: 50, maxFileSizeBytes: 50 }, true);
  await check({ search: '旅行' }, true);
  await check(filter, false, 'day');
  await check(filter, true, 'day');
  await check(filter); // switching from day evicted the sole full entry
  await check(filter, false, 'day', ids.length);
  assert.equal(await check({ ...filter, allowedLibraryIds: [2] }), 1);
  assert.equal(await check({ ...filter, allowedLibraryIds: [1] }), ids.length - 1);
  assert.equal(await check({ ...filter, search: '京都' }), 0);
  assert.equal(await check({ ...filter, maxFileSizeBytes: 49 }), 0);
  await check(filter);
  db.exec('UPDATE media SET file_size=1 WHERE id=20001');
  await check(filter);
  assert.equal(await check({ ...filter, minFileSizeBytes: 2 }), ids.length - 1);
  await check({ ...filter, minFileSizeBytes: 49.5 }, true);
  await check({ ...filter, minFileSizeBytes: 50 }, true);
  assert.equal(await check({ ...filter, maxFileSizeBytes: 49 }), 1);
  await check({ ...filter, maxFileSizeBytes: 1 }, true);
  assert.equal(await check({ ...filter, maxFileSizeBytes: 0.5 }), 0);
  await check({ ...filter, minFileSizeBytes: 2 });
  db.prepare('INSERT INTO folder_privacy (library_id, folder_path, is_excluded, updated_at) VALUES (1, ?, 1, ?)')
    .run('private', date);
  assert.equal(await check({ ...filter, minFileSizeBytes: 2 }), ids.length - 2);
  db.exec("UPDATE media SET filename='京都.jpg' WHERE id=20004");
  syncMediaFtsBatch(db, [20004]);
  assert.equal(await check({ ...filter, minFileSizeBytes: 2 }), ids.length - 3);
  db.exec('UPDATE media SET width=100, height=200 WHERE id=20005');
  await check({ ...filter, minFileSizeBytes: 2 });
  db.exec('UPDATE media SET live_photo_size=50 WHERE id=20001');
  assert.equal(await check({ ...filter, minFileSizeBytes: 2 }), ids.length - 2);

  // One bucket per day pushes the header past the worker's retention budget.
  db.exec(`UPDATE media SET day_bucket=date('1940-01-01','+' || id || ' days'),
    month_bucket=strftime('%Y-%m','1940-01-01','+' || id || ' days')`);
  await check(filter, false, 'day');
  await check(filter, false, 'day');
});

test('concurrent equivalent searches share work while retaining separate HTTP validators and numeric diagnostics', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lumina-reader-'));
  const { db, add } = fixture(t, path.join(dir, 'catalog.db'));
  add(20001, '旅行.jpg');
  syncMediaFtsBatch(db, [20001]);
  await backfillShortSearchIndex(db);
  const app = Fastify();
  registerTimelineRoutes(app, db);
  const jobs: Timings[] = [];
  const observe = (value: unknown) => { jobs.push(value as Timings); };
  timelineReaderTimings.subscribe(observe);
  t.after(async () => {
    timelineReaderTimings.unsubscribe(observe);
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = (n: number) => '/api/timeline/skeleton?search=' + encodeURIComponent('旅行') + '&minFileSizeBytes=' + n;
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    Promise.all([app.inject(url(i + 1)), app.inject(url(i + 1))])));
  assert.equal(new Set(responses.map(([a]) => a.headers.etag)).size, responses.length);
  for (const [a, b] of responses) {
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200);
    assert.equal(a.headers.etag, b.headers.etag);
    assert.deepEqual(a.rawPayload, responses[0][0].rawPayload);
    assert.deepEqual(b.rawPayload, a.rawPayload);
  }
  assert.equal(jobs.length, responses.length);
  assert.equal(jobs[0].workerRead?.count, 1);
  assert.equal(jobs[0].workerEncode?.count, 1);
  for (const job of jobs.slice(1)) {
    assert.equal(job.workerRead, undefined);
    assert.equal(job.fullHit?.count, 1);
  }
  for (const job of jobs) {
    assert.equal(job.workerQueue?.count, 1);
    assert.equal(job.workerReturn?.count, 1);
    for (const timing of Object.values(job)) {
      assert.deepEqual(Object.keys(timing).sort(), ['count', 'cpuMs', 'maxMs', 'ms']);
      for (const n of Object.values(timing)) assert(n === null || Number.isFinite(n));
    }
  }
});

test('a full-size reader proves dense matches and leaves sparse searches on FTS', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lumina-dense-'));
  const file = path.join(dir, 'catalog.db');
  const { db, add } = fixture(t, file);
  const ids = Array.from({ length: 5000 }, (_, i) => 20001 + i);
  withTransaction(db, () => {
    for (const id of ids) add(id, '旅行-trip.jpg', '', id % 13 ? 1 : 2);
    syncMediaFtsBatch(db, ids);
  });
  await backfillShortSearchIndex(db);
  const reader = openCatalogReader(file);
  t.after(async () => {
    reader.close();
    await rm(dir, { recursive: true, force: true });
  });
  const filter = { search: '旅行', allowedLibraryIds: [1] };
  const where = buildWhereClause(db, filter);
  assert.equal(buildWhereClause(db, { ...filter, matchNone: true }).match, undefined);
  assert.equal(buildWhereClause(db, { ...filter, allowedLibraryIds: [] }).match, undefined);
  for (const removed of [0, 1, 2]) {
    if (removed) {
      const id = 22500 + removed;
      db.prepare("UPDATE media SET filename='other.jpg' WHERE id=?").run(id);
      syncMediaFtsBatch(db, [id]);
    }
    reader.exec('BEGIN');
    try {
      const match = timelineMatches(reader, where);
      if (removed === 0) assert.deepEqual(match?.data, { lo: 20001, hi: 25000, count: 5000 });
      if (removed === 1) assert.deepEqual(match?.data, { lo: 20001, hi: 25000, missing: 22501, count: 4999 });
      if (removed === 2) assert.equal(match, undefined);
      assert.deepEqual(getTimelineSkeleton(reader, filter), getTimelineSkeleton(db, filter));
      assert.deepEqual(getTimelineSkeleton(reader, filter, 10), getTimelineSkeleton(db, filter, 10));
      assert.equal(timelineMatches(reader, buildWhereClause(db, { search: 'other' })), undefined);
    } finally {
      reader.exec('ROLLBACK');
    }
  }
});

test('worker reuses only equivalent paged summaries within a read-only catalog revision', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lumina-summary-'));
  const file = path.join(dir, 'catalog.db');
  const { db } = await largeSearchFixture(t, file);
  const worker = new Worker(new URL('../src/db/skeletonWorker.mjs', import.meta.url), {
    workerData: { path: file, source: true },
    env: { ...process.env, LUMINA_PERF_INTERVAL_MS: '1000' },
  });
  t.after(async () => {
    await worker.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  const check = async (filter: MediaFilterParams, hit: boolean, maxItems = 10, groupBy: 'month' | 'day' = 'month') => {
    const { minFileSizeBytes, maxFileSizeBytes, ...scope } = filter;
    const where = buildWhereClause(db, scope);
    worker.postMessage({ key: 'test', where, size: { minFileSizeBytes, maxFileSizeBytes }, maxItems, groupBy, wantMatches: true });
    const [{ bytes, timings, matches }] = await once(worker, 'message');
    assert.equal(timings.summaryHit?.count ?? 0, Number(hit));
    const expected = getTimelineSkeleton(db, filter, maxItems, groupBy);
    assert.deepEqual(decodeTimelineSkeletonBinary(bytes.buffer), expected);
    if (hit) assert.equal(matches.count, 2160);
  };
  const filter = { search: '旅行', allowedLibraryIds: [1], minFileSizeBytes: 1 };
  await check(filter, false);
  await check({ ...filter, minFileSizeBytes: 50 }, true);
  await check({ ...filter, allowedLibraryIds: [2] }, false);
  await check({ ...filter, search: 'other' }, false);
  await check(filter, true);
  await check(filter, false, 10, 'day');
  await check(filter, false, 3000);
  await check({ ...filter, minFileSizeBytes: 51 }, false);
  await check({ ...filter, maxFileSizeBytes: 49 }, false);
  db.exec('UPDATE media SET file_size = 10 WHERE id = 300001');
  await check(filter, false);
  await check({ ...filter, minFileSizeBytes: 50 }, false);
  await check(filter, true);
  db.prepare('INSERT INTO folder_privacy (library_id, folder_path, is_excluded, updated_at) VALUES (1, ?, 1, ?)')
    .run('vault', date);
  await check(filter, false);
  db.exec("UPDATE media SET filename = 'other.jpg' WHERE id = 300002");
  syncMediaFtsBatch(db, [300002]);
  await check(filter, false);
});
