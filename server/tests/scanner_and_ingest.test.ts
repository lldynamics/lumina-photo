import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext, after } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { findDuplicateInLibrary, verifyDuplicateGroupsInLibrary, verifyMediaIdentity } from '../src/media/dedup.js';
import { isCaseInsensitiveDirectory } from '../src/media/folderPrivacy.js';
import { computeQuickHash, fileIdentity, fileMtimeMs, fileRevision } from '../src/media/hash.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import type { LivePhotoPairing } from '../src/media/scan/livePhotos.js';
import { AutoIngestManager } from '../src/media/autoIngest.js';
import { ImportSource } from '../src/media/importSource.js';
import { discoverUnitsInDirectory } from '../src/media/importer.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';

after(() => exiftool.end());

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-scan-v8-'));
  const lib = path.join(root, 'library');
  await mkdir(lib);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const manager = new ScanManager(db,cfg);
  t.mock.method(manager,'processPendingThumbnails',async () => {});
  t.after(async () => { await manager.stopAll(); db.close(); await rm(root, {recursive:true,force:true}); });
  const identity = rootIdentity(lib)!;
  db.prepare("INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (1,'Photos',?,?,'now')").run(lib,identity);
  const photo = (name:string, background:string) =>
    sharp({create:{width:17,height:12,channels:3,background}}).jpeg().toFile(path.join(lib,name));
  const record = async (id:number, name:string, rel = name) => {
    const file = path.join(lib,name);
    const {stat: current, hash} = await fileIdentity(file);
    const quick = await computeQuickHash(file, Number(current.size));
    db.prepare(`INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at,full_hash,quick_hash,indexed_file_revision,indexed_file_key)
      VALUES (?,1,?,?,'jpg','photo','image/jpeg',?,?,'2026-01-01',1,'2026-01','2026-01-01','now','now',?,?,?,?)`)
      .run(id,rel,name,Number(current.size),Math.round(fileMtimeMs(current)),hash,quick,fileRevision(current),current.dev+':'+current.ino);
  };
  const afterWalk = (callback: () => void) => {
    const walker = manager as unknown as {walkLibrary(root: string): Promise<unknown>};
    const original = walker.walkLibrary.bind(manager);
    t.mock.method(walker,'walkLibrary',async (rootPath:string) => {
      const result = await original(rootPath);
      callback();
      return result;
    }, {times:1});
  };
  return {db,cfg,manager,lib,identity,photo,record,afterWalk};
}

test('startup, nested watch pauses and cooldown catch up without a subsequent filesystem event', async t => {
  const {db,manager,photo,cfg} = await fixture(t);
  cfg.scanIntervalMin = 0;
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const files = () => db.prepare('SELECT rel_path FROM media ORDER BY rel_path').all().map(r => r.rel_path);
  const waitFor = async (expected:string[]) => {
    const deadline = Date.now() + 12000;
    while (files().length < expected.length && Date.now() < deadline) await delay(50);
    assert.deepEqual(files(), expected);
  };
  await photo('offline.jpg','navy');
  manager.startWatchers();
  await waitFor(['offline.jpg']);
  assert.deepEqual(manager.getState().watchWarnings,[]);
  await manager.withWatchSuppressed([1], async () => {
    await manager.withWatchSuppressed([1], async () => {
      await photo('during.jpg','red');
    }, 0);
    await delay(3200);
    assert.deepEqual(files(),['offline.jpg']);
  }, 2200);
  await photo('cooldown.jpg','green');
  await waitFor(['cooldown.jpg','during.jpg','offline.jpg']);
  await manager.withWatchSuppressed([1], async () => {
    await photo('detached.jpg','blue');
    await manager.unwatchLibrary(1);
  }, 0);
  await delay(100);
  assert.deepEqual(files(),['cooldown.jpg','during.jpg','offline.jpg']);
});

test('overlapping writers request one complete catch-up even if the watcher delivers no paths', async t => {
  const { manager, lib } = await fixture(t);
  manager.watchLibrary(1, lib);
  const queued = t.mock.method(manager, 'queueLibraryScan', async () => {});
  await manager.withWatchSuppressed([1], async () => {
    await manager.withWatchSuppressed([1], async () => {}, 0);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(queued.mock.callCount(), 0);
  }, 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(queued.mock.callCount(), 1);
  const [libraryId, options] = queued.mock.calls[0].arguments;
  assert.equal(libraryId, 1);
  assert.equal(options?.changedPaths, undefined);
  assert.equal(await options?.beforeScan?.(), true);
  await manager.unwatchLibrary(1);
  assert.equal(await options?.beforeScan?.(), false);
});

test('case-only ghost is marked, then pruned only after a second confirmed scan', async t => {
  const {db,manager,lib,photo,record} = await fixture(t);
  await photo('a.jpg','blue');
  if (!isCaseInsensitiveDirectory(lib)) return t.skip('case-sensitive volume');
  await record(1,'A.JPG');
  await record(2,'a.jpg');
  const expected = await readFile(path.join(lib,'a.jpg'));
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.ok(db.prepare('SELECT missing_since FROM media WHERE id=1').get()?.missing_since);
  assert.equal(db.prepare('SELECT missing_since FROM media WHERE id=2').get()?.missing_since,null);
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.equal(db.prepare('SELECT 1 FROM media WHERE id=1').get(),undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n,1);
  assert.deepEqual(await readFile(path.join(lib,'a.jpg')),expected);
});

for (const inactive of [false,true]) test('reconnect uses live samples and tolerates an external edit with a strong majority '+inactive, async t => {
  const {db,manager,lib,identity,photo,record} = await fixture(t);
  for (const [i,color] of ['blue','red','green','teal'].entries()) {
    await photo(i+'.jpg',color);
    await record(40+i,i+'.jpg');
  }
  if (inactive) {
    for (let i=1; i<=32; i++) {
      await record(i,'0.jpg','old-' + i + '.jpg');
      db.prepare("UPDATE media SET rel_path=?, deleted_at=?, missing_since=? WHERE id=?")
        .run('stale-'+i+'.jpg',i%2?'old':null,i%2?null:'old',i);
    }
  }
  await photo('0.jpg','gold');
  db.prepare("UPDATE libraries SET root_identity=?").run('mount-old:'+identity.split(':')[1]);
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.equal(db.prepare('SELECT root_identity FROM libraries').get()?.root_identity,identity);
  assert.equal(db.prepare("SELECT indexed_file_revision FROM media WHERE id=40").get()?.indexed_file_revision,
    fileRevision(await stat(path.join(lib,'0.jpg'),{bigint:true})));
  if (inactive) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media WHERE id<=32').get()?.n,32);
});

test('a concurrent import owns its path and the rest of the scan is committed', async t => {
  const {db,manager,photo,afterWalk} = await fixture(t);
  await photo('imported.jpg','blue');
  await photo('sibling.jpg','red');
  afterWalk(() => db.exec(`INSERT INTO media (id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
    taken_at,taken_at_ts,day_bucket,month_bucket,created_at,updated_at,notes)
    VALUES (71,1,'imported.jpg','imported.jpg','jpg','photo','image/jpeg',1,1,'2026',1,'2026-01-01','2026-01','now','now','import')`));
  await manager.queueLibraryScan(1);
  assert.equal(db.prepare('SELECT notes FROM media WHERE id=71').get()?.notes,'import');
  assert.ok(db.prepare("SELECT id FROM media WHERE rel_path='sibling.jpg'").get());
});

for (const trash of [true,false]) test('stale extraction preserves later changes including OCR, trashed '+trash, async t => {
  const {db,manager,photo,record,afterWalk} = await fixture(t);
  await photo('changed.jpg','blue');
  await record(1,'changed.jpg');
  const revision = db.prepare('SELECT indexed_file_revision FROM media WHERE id=1').get()?.indexed_file_revision;
  await photo('changed.jpg','yellow');
  afterWalk(() => {
    db.prepare("UPDATE media SET deleted_at=?, updated_at='new' WHERE id=1").run(trash?'new':null);
    db.exec("INSERT INTO media_ai_state(media_id,ocr_done,ocr_text,updated_at) VALUES (1,1,'saved','new')");
  });
  await manager.queueLibraryScan(1);
  const row = db.prepare('SELECT indexed_file_revision, updated_at FROM media WHERE id=1').get()!;
  assert.equal(row.updated_at,'new');
  assert.equal(row.indexed_file_revision,revision);
  assert.equal(db.prepare('SELECT ocr_text FROM media_ai_state WHERE media_id=1').get()?.ocr_text,'saved');
});

test('an external rename preserves concurrent notes, favorites and the original id across later pruning', async t => {
  const {db,manager,lib,photo,record,afterWalk} = await fixture(t);
  await photo('old.jpg','green');
  await record(17,'old.jpg');
  await rename(path.join(lib,'old.jpg'),path.join(lib,'new.jpg'));
  afterWalk(() => db.exec("UPDATE media SET notes='edited',rating=5,is_favorite=1,updated_at='new' WHERE id=17"));
  for (let i=0;i<3;i++) {
    await manager.queueLibraryScan(1,{forcePrune:true});
    assert.deepEqual(db.prepare('SELECT id,rel_path,notes,rating,is_favorite,missing_since FROM media').all().map(row=>({...row})),
      [{id:17,rel_path:'new.jpg',notes:'edited',rating:5,is_favorite:1,missing_since:null}]);
  }
});

test('a rename into a missing path preserves both identities and updates the extension', async t => {
  const { db, manager, lib, photo, record } = await fixture(t);
  await photo('first.jpg','red');
  await record(1,'first.jpg');
  await photo('lost.jpeg','blue');
  await record(2,'lost.jpeg');
  db.exec("UPDATE media SET notes='first',rating=5,is_favorite=1 WHERE id=1; UPDATE media SET notes='lost',rating=1 WHERE id=2");
  const parked = path.join(path.dirname(lib),'offline.jpg');
  await rename(path.join(lib,'lost.jpeg'), parked);
  await manager.queueLibraryScan(1);
  const missing = () => db.prepare('SELECT missing_since FROM media WHERE id=2').get()?.missing_since;
  assert.ok(missing());
  await rename(path.join(lib,'first.jpg'),path.join(lib,'lost.jpeg'));
  await manager.queueLibraryScan(1,{forcePrune:true});
  const check = () => assert.deepEqual({...db.prepare("SELECT id,ext,notes,rating,is_favorite,missing_since FROM media WHERE rel_path='lost.jpeg'").get()},
    {id:1,ext:'jpeg',notes:'first',rating:5,is_favorite:1,missing_since:null});
  check();
  assert.ok(missing());
  await rename(parked,path.join(lib,'returned.jpg'));
  await manager.queueLibraryScan(1,{forcePrune:true});
  check();
  assert.deepEqual({...db.prepare('SELECT rel_path,notes,rating,missing_since FROM media WHERE id=2').get()},
    {rel_path:'returned.jpg',notes:'lost',rating:1,missing_since:null});
});

test('a concurrent identity change defers a rename without inserting a second identity', async t => {
  const {db,manager,lib,photo,record,afterWalk} = await fixture(t);
  await photo('old.jpg','blue');
  await record(7,'old.jpg');
  await rename(path.join(lib,'old.jpg'),path.join(lib,'new.jpg'));
  afterWalk(() => db.exec("UPDATE media SET indexed_file_revision='changed',updated_at='other' WHERE id=7"));
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.deepEqual(db.prepare('SELECT id,rel_path,missing_since FROM media').all().map(row=>({...row})),
    [{id:7,rel_path:'old.jpg',missing_since:null}]);
});

test('legacy application storage protection can retry after a transient failure', async t => {
  const {db,manager,cfg} = await fixture(t);
  db.prepare('UPDATE libraries SET root_path=?').run(path.dirname(cfg.dataDir));
  const target = manager as unknown as {protectLegacyStorage(): Promise<void>};
  let attempts = 0;
  t.mock.method(target,'protectLegacyStorage',async () => { if (++attempts===1) throw new Error('retry'); });
  await assert.rejects(manager.initializeStoragePolicy(),/retry/);
  await manager.initializeStoragePolicy();
  assert.equal(attempts,2);
});

test('matching mtime and size are insufficient to reuse an old Live Photo fingerprint', async t => {
  const {db,lib,photo,record} = await fixture(t);
  await photo('one.jpg','teal');
  await copyFile(path.join(lib,'one.jpg'),path.join(lib,'two.jpg'));
  let saved = '';
  for (const [i,name] of ['one','two'].entries()) {
    await record(i+1,name+'.jpg');
    const motion = path.join(lib,name+'.mov');
    await writeFile(motion,i===0?'abcd':'1234');
    await utimes(motion,123456.001234,123456.001234);
    const identity = await fileIdentity(motion);
    saved ||= identity.hash;
    db.prepare('UPDATE media SET live_photo_rel_path=?, live_photo_size=4 WHERE id=?').run(name+'.mov',i+1);
    db.prepare('INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms) VALUES(?,?,?)').run(i+1,saved,fileMtimeMs(identity.stat));
  }
  assert.deepEqual(await verifyDuplicateGroupsInLibrary(db),[]);
  await copyFile(path.join(lib,'one.mov'),path.join(lib,'two.mov'));
  assert.equal((await verifyDuplicateGroupsInLibrary(db)).length,1);
});

async function inboxFixture(t: TestContext, watch = false) {
  const base = await fixture(t);
  const inbox = path.join(path.dirname(base.lib),'inbox');
  await mkdir(inbox);
  const ingest = new AutoIngestManager(base.db,base.cfg,base.manager,{minFileAgeMs:0,settleDelayMs:60000});
  const {id} = ingest.createWatcher({targetLibraryId:1,sourcePath:inbox,structureMode:'flat',enabled:watch});
  t.after(() => ingest.stopAll());
  return {...base,inbox,ingest,id};
}

test('a duplicate Live Photo fills missing scan hashes only on the indexed revision', async t => {
  const {db,lib,photo,record} = await fixture(t);
  const still = path.join(lib,'pair.jpg');
  const movie = path.join(lib,'pair.mov');
  await photo('pair.jpg','orange');
  await record(1,'pair.jpg');
  await writeFile(movie,'test');
  const {stat: current,hash} = await fileIdentity(still);
  const motion = await fileIdentity(movie);
  db.exec("UPDATE media SET full_hash=NULL, live_photo_rel_path='pair.mov',live_photo_size=4");
  assert.equal(await verifyMediaIdentity(db,1,undefined,undefined,hash+':'+hash),null);
  assert.equal(db.prepare('SELECT full_hash FROM media').get()?.full_hash,null);
  assert.equal(db.prepare('SELECT * FROM live_fingerprints').get(),undefined);
  const match = await findDuplicateInLibrary(db,still,Number(current.size),undefined,movie);
  assert.equal(match.match?.id,1);
  assert.equal(db.prepare('SELECT full_hash FROM media').get()?.full_hash,hash);
  const fp = db.prepare('SELECT * FROM live_fingerprints').get();
  assert.equal(fp?.motion_hash,motion.hash);
  assert.equal(fp?.file_revision,fileRevision(motion.stat));
  db.exec("UPDATE media SET full_hash=NULL,indexed_file_revision='stale'");
  assert.equal(await verifyMediaIdentity(db,1),null);
  assert.equal((await findDuplicateInLibrary(db,still,Number(current.size),undefined,movie)).match,null);
  assert.equal(db.prepare('SELECT full_hash FROM media').get()?.full_hash,null);
});

test('concurrent duplicate checks accept the same Live Photo backfill but reject conflicting digests and revisions', async t => {
  const {db,lib,photo,record} = await fixture(t);
  const still = path.join(lib,'pair.jpg');
  const movie = path.join(lib,'pair.mov');
  await photo('pair.jpg','orange');
  await record(1,'pair.jpg');
  await writeFile(movie,'test');
  const {stat: current,hash} = await fileIdentity(still);
  const motion = await fileIdentity(movie);
  const quick = await computeQuickHash(still,Number(current.size));
  db.exec("UPDATE media SET live_photo_rel_path='pair.mov',live_photo_size=4");
  for (const change of ['same','digest','motion','revision','motion revision']) {
    db.exec('DELETE FROM live_fingerprints');
    db.prepare('UPDATE media SET full_hash=NULL,indexed_file_revision=?').run(fileRevision(current));
    // Both readers have selected the unhashed row before the first file read finishes.
    const duplicate = findDuplicateInLibrary(db,still,Number(current.size),quick,movie);
    const verified = verifyMediaIdentity(db,1);
    db.prepare('UPDATE media SET full_hash=?,indexed_file_revision=?')
      .run(change === 'digest' ? motion.hash : hash,change === 'revision' ? 'changed' : fileRevision(current));
    db.prepare('INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(1,?,?,?)')
      .run(change === 'motion' ? hash : motion.hash,fileMtimeMs(motion.stat),change === 'motion revision' ? 'changed' : fileRevision(motion.stat));
    const [result,key] = await Promise.all([duplicate,verified]);
    assert.equal(result.match?.id,change === 'same' ? 1 : undefined,change);
    assert.equal(key,change === 'same' ? hash+':'+motion.hash : null,change);
  }
});

test('a failed Live Photo pin never falls back to two independent copy imports', async t => {
  const {inbox} = await inboxFixture(t);
  await writeFile(path.join(inbox,'pair.jpg'),'still');
  await writeFile(path.join(inbox,'pair.mov'),'motion');
  await using source = new ImportSource(inbox);
  const pin = source.pin.bind(source);
  t.mock.method(source,'pin',async (...args: Parameters<typeof pin>) => {
    if (args[0].endsWith('pair.mov')) throw new Error('motion unavailable');
    return pin(...args);
  });
  const discovered = await discoverUnitsInDirectory(inbox,source);
  assert.match(discovered.errors.join(' '),/motion unavailable/);
  assert.deepEqual(discovered.units,[]);
});

test('explicit MP4 motion stays paired after rescan without swallowing ordinary MP4 clips', async t => {
  const {lib,manager,db,photo,record} = await fixture(t);
  await photo('pair.jpg','blue');
  const file = path.join(lib,'pair.mp4');
  execFileSync(FFMPEG_BIN,['-loglevel','error','-f','lavfi','-i','color=teal:s=60x40:d=1','-c:v','libx264',file]);
  await using source = new ImportSource(lib);
  assert.equal((await discoverUnitsInDirectory(lib,source)).units.length,2);
  const declared = await discoverUnitsInDirectory(lib,source,undefined,() => 'explicit');
  assert.equal(declared.units.length,1);
  assert.equal(declared.units[0].liveRelPath,'pair.mp4');
  await record(1,'pair.jpg');
  db.prepare("UPDATE media SET live_photo_rel_path='pair.mp4',live_photo_size=?").run((await stat(file)).size);
  await manager.queueLibraryScan(1);
  assert.deepEqual(db.prepare('SELECT live_photo_rel_path FROM media').all().map(r => r.live_photo_rel_path),['pair.mp4']);
});

test('an ingest cannot switch targets mid-run or restart while any library watcher drains', async t => {
  const {ingest,id,lib} = await inboxFixture(t);
  const folder = path.join(lib,'other');
  await mkdir(folder);
  const run = ingest.runWatcherNow(id);
  try {
    assert.throws(() => ingest.updateWatcher(id,{targetFolderPath:'other'}),{statusCode:409});
  } finally { await run; }
  const second = path.join(path.dirname(lib),'second');
  await mkdir(second);
  const later = ingest.createWatcher({sourcePath:second,targetLibraryId:1,enabled:false});
  const gate = Promise.withResolvers<void>();
  const internal = ingest as unknown as { watchers: Map<number,{close():Promise<void>}> };
  internal.watchers.set(later.id,{close:() => gate.promise});
  const shutdown = ingest.stopWatchersForLibrary(1);
  try {
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(ingest.runWatcherNow(id),{statusCode:409});
    assert.throws(() => ingest.updateWatcher(id,{enabled:true}),{statusCode:409});
  } finally { gate.resolve(); (await shutdown)(); }
  assert.equal((await ingest.runWatcherNow(id)).errorCount,0);
});

test('a long pause and a restart cannot consume an incomplete JPEG, even with automatic duplicate trash', async t => {
  const {lib,inbox,ingest,db,cfg,manager,id} = await inboxFixture(t);
  db.prepare("UPDATE ingest_watchers SET duplicate_action='trash' WHERE id=?").run(id);
  const bytes = await sharp({create:{width:160,height:100,channels:3,background:'teal'}}).jpeg().toBuffer();
  const file = path.join(inbox,'paused.jpg');
  const handle = await open(file,'wx');
  const half = bytes.length >> 1;
  const next = new AutoIngestManager(db,cfg,manager,{minFileAgeMs:0});
  t.after(() => next.stopAll());
  try {
    await handle.write(bytes.subarray(0,half));
    await handle.sync();
    await handle.utimes(1000000,1000000);
    for (const runner of [ingest,next]) {
      const result = await runner.runWatcherNow(id,{isAutoTrigger:true});
      assert.equal(result.importedCount,0);
      assert.equal(result.deferred,true);
      assert.equal((await handle.stat()).nlink,1);
      assert.equal(db.prepare('SELECT count(*) n FROM media').get()?.n,0);
      if (runner === ingest) await runner.stopAll();
    }
    await handle.write(bytes.subarray(half));
    await handle.sync();
  } finally { await handle.close(); }
  assert.equal((await next.runWatcherNow(id,{isAutoTrigger:true})).importedCount,1);
  assert.equal((await next.runWatcherNow(id,{isAutoTrigger:true})).trashedDuplicateCount,0);
  assert.equal(db.prepare('SELECT count(*) n FROM media').get()?.n,1);
  assert.deepEqual(await readFile(file),bytes);
  assert.deepEqual(await readFile(path.join(lib,'paused.jpg')),bytes);
  await sharp(path.join(lib,'paused.jpg')).raw().toBuffer();
});

test('watch-only inbox resumes a deferred write completed offline without another change event', async t => {
  const {lib,inbox,ingest,db,cfg,manager,id} = await inboxFixture(t,true);
  const bytes = await sharp({create:{width:80,height:50,channels:3,background:'orange'}}).jpeg().toBuffer();
  const name = 'disconnected.jpg';
  await writeFile(path.join(inbox,name),bytes.subarray(0,bytes.length >> 1));
  assert.equal((await ingest.runWatcherNow(id,{isAutoTrigger:true})).deferred,true);
  await ingest.stopAll();

  const detached = inbox + '-offline';
  await rename(inbox,detached);
  const next = new AutoIngestManager(db,cfg,manager,{minFileAgeMs:0,settleDelayMs:40,awaitWriteStabilityMs:50});
  try {
    await next.syncWatchers();
    await writeFile(path.join(detached,name),bytes);
    await rename(detached,inbox);
    await next.syncWatchers();
    // A network share may send no event for work completed before attachment.
    // Ignore any delayed local FSEvents, but keep the real watcher ready event.
    const {watchers} = next as unknown as {watchers: Map<number,import('node:events').EventEmitter>};
    const watcher = watchers.get(id)!;
    watcher.removeAllListeners('add');
    watcher.removeAllListeners('change');
    const deadline = Date.now() + 5000;
    while (!next.getWatcher(id)?.totalImported && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve,25));
    }
  } finally { await next.stopAll(); }
  assert.equal(next.getWatcher(id)?.totalImported,1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM media').get()?.n,1);
  assert.deepEqual(await readFile(path.join(inbox,name)),bytes);
  assert.deepEqual(await readFile(path.join(lib,name)),bytes);
  assert.equal(db.prepare('SELECT retry_pending FROM ingest_watchers WHERE id=?').get(id)?.retry_pending,0);
});

test('automatic mixed ordinary drops copy settled files once and wait for young files', async t => {
  const {lib,inbox,ingest,db,cfg,manager,id} = await inboxFixture(t);
  await ingest.stopAll();
  const runner = new AutoIngestManager(db,cfg,manager,{minFileAgeMs:10000});
  t.after(() => runner.stopAll());
  const old = path.join(inbox,'old.jpg'), young = path.join(inbox,'young.jpg');
  const image = (background: string) => sharp({create:{width:50,height:40,channels:3,background}}).jpeg().toBuffer();
  const red = await image('red'), blue = await image('blue');
  await writeFile(old,red);
  await utimes(old,1000000,1000000);
  await writeFile(young,blue);
  const run = () => runner.runWatcherNow(id,{isAutoTrigger:true});
  assert.equal((await run()).importedCount,1);
  assert.deepEqual(await readFile(old),red);
  assert.deepEqual(await readFile(path.join(lib,'old.jpg')),red);
  assert.deepEqual(await readFile(young),blue);
  assert.equal((await run()).deferred,true);
  await utimes(young,1000000,1000000);
  assert.equal((await run()).importedCount,1);
  assert.equal((await run()).duplicateCount,0);
  assert.deepEqual(await readFile(path.join(lib,'young.jpg')),blue);
  assert.equal(db.prepare('SELECT count(*) n FROM ingest_copied_sources').get()?.n,2);
  await rm(old);
  await run();
  assert.equal(db.prepare('SELECT count(*) n FROM ingest_copied_sources').get()?.n,1);
});

async function livePhotoBytes(lib: string) {
  const photo = await sharp({create:{width:80,height:60,channels:3,background:'teal'}}).jpeg().toBuffer();
  const file = path.join(path.dirname(lib),'sample.mov');
  execFileSync(FFMPEG_BIN,['-loglevel','error','-f','lavfi','-i','color=teal:s=80x60:d=1','-c:v','libx264',file]);
  return {photo,movie:await readFile(file)};
}

async function indexedLivePhoto(t: TestContext, recordedMovie?: Buffer) {
  const base = await fixture(t);
  const {lib,db,record} = base;
  const {photo,movie:sample} = await livePhotoBytes(lib);
  const movie = recordedMovie ?? sample;
  const still = path.join(lib,'pair.jpg'), motion = path.join(lib,'pair.mov');
  await writeFile(still,photo);
  await writeFile(motion,movie);
  await record(1,'pair.jpg');
  const original = await fileIdentity(motion);
  db.prepare("UPDATE media SET live_photo_rel_path='pair.mov',live_photo_size=? WHERE id=1").run(movie.length);
  db.prepare('INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(1,?,?,?)')
    .run(original.hash,fileMtimeMs(original.stat),fileRevision(original.stat));
  const rows = () => db.prepare(`SELECT id,rel_path,live_photo_rel_path,live_photo_size,full_hash,indexed_file_revision,
    missing_since,motion_hash,file_revision FROM media LEFT JOIN live_fingerprints ON media.id=media_id
    ORDER BY media.id`).all().map(row=>({...row}));
  return {...base,still,motion,rows};
}

test('stopping during Live Photo pairing leaves the verified still and motion intact', async t => {
  const {db,manager,cfg,still,motion,rows} = await indexedLivePhoto(t);
  const before = rows();
  // A restore may change both filesystem revisions without changing either file.
  for (const file of [still,motion]) await utimes(file,123456,123456);
  const pairing = (manager as unknown as {livePhotos:LivePhotoPairing}).livePhotos;
  const pair = pairing.pairLivePhotos.bind(pairing);
  let stopping: Promise<void> | undefined;
  t.mock.method(pairing,'pairLivePhotos',async (...args: Parameters<typeof pair>) => {
    stopping = manager.stopAll();
    return pair(...args);
  },{times:1});
  await manager.queueLibraryScan(1);
  assert.ok(stopping);
  await stopping;
  assert.deepEqual(rows(),before);

  const next = new ScanManager(db,cfg);
  t.mock.method(next,'processPendingThumbnails',async () => {});
  try { await next.queueLibraryScan(1); } finally { await next.stopAll(); }
  assert.deepEqual(rows(),[{...before[0],
    indexed_file_revision:fileRevision(await stat(still,{bigint:true})),
    file_revision:fileRevision(await stat(motion,{bigint:true})),
  }]);
});

for (const failure of ['unreadable','changed']) test('Live Photo scan defers an unstable motion track: ' + failure, async t => {
  const {db,manager,photo,motion,rows,afterWalk} = await indexedLivePhoto(t);
  if (failure === 'unreadable') db.exec("UPDATE media SET missing_since='2025-12-01' WHERE id=1");
  const before = rows();
  const pair = () => rows().filter(row => row.rel_path !== 'sibling.jpg');
  await utimes(motion,123456,123456);
  await photo('sibling.jpg','navy');
  let interrupted = false;
  afterWalk(() => {
    if (failure === 'changed') {
      fs.utimesSync(motion,123457,123457);
      interrupted = true;
      return;
    }
    const original = fs.promises.open;
    t.mock.method(fs.promises,'open',async (...args: Parameters<typeof original>) => {
      if (args[0] === motion && !interrupted) {
        interrupted = true;
        throw new Error('temporary motion read failure');
      }
      return original(...args);
    });
  });
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.ok(interrupted);
  assert.deepEqual(pair(),before);
  assert.ok(db.prepare("SELECT id FROM media WHERE rel_path='sibling.jpg'").get());
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.deepEqual(pair(),[{...before[0],missing_since:null,file_revision:fileRevision(await stat(motion,{bigint:true}))}]);
});

test('an inconclusive Live Photo probe cannot replace the last verified motion fingerprint', async t => {
  const {manager,motion,rows} = await indexedLivePhoto(t);
  const before = rows();
  const original = await readFile(motion);
  for (const broken of [Buffer.from('not a complete video'),Buffer.alloc(original.length)]) {
    await writeFile(motion,broken);
    await manager.queueLibraryScan(1,{forcePrune:true});
    assert.deepEqual(rows(),before);
  }
  await writeFile(motion,original);
  await utimes(motion,123456,123456);
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.deepEqual(rows(),[{...before[0],file_revision:fileRevision(await stat(motion,{bigint:true}))}]);
});

test('an inconclusive Live Photo probe accepts a byte-identical restored track', async t => {
  // Simulate an established format the current metadata reader cannot recognize.
  const {db,manager,motion,rows} = await indexedLivePhoto(t,Buffer.from('opaque legacy motion'));
  db.exec("UPDATE media SET missing_since='2025-12-01' WHERE id=1");
  const before = rows();
  await utimes(motion,123456,123456);
  await manager.queueLibraryScan(1,{forcePrune:true});
  assert.deepEqual(rows(),[{...before[0],missing_since:null,file_revision:fileRevision(await stat(motion,{bigint:true}))}]);
});

test('an unrelated replacement movie only splits a Live Photo after a stable probe', async t => {
  const {manager,motion,rows,afterWalk} = await indexedLivePhoto(t);
  const before = rows();
  execFileSync(FFMPEG_BIN,['-loglevel','error','-y','-f','lavfi','-i','color=red:s=80x60:r=2:d=8','-c:v','libx264',motion]);
  afterWalk(() => fs.utimesSync(motion,123456,123456));
  await manager.queueLibraryScan(1);
  assert.deepEqual(rows(),before);
  await manager.queueLibraryScan(1);
  const separate = rows();
  assert.deepEqual(separate.map(row => row.rel_path),['pair.jpg','pair.mov']);
  assert.equal(separate[0].live_photo_rel_path,null);
  assert.equal(separate[0].motion_hash,null);
});

test('a manual Live Photo split stays separate on the next scan', async t => {
  const {db,manager,rows} = await indexedLivePhoto(t);
  db.exec(`UPDATE media SET live_split=1,live_photo_rel_path=NULL,live_photo_size=NULL WHERE id=1;
    DELETE FROM live_fingerprints WHERE media_id=1`);
  await manager.queueLibraryScan(1);
  const separate = rows();
  assert.deepEqual(separate.map(row => row.rel_path),['pair.jpg','pair.mov']);
  assert.equal(separate[0].live_photo_rel_path,null);
  assert.equal(separate[0].motion_hash,null);
});

for (const curated of [false,true]) test('returning Live Photo reconciles an independently scanned movie, curated=' + curated, async t => {
  const {lib,db,manager} = await fixture(t);
  const {photo,movie} = await livePhotoBytes(lib);
  const still = path.join(lib,'pair.jpg'), parked = path.join(path.dirname(lib),'parked.jpg');
  await writeFile(still,photo);
  await writeFile(path.join(lib,'pair.mov'),movie);
  await manager.queueLibraryScan(1);
  const primary = db.prepare("SELECT id FROM media WHERE live_photo_rel_path='pair.mov'").get();
  assert.ok(primary);
  await rename(still,parked);
  await manager.queueLibraryScan(1);
  const track = db.prepare("SELECT id FROM media WHERE rel_path='pair.mov'").get();
  assert.ok(track);
  if (curated) db.prepare("UPDATE media SET notes='keep' WHERE id=?").run(track.id);
  await rename(parked,still);
  await manager.queueLibraryScan(1);
  const owners = db.prepare("SELECT id,notes FROM media WHERE live_photo_rel_path='pair.mov' OR rel_path='pair.mov'").all();
  assert.equal(owners.length,1);
  assert.equal(owners[0].id,curated ? track.id : primary.id);
  if (curated) assert.equal(owners[0].notes,'keep');
  assert.ok(db.prepare("SELECT id FROM media WHERE id=? AND missing_since IS NULL").get(primary.id));
  assert.deepEqual(await readFile(path.join(lib,'pair.mov')),movie);
});

test('ordinary Live Photo with a partially written motion track waits for a complete pair', async t => {
  const {lib,inbox,ingest,db,id} = await inboxFixture(t);
  const {photo,movie} = await livePhotoBytes(lib);
  const run = () => ingest.runWatcherNow(id,{isAutoTrigger:true});
  await writeFile(path.join(inbox,'live.jpg'),photo);
  await writeFile(path.join(inbox,'live.mov'),movie.subarray(0,movie.length >> 1));
  const pending = await run();
  assert.equal(pending.importedCount,0);
  assert.equal(pending.deferred,true);
  await writeFile(path.join(inbox,'live.mov'),movie);
  assert.equal((await run()).importedCount,1);
  assert.equal((await run()).importedCount,0);
  assert.equal(db.prepare('SELECT count(*) n FROM media').get()?.n,1);
  assert.equal(db.prepare('SELECT live_photo_rel_path FROM media').get()?.live_photo_rel_path,'live.mov');
  for (const dir of [lib,inbox]) {
    assert.deepEqual(await readFile(path.join(dir,'live.jpg')),photo);
    assert.deepEqual(await readFile(path.join(dir,'live.mov')),movie);
  }
});

for (const first of ['jpg','mov'] as const) test('a late Live Photo companion completes one prior automatic copy, first=' + first, async t => {
  const {lib,inbox,ingest,db,cfg,manager,id} = await inboxFixture(t);
  const {photo,movie} = await livePhotoBytes(lib);
  const parts = {jpg:photo,mov:movie};
  const second = first === 'jpg' ? 'mov' : 'jpg';
  await writeFile(path.join(inbox,'late.' + first),parts[first]);
  const opts = {isAutoTrigger:true};
  assert.equal((await ingest.runWatcherNow(id,opts)).importedCount,1);
  const previous = db.prepare('SELECT id FROM media').get()!.id;
  if (first === 'jpg') db.exec("UPDATE media SET notes='keep me',is_favorite=1");
  await ingest.stopAll();
  await writeFile(path.join(inbox,'late.' + second),parts[second]);
  const next = new AutoIngestManager(db,cfg,manager,{minFileAgeMs:0});
  t.after(() => next.stopAll());
  const result = await next.runWatcherNow(id,opts);
  assert.deepEqual(result.errors,[]);
  assert.match(result.watcher.lastStatus ?? '', /补齐实况照片 1 组/);
  assert.equal(db.prepare('SELECT count(*) n FROM media').get()?.n,1);
  const pair = db.prepare('SELECT id,rel_path,live_photo_rel_path,notes,is_favorite FROM media').get()!;
  assert.equal(pair.rel_path,'late.jpg');
  assert.equal(pair.live_photo_rel_path,'late.mov');
  if (first === 'jpg') {
    assert.equal(pair.id,previous);
    assert.equal(pair.notes,'keep me');
    assert.equal(pair.is_favorite,1);
  }
  assert.equal((await next.runWatcherNow(id,opts)).importedCount,0);
  assert.equal(next.getWatcher(id)?.totalImported,1);
  assert.equal(db.prepare('SELECT sum(imported) n FROM transfer_history').get()?.n,1);
  for (const dir of [lib,inbox]) {
    assert.deepEqual(await readFile(path.join(dir,'late.jpg')),photo);
    assert.deepEqual(await readFile(path.join(dir,'late.mov')),movie);
  }
});

test('an interrupted late-pair scan resumes without recopying either part', async t => {
  const {lib,inbox,ingest,db,manager,id} = await inboxFixture(t);
  const {photo,movie} = await livePhotoBytes(lib);
  const run = () => ingest.runWatcherNow(id,{isAutoTrigger:true});
  await writeFile(path.join(inbox,'late.jpg'),photo);
  await run();
  await writeFile(path.join(inbox,'late.mov'),movie);
  t.mock.method(manager,'queueLibraryScan',async () => { throw new Error('scan interrupted'); }, {times:1});
  await assert.rejects(run(),/scan interrupted/);
  const before = await stat(path.join(lib,'late.mov'));
  const retried = await run();
  assert.deepEqual(retried.errors,[]);
  assert.equal(retried.watcher.totalImported,1);
  assert.equal(db.prepare('SELECT count(*) n FROM media').get()?.n,1);
  assert.equal(db.prepare('SELECT live_photo_rel_path FROM media').get()?.live_photo_rel_path,'late.mov');
  assert.equal((await stat(path.join(lib,'late.mov'))).ino,before.ino);
  assert.deepEqual(await readFile(path.join(lib,'late.mov')),movie);
});

test('late pairing never absorbs a movie with independent user curation', async t => {
  const {lib,inbox,ingest,db,manager,id} = await inboxFixture(t);
  const {photo,movie} = await livePhotoBytes(lib);
  const run = () => ingest.runWatcherNow(id,{isAutoTrigger:true});
  await writeFile(path.join(inbox,'personal.mov'),movie);
  assert.equal((await run()).importedCount,1);
  db.exec("UPDATE media SET notes='independent', is_favorite=1");
  await writeFile(path.join(inbox,'personal.jpg'),photo);
  assert.equal((await run()).importedCount,1);
  await manager.queueLibraryScan(1);
  const preserved = db.prepare("SELECT * FROM media WHERE rel_path='personal.mov'").get()!;
  assert.equal(preserved.notes,'independent');
  assert.equal(preserved.is_favorite,1);
  assert.equal(db.prepare("SELECT count(*) n FROM media WHERE live_photo_rel_path IS NOT NULL").get()?.n,1);
  assert.deepEqual(await readFile(path.join(lib,'personal.mov')),movie);
});

test('polling an unchanged kept duplicate does not grow statistics, even after restart', async t => {
  const {lib,photo,record,inbox,ingest,db,cfg,manager,id} = await inboxFixture(t);
  await photo('a.jpg','red');
  await record(1,'a.jpg');
  const copy = path.join(inbox,'copy.jpg');
  await copyFile(path.join(lib,'a.jpg'),copy);
  const opts = {isAutoTrigger:true,ignoreMinAge:true};
  await ingest.runWatcherNow(id,opts);
  await ingest.stopAll();
  const next = new AutoIngestManager(db,cfg,manager);
  t.after(() => next.stopAll());
  const repeated = await next.runWatcherNow(id,opts);
  assert.equal(repeated.watcher.totalDuplicates,1);
  assert.equal(repeated.watcher.recentRuns?.length,1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM transfer_history WHERE source='inbox'").get()?.n,1);
  await rm(copy);
  await next.runWatcherNow(id,opts);
  await copyFile(path.join(lib,'a.jpg'),copy);
  assert.equal((await next.runWatcherNow(id,opts)).watcher.totalDuplicates,2);
});

test('post-import cleanup errors retain the import receipt and an actionable warning', async t => {
  const {inbox,ingest,db,id} = await inboxFixture(t);
  await sharp({create:{width:9,height:10,channels:3,background:'green'}}).jpeg().toFile(path.join(inbox,'incoming.jpg'));
  const run = ImportSource.prototype.withDirectory;
  t.mock.method(ImportSource.prototype,'withDirectory',function(this:ImportSource,rel:string,callback:(root:string)=>Promise<unknown>){
    if (rel.startsWith('.lumina-retained-original-')) throw new Error('cleanup unavailable');
    return run.call(this,rel,callback);
  });
  const result = await ingest.runWatcherNow(id,{ignoreMinAge:true});
  assert.equal(result.importedCount,1);
  assert.equal(result.watcher.totalImported,1);
  assert.equal(result.errorCount,1);
  assert.match(result.errors.join(' '),/清理/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM media').get()?.n,1);
});

test('failed listeners are replaced and stale events cannot remove the new listener', async t => {
  const {ingest,id} = await inboxFixture(t,true);
  const internal = ingest as unknown as {
    watchers: Map<number,import('node:events').EventEmitter>;
    recoverMountedWatchers(): void;
  };
  const first = internal.watchers.get(id)!;
  first.emit('error',new Error('simulated device change'));
  internal.recoverMountedWatchers();
  const second = internal.watchers.get(id);
  assert.ok(second && first !== second);
  first.emit('error',new Error('retired'));
  assert.equal(internal.watchers.get(id),second);
});

test('concurrent stops wait for the same drain and later manual runs are denied', async t => {
  const {ingest,id} = await inboxFixture(t);
  const pending = Promise.withResolvers<void>();
  const internal = ingest as unknown as { watchers: Map<number,{close():Promise<void>}> };
  internal.watchers.set(id,{close:()=>pending.promise});
  let finished = false;
  const first = ingest.stopAll();
  const second = ingest.stopAll().then(()=>{finished=true;});
  await new Promise(resolve=>setImmediate(resolve));
  const early = finished;
  pending.resolve();
  await Promise.all([first,second]);
  assert.equal(early,false);
  await assert.rejects(ingest.runWatcherNow(id),/停止/);
});

test('late folder suppression protects a previously missing row during absence confirmation', async t => {
  const {db,manager,lib,photo,record,afterWalk} = await fixture(t);
  await photo('gone.jpg','red');
  await record(1,'gone.jpg');
  await rm(path.join(lib,'gone.jpg'));
  db.exec("UPDATE media SET missing_since='earlier' WHERE id=1");
  const fs = (await import('node:fs/promises')).default;
  let suppressed = false;
  const lstat = fs.lstat;
  afterWalk(() => {
    t.mock.method(fs,'lstat',async (file: string, ...args: []) => {
      if (file === path.join(lib,'gone.jpg') && !suppressed) {
        manager.beginWatchSuppression(1);
        suppressed = true;
      }
      return lstat(file,...args);
    });
  });
  try {
    await manager.queueLibraryScan(1,{forcePrune:true});
    assert.ok(suppressed);
    assert.equal(db.prepare('SELECT missing_since FROM media WHERE id=1').get()?.missing_since,'earlier');
  } finally { if (suppressed) manager.endWatchSuppression(1); }
});

test('folder trash rechecks the confirmed scope after asynchronous original verification', async t => {
  const {deleteFolderAlbum, previewFolderDeletion} = await import('../src/media/folderAlbums.js');
  const {db,manager,lib,photo,record} = await fixture(t);
  await mkdir(path.join(lib,'trip'));
  await photo('trip/one.jpg','blue');
  await record(1,'trip/one.jpg');
  db.exec("UPDATE media SET folder_path='trip', filename='one.jpg', full_hash=NULL WHERE id=1");
  const { planId, count } = await previewFolderDeletion(db, manager, 1, 'trip', 'local', () => {}, new AbortController().signal);
  assert.equal(count, 1);
  assert.ok(db.prepare('SELECT full_hash FROM media WHERE id=1').get()?.full_hash);
  const pending = deleteFolderAlbum(db, manager, 1, 'trip', 'trash_contents', {confirmation: {planId, subject:'local'}});
  // The first await in trashMedia reads the original, after consuming the plan.
  db.exec("UPDATE media SET source_epoch='changed-during-read' WHERE id=1");
  await assert.rejects(pending, {statusCode: 409});
  assert.equal(db.prepare('SELECT deleted_at FROM media WHERE id=1').get()?.deleted_at,null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM deleted_folders').get()?.n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM trash_fingerprints').get()?.n,0);
});

test('folder trash rolls back with its marker and preserves exclusion while originals remain', async t => {
  const {deleteFolderAlbum, previewFolderDeletion} = await import('../src/media/folderAlbums.js');
  const {db,manager,lib,photo,record} = await fixture(t);
  await mkdir(path.join(lib,'private'));
  await photo('private/one.jpg','blue');
  await record(1,'private/one.jpg');
  db.exec("UPDATE media SET folder_path='private', filename='one.jpg' WHERE id=1");
  db.exec("INSERT INTO folder_privacy(library_id,folder_path,is_excluded,updated_at) VALUES(1,'private',1,'now')");
  db.exec("CREATE TRIGGER fail_marker BEFORE INSERT ON deleted_folders BEGIN SELECT RAISE(ABORT,'marker failed'); END");
  const trash = async () => {
    const { planId } = await previewFolderDeletion(db, manager, 1, 'private', 'local', () => {}, new AbortController().signal);
    return deleteFolderAlbum(db,manager,1,'private','trash_contents', { confirmation: {planId, subject:'local'} });
  };
  await assert.rejects(trash(),/marker failed/);
  assert.equal(db.prepare('SELECT deleted_at FROM media WHERE id=1').get()?.deleted_at,null);
  db.exec('DROP TRIGGER fail_marker');
  assert.deepEqual(await trash(),{trashedMediaCount:1,removedDir:false});
  assert.equal(db.prepare('SELECT folder_path FROM deleted_folders').get()?.folder_path,'private');
  assert.equal(db.prepare('SELECT is_excluded FROM folder_privacy').get()?.is_excluded,1);
});

test('case-only folder rename recovery follows the database commit across both rename steps', async t => {
  const {db,lib} = await fixture(t);
  const {folderMoveJournal,recoverFolderMoves} = await import('../src/media/folderMoveRecovery.js');
  const src = path.join(lib, 'Album');
  const dest = path.join(lib, 'album');
  const hop = path.join(lib, '.lumina-case-rename-test');
  await mkdir(src);
  await writeFile(path.join(src, '原件.jpg'), 'original');
  for (const stage of ['hidden', 'renamed', 'committed']) {
    const journal = folderMoveJournal(db, src, dest, 1, 1);
    journal.startCaseRename(hop);
    await rename(src, hop);
    if (stage !== 'hidden') await rename(hop, dest);
    if (stage === 'committed') journal.commit();
    journal.finish(false);
    assert.deepEqual(await recoverFolderMoves(db, 1), [1]);
    const expected = stage === 'committed' ? 'album' : 'Album';
    assert.deepEqual(await fs.promises.readdir(lib), [expected]);
    assert.equal(await readFile(path.join(lib, expected, '原件.jpg'), 'utf8'), 'original');
    assert.deepEqual(await recoverFolderMoves(db, 1), []);
  }
});

test('transient thumbnail I/O failure stays pending for the next pass without spinning', async t => {
  const {db,manager,lib,photo,record} = await fixture(t);
  await photo('retry.jpg','navy');
  await record(1,'retry.jpg');
  const original = fs.lstatSync;
  let attempts = 0;
  const mock = t.mock.method(fs,'lstatSync', (...args: Parameters<typeof original>) => {
    if (args[0] === path.join(lib,'retry.jpg')) {
      attempts++;
      throw Object.assign(new Error('temporary disk error'), {code:'EIO'});
    }
    return original(...args);
  });
  const ready = () => Number(db.prepare('SELECT thumb_ready FROM media WHERE id=1').get()?.thumb_ready);
  await ScanManager.prototype.processPendingThumbnails.call(manager);
  assert.equal(attempts,1);
  assert.equal(ready(),0);
  mock.mock.restore();
  await ScanManager.prototype.processPendingThumbnails.call(manager);
  assert.equal(ready(),1);
});
