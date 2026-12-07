import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { openDatabase, withTransaction } from '../src/db/connection.js';
import { backfillShortSearchIndex, shortSearchReady } from '../src/db/mediaFts.js';
import { getSmartAlbumsWithCounts, getTimelineSelection, syncMediaFtsBatch } from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { folderPrivacyKey } from '../src/media/folderPrivacy.js';
import { registerTimelineRoutes } from '../src/routes/timeline.js';
import type { MediaFilterParams } from '../src/types.js';

const date = '2025-06-12T08:00:00.000Z';

function fixture(t: TestContext) {
  const db = openDatabase(':memory:');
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
  db.exec('DROP TRIGGER lumina_remove_short_search; DROP TABLE media_fts_short; DROP TABLE media_fts_short_state');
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
