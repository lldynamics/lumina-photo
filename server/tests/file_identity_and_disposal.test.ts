import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, realpath, rename, lstat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import sharp from 'sharp';
import type { AiManager } from '../src/ai/aiManager.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { syncMediaFts } from '../src/db/queries.js';
import { registerLibraryRoutes } from '../src/routes/libraries.js';
import { cleanIngestDirectories, type AutoIngestManager } from '../src/media/autoIngest.js';
import { computeQuickHash, fileIdentity, fileRevision } from '../src/media/hash.js';
import { atomicFileOps } from '../src/media/atomicFile.js';
import { deleteFolderAlbum, renameFolderAlbum, moveFolderAlbum } from '../src/media/folderAlbums.js';
import { moveDirectoryAndRecord } from '../src/media/fileTransfer.js';
import { retainedFileLookup, rootIdentity } from '../src/media/libraryRoots.js';
import { assertRealPathInsideRoot, moveFilesToOsTrash } from '../src/media/osTrash.js';
import { isCaseInsensitiveDirectory } from '../src/media/folderPrivacy.js';
import { ImportSource } from '../src/media/importSource.js';
import { executeLocalImport, previewLocalImport } from '../src/media/importer.js';
import type { ScanManager } from '../src/media/scanner.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-v8-integrity-'));
  const lib = path.join(root, 'library'), inbox = path.join(root, 'inbox'), trash = path.join(root, 'trash');
  await Promise.all([lib, inbox, trash].map(dir => mkdir(dir)));
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  initSchema(db);
  db.prepare("INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (1,'Lib',?,?,'now')").run(lib,rootIdentity(lib));
  const photo = path.join(lib,'a.jpg');
  const data = await sharp({create:{width:15,height:12,channels:3,background:'teal'}}).jpeg().toBuffer();
  await writeFile(photo, data);
  const { stat, hash } = await fileIdentity(photo);
  const quick = await computeQuickHash(photo, data.length);
  const add = (id: number, rel: string) => {
    db.prepare(`INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
      file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at,full_hash,quick_hash,indexed_file_revision)
      VALUES (?,1,?,'',?,'jpg','photo','image/jpeg',?,1,'2025-12-31',1,'2025-12','2025-12-31','now','now',?,?,?)`)
      .run(id,rel,rel,data.length,hash,quick,fileRevision(stat));
    syncMediaFts(db,id);
  };
  add(1,'a.jpg');
  const scanner = {
    assertFolderOutsideAppStorage: () => {},
    withWatchSuppressed: (_: number[], work: () => Promise<void>) => work(),
    processPendingThumbnails: async () => {},
  } as unknown as ScanManager;
  return { root, lib, cfg, db, photo, data, inbox, trash, scanner, add };
}

test('a catalog hash alone cannot authorize removing retained inbox originals', async t => {
  const { db, inbox, data, photo } = await fixture(t);
  const retained = path.join(inbox, '.lumina-retained-original-example');
  const original = path.join(retained, 'inbox.jpg');
  await mkdir(retained);
  await writeFile(original, data);
  await using source = new ImportSource(inbox);
  db.exec("UPDATE media SET missing_since='yesterday'");
  await cleanIngestDirectories(db,source,false);
  assert.deepEqual(await readFile(original),data);
  db.exec('UPDATE media SET missing_since=NULL');
  await writeFile(photo,'changed');
  await cleanIngestDirectories(db,source,false);
  assert.deepEqual(await readFile(original),data);
  await writeFile(photo,data);
  await cleanIngestDirectories(db,source,false);
  assert.deepEqual(await readdir(inbox),[]);
});

test('duplicate disposal rechecks the indexed copy after the import callback', async t => {
  const { db, inbox, data, photo, cfg, trash, scanner } = await fixture(t);
  const file = path.join(inbox,'inbox.jpg');
  await writeFile(file,data);
  const prior = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = trash;
  t.after(() => { if (prior === undefined) delete process.env.LUMINA_TRASH_DIR; else process.env.LUMINA_TRASH_DIR = prior; });
  const result = await executeLocalImport(db,cfg,scanner,{
    sourcePath: inbox, targetLibraryId: 1, targetFolderPath: '', structureMode: 'flat',
    transferMode: 'move', skipDuplicates: true, duplicateAction: 'trash',
    onUnitImported: (_rel, _id, duplicate) => { if (duplicate) writeFileSync(photo,'changed'); },
  });
  assert.equal(result.duplicateCount,1);
  assert.equal(result.trashedDuplicateCount,0);
  assert.deepEqual(await readFile(file),data);
  assert.deepEqual(await readdir(trash),[]);
});

test('previews recalculate counts for duplicates that are no longer visible', async t => {
  const { db, inbox, data, cfg } = await fixture(t);
  await writeFile(path.join(inbox,'inbox.jpg'),data);
  const visible = await previewLocalImport(db,inbox,cfg.allowedRoots);
  assert.equal(visible.duplicateCount,1);
  const hidden = await previewLocalImport(db,inbox,cfg.allowedRoots,undefined,() => false);
  assert.equal(hidden.duplicateCount,0);
  assert.equal(hidden.duplicateBytes,0);
  assert.equal(hidden.newFilesCount,1);
});

test('quick fingerprint refuses inconsistent file sizes, including partial tail reads', async t => {
  const { photo, data } = await fixture(t);
  await assert.rejects(computeQuickHash(photo,data.length+1));
  await assert.rejects(computeQuickHash(photo,data.length-1));
  await assert.rejects(computeQuickHash(photo,180_000));
  await writeFile(photo, Buffer.alloc(180_000, 3));
  assert.match(await computeQuickHash(photo,180_000), /^180000:[0-9a-f]{32}$/);
});

for (const current of [false, true]) test('library deletion checks session and late imports after watcher drain ' + current, async t => {
  const { db, cfg, add, scanner } = await fixture(t);
  const app = Fastify();
  t.after(async () => { await app.close(); });
  let resumed = false, synced = false;
  scanner.watchLibrary = () => { resumed = true; };
  scanner.unwatchLibrary = async () => {};
  const ingest = {
    stopWatchersForLibrary: async () => { add(2,'late.jpg'); },
    syncWatchers: async () => { synced = true; },
  } as unknown as AutoIngestManager;
  let removed: number[] = [];
  const ai = { removeMediaVectors: (ids: number[]) => { removed = ids; } } as unknown as AiManager;
  registerLibraryRoutes(app,cfg,db,scanner,ai,()=>current,ingest);
  const response = await app.inject({method:'DELETE',url:'/api/libraries/1'});
  assert.equal(response.statusCode,current ? 200 : 403,response.body);
  assert.equal(synced,true);
  assert.equal(resumed,!current);
  assert.deepEqual(removed.sort(),current ? [1,2] : []);
  for (const table of ['media','media_fts']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).get()?.n,current ? 0 : 2);
  }
});

test('folder rename rewrites path segments even when the catalog uses a different Unicode form', {skip: process.platform !== 'darwin'}, async t => {
  const { db,lib,scanner,photo } = await fixture(t);
  const folder = path.join(lib,'Café');
  await mkdir(folder);
  const canonical = path.basename(await realpath(folder));
  const saved = canonical === canonical.normalize('NFD') ? canonical.normalize('NFC') : canonical.normalize('NFD');
  assert.notEqual(saved, canonical);
  await rename(photo,path.join(folder,'a.jpg'));
  db.prepare("UPDATE media SET rel_path=?,folder_path=?,live_photo_rel_path=?").run(saved+'/a.jpg',saved,saved+'/a.mov');
  db.prepare("INSERT INTO edit_originals VALUES(1,1,?,'aa','bb')").run(saved+'/.lumina-originals/a.jpg');
  db.prepare("INSERT INTO superseded_edits VALUES(1,?,'old')").run(saved+'/.lumina-retained-original-old');
  db.prepare("INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,?,'hash','now')").run(saved+'/nested');
  db.prepare("INSERT INTO folder_covers VALUES(1,?,1,'now')").run(saved);
  db.prepare("INSERT INTO shares(token,title,share_type,library_id,folder_path,created_at) VALUES('x','x','folder',1,?,'now')").run(saved+'/nested');
  db.prepare("INSERT INTO ingest_watchers(name,source_path,target_library_id,target_folder_path,created_at,updated_at) VALUES('x','x',1,?,'now','now')").run(saved+'/nested');
  await renameFolderAlbum(db,scanner,1,canonical,'Renamed');
  const row = db.prepare('SELECT * FROM media').get()!;
  assert.equal(row.rel_path,'Renamed/a.jpg');
  assert.equal(row.live_photo_rel_path,'Renamed/a.mov');
  assert.equal(row.folder_path,'Renamed');
  assert.equal(db.prepare('SELECT backup_rel_path FROM edit_originals').get()?.backup_rel_path,'Renamed/.lumina-originals/a.jpg');
  assert.equal(db.prepare('SELECT rel_dir FROM superseded_edits').get()?.rel_dir,'Renamed/.lumina-retained-original-old');
  assert.equal(db.prepare('SELECT folder_path FROM folder_covers').get()?.folder_path,'Renamed');
  for (const table of ['folder_privacy','shares']) assert.equal(db.prepare('SELECT folder_path FROM '+table).get()?.folder_path,'Renamed/nested');
  assert.equal(db.prepare('SELECT target_folder_path FROM ingest_watchers').get()?.target_folder_path,'Renamed/nested');
  assert.ok((await lstat(path.join(lib,'Renamed','a.jpg'))).isFile());
});

test('cross-volume moves refresh even small file identities and superseded edit paths', {skip:process.platform==='win32'}, async t => {
  const { db,lib,root,scanner,photo,data } = await fixture(t);
  const target = path.join(root,'target');
  await mkdir(target);
  const album = path.join(lib,'album');
  await mkdir(album);
  const old = path.join(album,'a.jpg');
  await rename(photo,old);
  const st = await lstat(old,{bigint:true});
  db.prepare("UPDATE media SET full_hash=NULL,mtime_ms=?,rel_path='album/a.jpg',folder_path='album',indexed_file_revision=?").run(Math.round(Number(st.mtimeNs)/1e6),fileRevision(st));
  const oldDir = 'album/.lumina-retained-original-test';
  await mkdir(path.join(lib,oldDir));
  db.prepare('INSERT INTO superseded_edits VALUES(1,?,?)').run(oldDir,fileRevision(await lstat(path.join(lib,oldDir),{bigint:true})));
  db.prepare("INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (2,'T',?,?,'now')").run(target,rootIdentity(target));
  const original = atomicFileOps.renameNoReplace;
  let attempts = 0;
  t.mock.method(atomicFileOps,'renameNoReplace',async (from: string,to: string) => {
    if (path.basename(from)==='album' && path.basename(to)==='album') {
      attempts++;
      throw Object.assign(new Error('cross-device'),{code:'EXDEV'});
    }
    return original(from,to);
  });
  await moveFolderAlbum(db,scanner,1,'album',2,'');
  assert.equal(attempts,1);
  const dest = path.join(target,'album','a.jpg');
  assert.deepEqual(await readFile(dest),data);
  const moved = await lstat(dest,{bigint:true});
  const row = db.prepare('SELECT * FROM media WHERE id=1').get()!;
  assert.equal(row.library_id,2);
  assert.equal(row.indexed_file_revision,fileRevision(moved));
  assert.equal(row.indexed_file_key,`${moved.dev}:${moved.ino}`);
  const backup = db.prepare('SELECT * FROM superseded_edits').get()!;
  assert.equal(backup.library_id,2);
  assert.equal(backup.revision,fileRevision(await lstat(path.join(target,oldDir),{bigint:true})));
});

test('pre-existing destination is rejected before a cross-volume copy starts', async t => {
  const { lib,inbox } = await fixture(t);
  let copied = false;
  t.mock.method(atomicFileOps,'renameNoReplace',async () => { throw Object.assign(new Error('cross-device'),{code:'EXDEV'}); });
  await assert.rejects(moveDirectoryAndRecord(lib,inbox,()=>{},undefined,async () => {
    copied = true;
    throw new Error('unexpected copy');
  }), (e:NodeJS.ErrnoException)=>e.code==='EEXIST');
  assert.equal(copied,false);
});

test('folders holding unregistered recovery files survive empty-only removal', async t => {
  const { db,lib,scanner,trash } = await fixture(t);
  const prior = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = trash;
  t.after(() => { if (prior === undefined) delete process.env.LUMINA_TRASH_DIR; else process.env.LUMINA_TRASH_DIR = prior; });
  const recovery = path.join(lib,'parent','.lumina-transfer-recovery-test');
  await mkdir(recovery,{recursive:true});
  await writeFile(path.join(recovery,'only.jpg'),'original');
  const result = await deleteFolderAlbum(db,scanner,1,'parent','empty_only');
  assert.equal(result.removedDir,false);
  assert.equal(await readFile(path.join(recovery,'only.jpg'),'utf8'),'original');
});

test('retained lookup resolves a library alias even for a missing target', {skip:process.platform==='win32'},async t=>{
  const { db,root,lib } = await fixture(t);
  const alias = path.join(root,'link');
  await symlink(lib,alias);
  db.prepare("UPDATE libraries SET root_path=?").run(alias);
  db.exec("UPDATE media SET rel_path='missing.jpg',live_photo_rel_path='motion.mov'");
  const retained = retainedFileLookup(db,new Set());
  assert.equal(retained(path.join(alias,'missing.jpg')),true);
  assert.equal(retained(path.join(alias,'motion.mov')),true);
  assert.equal(retained(path.join(alias,'else.jpg')),false);
  assert.equal(retainedFileLookup(db,new Set([1]))(path.join(alias,'missing.jpg')),false);
});

test('retention respects volume case rules and updates both paths without rebuilding the lookup', async t => {
  const { db, lib } = await fixture(t);
  const retained = retainedFileLookup(db, new Set());
  const ci = isCaseInsensitiveDirectory(lib);
  db.exec("UPDATE media SET rel_path='Média.jpg', live_photo_rel_path='motion.mov'");
  assert.equal(retained(path.join(lib,'mÉDIA.JPG')), ci);
  assert.equal(retained(path.join(lib,'MOTION.MOV')), ci);
  db.exec("UPDATE media SET rel_path='else.jpg', live_photo_rel_path=NULL");
  assert.equal(retained(path.join(lib,'MOTION.MOV')), false);
});

test('a distinct sibling cannot be authorized through a compatibility fold', async t => {
  const { root } = await fixture(t);
  const first = path.join(root,'Post1'), second = path.join(root,'Post①');
  await mkdir(first);
  await mkdir(second);
  assert.throws(() => assertRealPathInsideRoot(first, path.join(second,'other.jpg')));
  assert.doesNotThrow(() => assertRealPathInsideRoot(first, path.join(first,'child.jpg')));
});

test('cross-device custom trash reports retained source bytes separately', async t => {
  let closeApp: (() => Promise<void>) | undefined;
  t.after(async () => { await closeApp?.(); });
  const { lib, trash, data, cfg, db } = await fixture(t);
  const { buildApp } = await import('./fixtures/ownerApp.js');
  const { ScanManager } = await import('../src/media/scanner.js');
  const { LanDiscoveryService } = await import('../src/services/lanDiscovery.js');
  const prior = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = trash;
  t.after(() => { if (prior === undefined) delete process.env.LUMINA_TRASH_DIR; else process.env.LUMINA_TRASH_DIR = prior; });
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  closeApp = async () => { await scanner.stopAll(); lan.stop(); await app.close(); };
  const soft = await app.inject({ method: 'POST', url: '/api/media/batch', payload: { mediaIds: [1], action: 'trash' } });
  assert.equal(soft.statusCode, 200, soft.body);
  const renameFile = atomicFileOps.renameNoReplace;
  t.mock.method(atomicFileOps, 'renameNoReplace', async (src: string, dest: string) => {
    if (path.dirname(dest) === trash) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    return renameFile(src, dest);
  });
  const result = await app.inject({ method: 'POST', url: '/api/media/purge', payload: { mediaIds: [1], confirm: true } });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().purgedCount, 1, result.body);
  assert.equal(result.json().freedBytes, 0);
  assert.equal(result.json().retainedBytes, data.length);
  assert.deepEqual(await readFile(path.join(trash, 'a.jpg')), data);
  assert.ok((await readdir(lib)).some(name => name.startsWith('.lumina-retained-original-')));
});

test('repeated entries in a trash batch are moved and counted once', async t => {
  const { lib, trash } = await fixture(t);
  const prior = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = trash;
  t.after(() => { if (prior === undefined) delete process.env.LUMINA_TRASH_DIR; else process.env.LUMINA_TRASH_DIR = prior; });
  const photo = path.join(lib, 'a.jpg');
  const result = await moveFilesToOsTrash([photo, photo], [lib]);
  assert.deepEqual(result, { trashed: [photo], errors: [] });
});

test('partial OS trash reconciles completed moves and never retries a replacement', async t => {
  const { lib, trash } = await fixture(t);
  const prior = process.env.LUMINA_TRASH_DIR;
  delete process.env.LUMINA_TRASH_DIR;
  t.after(() => { if (prior !== undefined) process.env.LUMINA_TRASH_DIR = prior; });
  const files = ['a.jpg','b.jpg','c.jpg'].map(name => path.join(lib, name));
  await mkdir(trash, {recursive:true});
  await Promise.all(files.slice(1).map(file => writeFile(file,'before')));
  const calls: string[][] = [];
  const result = await moveFilesToOsTrash(files, [lib], async file => { await lstat(file); }, async paths => {
    calls.push(paths);
    if (paths.length > 1) {
      for (const file of paths.slice(0,2)) await rename(file,path.join(trash,path.basename(file)));
      await writeFile(files[1],'new');
      throw new Error('partial failure');
    }
    await rename(paths[0],path.join(trash,path.basename(paths[0])));
  });
  assert.deepEqual(calls,[files,[files[2]]]);
  assert.deepEqual(result.trashed,[files[0],files[2]]);
  assert.equal(result.errors.length,1);
  assert.equal(await readFile(files[1],'utf8'),'new');
});
