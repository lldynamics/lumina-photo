import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { getAlbumTree, getLibraries, getSmartAlbumsWithCounts, getStorageBreakdown, getTagsWithCounts, getTimelineSelection, syncMediaFts } from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { findSimilarGroupsInLibraryAsync } from '../src/media/dedup.js';
import { buildPrivacySqlCondition, FolderPrivacyUnavailableError, getFolderPrivacyRule, listFolderPrivacyRules } from '../src/media/folderPrivacy.js';
import { getSmallThumbPath } from '../src/media/imagePipeline.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { createBackupArchive, extractZipEntryToFile } from '../src/routes/backup.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { recordTransfer } from '../src/transferHistory.js';

after(() => exiftool.end());

async function fixture(t: TestContext, options: { memory?: boolean } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-catalog-'));
  const library = path.join(root, 'photos');
  await fs.mkdir(library);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  const db = openDatabase(options.memory ? ':memory:' : cfg.dbPath);
  initSchema(db);
  db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(1,'test',?,'today')").run(library);
  const scanner = new ScanManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  await app.ready();
  t.after(async () => {
    await scanner.stopAll();
    await app.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const insert = db.prepare(`INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
    file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES(?,1,?,?,?,'.jpg','photo','image/jpeg',1,0,'2020-01-01',0,?,'2020-01-01','now','now')`);
  const add = (id: number, month = '2020-01', folder = '') => {
    const filename = id + '.jpg';
    insert.run(id, folder ? folder + '/' + filename : filename, folder, filename, month);
  };
  return { db, cfg, app, scanner, root, library, add };
}

test('empty and trashed-only albums, tags and libraries report zero', async t => {
  const { db, add } = await fixture(t);
  db.exec(`INSERT INTO albums(id,name,created_at,updated_at) VALUES(1,'parent','now','now');
    INSERT INTO albums(id,name,parent_id,created_at,updated_at) VALUES(2,'child',1,'now','now');
    INSERT INTO tags(id,path,created_at) VALUES(1,'旅行','now')`);
  assert.equal(getLibraries(db)[0].itemCount, 0);
  assert.equal(getStorageBreakdown(db, {}).byLibrary[0].itemCount, 0);
  assert.equal(getAlbumTree(db)[0].itemCount, 0);
  assert.equal(getTagsWithCounts(db)[0].itemCount, 0);
  add(1);
  db.exec("INSERT INTO album_media VALUES(2,1,'now'); INSERT INTO media_tags(tag_id,media_id) VALUES(1,1)");
  assert.equal(getAlbumTree(db)[0].itemCount, 1);
  assert.equal(getTagsWithCounts(db)[0].itemCount, 1);
  db.exec("UPDATE media SET deleted_at='now'");
  assert.equal(getAlbumTree(db)[0].children[0].itemCount, 0);
  assert.equal(getTagsWithCounts(db)[0].itemCount, 0);
});

test('privacy reads distinguish absence from an unavailable policy and recover without restarting', async t => {
  const { db, app } = await fixture(t);
  assert.deepEqual(listFolderPrivacyRules(db), []);
  assert.equal(getFolderPrivacyRule(db, 1, 'new'), null);
  getSmartAlbumsWithCounts(db);
  const prepare = db.prepare.bind(db);
  const fault = t.mock.method(db, 'prepare', (sql: string) => {
    if (/FROM folder_privacy/i.test(sql)) throw new Error('temporarily unavailable test store');
    return prepare(sql);
  });
  try {
    assert.throws(() => listFolderPrivacyRules(db), FolderPrivacyUnavailableError);
    assert.throws(() => getFolderPrivacyRule(db, 1, 'new'), FolderPrivacyUnavailableError);
    for (const url of ['/api/timeline/selection', '/api/timeline/buckets', '/api/smart-albums', '/api/ai/events']) {
      const response = await app.inject({ url });
      assert.equal(response.statusCode, 503, url);
      assert.match(response.json().error, /稍后重试/);
    }
  } finally {
    fault.mock.restore();
  }
  assert.equal((await app.inject({ url: '/api/timeline/buckets' })).statusCode, 200);
});

test('large folder rule sets preserve scope, nested lock order and folder covers', async t => {
  const { db, app, add } = await fixture(t);
  add(1, '2020-01', 'Vault/nested');
  add(2, '2020-01', 'Vault-open');
  add(3, '2020-01', 'Hidden');
  add(4, '2020-01', 'Vault');
  db.exec(`INSERT INTO folder_privacy VALUES
    (1,'Vault',0,'fixture-parent','now','now'), (1,'Vault/nested',0,'fixture-child','now','now'),
    (1,'Hidden',1,NULL,NULL,'now');
    INSERT INTO folder_covers VALUES (1,'Vault-open',1,'now')`);
  const unlockedKeys = new Set(['1::Vault']);
  const scopes = [
    { kind: 'global', unlockedKeys },
    { kind: 'folder', targetLibraryId: 1, targetFolderPath: 'Hidden', unlockedKeys },
    { kind: 'locked_only', unlockedKeys },
    { kind: 'all_locked' },
  ] as const;
  function visibleMedia() {
    return scopes.map(scope => {
      const condition = buildPrivacySqlCondition(db, 'm', scope);
      return db.prepare(`SELECT m.id FROM media m WHERE ${condition.clause} ORDER BY m.id`)
        .all(...condition.params).map(row => row.id);
    });
  }
  assert.deepEqual(visibleMedia(), [[2, 4], [2, 3], [2, 3, 4], [2, 3]]);

  const write = db.prepare('INSERT INTO folder_privacy VALUES (1,?,1,?,NULL,?)');
  for (let i = 0; i < 1200; i++) write.run(`Archived-${i}`, 'fixture', 'now');
  assert.deepEqual(visibleMedia(), [[2, 4], [2, 3], [2, 3, 4], [2, 3]]);
  const tree = await app.inject({ url: '/api/folder-albums/tree' });
  assert.equal(tree.statusCode, 200);
  const folders = tree.json().libraries[0].children;
  const vault = folders.find((folder: { folderPath: string }) => folder.folderPath === 'Vault');
  assert.deepEqual(vault.children, []);
  assert.equal(vault.totalCount, 0);
  assert.equal(vault.lockedByPath, 'Vault');
  const open = folders.find((folder: { folderPath: string }) => folder.folderPath === 'Vault-open');
  assert.equal(open.coverMediaId, 2);
  assert.equal((await app.inject({ url: '/api/timeline/buckets' })).json().totalCount, 1);
});

test('one selection captures visible IDs with inclusive period bounds, filters and stable ties', async t => {
  const { db, app, add } = await fixture(t);
  add(1, '2020-01'); add(2, '2020-01'); add(3, '2020-02'); add(4, '2020-03', 'private'); add(5);
  db.exec(`UPDATE media SET estimated_period='1980~1989~' WHERE id=5;
    UPDATE media SET is_favorite=1 WHERE id=2;
    INSERT INTO folder_privacy(library_id,folder_path,is_excluded,updated_at) VALUES(1,'private',1,'now')`);
  const selected = (await app.inject({ url: '/api/timeline/selection' })).json();
  assert.deepEqual(selected.buckets, [
    { bucket: '2020-02', ids: [3] }, { bucket: '2020-01', ids: [2, 1] }, { bucket: '1980~1989~', ids: [5] },
  ]);
  add(6, '2020-02');
  assert.deepEqual(selected.buckets[0].ids, [3]);
  const range = (await app.inject({ url: '/api/timeline/selection?firstBucket=2020-01&lastBucket=1980~1989~' })).json();
  assert.deepEqual(range.buckets, selected.buckets.slice(1));
  assert.deepEqual((await app.inject({ url: '/api/timeline/selection?favorite=1' })).json().buckets, [{ bucket: '2020-01', ids: [2] }]);
  assert.deepEqual(getTimelineSelection(db, { allowedLibraryIds: [] }).buckets, []);
  assert.equal((await app.inject({ url: '/api/timeline/selection?lastBucket=2020-01' })).statusCode, 400);
  // Access can change after the UI has captured its IDs.
  db.exec(`UPDATE media SET folder_path='newly-locked' WHERE id=1;
    INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'newly-locked','test','now')`);
  const edited = await app.inject({ method: 'POST', url: '/api/media/batch',
    payload: { mediaIds: selected.buckets.flatMap((bucket: { ids: number[] }) => bucket.ids), action: 'favorite' } });
  assert.equal(edited.statusCode, 200);
  assert.equal(db.prepare('SELECT is_favorite FROM media WHERE id=1').get()?.is_favorite, 0);
  assert.equal(db.prepare('SELECT is_favorite FROM media WHERE id=3').get()?.is_favorite, 1);
  assert.equal(db.prepare('SELECT is_favorite FROM media WHERE id=6').get()?.is_favorite, 0);
});

test('iOS batch scope rejects stale pages before updates and preserves dates, favorites and GPS for place names', async t => {
  const { db, app, add } = await fixture(t);
  add(1); add(2);
  db.exec("UPDATE media SET indexed_file_revision='fixture1',gps_lat=30,gps_lng=120,is_favorite=1 WHERE id=1");
  const before = db.prepare('SELECT taken_at_ts,is_favorite,gps_lat,gps_lng FROM media WHERE id=1').get();
  const query = async (payload: Record<string,unknown>, route = 'batch-date') =>
    app.inject({method:'POST', url:'/api/media/'+route, payload:{requireAll:true, mediaIds:[1,2], ...payload}});
  const location = {mode:'keep', locationName:'杭州'};
  assert.equal((await query(location)).json().affected,2);
  assert.deepEqual(db.prepare('SELECT taken_at_ts,is_favorite,gps_lat,gps_lng FROM media WHERE id=1').get(),before);
  assert.equal((await query({...location, locationName:[]})).statusCode,400);
  const current = (await app.inject('/api/timeline/items?ids=1&contentKey=1')).json().items[0];
  assert.ok(current.sourceVersion);
  const mark = (expectedSourceVersion:string) => app.inject({method:'PATCH',url:'/api/media/1',payload:{isFavorite:false,expectedSourceVersion}});
  assert.equal((await mark('outdated')).statusCode,409);
  assert.equal(db.prepare('SELECT is_favorite FROM media WHERE id=1').get()!.is_favorite,1);
  assert.equal((await mark(current.sourceVersion)).statusCode,200);
  db.exec("UPDATE media SET indexed_file_revision='fixture2' WHERE id=2");
  const other = (await app.inject('/api/timeline/items?ids=2&contentKey=1')).json().items[0];
  const expectedSourceVersions = {1:current.sourceVersion, 2:other.sourceVersion};
  const markMany = (versions: Record<string,string>, action = 'favorite') =>
    query({action,expectedSourceVersions:versions},'batch');
  assert.equal((await markMany({1:current.sourceVersion})).statusCode,400);
  for (const action of ['markOrganized','unmarkOrganized','rate']) {
    const checked = (versions:Record<string,string>) => query({ action, rating:3, expectedSourceVersions:versions },'batch');
    const beforeMarks = () => db.prepare('SELECT manual_organized,rating FROM media ORDER BY id').all();
    const prior = beforeMarks();
    assert.equal((await checked({...expectedSourceVersions,2:'replaced'})).statusCode,409);
    assert.deepEqual(beforeMarks(),prior);
    assert.equal((await checked(expectedSourceVersions)).json().affected,2);
  }
  assert.equal(db.prepare('SELECT sum(rating) n FROM media').get()?.n,6);
  assert.equal((await query({action:'rate',rating:0,expectedSourceVersions},'batch')).json().affected,2);
  assert.equal((await markMany(expectedSourceVersions,'addTag')).statusCode,400);
  assert.equal((await markMany({...expectedSourceVersions, 2:'stale'})).statusCode,409);
  assert.equal(db.prepare('SELECT is_favorite FROM media WHERE id=1').get()?.is_favorite,0);
  assert.equal((await markMany(expectedSourceVersions)).json().affected,2);
  assert.equal(db.prepare('SELECT sum(is_favorite) n FROM media').get()?.n,2);
  assert.equal((await markMany(expectedSourceVersions,'unfavorite')).json().affected,2);
  assert.equal(db.prepare('SELECT sum(is_favorite) n FROM media').get()?.n,0);
  db.exec("UPDATE media SET folder_path='locked' WHERE id=2; INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'locked','fixture','now')");
  assert.equal((await query({mode:'keep',locationName:null})).statusCode,409);
  assert.equal((await query({action:'rate',rating:5},'batch')).statusCode,409);
  assert.equal(db.prepare('SELECT location_name FROM media WHERE id=1').get()!.location_name,'杭州');
  assert.equal(db.prepare('SELECT rating FROM media WHERE id=1').get()!.rating,0);
});

test('batch offset is atomic for a stale selection and a checked request cannot shift twice', async t => {
  const { db, app, add } = await fixture(t);
  add(1); add(2);
  db.exec("UPDATE media SET indexed_file_revision='fixture'");
  const offset = (expectedEditPages?: string[]) => app.inject({
    method:'POST', url:'/api/media/batch-date',
    payload:{mediaIds:[1,2],mode:'offset',offsetMinutes:60,requireAll:true,expectedEditPages},
  });
  const times = () => db.prepare('SELECT taken_at_ts FROM media ORDER BY id').all().map(row => row.taken_at_ts);
  const preview = (mediaIds = [1,2]) => app.inject({method:'POST',url:'/api/media/batch-date/preview',payload:{mediaIds}});
  assert.equal((await preview([1,1])).statusCode,400);
  db.exec("UPDATE media SET deleted_at='now' WHERE id=2");
  assert.equal((await preview()).statusCode,409);
  assert.equal((await offset()).statusCode,409);
  assert.deepEqual(times(),[0,0]);
  db.exec("UPDATE media SET deleted_at=NULL, missing_since='now' WHERE id=2");
  assert.equal((await preview()).statusCode,409);
  assert.equal((await offset()).statusCode,409);
  assert.deepEqual(times(),[0,0]);
  db.exec('UPDATE media SET missing_since=NULL WHERE id=2');
  const check = (await app.inject('/api/timeline/items?contentKey=1&editCheck=1&ids=1,2')).json();
  assert.deepEqual((await preview()).json().expectedEditPages,[check.editVersion]);
  assert.equal((await offset([check.editVersion])).json().affected,2);
  assert.equal((await offset([check.editVersion])).statusCode,409);
  assert.deepEqual(times(),[3600000,3600000]);
});

test('edits revalidate the last selected page before touching any earlier page', async t => {
  const { db, app, add } = await fixture(t);
  for (let id = 1; id <= 257; id++) add(id);
  db.exec("UPDATE media SET indexed_file_revision='first'; INSERT INTO albums(id,name,created_at,updated_at) VALUES (1,'old','','')");
  const ids = Array.from({length:257}, (_,i) => 257-i);
  const version = async (page: number[]) => {
    const response = await app.inject('/api/timeline/items?contentKey=1&editCheck=1&ids=' + page.join(','));
    assert.equal(response.statusCode,200);
    return response.json().editVersion as string;
  };
  const pages = [await version(ids.slice(0,256)), await version([1])];
  const preview = await app.inject({method:'POST',url:'/api/media/batch-date/preview',payload:{mediaIds:ids}});
  assert.equal(preview.statusCode,200,preview.body);
  assert.deepEqual(preview.json().expectedEditPages,pages);
  assert.equal(preview.json().sampleItem.id,1);
  const edit = (body: Record<string,unknown>, route='batch') => app.inject({
    method: 'POST', url: '/api/media/'+route, payload: { requireAll:true, mediaIds:ids, expectedEditPages:pages, ...body },
  });
  const rate = { action:'rate', rating:5 };
  assert.equal((await edit({ ...rate, expectedEditPages:pages.slice(0,1) })).statusCode,400);
  db.exec("UPDATE media SET indexed_file_revision='second' WHERE id=1");
  assert.equal((await edit(rate)).statusCode,409);
  assert.equal((await edit({ action:'addToAlbum', albumId:1 })).statusCode,409);
  assert.equal((await edit({ action:'addTag', tagPath:'old' })).statusCode,409);
  assert.equal((await edit({ mode:'keep', locationName:'old' },'batch-date')).statusCode,409);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE rating<>0 OR location_name IS NOT NULL').get()!.n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM album_media').get()!.n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM media_tags').get()!.n,0);
  pages[1] = await version([1]);
  assert.equal((await edit({action:'addToAlbum', albumId:1})).json().affected,257);
  db.exec('DELETE FROM album_media WHERE media_id=1');
  assert.equal((await edit({action:'removeFromAlbum', albumId:1,expectedEditPages:undefined})).statusCode,409);
  assert.equal(db.prepare('SELECT count(*) n FROM album_media').get()!.n,256);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE deleted_at IS NULL').get()!.n,257);
});

test('map exports keep the named-only scope and a marker selects only its visible grid members', async t => {
  const { db, app, add, library } = await fixture(t);
  db.prepare('UPDATE libraries SET root_identity=? WHERE id=1').run(rootIdentity(library));
  for (let id=1; id<=4; id++) {
    add(id);
    await fs.writeFile(path.join(library,id+'.jpg'),'x');
  }
  db.exec("UPDATE media SET location_name='Hangzhou' WHERE id=1");
  const gps = db.prepare('UPDATE media SET gps_lat=?,gps_lng=120.001000123 WHERE id=?');
  gps.run(30.001000123,2);
  gps.run(30.003000123,3);
  gps.run(30.0001,4); // same cell as 2, just outside the viewport
  const prepare = async (filter:object,expectedCount:number) => {
    const res = await app.inject({method:'POST',url:'/api/export/prepare',payload:{scope:'filter',filter,expectedCount}});
    assert.equal(res.statusCode,200,res.body);
    assert.equal(res.json().count,expectedCount);
    assert.deepEqual(res.json().warnings,[]);
  };
  const select = async (query:string) => (await app.inject('/api/timeline/selection?'+query)).json().buckets
    .flatMap((b:{ids:number[]})=>b.ids).sort();
  const summary = (await app.inject('/api/timeline/locations')).json();
  assert.equal(summary.totalWithLocation,1);
  assert.deepEqual(await select('namedLocationOnly=1'),[1]);
  await prepare({namedLocationOnly:true},summary.totalWithLocation);
  assert.deepEqual(await select(new URLSearchParams(summary.points[0].bounds).toString()),[2,3,4]);
  const fine = (await app.inject('/api/timeline/locations/clusters?minLat=30.0005&maxLat=30.01&minLng=120&maxLng=120.01&zoom=15')).json();
  assert.equal(fine.points.length,2);
  for (const marker of fine.points) {
    assert.equal(marker.count,1);
    assert.deepEqual(await select(new URLSearchParams(marker.bounds).toString()),[marker.coverMediaId]);
    await prepare(marker.bounds,marker.count);
  }
});

test('timeline routes reject ambiguous scalar filters with a client error', async t => {
  const { app } = await fixture(t);
  assert.equal((await app.inject({ url: '/api/timeline/buckets?search=one&search=two' })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/timeline/buckets?search=one' })).statusCode, 200);
});

test('metadata patches write the full-text index only when searchable text changes and rebuilds preserve every field', async t => {
  const { db, app, add } = await fixture(t);
  add(1);
  db.exec(`INSERT INTO tags(id,path,created_at) VALUES(1,'京都','now');
    INSERT INTO media_tags(tag_id,media_id) VALUES(1,1);
    INSERT INTO people(id,name,created_at,updated_at) VALUES(1,'小李','now','now');
    INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(1,1,0,0,1,1,x'00','now');
    INSERT INTO media_ai_state(media_id,ocr_text,updated_at) VALUES(1,'登机牌','now')`);
  syncMediaFts(db, 1);
  const prepare = db.prepare.bind(db);
  let writes = 0;
  const observer = t.mock.method(db, 'prepare', (sql: string) => {
    if (/^\s*(INSERT INTO|DELETE FROM) media_fts/i.test(sql)) writes++;
    return prepare(sql);
  });
  const patch = async (payload: Record<string, unknown>) => {
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/media/1', payload })).statusCode, 200);
  };
  try {
    await patch({ isFavorite: true, rating: 4, takenAt: '2020-02-01' });
    assert.equal(writes, 0);
    await patch({ notes: '旅行合照' });
    assert.equal(writes, 2);
    await patch({ notes: '旅行合照' });
    assert.equal(writes, 2);
    const tag = await app.inject({ method: 'POST', url: '/api/media/batch',
      payload: { mediaIds: [1], action: 'addTag', tagPath: '京都' } });
    assert.equal(tag.statusCode, 200);
    assert.equal(writes, 2);
    for (let i = 0; i < 2; i++) {
      const located = await app.inject({ method: 'POST', url: '/api/media/batch-date',
        payload: { mode: 'keep', mediaIds: [1], locationName: '京都站' } });
      assert.equal(located.statusCode, 200);
      assert.equal(writes, 4);
    }
  } finally { observer.mock.restore(); }
  const read = () => db.prepare('SELECT * FROM media_fts WHERE rowid=1').get()!;
  const before = read();
  for (const term of ['京都','小李','登机牌']) assert.ok(String(before.tags_text).includes(term));
  assert.equal(before.notes, '旅行合照');
  db.exec("DELETE FROM app_settings WHERE key='fts_version'");
  initSchema(db);
  assert.deepEqual(read(), before);
});

test('64-bit perceptual distance respects thresholds in both halves of the hash', async t => {
  const { db, add } = await fixture(t);
  add(1); add(2);
  const update = db.prepare('UPDATE media SET phash=? WHERE id=?');
  update.run('8000000080000000', 2);
  for (const distance of [1,8,16]) {
    const low = (1n << BigInt(Math.floor(distance / 2))) - 1n;
    const high = (1n << BigInt(Math.ceil(distance / 2))) - 1n;
    update.run((0x8000000080000000n ^ (high << 32n) ^ low).toString(16).padStart(16,'0'), 1);
    assert.equal((await findSimilarGroupsInLibraryAsync(db, distance - 1)).length, 0);
    assert.equal((await findSimilarGroupsInLibraryAsync(db, distance))[0].maxDistance, distance);
  }
});

test('near-duplicate groups keep sampled-hash matches and motion pairs', async t => {
  const { db, add } = await fixture(t);
  add(1); add(2);
  db.exec(`UPDATE media SET phash='8000000080000000', quick_hash='same-edges', file_size=200000`);
  assert.equal((await findSimilarGroupsInLibraryAsync(db))[0].count, 2);
  db.exec("UPDATE media SET full_hash='matching-complete-digest'");
  assert.equal((await findSimilarGroupsInLibraryAsync(db)).length, 0);
  db.exec("UPDATE media SET live_photo_rel_path=id || '.mov'");
  assert.equal((await findSimilarGroupsInLibraryAsync(db))[0].count, 2);
  db.exec("INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms) VALUES (1,'motion-first',0), (2,'motion-second',0)");
  assert.equal((await findSimilarGroupsInLibraryAsync(db))[0].count, 2);
  db.exec("UPDATE live_fingerprints SET motion_hash='motion-first'");
  assert.equal((await findSimilarGroupsInLibraryAsync(db)).length, 0);
  // Equal bytes may belong to separate on-disk revisions after a rescan.
  db.exec("UPDATE live_fingerprints SET file_revision='scan-' || media_id");
  assert.equal((await findSimilarGroupsInLibraryAsync(db)).length, 0);
  db.exec("UPDATE live_fingerprints SET motion_hash='motion-second' WHERE media_id=2");
  assert.equal((await findSimilarGroupsInLibraryAsync(db))[0].count, 2);
});

test('cancelling and restarting a queued AI task invokes only the new job', { timeout: 5000 }, async t => {
  const { db, cfg, library, add } = await fixture(t);
  const identity = rootIdentity(library);
  assert.ok(identity);
  db.prepare('UPDATE libraries SET root_identity=?').run(identity);
  add(1);
  db.exec('UPDATE media SET is_screenshot=1');
  await fs.writeFile(path.join(library, '1.jpg'), 'fixture');
  const faceStarted = Promise.withResolvers<void>();
  const releaseFace = Promise.withResolvers<void>();
  const ocrStarted = Promise.withResolvers<void>();
  let embedCalls = 0;
  const ai = new AiManager(db, cfg, {
    faceEngine: { isLoaded: () => true, dispose: async () => {}, detectFaces: async () => {
      faceStarted.resolve();
      await releaseFace.promise;
      return [];
    } },
    clipEngine: { modelId: 'fixture', isLoaded: () => true, dispose: async () => {},
      embedText: async () => new Float32Array([1]), embedImage: async () => {
        embedCalls++;
        throw new Error('fixture analysis should stay pending');
      } },
    ocrEngine: { isLoaded: () => true, dispose: async () => {}, extractText: async () => {
      ocrStarted.resolve();
      return '';
    } },
  });
  try {
    await ai.startTask('face');
    await faceStarted.promise;
    await ai.startTask('clip');
    assert.equal((await ai.stopTask('clip')).tasks.clip.paused, true);
    await ai.startTask('clip');
    await ai.startTask('ocr');
    releaseFace.resolve();
    await ocrStarted.promise;
    assert.equal(embedCalls, 1);
  } finally {
    releaseFace.resolve();
    await ai.stopAll();
  }
});

test('AI cursor catches newer work and visual search discards results for a changed indexed revision', { timeout: 5000 }, async t => {
  const { db, cfg, library, add } = await fixture(t);
  const identity = rootIdentity(library);
  assert.ok(identity);
  db.prepare('UPDATE libraries SET root_identity=?').run(identity);
  for (let id = 1; id <= 25; id++) {
    add(id);
    await fs.writeFile(path.join(library, `${id}.jpg`), 'fixture');
  }
  const observed: number[] = [];
  let changing = false;
  const vector = new Float32Array([1, 0]);
  const ai = new AiManager(db, cfg, { clipEngine: {
    modelId: 'fixture', isLoaded: () => true, dispose: async () => {}, embedText: async () => vector,
    embedImage: async file => {
      const id = Number(path.basename(file, '.jpg'));
      observed.push(id);
      if (id === 25) {
        add(26);
        db.exec('UPDATE media SET taken_at_ts=1 WHERE id=26');
        await fs.writeFile(path.join(library, '26.jpg'), 'fixture');
      }
      if (changing) db.exec("UPDATE media SET indexed_file_revision='new-revision' WHERE id=1");
      return vector;
    },
  } });
  const finished = Promise.withResolvers<void>();
  const unsubscribe = ai.onStatusChange(status => {
    if (!status.tasks.clip.running) finished.resolve();
  });
  try {
    await ai.startTask('clip');
    await finished.promise;
    assert.deepEqual(observed, [...Array.from({ length: 25 }, (_, i) => 25 - i), 26]);
    assert.equal(ai.getStatus().tasks.clip.processed, 26);

    db.exec('DELETE FROM media_embeddings WHERE media_id=1');
    changing = true;
    assert.equal(await ai.findSimilarByMediaId(1), null);
    assert.equal(db.prepare('SELECT 1 FROM media_embeddings WHERE media_id=1').get(), undefined);
  } finally {
    unsubscribe();
    await ai.stopAll();
  }
});

test('vector loads are lazy, shared across searches, refreshed after restore and skipped for empty queries', async t => {
  const { db, cfg, add } = await fixture(t);
  const vector = new Float32Array([1,0]);
  const put = db.prepare("INSERT INTO media_embeddings VALUES(?,'fixture',2,?,'now')");
  for (let id = 1; id <= 520; id++) { add(id); put.run(id, Buffer.from(vector.buffer)); }
  const prepare = db.prepare.bind(db);
  let pageQueries = 0;
  const observer = t.mock.method(db, 'prepare', (sql: string) => {
    if (/SELECT me.media_id, me.dim, me.vector/.test(sql)) pageQueries++;
    return prepare(sql);
  });
  const ai = new AiManager(db, cfg, { clipEngine: {
    modelId: 'fixture', isLoaded: () => true, embedText: async () => vector, embedImage: async () => vector, dispose: async () => {},
  } });
  try {
    assert.equal((await ai.semanticSearch('')).indexedCount, 520);
    assert.equal(pageQueries, 0);
    const pending = Promise.all([ai.semanticSearch('sample', 2), ai.findSimilarByMediaId(1, 2)]);
    assert.notEqual(ai.getStatus().vectorLoadProgress, null);
    const [search, similar] = await pending;
    assert.equal(search.indexedCount, 520);
    assert.equal(similar?.items.length, 2);
    assert.ok(similar?.items.every(item => item.media.id !== 1));
    assert.equal(pageQueries, 1);
    ai.reloadVectorsFromDb();
    const retry = ai.semanticSearch('sample');
    db.exec('DELETE FROM media_embeddings WHERE media_id > 5');
    ai.reloadVectorsFromDb();
    assert.equal((await retry).indexedCount, 5);
    assert.equal((await ai.semanticSearch('sample')).items.length, 5);
    assert.equal(ai.getStatus().vectorLoadProgress, null);
  } finally { observer.mock.restore(); await ai.stopAll(); }
});

test('watch additions visit only matching stems and a cross-folder rename retains its ID and notes', async t => {
  const { db, scanner, library } = await fixture(t);
  const a = path.join(library, 'A'), b = path.join(library, 'B');
  await fs.mkdir(a); await fs.mkdir(b);
  const photo = async (file: string, background: string) => sharp({ create: { width: 24, height: 24, channels: 3, background } }).jpeg().toFile(file);
  const original = path.join(a, 'old.jpg');
  await photo(original, 'red');
  await photo(path.join(b, 'existing.jpg'), 'green');
  await scanner.queueLibraryScan(1);
  const id = db.prepare("SELECT id FROM media WHERE filename='old.jpg'").get()!.id;
  db.prepare("UPDATE media SET notes='saved' WHERE id=?").run(id);
  const added = path.join(b, 'new.jpg');
  await photo(added, 'blue');
  const lstat = fs.lstat.bind(fs);
  const touched = new Set<string>();
  const observer = t.mock.method(fs, 'lstat', (async (...args: Parameters<typeof fs.lstat>) => {
    touched.add(String(args[0]));
    return lstat(...args);
  }) as typeof fs.lstat);
  try {
    await scanner.queueLibraryScan(1, { changedPaths: [added, added] });
    assert.ok(touched.has(added));
    assert.ok(!touched.has(original));
    assert.ok(!touched.has(path.join(b, 'existing.jpg')));
  } finally { observer.mock.restore(); }
  const moved = path.join(b, 'renamed.jpg');
  await fs.rename(original, moved);
  await scanner.queueLibraryScan(1, { changedPaths: [moved] });
  const row = db.prepare('SELECT rel_path,notes FROM media WHERE id=?').get(id);
  assert.equal(row?.rel_path, 'B/renamed.jpg');
  assert.equal(row?.notes, 'saved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n, 3);
});

test('requests arriving during hash backfill still generate pending thumbnails', async t => {
  const { db, cfg, scanner, library, add } = await fixture(t);
  const identity = rootIdentity(library);
  assert.ok(identity);
  db.prepare('UPDATE libraries SET root_identity=?').run(identity);
  add(1);
  db.exec('UPDATE media SET thumb_ready=1 WHERE id=1');
  const pixels = { create: { width: 32, height: 32, channels: 3 as const, background: 'orange' } };
  const cached = getSmallThumbPath(cfg, 1);
  await fs.mkdir(path.dirname(cached), { recursive: true });
  await sharp(pixels).webp().toFile(cached);
  await sharp(pixels).jpeg().toFile(path.join(library, '2.jpg'));

  const initial = scanner.processPendingThumbnails();
  add(2);
  await Promise.all([initial, scanner.processPendingThumbnails()]);
  const media = db.prepare('SELECT id,thumb_ready,phash FROM media ORDER BY id').all();
  assert.deepEqual(media.map(row => row.thumb_ready), [1, 1]);
  assert.ok(media.every(row => typeof row.phash === 'string' && row.phash.length === 16));
  assert.ok((await fs.stat(getSmallThumbPath(cfg, 2))).isFile());
});

test('both backup formats keep the same snapshot when live metadata changes during backup', async t => {
  const { db, cfg, root, add } = await fixture(t, { memory: true });
  add(1);
  db.exec("UPDATE media SET notes='before'");
  db.prepare('INSERT INTO pick_drafts(account, revision, saved_ms, payload) VALUES(0,?,?,?)')
    .run('private-progress',1,JSON.stringify({fixture:'private-pick-draft'}));
  recordTransfer(db, {
    source: 'iphone', status: 'success', deviceId: 'fixture-phone', deviceName: 'Fixture phone',
    receiptId: 'fixture-receipt', importedCount: 1, duplicateCount: 0, errorCount: 0,
  });
  const saved = await createBackupArchive(cfg, db, 'fixture', { onProgress({ phase, done }) {
    if (phase === 'fingerprinting' && done === 0) db.exec("UPDATE media SET notes='after'");
  } });
  const zip = path.join(cfg.backupsDir, saved.filename);
  const copy = path.join(root, 'saved.db'), json = path.join(root, 'saved.json');
  assert.ok(await extractZipEntryToFile(zip, 'lumina-v5.db', copy));
  assert.ok(await extractZipEntryToFile(zip, 'metadata-export.json', json));
  const snapshot = new DatabaseSync(copy, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('SELECT notes FROM media').get()?.notes, 'before');
    assert.equal(snapshot.prepare('SELECT count(*) AS n FROM transfer_history').get()?.n, 0);
    assert.equal(snapshot.prepare('SELECT count(*) AS n FROM pick_drafts').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM pick_drafts').get()?.n, 1);
    assert.ok(!(await fs.readFile(copy)).includes('private-pick-draft'));
    assert.ok(!(await fs.readFile(json)).includes('private-pick-draft'));
    assert.equal(db.prepare('SELECT count(*) AS n FROM transfer_history').get()?.n, 1);
    const derived = "SELECT name FROM sqlite_schema WHERE name IN ('catalog_revisions','catalog_source_changes') OR name GLOB 'media_fts_short*'";
    assert.deepEqual(snapshot.prepare(derived).all(), []);
    assert.ok(db.prepare(derived).all().some(row => row.name === 'media_fts_short'));
    assert.ok(db.prepare(derived).all().some(row => row.name === 'catalog_source_changes'));
    assert.equal(JSON.parse(await fs.readFile(json, 'utf8')).curatedMedia[0].notes, 'before');
    assert.equal(db.prepare('SELECT notes FROM media').get()?.notes, 'after');
  } finally { snapshot.close(); }
});
