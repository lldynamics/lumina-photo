import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { backfillShortSearchIndex, insertMediaFtsSql, resetShortSearchIndex } from '../src/db/mediaFts.js';
import {
  getMediaDetail, getSmartAlbumsWithCounts, getTagsWithCounts, getTimelineSelection, recomputeOrganizedFlag, syncMediaFtsBatch,
} from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { bindTagViewer } from '../src/db/queryFilters.js';
import { folderPrivacyKey, setRequestUnlockedFolders } from '../src/media/folderPrivacy.js';
import type { ScanManager } from '../src/media/scanner.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerExportRoutes } from '../src/routes/export.js';
import { registerMediaRoutes } from '../src/routes/media.js';
import { registerSmartAlbumRoutes } from '../src/routes/smartAlbums.js';
import { registerTimelineRoutes } from '../src/routes/timeline.js';
import { decodeTimelineSkeletonBinary } from '../src/timelineBinary.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'lumina-tag-read-'));
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  initSchema(db);
  db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(1,'one',?,''),(2,'two',?,'')")
    .run(root, path.join(root, 'other'));
  const add = db.prepare(`INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
    file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES(?,?,?,?,'image.jpg','jpg','photo','image/jpeg',1,1,'2025-01-10',?,'2025-01','2025-01-10','','')`);
  for (const id of [1,2,3,4,5,6,7,8,9,20000]) {
    add.run(id, id === 8 ? 2 : 1, id + '.jpg', id === 7 ? 'vault' : '', id);
    await writeFile(path.join(root, id + '.jpg'), 'x');
  }
  db.exec(`INSERT INTO tags(id,path,space,created_at) VALUES
    (1,'same','shared',''), (2,'same','protected',''), (3,'same','personal:3',''), (4,'same','personal:4',''),
    (5,'same/child','personal:3',''), (6,'same/child','shared',''), (7,'hidden','protected',''),
    (8,'restricted','protected',''), (9,'empty','protected',''), (10,'秘密词','personal:3',''),
    (11,'built-in','personal:0',''), (12,'visible','protected',''), (13,'same','protected','');
    INSERT INTO media_tags VALUES (1,1),(2,2),(3,3),(4,4),(5,5),(6,6),(7,7),(8,8),(10,3),(11,3),(12,2),(13,9);
    INSERT INTO folder_privacy VALUES(1,'vault',0,'locked',NULL,'');`);
  const unlocked = new Set<string>();
  app.addHook('onRequest', async req => {
    const user = Number(req.headers['x-fixture-user']);
    setRequestUnlockedFolders(req, unlocked);
    if (!Number.isSafeInteger(user)) return;
    setRequestAuth(req, {
      authenticated: true, authRequired: true, hasPasscode: true, isLoopback: false,
      requireOnLoopback: false, envManaged: false,
      currentUser: { role: user === 5 ? 'viewer' : user ? 'member' : 'admin', id: user || null, username: 'test',
        displayName: 'Test', allowedLibraryIds: user ? [1] : null },
    });
  });
  registerTimelineRoutes(app, db);
  registerMediaRoutes(app, cfg, db, {} as ScanManager);
  registerSmartAlbumRoutes(app, db);
  registerExportRoutes(app, cfg, db, () => true, () => true, () => unlocked);
  const get = (url: string, user = 3) => app.inject({ url, headers: { 'x-fixture-user': String(user) } });
  return { db, app, get, unlocked };
}

test('tag lists, shared media details and search tag enrichment isolate accounts and hidden assignments', async t => {
  const { db, app, get, unlocked } = await fixture(t);
  const list = (owner?: number) => getTagsWithCounts(db, [1], unlocked, owner).map(tag => tag.id).sort((a,b) => a-b);
  assert.deepEqual(list(), [1,2,6,12,13]);
  assert.deepEqual(list(3), [1,2,3,5,6,10,12,13]);
  assert.deepEqual(list(4), [1,2,4,6,12,13]);
  assert.deepEqual(list(0), [1,2,6,11,12,13]);
  assert.deepEqual(list(), [1,2,6,12,13]);
  assert.equal(getTagsWithCounts(db).some(tag => tag.id === 9), false);
  assert.equal(getTagsWithCounts(db, [1], unlocked, 3).find(tag => tag.id === 10)?.space, 'personal');
  assert.equal(getTagsWithCounts(db, [1], unlocked, 3).find(tag => tag.id === 1)?.space, 'shared');
  assert.equal(getTagsWithCounts(db).find(tag => tag.id === 2)?.space, 'protected');
  unlocked.add(folderPrivacyKey(1, 'vault'));
  assert.equal(list().includes(7), true);
  unlocked.clear();
  assert.equal(list().includes(7), false);
  assert.deepEqual(getMediaDetail(db, 3)?.tags, []);
  assert.deepEqual((await get('/api/media/3')).json().tags, []);
  assert.equal((await get('/api/media/1')).json().tags[0].space, undefined);
  assert.equal((await get('/api/media/1?spaces=1')).json().tags[0].space, 'shared');
  assert.deepEqual((await app.inject('/api/media/3?spaces=1')).json().tags, []);
  const detail = await get('/api/media/3?spaces=1');
  assert.equal(detail.headers['cache-control'], 'private, no-store');
  assert.deepEqual(detail.json().tags.map((tag: {id: number; space: string}) => [tag.id, tag.space]), [[3,'personal'],[10,'personal']]);
  assert.deepEqual((await get('/api/media/3?spaces=1', 4)).json().tags, []);
  assert.deepEqual((await get('/api/media/3?spaces=1', 0)).json().tags.map((tag: {id: number}) => tag.id), [11]);
  const edited = await app.inject({ method: 'PATCH', url: '/api/media/3?spaces=1', headers: { 'x-fixture-user': '3' },
    payload: { notes: 'changed' } });
  assert.equal(edited.statusCode, 200);
  assert.deepEqual(edited.json().tags, detail.json().tags);
  assert.equal((await get('/api/media/7?spaces=1')).statusCode, 404);
  assert.equal((await get('/api/media/8?spaces=1')).statusCode, 404);
  const enriched = (await get('/api/timeline/items?ids=1,2,3&searchTags=1')).json().items;
  assert.deepEqual(enriched.map((item: { searchTags: string[] }) => item.searchTags), [['same'],[],[]]);
  recomputeOrganizedFlag(db, [2,3]);
  assert.deepEqual(db.prepare('SELECT is_organized FROM media WHERE id IN (2,3) ORDER BY id').all().map(row => row.is_organized), [1,0]);
});

test('protected parent IDs require a visible parent while a directly accessible excluded photo retains its own labels', async t => {
  const { db, get, unlocked } = await fixture(t);
  db.exec(`INSERT INTO tags(id,path,space,created_at) VALUES(14,'hidden/child','protected','');
    INSERT INTO media_tags VALUES(14,1)`);
  const children = async () => (await get('/api/timeline/buckets?tagId=7')).json().totalCount;
  assert.equal(await children(), 0);
  unlocked.add(folderPrivacyKey(1, 'vault'));
  assert.equal(await children(), 2);
  unlocked.clear();
  assert.equal(await children(), 0);
  db.exec("UPDATE folder_privacy SET is_excluded=1,lock_passcode_hash=NULL WHERE folder_path='vault'");
  assert.equal(await children(), 0);
  const detail = await get('/api/media/7?spaces=1');
  assert.equal(detail.statusCode, 200);
  assert.deepEqual(detail.json().tags, [{ id:7, path:'hidden', color:null, space:'protected' }]);
  assert.equal(getTagsWithCounts(db, [1], unlocked, 3).some(tag => tag.id === 7), false);
});

test('direct edit preflight and requireAll honor the same exclusions, locks and library scope', async t => {
  const { db, app, get, unlocked } = await fixture(t);
  const check = (ids: string, user = 3, extra = '') =>
    get('/api/timeline/items?editCheck=1&contentKey=1&ids=' + ids + extra, user);
  const add = (version: string) => app.inject({
    method: 'POST', url: '/api/media/batch', headers: { 'x-fixture-user': '3' },
    payload: { action: 'addTag', tagPath: 'fresh', mediaIds: [7,1], requireAll: true, expectedEditPages: [version] },
  });
  assert.equal((await check('7,1')).statusCode, 409);
  unlocked.add(folderPrivacyKey(1, 'vault'));
  const unlockedVersion = (await check('7,1')).json().editVersion;
  assert.match(unlockedVersion, /^[a-f0-9]{64}$/);
  unlocked.clear();
  assert.equal((await add(unlockedVersion)).statusCode, 409);
  assert.equal(db.prepare("SELECT id FROM tags WHERE path='fresh'").get(), undefined);
  db.exec("UPDATE folder_privacy SET is_excluded=1,lock_passcode_hash=NULL WHERE folder_path='vault'");
  assert.deepEqual((await get('/api/timeline/items?ids=7&contentKey=1')).json().items, []);
  assert.deepEqual((await get('/api/timeline/items?ids=7&editCheck=1')).json().items, []);
  assert.equal((await check('7', 5)).statusCode, 409);
  assert.equal((await check('7', 3, '&tagPath=hidden')).statusCode, 409);
  assert.equal((await check('7', 3, '&matchNone=1')).statusCode, 409);
  assert.equal((await check('7,8')).statusCode, 409);
  const checked = await check('7,1');
  assert.equal(checked.statusCode, 200);
  assert.equal(checked.headers['cache-control'], 'private, no-store');
  assert.deepEqual(checked.json().items.map((row: {id: number}) => row.id), [7,1]);
  const edited = await add(checked.json().editVersion);
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal(edited.json().affected, 2);
  assert.deepEqual(db.prepare(`SELECT mt.media_id,t.space FROM media_tags mt JOIN tags t ON t.id=mt.tag_id
    WHERE t.path='fresh' ORDER BY mt.media_id`).all().map(row => [row.media_id, row.space]), [[1,'shared'],[7,'protected']]);
  assert.deepEqual((await get('/api/timeline/items?ids=7')).json().items, []);
  db.exec("UPDATE media SET deleted_at='now' WHERE id=7");
  assert.equal((await check('7,1')).statusCode, 409);
  db.exec("UPDATE media SET deleted_at=NULL,missing_since='now' WHERE id=7");
  assert.equal((await check('7,1')).statusCode, 409);
});

test('legacy paths never match personal assignments; live tag IDs scope exact, subtree and concurrent worker reads', async t => {
  const { db, get } = await fixture(t);
  db.exec(`INSERT INTO tags(id,path,space,created_at) VALUES(15,'same!','shared',''),(16,'same0','shared','');
    INSERT INTO media_tags VALUES(15,4),(16,4)`);
  const select = async (query: string, user = 3) =>
    (await get('/api/timeline/selection?' + query, user)).json().buckets.flatMap((b: { ids: number[] }) => b.ids);
  assert.deepEqual(await select('tagPath=same'), [9,6,2,1]);
  assert.deepEqual(await select('tagId=3'), [5,3]);
  assert.deepEqual(await select('tagId=3&tagPath=same'), [5,3]);
  assert.deepEqual(await select('tagId=1&tagPath=same'), [6,1]);
  assert.deepEqual(await select('tagId=2&tagPath=same'), [2]);
  db.exec(`INSERT INTO tags(id,path,space,created_at) VALUES(14,'same/leaf','protected','');
    INSERT INTO media_tags VALUES(14,20000)`);
  assert.deepEqual(await select('tagId=2'), [2], 'two visible roots do not claim the same child');
  assert.deepEqual(await select('tagId=13'), [9]);
  assert.deepEqual(await select('tagId=14'), [20000]);
  db.exec("UPDATE media SET folder_path='vault' WHERE id=9");
  assert.deepEqual(await select('tagId=2'), [20000,2], 'a hidden duplicate cannot change the visible hierarchy');
  assert.deepEqual(await select('tagId=3&tagPath=other'), []);
  assert.deepEqual(await select('tagId=3&tagPath=same&personalOwner=3', 4), []);
  assert.deepEqual(await select('tagId=3', 0), []);
  assert.deepEqual(await select('tagId=7'), []);
  assert.deepEqual(await select('tagId=8'), []);
  assert.deepEqual(getTimelineSelection(db, { tagId: 3 }).buckets, []);
  const authorized = { tagId: 3 };
  bindTagViewer(authorized, 3);
  assert.deepEqual(getTimelineSelection(db, { ...authorized }).buckets[0].ids, [5,3]);
  assert.deepEqual(getTimelineSelection(db, JSON.parse(JSON.stringify(authorized))).buckets, []);
  assert.equal((await get('/api/timeline/selection?tagId=0')).statusCode, 400);
  assert.equal((await get('/api/timeline/selection?tagId=3.5')).statusCode, 400);
  const skeleton = async (user: number) => {
    const response = await get('/api/timeline/skeleton?tagId=3&minFileSizeBytes=1', user);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.equal(response.headers.etag, undefined);
    return [...decodeTimelineSkeletonBinary(Uint8Array.from(response.rawPayload).buffer).ids];
  };
  assert.deepEqual(await Promise.all([skeleton(3), skeleton(4), skeleton(3)]), [[5,3],[],[5,3]]);
  const wall = (await get('/api/timeline/wall?tagId=3')).json();
  assert.equal(wall.days[0].count, 2);
  assert.equal((await get('/api/timeline/wall?tagId=3&revision=' + wall.revision, 4)).statusCode, 409);
  assert.equal((await get('/api/timeline/buckets?tagId=3')).json().totalCount, 2);
  assert.equal((await get('/api/timeline/buckets?tagId=3', 4)).json().totalCount, 0);
  assert.deepEqual((await get('/api/timeline/bucket/2025-01?tagId=3&idsOnly=1', 4)).json().ids, []);
  db.exec('DELETE FROM tags WHERE id=3');
  assert.deepEqual(await skeleton(3), []);
});

test('shared FTS rebuild, incremental and short indexes exclude personal names, as do saved smart rules', async t => {
  const { db, app } = await fixture(t);
  const search = (text: string) => getTimelineSelection(db, { search: text }).buckets.flatMap(b => b.ids);
  syncMediaFtsBatch(db, [1,2,3,4]);
  assert.deepEqual(search('秘密词'), []);
  assert.deepEqual(search('秘密'), []);
  assert.deepEqual(search('visible'), []);
  db.exec('DELETE FROM media_fts');
  db.exec(insertMediaFtsSql);
  resetShortSearchIndex(db);
  await backfillShortSearchIndex(db);
  assert.deepEqual(search('秘密词'), []);
  assert.deepEqual(search('秘'), []);
  assert.deepEqual(search('same'), [6,1]);
  db.exec(`DELETE FROM folder_privacy;
    INSERT INTO smart_albums(name,filter_json,created_at,updated_at) VALUES
      ('private','{"tagPath":"秘密词"}','',''), ('personal-id','{"tagId":3}','',''),
      ('mixed','{"tagPath":"same"}','',''), ('unlinked','{"tagPath":"empty"}','','')`);
  const albums = getSmartAlbumsWithCounts(db);
  assert.equal(albums.some(album => ['private','personal-id','unlinked'].includes(album.name)), false);
  assert.equal(albums.find(album => album.name === 'mixed')?.itemCount, 4);
  const denied = await app.inject({ method: 'POST', url: '/api/smart-albums', headers: { 'x-fixture-user': '3' },
    payload: { name: 'should not persist', filter: { tagId: 3 } } });
  assert.equal(denied.statusCode, 400);
});

test('smart album names follow their protected links through unlock, relock, library scope and trash', async t => {
  const { db, unlocked } = await fixture(t);
  db.exec(`INSERT INTO smart_albums(name,filter_json,created_at,updated_at) VALUES
    ('vault name','{"libraryId":1,"tagPath":"hidden"}','',''),
    ('other library','{"libraryId":2,"tagPath":"restricted"}','','')`);
  const names = (allowed: number[]) => getSmartAlbumsWithCounts(db, allowed, unlocked)
    .map(item => item.name).filter(name => ['vault name', 'other library'].includes(name));
  assert.deepEqual(names([1]), []);
  assert.deepEqual(names([2]), ['other library']);
  unlocked.add(folderPrivacyKey(1, 'vault'));
  assert.deepEqual(names([1]), ['vault name']);
  unlocked.clear();
  assert.deepEqual(names([1]), []);
  db.exec("UPDATE media SET deleted_at='gone' WHERE id=8");
  assert.deepEqual(names([2]), []);
});

test('export preparation and download rebind tag filters to the requesting account', async t => {
  const { db, app, get } = await fixture(t);
  const prepare = (user: number) => app.inject({ method: 'POST', url: '/api/export/prepare',
    headers: { 'x-fixture-user': String(user) },
    payload: { scope: 'filter', filter: { tagId: 3, tagPath: 'same', personalOwner: 3 } } });
  assert.equal((await prepare(4)).statusCode, 400);
  const mine = await prepare(3);
  assert.equal(mine.statusCode, 200, mine.body);
  assert.equal(mine.json().count, 2);
  assert.equal((await get(mine.json().downloadUrl, 4)).statusCode, 404);
  db.exec('DELETE FROM media_tags WHERE tag_id=5');
  assert.equal((await get(mine.json().downloadUrl, 3)).statusCode, 409);
});

test('downgrade guards only lift matchNone for a complete live tag request and never broaden another account', async t => {
  const { app, get } = await fixture(t);
  const scoped = 'matchNone=1&requireTagId=1&tagId=3';
  const select = async (query: string, user = 3) =>
    (await get('/api/timeline/selection?' + query, user)).json().buckets.flatMap((b: { ids: number[] }) => b.ids);
  assert.deepEqual(await select(scoped), [5,3]);
  assert.deepEqual(await select(scoped, 4), []);
  assert.deepEqual(await select('matchNone=1'), []);
  assert.deepEqual(await select('matchNone=1&tagId=3'), []);
  assert.deepEqual((await get('/api/timeline/items?ids=2,3,4&' + scoped)).json().items.map((row: {id: number}) => row.id), [3]);
  for (const query of ['matchNone=1&requireTagId=1', 'requireTagId=1&tagId=3', 'matchNone=1&requireTagId=1&tagId=0']) {
    assert.equal((await get('/api/timeline/selection?' + query)).statusCode, 400);
  }
  const prepare = (filter: object) => app.inject({ method: 'POST', url: '/api/export/prepare',
    headers: { 'x-fixture-user': '3' }, payload: { scope: 'filter', filter } });
  assert.equal((await prepare({ matchNone: true, requireTagId: true, tagId: 3 })).json().count, 2);
  for (const filter of [{ matchNone: true }, { matchNone: true, tagId: 3 }, { requireTagId: true },
    { requireTagId: true, tagId: 3 }, { matchNone: true, requireTagId: true, tagId: '3' },
    { matchNone: true, requireTagId: true, tagId: 3, folderPath: '..' }]) {
    assert.equal((await prepare(filter)).statusCode, 400);
  }
});
