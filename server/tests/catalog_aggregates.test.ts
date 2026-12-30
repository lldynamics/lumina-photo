import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { getLibraries, getLibraryStats } from '../src/db/queries.js';
import { wallWindow } from '../src/db/wallWindow.js';
import { folderPrivacyKey } from '../src/media/folderPrivacy.js';

function fixture(t: TestContext) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  initSchema(db);
  db.exec(`INSERT INTO libraries (id,name,root_path,created_at) VALUES (1,'a','/first','2024'),(2,'b','/second','2025');
    INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    SELECT id,lib,'trip/'||id||'.jpg','trip',id||'.jpg','jpg','photo','image/jpeg',id*10,id,'2024',id,
      '2024-01','2024-01-01',CASE WHEN id=3 THEN 'now' ELSE '2024-01-01T04:05:06Z' END,''
    FROM (SELECT 1 id,1 lib UNION ALL SELECT 2,1 UNION ALL SELECT 3,2);`);
  return db;
}

test('all mobile wall orders seek by day and break ties by time and id, including after migration', t => {
  const db = fixture(t);
  initSchema(db);
  const prepare = t.mock.method(db, 'prepare');
  for (const order of ['capture', 'modified', 'added'] as const) {
    prepare.mock.resetCalls();
    const window = wallWindow(db, { allPhotosView: true }, order,
      { first: '2025-01-01', last: '1969-12-01', limit: 100, offset: 0 });
    assert.deepEqual(window.items?.map(item => item.id), order === 'added' ? [2, 1] : [3, 2, 1]);
    const sql = prepare.mock.calls.map(call => call.arguments[0]).find(s => s.includes('ORDER BY stamp DESC'));
    assert.ok(sql);
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all('1969-12-01', '2025-01-01', 100, 0).map(row => row.detail).join(' ');
    assert.match(plan, /SEARCH m USING .*idx_media_wall_/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  }
});

test('folder inventory prunes only the last reference, repairs old rows once and rolls back with the media', t => {
  const db = fixture(t);
  const paths = () => db.prepare('SELECT library_id,folder_path FROM catalog_folders ORDER BY 1,2')
    .all().map(row => row.library_id + '/' + row.folder_path);
  db.exec("UPDATE media SET folder_path='new' WHERE id=2; UPDATE media SET deleted_at='now' WHERE id=1");
  assert.deepEqual(paths(), ['1/new', '1/trip', '2/trip']);
  db.exec('BEGIN; DELETE FROM media WHERE id=1');
  assert.deepEqual(paths(), ['1/new', '2/trip']);
  db.exec('ROLLBACK');
  db.exec("UPDATE media SET library_id=2,folder_path='elsewhere' WHERE id=1");
  assert.deepEqual(paths(), ['1/new', '2/elsewhere', '2/trip']);
  db.exec(`DROP TRIGGER IF EXISTS lumina_catalog_folders_del;
    INSERT INTO catalog_folders VALUES(2,'stale');
    DELETE FROM catalog_folders WHERE folder_path='new';
    PRAGMA user_version = 0`);
  initSchema(db);
  assert.deepEqual(paths(), ['1/new', '2/elsewhere', '2/trip']);
  db.exec('DELETE FROM libraries WHERE id=2');
  assert.deepEqual(paths(), ['1/new']);
});

test('catalog summaries reuse aggregations but stay scoped and current after writes or rollback', t => {
  const db = fixture(t);
  const aggregate = () => [getLibraryStats(db, [1]), getLibraries(db)];
  const prepare = t.mock.method(db, 'prepare');
  const first = aggregate();
  prepare.mock.resetCalls();
  assert.deepEqual(aggregate(), first);
  assert.ok(prepare.mock.calls.every(call => !/ AS (total_media|item_count|trash_count)/.test(call.arguments[0])));
  assert.equal(getLibraryStats(db).totalBytes, 60);
  assert.equal(getLibraryStats(db, []).totalMedia, 0);
  db.exec("BEGIN; UPDATE media SET live_photo_size=100 WHERE id=1");
  assert.equal(getLibraryStats(db, [1]).totalBytes, 130);
  db.exec("ROLLBACK; UPDATE media SET live_photo_size=50 WHERE id=1");
  assert.equal(getLibraryStats(db, [1]).totalBytes, 80);
  db.exec("UPDATE media SET missing_since='today' WHERE id=2");
  assert.equal(getLibraries(db)[0].missingCount, 1);
  db.exec("INSERT INTO edit_originals VALUES (1,1,'backup','a','b')");
  assert.equal(getLibraries(db)[0].originalCount, 1);
  db.exec("UPDATE libraries SET name='new' WHERE id=1");
  assert.equal(getLibraries(db)[0].name, 'new');
  db.exec("INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES (1,'trip','locked','now')");
  assert.equal(getLibraries(db)[0].itemCount, 0);
  const unlocked = new Set([folderPrivacyKey(1, 'trip')]);
  assert.equal(getLibraries(db, unlocked)[0].itemCount, 2);
  db.exec("UPDATE media SET deleted_at='now' WHERE id=1");
  assert.equal(getLibraryStats(db, [1]).trashBytes, 0);
  assert.equal(getLibraryStats(db, [1], unlocked).trashBytes, 60);
});
