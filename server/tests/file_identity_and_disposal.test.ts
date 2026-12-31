import assert from 'node:assert/strict';
import fs, { writeFileSync } from 'node:fs';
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
import { getMediaItemsByIds, syncMediaFts } from '../src/db/queries.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerFolderAlbumRoutes } from '../src/routes/folderAlbums.js';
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
import { assertNotOverlappingRegisteredLibraries, executeLocalImport, previewLocalImport } from '../src/media/importer.js';
import { checkRegistration } from '../src/media/scan/registration.js';
import { classifyFile } from '../src/media/formats.js';
import { loadScanCatalog, findMissingMedia } from '../src/media/scan/catalog.js';
import { reconcileMoves } from '../src/media/scan/relocations.js';
import { ScanManager } from '../src/media/scanner.js';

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

test('volume root cannot be imported into a nested library', async t => {
  const {db, lib} = await fixture(t);
  assert.throws(() => assertNotOverlappingRegisteredLibraries(db, path.parse(lib).root), /重叠/);
});

test('numeric roots probe nested names on the same volume for case aliases', async t => {
  const {lib} = await fixture(t);
  const root = path.join(lib,'2024');
  await mkdir(path.join(root,'家庭','Private'),{recursive:true});
  const probe = t.mock.method(fs,'lstatSync');
  const insensitive = isCaseInsensitiveDirectory(root);
  assert.ok(probe.mock.calls.some(call => call.arguments[0] === path.join(root,'家庭','private')));
  assert.equal(insensitive,fs.existsSync(path.join(root,'家庭','private')));
});

test('scan defers a moved still when its motion track became a symlink', async t => {
  const {db,lib,photo,cfg} = await fixture(t);
  db.exec(`UPDATE media SET live_photo_rel_path='a.mov', live_photo_size=1;
    INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(1,'motion',1,'before')`);
  const moved = path.join(lib,'moved.jpg');
  await rename(photo,moved);
  await symlink(lib,path.join(lib,'alias'),'junction');
  const catalog = loadScanCatalog(db,1);
  const manager = new ScanManager(db,cfg);
  try {
    const scan = {db,cfg,libraryId:1,rootPath:lib,progress:manager.getState(),stillMounted:()=>true,
      stopped:()=>false,mediaRemoved:()=>{}};
    const incoming = [{existingId:null,file:{
      absPath:moved,relPath:'moved.jpg',folderPath:'',filename:'moved.jpg',stemLower:'moved',
      classified:classifyFile('moved.jpg')!,stat:await lstat(moved,{bigint:true}),
      livePhotoRelPath:'alias/moved.mov',livePhotoSize:1,motionHash:'motion',motionRevision:'before',
    }}];
    const missing = findMissingMedia(scan,catalog,[],new Set(['moved.jpg']),incoming);
    assert.equal(missing.missingById.size,1);
    assert.deepEqual(await reconcileMoves(scan,incoming,missing,assert.fail),[]);
    assert.equal(missing.missingById.size,0);
    assert.equal(db.prepare('SELECT rel_path FROM media').get()?.rel_path,'a.jpg');
  } finally { await manager.stopAll(); }
});

test('reconnect seeks use a partial index even when IDs are sparse', async t => {
  const {db,lib,add} = await fixture(t);
  for (let i=2;i<=50;i++) add(i < 49 ? i : i*10000,'missing-'+i+'.jpg');
  const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT id,rel_path,file_size,quick_hash FROM media
    WHERE library_id=? AND (deleted_at IS NOT NULL)=? AND quick_hash IS NOT NULL AND missing_since IS NULL
      AND id >= ? ORDER BY id LIMIT 1`).all(1,0,21);
  assert.match(String(plan[0].detail),/SEARCH .*idx_media_reconnect/);
  const identity = rootIdentity(lib)!;
  db.exec("UPDATE libraries SET root_identity='old:0'");
  let blocked = false;
  await checkRegistration(db,1,lib,identity,'Lib',()=>{blocked=true;});
  assert.equal(blocked,true);
});

for (const wrongDisk of [true,false]) test('sparse reconnect weighs the majority across a large ID gap, wrong disk: '+wrongDisk, async t => {
  const {db,lib,add,data} = await fixture(t);
  const identity = rootIdentity(lib)!;
  db.prepare('UPDATE libraries SET root_identity=?').run('mount-old:'+identity.split(':')[1]);
  // Other libraries received the IDs in the gap. The first 31 rows alone
  // may neither establish the volume's identity nor veto the other 128.
  const alternate = Buffer.from(data);
  alternate[0] ^= 1;
  await writeFile(path.join(lib,'alternate.jpg'),alternate);
  const otherHash = await computeQuickHash(path.join(lib,'alternate.jpg'),alternate.length);
  const setHash = db.prepare('UPDATE media SET quick_hash=? WHERE id=?');
  for (let i=1; i<=159; i++) {
    const id = i<=31 ? i : 100000+i;
    const name = i===1 ? 'a.jpg' : i+'.jpg';
    if (i!==1) add(id,name);
    if (i%2===0) setHash.run(otherHash,id);
    const matches = (i<=31) === wrongDisk;
    await writeFile(path.join(lib,name), matches === (i%2===0) ? alternate : data);
  }
  let blocked = false;
  const result = await checkRegistration(db,1,lib,identity,'Lib',()=>{blocked=true;});
  assert.equal(blocked,wrongDisk);
  assert.equal(result?.reconnect,wrongDisk ? undefined : true);
});

test('reconnect samples exact row positions across index pages and rejects a changing catalog', async t => {
  const {db,lib} = await fixture(t);
  const identity = rootIdentity(lib)!;
  db.exec(`UPDATE libraries SET root_identity='old:0';
    WITH RECURSIVE entries(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM entries WHERE i<6200)
    INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at,quick_hash)
    SELECT i*3,1,i||'.jpg',i||'.jpg','jpg','photo','image/jpeg',1,1,
      '2025-12-31',1,'2025-12','2025-12-31','now','now','missing' FROM entries`);
  const stats = t.mock.method(fs.promises,'lstat');
  const result = await checkRegistration(db,1,lib,identity,'Lib',()=>{});
  assert.equal(result,undefined);
  const paths = stats.mock.calls.map(call => String(call.arguments[0])).filter(file => file.endsWith('.jpg'));
  assert.deepEqual(paths,Array.from({length:32},(_,i) =>
    path.join(lib,i===0 ? 'a.jpg' : Math.floor(6199*i/31)+1+'.jpg')));
  let message = '';
  const pending = checkRegistration(db,1,lib,identity,'Lib',change => { message = change.message ?? ''; });
  db.exec("UPDATE media SET missing_since='offline' WHERE id=6");
  assert.equal(await pending,undefined);
  assert.match(message,/核对期间图库发生变化/);
});

test('library roots registered at runtime protect custom trash in import and direct writes', async t => {
  const {db,cfg,inbox,lib,data,add} = await fixture(t);
  const old = process.env.LUMINA_TRASH_DIR;
  const trash = path.join(lib,'Trash');
  process.env.LUMINA_TRASH_DIR = trash;
  const manager = new ScanManager(db,cfg);
  try {
    db.prepare("UPDATE libraries SET root_path=?").run(inbox);
    await manager.initializeStoragePolicy();
    db.prepare("UPDATE libraries SET root_path=?").run(lib);
    assert.throws(() => add(2,'Trash/a.jpg'),/应用数据目录/);
    assert.throws(() => db.exec("UPDATE media SET live_photo_rel_path='Trash/a.mov'"),/应用数据目录/);
    await mkdir(path.join(inbox,'Trash'));
    await writeFile(path.join(inbox,'Trash','asset.jpg'),data);
    await assert.rejects(executeLocalImport(db,cfg,manager,{
      sourcePath:inbox, targetLibraryId:1, targetFolderPath:'', structureMode:'preserve',
      transferMode:'copy', skipDuplicates:false,
    }),{statusCode:403,message:/回收目录/});
    assert.equal(db.prepare('SELECT count(*) AS n FROM media').get()?.n,1);
    await assert.rejects(lstat(trash),{code:'ENOENT'});
  } finally {
    if (old === undefined) delete process.env.LUMINA_TRASH_DIR; else process.env.LUMINA_TRASH_DIR=old;
    await manager.stopAll();
  }
});

test('member trees hide host paths and snapshot verification accepts excluded but unlocked media', async t => {
  const {db,cfg,lib,photo,scanner} = await fixture(t);
  const app = Fastify();
  t.after(()=>app.close());
  let role: 'member'|'admin' = 'member';
  app.addHook('onRequest',async req => {
    setRequestAuth(req,{authenticated:true,authRequired:true,hasPasscode:true,isLoopback:false,requireOnLoopback:false,envManaged:false,
      currentUser:{role,id:42,username:'lin',displayName:'lin',allowedLibraryIds:null}});
  });
  registerLibraryRoutes(app,cfg,db,scanner);
  registerFolderAlbumRoutes(app,cfg,db,scanner);
  await mkdir(path.join(lib,'hidden'));
  await rename(photo,path.join(lib,'hidden','a.jpg'));
  db.exec(`UPDATE media SET folder_path='hidden',rel_path='hidden/a.jpg';
    INSERT INTO folder_privacy(library_id,folder_path,is_excluded,updated_at) VALUES(1,'hidden',1,'now')`);
  const [item] = getMediaItemsByIds(db,[1],{includeExcludedForVerify:true},true);
  const key = (item.sourceVersion || item.contentKey) + '#a.jpg';
  const copy = (version:string) => app.inject({method:'POST',url:'/api/media/move-to-folder',payload:{
    mediaIds:[1],targetLibraryId:1,targetFolderPath:'target',mode:'copy',expected:{1:version},
  }});
  assert.equal((await copy(key+'changed')).statusCode,409);
  const response = await copy(key);
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.json().copiedCount,1);
  assert.equal(response.json().libraries[0].rootPath,'');
  for (const url of ['/api/libraries','/api/folder-albums/tree']) {
    role = 'member';
    assert.equal((await app.inject(url)).json().libraries[0].rootPath,'');
    role = 'admin';
    assert.equal((await app.inject(url)).json().libraries[0].rootPath,lib);
  }
});

test('protected subfolder with a symlink ancestor is not a valid registration', async t => {
  const {db,lib} = await fixture(t);
  await mkdir(path.join(lib,'moved','private'),{recursive:true});
  await symlink(path.join(lib,'moved'),path.join(lib,'original'),'junction');
  db.exec(`INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at)
    VALUES (1,'original/private','hash','now');
    UPDATE media SET folder_path='original/private',rel_path='original/private/a.jpg'`);
  let message = '';
  const result = await checkRegistration(db,1,lib,rootIdentity(lib)!,'Lib', change => { message = change.message ?? ''; });
  assert.equal(result,undefined);
  assert.match(message,/受保护/);
});

test('folder changes keep compatibility-distinct catalog rows and privacy rules separate', async t => {
  const {db,lib,scanner,photo,add} = await fixture(t);
  const left = '日本(2024)', right = '日本（2024）';
  await mkdir(path.join(lib,left));
  await mkdir(path.join(lib,right));
  await rename(photo,path.join(lib,left,'a.jpg'));
  db.prepare('UPDATE media SET folder_path=?,rel_path=?').run(left,left+'/a.jpg');
  add(2,right+'/b.jpg');
  db.prepare('UPDATE media SET folder_path=? WHERE id=2').run(right);
  db.prepare("INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,?,'hash','now')").run(right);
  await renameFolderAlbum(db,scanner,1,left,'renamed');
  assert.deepEqual(db.prepare('SELECT rel_path FROM media ORDER BY id').all().map(row=>row.rel_path),['renamed/a.jpg',right+'/b.jpg']);
  assert.equal(db.prepare('SELECT folder_path FROM folder_privacy').get()?.folder_path,right);
});

test('empty-folder deletion leaves unverified retained-folder contents in place', async t => {
  const {db,lib,scanner,trash} = await fixture(t);
  const old = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = trash;
  t.after(()=>{ if (old === undefined) delete process.env.LUMINA_TRASH_DIR; else process.env.LUMINA_TRASH_DIR=old; });
  const dir = path.join(lib,'album','.lumina-retained-folder-example','original');
  await mkdir(dir,{recursive:true});
  await writeFile(path.join(dir,'document.txt'),'only copy');
  const result = await deleteFolderAlbum(db,scanner,1,'album','empty_only');
  assert.equal(result.removedDir,false);
  assert.equal(await readFile(path.join(dir,'document.txt'),'utf8'),'only copy');
});

test('cross-volume recycling never nests or duplicates a retained directory', async t => {
  const {lib,trash} = await fixture(t);
  const old = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = trash;
  t.after(()=>{ if (old === undefined) delete process.env.LUMINA_TRASH_DIR; else process.env.LUMINA_TRASH_DIR=old; });
  const dir = path.join(lib,'.lumina-retained-original-example');
  await mkdir(dir);
  await writeFile(path.join(dir,'asset.jpg'),'copy');
  const renameOriginal = atomicFileOps.renameNoReplace;
  t.mock.method(atomicFileOps,'renameNoReplace',async (from:string,to:string) => {
    if (from===dir && path.dirname(to)===trash) throw Object.assign(new Error('cross-device'),{code:'EXDEV'});
    return renameOriginal(from,to);
  });
  for (let i=0;i<2;i++) {
    const result = await moveFilesToOsTrash([dir],[lib]);
    assert.deepEqual(result.trashed,[]);
    assert.equal(result.errors.length,1);
    assert.equal(await readFile(path.join(dir,'asset.jpg'),'utf8'),'copy');
    assert.deepEqual(await readdir(trash),['.lumina-trash-info']);
  }
});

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
  const visible = await previewLocalImport(db,inbox,cfg);
  assert.equal(visible.duplicateCount,1);
  const hidden = await previewLocalImport(db,inbox,cfg,undefined,() => false);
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
  assert.equal(retained(path.join(lib,'mÉDIA.JPG')),false);
  db.exec("BEGIN; UPDATE media SET live_photo_rel_path='休日/Été.mov'");
  assert.equal(retained(path.join(lib,'休日/ÉTÉ.mov')),ci);
  db.exec('ROLLBACK');
  assert.equal(retained(path.join(lib,'休日/ÉTÉ.mov')),false);
  if (ci) {
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT media_id FROM temp.lumina_unicode_paths WHERE library_id=? AND folded=?').all(1,'é');
    assert.match(String(plan[0].detail),/SEARCH .*PRIMARY KEY/);
  }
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
