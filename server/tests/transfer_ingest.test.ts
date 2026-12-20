import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { AutoIngestManager } from '../src/media/autoIngest.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { TRANSFER_QUEUE, watchIgnored } from '../src/media/transferIngest.js';
import { diskSpace } from '../src/services/diskSpace.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';

after(() => exiftool.end());

test('phone receipts survive a second-item 507 and retry without losing assignments or double counting', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumina-phone-retry-'));
  const library = join(root, 'Library');
  const inbox = join(root, 'Inbox');
  const queue = join(inbox, TRANSFER_QUEUE);
  await mkdir(library);
  await mkdir(queue,{recursive:true});
  const cfg = createConfig({dataDir:join(root,'data'),port:0,allowedRoots:[root]});
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db,cfg);
  const firstCfg = {...cfg};
  const first = new AutoIngestManager(db,firstCfg,scanner,{minFileAgeMs:0});
  const retry = new AutoIngestManager(db,cfg,scanner,{minFileAgeMs:0});
  t.after(async () => {
    await first.stopAll(); await retry.stopAll(); await scanner.stopAll(); db.close();
    await rm(root,{recursive:true,force:true});
  });
  db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Library',?,?,'now')")
    .run(library,rootIdentity(library));
  const {id} = first.createWatcher({targetLibraryId:1,sourcePath:inbox,enabled:false,structureMode:'flat'});
  const names: string[] = [];
  for (const color of ['blue','red']) {
    const file = color + '.jpg';
    const photo = await sharp({create:{width:25,height:16,channels:3,background:color}}).jpeg().toBuffer();
    const sha256 = createHash('sha256').update(photo).digest('hex');
    const requestId = randomUUID();
    const name = sha256 + '-' + requestId + '.json';
    names.push(name);
    await writeFile(join(inbox,file),photo);
    await writeFile(join(queue,name),JSON.stringify({
      receiptId:sha256,requestId,deviceId:'test',deviceName:'Fixture',favorite:true,
      albumPaths:['Test'],resources:[{role:'photo',sha256,bytes:photo.length}],exportedPaths:[file],
    }));
  }
  const check = t.mock.method(diskSpace(firstCfg),'check',async () => {
    if (!db.prepare('SELECT id FROM media').get()) return 'ok';
    diskSpace(firstCfg).reportFull();
    return 'blocked';
  });
  await assert.rejects(first.runWatcherNow(id),{statusCode:507});
  check.mock.restore();
  await first.stopAll();
  assert.equal(first.getWatcher(id)?.totalImported,1);
  assert.equal(db.prepare('SELECT count(*) n FROM transfer_ingest_bindings').get()?.n,1);
  assert.equal(db.prepare('SELECT sum(imported) n FROM transfer_history').get()?.n,1);
  // Simulate a fresh process after storage has been freed.
  assert.equal((await retry.runWatcherNow(id)).errorCount,0);
  assert.equal((await retry.runWatcherNow(id)).importedCount,0);
  for (const name of names) {
    assert.equal(JSON.parse(await readFile(join(queue,'acks',name),'utf8')).ingestStatus,'imported');
  }
  assert.equal(db.prepare('SELECT count(*) n FROM media').get()?.n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM media m JOIN album_media a ON a.media_id=m.id WHERE m.is_favorite=1').get()?.n,2);
  assert.equal(db.prepare('SELECT sum(imported) n FROM transfer_history').get()?.n,2);
  assert.equal(retry.getWatcher(id)?.totalImported,2);

  await t.test('edited phone assets bind every image separately but publish one verified receipt', async () => {
    const photos = await Promise.all(['green', 'purple'].map(background =>
      sharp({create:{width:55,height:39,channels:3,background}}).jpeg().toBuffer()));
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const receiptId = digest(photos[0]);
    const requestId = randomUUID();
    const name = receiptId + '-' + requestId + '.json';
    const exportedPaths = ['original.jpg', 'original_adjusted-photo.jpg', 'original.aae'];
    const metadata = Buffer.from('<plist/>');
    const resources = [...photos,metadata].map((data,index) => ({
      role:['photo','adjusted-photo','adjustment-data'][index], sha256:digest(data), bytes:data.length,
    }));
    const request = { receiptId, requestId, deviceId:'test', deviceName:'Test', albumPaths:['Edited'], favorite:true,
      resources, exportedPaths };
    await writeFile(join(queue,name),JSON.stringify(request));
    await writeFile(join(inbox,exportedPaths[0]),photos[0]);
    await writeFile(join(inbox,exportedPaths[2]),metadata);
    const incomplete = await retry.runWatcherNow(id);
    assert.equal(incomplete.importedCount,1,JSON.stringify(incomplete.errors));
    assert.ok(incomplete.deferredReason);
    assert.equal(incomplete.errorCount,0);
    assert.equal(db.prepare('SELECT count(*) n FROM transfer_ingest_bindings WHERE receipt=?').get(receiptId)?.n,1);
    assert.equal(db.prepare('SELECT status FROM transfer_history WHERE receipt=?').get(receiptId)?.status,'partial');
    assert.ok(!(await readdir(join(queue,'acks'))).includes(name));
    assert.deepEqual(await readFile(join(library,exportedPaths[0])),photos[0]);
    const wrong = Buffer.from(photos[1]);
    wrong[wrong.length-1] ^= 1;
    await writeFile(join(inbox,exportedPaths[1]),wrong);
    const rejected = await retry.runWatcherNow(id);
    assert.equal(rejected.deferred,true);
    assert.ok(!(await readdir(join(queue,'acks'))).includes(name));
    assert.deepEqual(await readFile(join(inbox,exportedPaths[1])),wrong);
    assert.equal(db.prepare("SELECT count(*) n FROM albums WHERE name='Edited'").get()?.n,0);
    await writeFile(join(inbox,exportedPaths[1]),photos[1]);
    const completed = await retry.runWatcherNow(id);
    assert.equal(completed.errorCount,0);
    assert.equal(JSON.parse(await readFile(join(queue,'acks',name),'utf8')).ingestStatus,'imported');
    assert.equal(db.prepare('SELECT count(*) n FROM transfer_ingest_bindings WHERE receipt=?').get(receiptId)?.n,2);
    assert.deepEqual(await readFile(join(library,exportedPaths[1])),photos[1]);
    assert.equal(db.prepare('SELECT count(*) n FROM transfer_history WHERE receipt=?').get(receiptId)?.n,1);
    assert.equal(db.prepare('SELECT bytes FROM transfer_history WHERE receipt=?').get(receiptId)?.bytes,photos[0].length + photos[1].length);
    const changed = randomUUID();
    const update = receiptId + '-' + changed + '.json';
    await writeFile(join(queue,update),JSON.stringify({...request, requestId:changed, albumPaths:['Edited','Trip']}));
    assert.equal((await retry.runWatcherNow(id)).importedCount,0);
    assert.equal(JSON.parse(await readFile(join(queue,'acks',update),'utf8')).ingestStatus,'imported');
    assert.equal(db.prepare("SELECT count(*) n FROM media m JOIN album_media a ON a.media_id=m.id JOIN albums b ON b.id=a.album_id WHERE m.is_favorite=1 AND b.name IN ('Edited','Trip')").get()?.n,4);
    assert.equal(db.prepare("SELECT count(*) n FROM transfer_history WHERE source='inbox' AND imported>0").get()?.n,0);
  });

  await t.test('an incomplete Live Photo or same-size wrong motion track stays pending until both files match', async () => {
    const still = await sharp({create:{width:60,height:40,channels:3,background:'orange'}}).jpeg().toBuffer();
    const movie = join(root,'motion.mov');
    await promisify(execFile)(FFMPEG_BIN,['-loglevel','error','-f','lavfi','-i','color=teal:s=60x40:d=1','-c:v','libx264',movie]);
    const video = await readFile(movie);
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const receiptId = digest(still);
    const requestId = randomUUID();
    const name = receiptId + '-' + requestId + '.json';
    await writeFile(join(queue,name), JSON.stringify({
      receiptId, requestId, deviceId:'test', deviceName:'Test', albumPaths:[],
      exportedPaths:['pair.jpg','pair.mov'], resources:[
        {role:'live-photo',bytes:still.length,sha256:receiptId},
        {role:'live-video',bytes:video.length,sha256:digest(video)},
      ],
    }));
    const early = await retry.runWatcherNow(id,{isAutoTrigger:true});
    assert.equal(early.deferred,true);
    assert.ok(!(await readdir(join(queue,'acks'))).includes(name));
    await writeFile(join(inbox,'pair.jpg'),still);
    const wrong = Buffer.from(video);
    wrong[wrong.length-1] ^= 1;
    for (const data of [null,video.subarray(0,video.length >> 1),wrong]) {
      if (data) await writeFile(join(inbox,'pair.mov'),data);
      const run = await retry.runWatcherNow(id,{isAutoTrigger:true});
      assert.equal(run.importedCount,0);
      assert.equal(run.deferred,true);
      assert.deepEqual(await readFile(join(inbox,'pair.jpg')),still);
      assert.ok((await readdir(queue)).includes(name));
    }
    await writeFile(join(inbox,'pair.mov'),video);
    const run = await retry.runWatcherNow(id,{isAutoTrigger:true});
    assert.equal(run.importedCount,1);
    assert.equal(run.errorCount,0);
    assert.equal(JSON.parse(await readFile(join(queue,'acks',name),'utf8')).ingestStatus,'imported');
    assert.deepEqual(await readFile(join(library,'pair.jpg')),still);
    assert.deepEqual(await readFile(join(library,'pair.mov')),video);
    assert.equal(db.prepare('SELECT count(*) n FROM media WHERE live_photo_rel_path IS NOT NULL').get()?.n,1);
  });
});

test('iPhone handoff correlates the imported object, adds nested albums, and acknowledges metadata-only updates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumina-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = join(root, 'Library');
  const inbox = join(root, 'Inbox');
  const queue = join(inbox, TRANSFER_QUEUE);
  const acks = join(queue, 'acks');
  await mkdir(library);
  await mkdir(acks, { recursive: true });
  const cfg = createConfig({ dataDir: join(root, 'db'), port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const manager = new AutoIngestManager(db, cfg, scanner, { minFileAgeMs: 0 });
  t.after(async () => { await manager.stopAll(); await scanner.stopAll(); db.close(); });
  db.prepare(`INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Library',?,?,?)`)
    .run(library, rootIdentity(library), new Date().toISOString());
  const watcher = manager.createWatcher({ targetLibraryId: 1, sourcePath: inbox, enabled: false, structureMode: 'flat' });
  const photo = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const sha256 = createHash('sha256').update(photo).digest('hex');
  const receiptId = createHash('sha256').update('photo').digest('hex');
  const file = 'IMG_2222.jpg';
  const unit = { role: 'photo', sha256, bytes: photo.length };
  async function enqueue(albumPaths: string[], attributes = {}, receipt = receiptId) {
    const requestId = randomUUID();
    const name = receipt + '-' + requestId + '.json';
    const manifest = {
      receiptId: receipt, requestId, deviceId: 'phone-id', deviceName: 'Fixture', favorite: true, syntheticOnly: true,
      backupVerified: true, albumPaths, resources: [unit], exportedPaths: [file], ...attributes,
    };
    assert.equal(watchIgnored(inbox, join(queue, name)), false);
    assert.equal(watchIgnored(inbox, join(acks, name)), true);
    await writeFile(join(queue, name), JSON.stringify(manifest));
    return name;
  }
  const ack = async (name: string) => JSON.parse(await readFile(join(acks, name), 'utf8')).ingestStatus;
  await writeFile(join(inbox, file), photo);
  const first = await enqueue(['家庭/旅行', '家庭/精选']);
  const imported = await manager.runWatcherNow(watcher.id);
  assert.equal(imported.importedCount, 1);
  assert.equal(imported.errorCount, 0, imported.errors.join(' '));
  assert.equal(await ack(first), 'imported');
  assert.equal(db.prepare('SELECT is_favorite FROM media').get()?.is_favorite, 1);
  const albums = () => db.prepare(`SELECT a.name FROM albums a JOIN album_media am ON am.album_id=a.id
     JOIN albums p ON p.id=a.parent_id WHERE p.name='家庭' ORDER BY a.name`).all().map(x => x.name);
  assert.deepEqual(albums(), ['旅行','精选'].sort());
  const history = () => db.prepare("SELECT * FROM transfer_history WHERE source='iphone' AND device_id='phone-id'").all();
  assert.equal(history().length, 1);
  assert.equal(history()[0].backup_verified, 0, 'test receipt must not claim a real secondary backup');

  const update = await enqueue(['家庭/旅行','家庭/精选','家庭/节日']);
  assert.equal((await manager.runWatcherNow(watcher.id)).importedCount, 0);
  assert.equal(await ack(update), 'imported');
  assert.deepEqual(albums(), ['旅行','精选','节日'].sort());
  assert.equal(history().length, 1, 'a metadata update must not add a second history row');
  assert.deepEqual(await readdir(queue), ['acks']);

  await t.test('a metadata-only request must not confirm a missing or replaced original', async () => {
    const original = join(library, file);
    const saved = join(root, 'original.jpg');
    await rename(original, saved);
    const states: string[] = [];
    try {
      for (const replaced of [false, true]) {
        if (replaced) await writeFile(original, Buffer.alloc(photo.length));
        const stale = await enqueue(['家庭/已失效']);
        await manager.runWatcherNow(watcher.id);
        states.push(await ack(stale));
      }
    } finally {
      await rename(saved, original);
    }
    assert.deepEqual(states, ['failed', 'failed']);
    assert.deepEqual(albums(), ['旅行','精选','节日'].sort());
  });

  const wrong = await enqueue(['家庭/错误'], { resources:[{ ...unit, sha256:'a'.repeat(64) }] });
  assert.equal((await manager.runWatcherNow(watcher.id)).errorCount, 1);
  assert.equal(await ack(wrong), 'failed');
  assert.deepEqual(albums(), ['旅行','精选','节日'].sort());

  const duplicate = await enqueue(['家庭/纪念'], { deviceId:'other' });
  await writeFile(join(inbox, file), photo);
  const result = await manager.runWatcherNow(watcher.id);
  assert.equal(result.duplicateCount, 1);
  assert.equal(await ack(duplicate), 'duplicate');
  assert.equal(db.prepare('SELECT count(*) AS count FROM media').get()?.count, 1);
  assert.deepEqual(albums(), ['旅行','精选','节日','纪念'].sort());

  await t.test('a new phone request still receives its acknowledgement if the acknowledgement directory is absent', async () => {
    await rename(acks, join(root, 'previous-acks'));
    const other = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'blue' } }).jpeg().toBuffer();
    const otherName = 'IMG_3333.jpg';
    await writeFile(join(inbox, otherName), other);
    const request = await enqueue(['家庭/新照片'], {
      exportedPaths: [otherName],
      resources: [{ ...unit, bytes: other.length, sha256: createHash('sha256').update(other).digest('hex') }],
    }, createHash('sha256').update('other').digest('hex'));
    await writeFile(acks, 'Directory not available');
    await assert.rejects(manager.runWatcherNow(watcher.id), /回执目录不可用/);
    assert.deepEqual(await readFile(join(inbox, otherName)), other);
    await rename(acks, join(root, 'obstruction'));
    const next = await manager.runWatcherNow(watcher.id);
    assert.equal(next.importedCount, 1);
    assert.equal(await ack(request), 'imported');
    assert.deepEqual(await readdir(queue), ['acks']);
    assert.ok(albums().includes('新照片'));
  });

  await t.test('a failed album update can be retried after a phone original has already been moved', async () => {
    const name = 'IMG_4444.jpg';
    const image = await sharp({ create: { width: 60, height: 42, channels: 3, background: 'yellow' } }).jpeg().toBuffer();
    const receipt = createHash('sha256').update('retry').digest('hex');
    const request = () => enqueue(['家庭/稍后同步', '家庭/暂不可用'], {
      exportedPaths: [name],
      resources: [{ ...unit, bytes: image.length, sha256: createHash('sha256').update(image).digest('hex') }],
    }, receipt);
    await writeFile(join(inbox, name), image);
    const first = await request();
    db.exec(`CREATE TEMP TRIGGER reject_album BEFORE INSERT ON albums WHEN NEW.name='暂不可用'
      BEGIN SELECT RAISE(ABORT, 'album temporarily unavailable'); END`);
    try {
      const failed = await manager.runWatcherNow(watcher.id);
      assert.equal(failed.importedCount, 1);
      assert.equal(failed.errorCount, 1);
      assert.equal(await ack(first), 'failed');
      assert.ok(!albums().includes('稍后同步'));
    } finally {
      db.exec('DROP TRIGGER reject_album');
    }
    assert.deepEqual(await readFile(join(library, name)), image);
    assert.ok(!(await readdir(inbox)).includes(name));
    const retry = await request();
    const result = await manager.runWatcherNow(watcher.id);
    assert.equal(result.importedCount, 0);
    assert.equal(await ack(retry), 'imported');
    assert.equal(result.errorCount, 0);
    assert.ok(albums().includes('稍后同步') && albums().includes('暂不可用'));
    assert.equal(db.prepare('SELECT count(*) AS n FROM media WHERE filename=?').get(name)?.n, 1);
  });
});
