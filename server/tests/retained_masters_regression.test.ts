import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { backupPlan, buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { atomicFileOps } from '../src/media/atomicFile.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

after(async () => { await exiftool.end(); });

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-retained-masters-'));
  const previousTrash = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = path.join(root, 'fake-trash');
  const cfg = createConfig({
    dataDir: path.join(root, 'data'), host: '127.0.0.1', port: 0,
    allowedRoots: [root], adminPasscodeEnv: null,
  });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    db.close();
    if (previousTrash === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = previousTrash;
    await fs.rm(root, { recursive: true, force: true });
  });

  async function post(url: string, payload?: Record<string, unknown>) {
    if (url === '/api/backup/restore' && payload?.confirm && !payload.planId) {
      payload = {...payload,planId:await backupPlan(app,String(payload.filename))};
    }
    if (url === '/api/timeline/storage/clean-retained' && !payload) {
      payload = {planId:(await app.inject('/api/timeline/storage')).json().retainedPlanId};
    }
    const response = await app.inject({ method: 'POST', url, payload });
    assert.ok(response.statusCode < 300, response.body);
    return response.json();
  }

  async function register(rootPath: string): Promise<number> {
    const result = await post('/api/libraries', { rootPath });
    const id = result.library.id;
    await scanner.queueLibraryScan(id);
    await scanner.unwatchLibrary(id);
    return id;
  }

  return { root, db, app, scanner, post, register };
}

async function createPhoto(file: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const bytes = await sharp({
    create: { width: 48, height: 32, channels: 3, background: 'orange' },
  }).jpeg().toBuffer();
  await fs.writeFile(file, bytes);
  return bytes;
}

test('retained cleanup binds the displayed set and rechecks content and online copies', async t => {
  const {root,db,app,post,register} = await fixture(t);
  const lib = path.join(root,'library');
  const a = path.join(lib,'a.jpg');
  await createPhoto(a);
  await createPhoto(path.join(lib,'b.jpg'));
  await fs.mkdir(path.join(lib,'dest'));
  const id = await register(lib);
  const move = async (file: string) => post('/api/media/move-to-folder',{
    mediaIds:[Number(db.prepare('SELECT id FROM media WHERE filename=?').get(file)?.id)],
    targetLibraryId:id,targetFolderPath:'dest',mode:'move',
  });
  const preview = async () => (await app.inject('/api/timeline/storage')).json();
  const clean = (planId?:string) => app.inject({method:'POST',url:'/api/timeline/storage/clean-retained',payload:{planId}});
  const original = await fs.open(a,'r+');
  try {
    assert.equal((await move('a.jpg')).movedCount,1);
    const plan = await preview();
    assert.equal(plan.retainedDirCount,1);
    await original.write(Buffer.from('changed'),0,7,0);
    await original.sync();
    assert.equal((await move('b.jpg')).movedCount,1);
    assert.equal((await clean(plan.retainedPlanId)).statusCode,409);
    assert.equal((await clean()).statusCode,409);
    const remaining = () => fs.readdir(lib).then(rows => rows.filter(x => x.startsWith('.lumina-retained-original-')));
    assert.equal((await remaining()).length,2);
    const second = await preview();
    assert.equal(second.retainedDirCount,1);
    assert.equal(second.unverifiedOriginals.length,1);
    await fs.rename(path.join(lib,'dest'),path.join(root,'offline'));
    assert.equal((await clean(second.retainedPlanId)).statusCode,409);
    assert.equal((await remaining()).length,2);
    await fs.rename(path.join(root,'offline'),path.join(lib,'dest'));
    const fresh = await preview();
    assert.equal((await clean(fresh.retainedPlanId)).json().cleanedCount,1);
    assert.equal((await clean(fresh.retainedPlanId)).statusCode,409);
    assert.equal((await remaining()).length,1);
  } finally { await original.close(); }
});

test('undo restores only the rows changed by one trash operation and refuses a later deletion of the same id', async t => {
  const {root,db,app,post,register} = await fixture(t);
  const lib = path.join(root,'library');
  for (const name of ['a.jpg','b.jpg','c.jpg']) await createPhoto(path.join(lib,name));
  await register(lib);
  const [a,b,c] = db.prepare('SELECT id FROM media ORDER BY id').all().map(r=>Number(r.id));
  const batch = '/api/media/batch';
  const trash = (mediaIds:number[]) => post(batch,{mediaIds,action:'trash'});
  const deleted = () => db.prepare('SELECT id FROM media WHERE deleted_at IS NOT NULL ORDER BY id').all().map(r=>r.id);
  await trash([a]);
  const second = await trash([a,b]);
  assert.equal(second.affected,1);
  assert.deepEqual(second.trashUndo?.mediaIds,[b]);
  const undo = (proof:object) => app.inject({method:'POST',url:batch,payload:{action:'undoTrash',...proof}});
  assert.equal((await undo(second.trashUndo)).json().affected,1);
  assert.deepEqual(deleted(),[a]);
  const third = await trash([b,c]);
  const date = db.prepare('SELECT deleted_at FROM media WHERE id=?').get(c)!.deleted_at;
  await post(batch,{mediaIds:[c],action:'restore'});
  await trash([c]);
  db.prepare('UPDATE media SET deleted_at=? WHERE id=?').run(date,c);
  assert.equal((await undo(third.trashUndo)).statusCode,409);
  assert.deepEqual(deleted(),[a,b,c]);
  assert.equal((await undo({...third.trashUndo,mediaIds:[a]})).statusCode,409);
  assert.equal((await undo({mediaIds:[a]})).statusCode,400);
});

test('an adjustment follows verified moves and external renames with a new incremental sync revision', async t => {
  const {root,db,app,post,register,scanner} = await fixture(t);
  const lib = path.join(root,'library');
  await createPhoto(path.join(lib,'move.jpg'));
  await fs.mkdir(path.join(lib,'dest'));
  const libraryId = await register(lib);
  const item = db.prepare('SELECT id,mtime_ms,file_size FROM media').get()!;
  const payload = JSON.stringify({turn:0,exposure:1.5,x:0.5,y:0.5,crop:1,ratio:'原比例',filter:'原色'});
  const sync = await post('/api/mobile/sync',{changes:[{
    kind:'adjust',item:item.id,revision:0,mtime:item.mtime_ms,bytes:item.file_size,payload,
  }]});
  let revision = sync.result[0].revision;
  const check = async () => {
    const result = (await app.inject('/api/mobile/sync?after='+revision)).json();
    assert.equal(result.changes.length,1);
    assert.equal(result.changes[0].payload,payload);
    assert.equal(result.changes[0].item,item.id);
    assert.ok(result.changes[0].revision > revision);
    revision = result.changes[0].revision;
  };
  const moved = await post('/api/media/move-to-folder',{mediaIds:[item.id],targetLibraryId:libraryId,targetFolderPath:'dest',mode:'move'});
  assert.equal(moved.movedCount,1);
  await check();
  await fs.rename(path.join(lib,'dest','move.jpg'),path.join(lib,'new.jpg'));
  await scanner.queueLibraryScan(libraryId);
  await check();
  await sharp({create:{width:48,height:32,channels:3,background:'blue'}}).jpeg().toFile(path.join(lib,'new.jpg'));
  await scanner.queueLibraryScan(libraryId);
  assert.deepEqual((await app.inject('/api/mobile/sync')).json().changes,[]);
});

test('a paired adjustment survives device number changes and a cross-volume folder copy but rejects changed motion', {
  skip:process.platform==='win32',
}, async t => {
  const {root,db,app,post,register,scanner} = await fixture(t);
  const lib = path.join(root,'library'), target = path.join(root,'target');
  const album = path.join(lib,'pair');
  await createPhoto(path.join(album,'still.jpg'));
  execFileSync(FFMPEG_BIN,['-v','error','-f','lavfi','-i','color=red:s=160x120:d=1','-c:v','libx264',path.join(album,'still.mov')]);
  await fs.mkdir(target);
  const libraryId = await register(lib), targetLibraryId = await register(target);
  const item = db.prepare('SELECT id,mtime_ms,file_size,live_photo_rel_path FROM media').get()!;
  assert.equal(item.live_photo_rel_path,'pair/still.mov');
  // Store the adjustment against the original device number. Both file
  // revisions will be refreshed when that volume is mounted again.
  db.exec(`UPDATE media SET indexed_file_key='999999999'||substr(indexed_file_key,instr(indexed_file_key,':')),
    indexed_file_revision='999999999'||substr(indexed_file_revision,instr(indexed_file_revision,'/')), full_hash=NULL;
    UPDATE live_fingerprints SET file_revision='999999999'||substr(file_revision,instr(file_revision,'/'))`);
  const payload = JSON.stringify({turn:1,exposure:0,x:0.5,y:0.5,crop:1,ratio:'原比例',filter:'原色'});
  const sync = await post('/api/mobile/sync',{changes:[{
    kind:'adjust',item:item.id,revision:0,mtime:item.mtime_ms,bytes:item.file_size,payload,
  }]});
  let revision = sync.result[0].revision;
  const read = async (after: number) => (await app.inject('/api/mobile/sync?after='+after)).json().changes;
  const check = async () => {
    const all = await read(0), incremental = await read(revision);
    assert.equal(all.length,1);
    assert.equal(all[0].payload,payload);
    assert.equal(all[0].item,item.id);
    assert.deepEqual(incremental,all);
    revision = all[0].revision;
  };
  await scanner.queueLibraryScan(libraryId);
  await check();
  const original = atomicFileOps.renameNoReplace;
  let attempts = 0;
  t.mock.method(atomicFileOps,'renameNoReplace',async (from:string,to:string) => {
    if (path.basename(from)==='pair' && path.basename(to)==='pair') {
      attempts++;
      throw Object.assign(new Error('test cross-device move'),{code:'EXDEV'});
    }
    return original(from,to);
  });
  await post('/api/folder-albums/move-folder',{libraryId,folderPath:'pair',targetLibraryId,targetParentPath:''});
  assert.equal(attempts,1);
  await check();
  const movie = path.join(target,'pair','still.mov');
  const bytes = await fs.readFile(movie);
  const stat = await fs.stat(movie);
  bytes[bytes.length - 1] ^= 1;
  await fs.writeFile(movie,bytes);
  await fs.utimes(movie,stat.atime,stat.mtime);
  await scanner.queueLibraryScan(targetLibraryId);
  assert.deepEqual(await read(0),[]);
});

test('normal storage cleanup preserves an editable master through individual and whole-folder moves', async (t) => {
  const { root, db, app, post, register } = await fixture(t);
  const source = path.join(root, 'source');
  const destination = path.join(root, 'destination');
  const folder = path.join(source, 'family');
  const original = await createPhoto(path.join(folder, 'photo.jpg'));
  await fs.mkdir(path.join(destination, 'archive'), { recursive: true });
  const sourceId = await register(source);
  const destinationId = await register(destination);
  const row = db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?').get(sourceId, 'family/photo.jpg');
  const id = Number(row?.id);
  assert.ok(id > 0);

  const firstEdit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  const nextEdit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  const master = path.join(folder, firstEdit.originalBackup);
  const disposable = path.dirname(path.join(folder, nextEdit.originalBackup));
  const legacy = path.join(folder, '.lumina-originals', 'legacy.jpg');
  await fs.writeFile(legacy, 'Legacy file to check manually');

  const storage = await app.inject('/api/timeline/storage');
  assert.equal(storage.statusCode, 200);
  assert.equal(storage.json().retainedDirCount, 1);
  assert.equal((await post('/api/timeline/storage/clean-retained',{planId:storage.json().retainedPlanId})).cleanedCount, 1);
  await assert.rejects(fs.access(disposable), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(master), original);
  assert.equal(await fs.readFile(legacy, 'utf8'), 'Legacy file to check manually');

  const moved = await post('/api/media/move-to-folder', {
    mediaIds: [id], targetLibraryId: destinationId, targetFolderPath: 'archive', mode: 'move',
  });
  assert.equal(moved.movedCount, 1);
  await post('/api/timeline/storage/clean-retained');
  assert.deepEqual(await fs.readFile(master), original);
  const emptySource = await post('/api/folder-albums/delete', {
    libraryId: sourceId, folderPath: 'family', mode: 'empty_only',
  });
  assert.equal(emptySource.removedDir, false);

  await post('/api/folder-albums/move-folder', {
    libraryId: sourceId, folderPath: 'family', targetLibraryId: destinationId, targetParentPath: '',
  });
  const relocatedMaster = path.join(destination, 'family', firstEdit.originalBackup);
  await post('/api/timeline/storage/clean-retained');
  assert.deepEqual(await fs.readFile(relocatedMaster), original);
  assert.equal((await app.inject(`/api/media/${id}`)).json().hasOriginalBackup, true);
  await post(`/api/media/${id}/revert-original`);
  assert.deepEqual(await fs.readFile(path.join(destination, 'archive', 'photo.jpg')), original);
});

test('storage cleanup protects the adjacent restore path after an external folder move', async (t) => {
  const { root, db, scanner, post, register } = await fixture(t);
  const library = path.join(root, 'library');
  const source = path.join(library, 'source');
  const destination = path.join(library, 'destination');
  const original = await createPhoto(path.join(source, 'photo.jpg'));
  const libraryId = await register(library);
  const id = Number(db.prepare('SELECT id FROM media WHERE library_id=?').get(libraryId)?.id);
  const edit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  await fs.rename(source, destination);
  await scanner.queueLibraryScan(libraryId);
  assert.equal(db.prepare('SELECT rel_path FROM media WHERE id=?').get(id)?.rel_path, 'destination/photo.jpg');
  assert.match(String(db.prepare('SELECT backup_rel_path FROM edit_originals WHERE media_id=?')
    .get(id)?.backup_rel_path), /^source\//);

  assert.equal((await post('/api/timeline/storage/clean-retained')).cleanedCount, 0);
  assert.deepEqual(await fs.readFile(path.join(destination, edit.originalBackup)), original);
  await post(`/api/media/${id}/revert-original`);
  assert.deepEqual(await fs.readFile(path.join(destination, 'photo.jpg')), original);
});

test('storage cleanup rechecks master registrations after enumerating candidate directories', async (t) => {
  const { root, db, scanner, post, register } = await fixture(t);
  const library = path.join(root, 'library');
  const original = await createPhoto(path.join(library, 'photo.jpg'));
  const libraryId = await register(library);
  const id = Number(db.prepare('SELECT id FROM media WHERE library_id=?').get(libraryId)?.id);
  const edit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  const record = db.prepare('SELECT * FROM edit_originals WHERE media_id=?').get(id)!;
  const second = await post(`/api/media/${id}/rotate`, { angle: 90 });
  const updated = db.prepare('SELECT * FROM edit_originals WHERE media_id=?').get(id)!;

  const withoutWatch = scanner.withWatchSuppressed.bind(scanner);
  const interposed = t.mock.method(
    scanner,
    'withWatchSuppressed',
    (...args: Parameters<typeof scanner.withWatchSuppressed>) => {
      db.prepare('UPDATE edit_originals SET backup_rel_path=? WHERE media_id=?').run(second.originalBackup, id);
      return withoutWatch(...args);
    },
  );
  const result = await post('/api/timeline/storage/clean-retained');
  interposed.mock.restore();
  db.prepare('UPDATE edit_originals SET backup_rel_path=? WHERE media_id=?').run(record.backup_rel_path, id);
  assert.equal(updated.backup_rel_path, record.backup_rel_path);
  assert.equal(result.cleanedCount, 0);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(await fs.readFile(path.join(library, edit.originalBackup)), original);
  await post(`/api/media/${id}/revert-original`);
  assert.deepEqual(await fs.readFile(path.join(library, 'photo.jpg')), original);
});

test('unverified originals survive detach, verified backup relinks the master after a new scan', async t => {
  const { root, db, app, register, post } = await fixture(t);
  const library = path.join(root, 'library');
  const file = path.join(library, 'photo.jpg');
  const before = await createPhoto(file);
  const lib = await register(library);
  const photo = () => Number(db.prepare('SELECT id FROM media').get()!.id);
  await post(`/api/media/${photo()}/rotate`, { angle: 90 });
  const { filename } = (await post('/api/backup/create')).backup;
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/libraries/${lib}` })).statusCode, 200);
  await register(library);
  const storage = (await app.inject('/api/timeline/storage')).json();
  assert.equal(storage.retainedDirCount, 0);
  assert.equal(storage.unverifiedOriginals.length, 1);
  assert.equal((await post('/api/timeline/storage/clean-retained')).cleanedCount, 0);
  const result = await post('/api/backup/restore', { filename, confirm: true });
  assert.equal(result.restoredOriginals, 1);
  assert.equal((await app.inject('/api/timeline/storage')).json().unverifiedOriginals.length, 0);
  await post(`/api/media/${photo()}/revert-original`);
  assert.deepEqual(await fs.readFile(file), before);
});

test('an accepted concurrent change aborts the merge and survives', async t => {
  const { root, db, app, register, post } = await fixture(t);
  const library = path.join(root, 'library');
  await createPhoto(path.join(library, 'photo.jpg'));
  await register(library);
  const id = Number(db.prepare('SELECT id FROM media').get()!.id);
  const { filename } = (await post('/api/backup/create')).backup;
  const rename = fs.rename;
  const hook = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (path.basename(String(args[1])).startsWith('pre-restore-')) {
      const saved = await app.inject({ method: 'PATCH', url: `/api/media/${id}`, payload: { notes: 'during merge' } });
      assert.equal(saved.statusCode, 200);
    }
  });
  const response = await app.inject({ method: 'POST', url: '/api/backup/restore', payload: { filename, confirm: true, planId:await backupPlan(app,filename) } });
  hook.mock.restore();
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(db.prepare('SELECT notes FROM media').get()!.notes, 'during merge');
  assert.equal((await post('/api/backup/restore', { filename, confirm: true })).ok, true);
});

test('copy refuses an externally replaced file until scan updates the indexed revision', async t => {
  const { root, db, register, post, scanner } = await fixture(t);
  const library = path.join(root, 'library');
  const file = path.join(library, 'photo.jpg');
  await createPhoto(file);
  await fs.mkdir(path.join(library, 'dest'));
  const lib = await register(library);
  await scanner.processPendingThumbnails();
  const copy = () => post('/api/media/move-to-folder', {
    mediaIds: [Number(db.prepare('SELECT id FROM media WHERE rel_path=?').get('photo.jpg')!.id)],
    targetLibraryId: lib, targetFolderPath: 'dest', mode: 'copy',
  });
  await sharp({ create: { width: 64, height: 72, channels: 3, background: 'blue' } }).jpeg().toFile(file);
  const denied = await copy();
  assert.equal(denied.copiedCount, 0);
  assert.match(denied.errors[0], /重新扫描/);
  assert.deepEqual(await fs.readdir(path.join(library, 'dest')), []);
  await scanner.queueLibraryScan(lib);
  assert.equal((await copy()).copiedCount, 1);
  await scanner.queueLibraryScan(lib);
  const pair = () => db.prepare('SELECT COUNT(*) n FROM media WHERE width=64 AND height=72 GROUP BY quick_hash').get()?.n;
  assert.equal(pair(), 2);
  db.prepare("UPDATE media SET quick_hash='stale', width=123, notes='keep' WHERE folder_path='dest'").run();
  assert.equal(pair(), 1);
  await post(`/api/libraries/${lib}/scan?verifyIndex=1`);
  await scanner.queueLibraryScan(lib);
  assert.equal(pair(), 2);
  assert.equal(db.prepare("SELECT notes FROM media WHERE folder_path='dest'").get()?.notes, 'keep');
});

test('a changed master stays unbound after preview, merge and cleanup', async t => {
  const { root, db, app, register, post } = await fixture(t);
  const library = path.join(root, 'library');
  await createPhoto(path.join(library, 'photo.jpg'));
  const lib = await register(library);
  const id = db.prepare('SELECT id FROM media').get()!.id;
  const edit = await post(`/api/media/${id}/rotate`, { angle: 180 });
  const master = path.join(library, edit.originalBackup);
  const { filename } = (await post('/api/backup/create')).backup;
  await app.inject({ method: 'DELETE', url: `/api/libraries/${lib}` });
  await fs.writeFile(master, 'changed by another application');
  await register(library);
  for (const preview of [true, false]) {
    const result = await post('/api/backup/restore', { filename, preview, confirm: !preview });
    assert.equal(result.skippedOriginals, 1);
    assert.equal(result.restoredOriginals, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM edit_originals').get()!.n, 0);
  }
  assert.equal((await post('/api/timeline/storage/clean-retained')).cleanedCount, 0);
  assert.equal(await fs.readFile(master, 'utf8'), 'changed by another application');
});

test('all quick rotation angles map a named face and an inverse rotation restores its box', async t => {
  const { root, db, register, post } = await fixture(t);
  const library = path.join(root, 'library');
  await createPhoto(path.join(library, 'photo.jpg'));
  await register(library);
  const id = db.prepare('SELECT id FROM media').get()!.id;
  const person = db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES('Alice','now','now')").run().lastInsertRowid;
  db.prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at) VALUES (?,?,0.1,0.25,0.3,0.2,1,?,'now')")
    .run(id, person, Buffer.alloc(512));
  for (const [angle, x, y] of [[90, 0.55, 0.1], [180, 0.6, 0.55], [270, 0.25, 0.6]]) {
    for (const [turn, left, top] of [[angle, x, y], [360 - angle, 0.1, 0.25]]) {
      const result = await post(`/api/media/${id}/rotate`, { angle: turn });
      assert.equal(result.media.faces[0].personName, 'Alice');
      const box = db.prepare('SELECT box_x,box_y,person_id FROM media_faces WHERE media_id=?').get(id)!;
      assert.equal(box.person_id, person);
      assert.ok(Math.abs(Number(box.box_x) - left) < 1e-6);
      assert.ok(Math.abs(Number(box.box_y) - top) < 1e-6);
    }
  }
});
