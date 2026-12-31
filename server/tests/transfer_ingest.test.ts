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
import { answerTransferProof, TRANSFER_QUEUE, watchIgnored } from '../src/media/transferIngest.js';
import { ImportSource } from '../src/media/importSource.js';
import { diskSpace } from '../src/services/diskSpace.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';

import { MAX_PROOF_MS, signTransfer, validTransfer } from '../../mobile/nas/transferSigning.mjs';
import { receiverTarget } from '../src/media/receiverSetup.js';

process.env.LUMINA_TRANSFER_INBOX_KEY = randomUUID();
const delivery = (id: number, targetLibraryId: number, payload: object) => JSON.stringify(signTransfer('delivery',{
  metadataOnly:false, targetLabel:receiverTarget({id,targetLibraryId,targetFolderPath:''}), ...payload,
}));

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
    await writeFile(join(queue,name),delivery(id,1,{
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
    const exportedPaths = ['original.jpg', 'original_adjusted-photo.jpg', 'original.lumina-base', 'original.aae'];
    const base = await sharp({create:{width:55,height:39,channels:3,background:'gold'}}).jpeg().toBuffer();
    const metadata = Buffer.from('<plist/>');
    const resources = [...photos,base,metadata].map((data,index) => ({
      role:['photo','adjusted-photo','adjustment-base-photo','adjustment-data'][index], sha256:digest(data), bytes:data.length,
    }));
    const request = { receiptId, requestId, deviceId:'test', deviceName:'Test', albumPaths:['Edited'], favorite:true,
      resources, exportedPaths };
    await writeFile(join(queue,name),delivery(id,1,request));
    await writeFile(join(inbox,exportedPaths[0]),photos[0]);
    await writeFile(join(inbox,exportedPaths[2]),base);
    await writeFile(join(inbox,exportedPaths[3]),metadata);
    const incomplete = await retry.runWatcherNow(id);
    assert.equal(incomplete.importedCount,1,JSON.stringify(incomplete.errors));
    assert.ok(incomplete.deferredReason);
    assert.equal(incomplete.errorCount,0);
    assert.equal(db.prepare('SELECT count(*) n FROM transfer_ingest_bindings WHERE receipt=?').get(receiptId)?.n,1);
    assert.equal(db.prepare('SELECT status FROM transfer_history WHERE receipt=?').get(receiptId)?.status,'partial');
    assert.equal(db.prepare('SELECT imported FROM transfer_history WHERE receipt=?').get(receiptId)?.imported,1);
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
    await writeFile(join(queue,update),delivery(id,1,{...request, metadataOnly:true, requestId:changed, albumPaths:['Edited','Trip']}));
    assert.equal((await retry.runWatcherNow(id)).importedCount,0);
    assert.equal(JSON.parse(await readFile(join(queue,'acks',update),'utf8')).ingestStatus,'imported');
    assert.equal(db.prepare('SELECT imported FROM transfer_history WHERE receipt=?').get(receiptId)?.imported,2);
    assert.equal(db.prepare("SELECT count(*) n FROM media m JOIN album_media a ON a.media_id=m.id JOIN albums b ON b.id=a.album_id WHERE m.is_favorite=1 AND b.name IN ('Edited','Trip')").get()?.n,4);
    assert.equal(db.prepare("SELECT count(*) n FROM transfer_history WHERE source='inbox' AND imported>0").get()?.n,0);
    assert.deepEqual(await readFile(join(inbox,exportedPaths[2])),base);
    assert.deepEqual(await readFile(join(inbox,exportedPaths[3])),metadata);
    assert.equal((await readdir(library)).some(name=>name.startsWith('.lumina-transfer-recovery-')),false);
    assert.equal(db.prepare('SELECT count(*) n FROM media WHERE full_hash=?').get(digest(base))?.n,0);
  });

  await t.test('a JPEG and RAW pair acknowledges both originals once and keeps both album assignments', async () => {
    // The mixed delivery intentionally leaves a duplicate in its inbox.
    // Keep that watcher separate from the empty-inbox and Live Photo cases.
    const inbox = join(root, 'RawInbox');
    const queue = join(inbox, TRANSFER_QUEUE);
    const library = join(root, 'RawLibrary');
    await mkdir(queue, { recursive: true });
    await mkdir(library);
    db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(2,'Raw',?,?,'now')")
      .run(library, rootIdentity(library));
    const { id } = retry.createWatcher({targetLibraryId: 2, sourcePath: inbox, enabled: false, structureMode: 'flat'});
    const jpeg = await sharp({create:{width:128,height:96,channels:3,background:'teal'}}).jpeg().toBuffer();
    const raw = await readFile(new URL('./fixtures/synthetic.dng', import.meta.url));
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const receiptId = digest(jpeg);
    const requestId = randomUUID();
    const name = receiptId + '-' + requestId + '.json';
    const exportedPaths = ['capture.jpg', 'capture.dng'];
    const resources = [jpeg, raw].map((data, index) => ({
      role: index ? 'raw-photo' : 'photo', sha256: digest(data), bytes: data.length,
    }));
    await writeFile(join(queue, name), delivery(id,2,{ receiptId, requestId, deviceId: 'test', deviceName: 'Test',
      albumPaths: ['RAW'], favorite: true, resources, exportedPaths }));
    await writeFile(join(inbox, exportedPaths[0]), jpeg);
    await writeFile(join(inbox, exportedPaths[1]), raw);
    const complete = await retry.runWatcherNow(id);
    assert.equal(complete.importedCount, 2, JSON.stringify(complete.errors));
    assert.equal(JSON.parse(await readFile(join(queue, 'acks', name), 'utf8')).ingestStatus, 'imported');
    assert.equal((await retry.runWatcherNow(id)).importedCount, 0);
    await scanner.queueLibraryScan(2);
    assert.equal(db.prepare('SELECT count(*) n FROM transfer_ingest_bindings WHERE receipt=?').get(receiptId)?.n, 2);
    const rows = db.prepare(`SELECT m.filename,m.is_favorite FROM media m JOIN album_media a ON m.id=a.media_id
      JOIN albums b ON b.id=a.album_id WHERE b.name='RAW' ORDER BY m.filename`).all();
    assert.deepEqual(rows.map(r => [r.filename, r.is_favorite]), [['capture.dng', 1], ['capture.jpg', 1]]);
    assert.deepEqual(await readFile(join(library, exportedPaths[1])), raw);
    const history = db.prepare('SELECT imported,bytes FROM transfer_history WHERE receipt=?').all(receiptId);
    assert.deepEqual(history.map(r => [r.imported, r.bytes]), [[2, jpeg.length + raw.length]]);

    const second = await sharp(jpeg).negate().jpeg().toBuffer();
    const nextId = digest(second);
    const nextRequest = randomUUID();
    const nextName = nextId + '-' + nextRequest + '.json';
    await writeFile(join(queue, nextName), delivery(id,2,{ receiptId: nextId, requestId: nextRequest,
      deviceId: 'test', deviceName: 'Test', albumPaths: ['RAW'], favorite: true,
      resources: [{ role: 'photo', sha256: nextId, bytes: second.length }, resources[1]],
      exportedPaths: ['second.jpg', 'second.dng'] }));
    await writeFile(join(inbox, 'second.jpg'), second);
    await writeFile(join(inbox, 'second.dng'), raw);
    const mixed = await retry.runWatcherNow(id);
    assert.equal(mixed.importedCount, 1, JSON.stringify(mixed.errors));
    assert.equal(JSON.parse(await readFile(join(queue, 'acks', nextName), 'utf8')).ingestStatus, 'imported');
    const mixedHistory = db.prepare('SELECT imported,duplicates,bytes FROM transfer_history WHERE receipt=?').all(nextId);
    assert.deepEqual(mixedHistory.map(r => [r.imported, r.duplicates, r.bytes]), [[1, 1, second.length]]);
    assert.deepEqual(await readFile(join(inbox, 'second.dng')), raw);
    assert.equal((await retry.runWatcherNow(id)).importedCount, 0);
    assert.equal(retry.getWatcher(id)?.totalImported, 3);
  });

  await t.test('independent phone receipts override same-stem Live Photo inference, even after a rescan', async () => {
    const still = await sharp({create:{width:60,height:40,channels:3,background:'plum'}}).jpeg().toBuffer();
    const movie = join(root,'independent.mov');
    await promisify(execFile)(FFMPEG_BIN,['-loglevel','error','-f','lavfi','-i','color=gray:s=60x40:d=1','-c:v','libx264',movie]);
    const requests: string[] = [];
    for (const [file,data,role] of [['IMG_123.jpg',still,'photo'],['IMG_123.mov',await readFile(movie),'video']] as const) {
      const receiptId = createHash('sha256').update(data).digest('hex');
      const requestId = randomUUID();
      const name = receiptId + '-' + requestId + '.json';
      requests.push(name);
      await writeFile(join(inbox,file),data);
      await writeFile(join(queue,name),delivery(id,1,{
        receiptId,requestId,deviceId:'test',deviceName:'Test',albumPaths:[],exportedPaths:[file],
        resources:[{role,bytes:data.length,sha256:receiptId}],
      }));
    }
    const run = await retry.runWatcherNow(id);
    assert.equal(run.importedCount,2,JSON.stringify(run));
    for (const name of requests) assert.equal(JSON.parse(await readFile(join(queue,'acks',name),'utf8')).ingestStatus,'imported');
    await scanner.queueLibraryScan(1);
    assert.equal(db.prepare("SELECT count(*) n FROM media WHERE filename LIKE 'IMG_123.%' AND live_photo_rel_path IS NULL").get()?.n,2);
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
    await writeFile(join(queue,name), delivery(id,1,{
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

  await t.test('MP4 phone delivery and a fresh catalog proof recover a lazy Live Photo fingerprint', async () => {
    const still = await sharp({create:{width:64,height:48,channels:3,background:'pink'}}).jpeg().toBuffer();
    const movie = join(inbox,'motion.mp4');
    await promisify(execFile)(FFMPEG_BIN,['-loglevel','error','-f','lavfi','-i','color=pink:s=64x48:d=1','-c:v','libx264',movie]);
    await writeFile(join(inbox,'motion.jpg'),still);
    const resources = [still,await readFile(movie)].map((data,i) => ({
      role: i ? 'live-video' : 'live-photo', bytes:data.length, sha256:createHash('sha256').update(data).digest('hex'),
    }));
    const receiptId = resources[0].sha256;
    const requestId = randomUUID();
    const name = receiptId + '-' + requestId + '.json';
    await writeFile(join(queue,name),delivery(id,1,{receiptId,requestId,deviceId:'test',deviceName:'Test',
      albumPaths:[],resources,exportedPaths:['motion.jpg','motion.mp4']}));
    const result = await retry.runWatcherNow(id,{isAutoTrigger:true});
    assert.equal(result.importedCount,1,JSON.stringify(result.errors));
    assert.equal(JSON.parse(await readFile(join(queue,'acks',name),'utf8')).ingestStatus,'imported');
    await scanner.queueLibraryScan(1);
    const media = db.prepare("SELECT id FROM media WHERE rel_path='motion.jpg' AND live_photo_rel_path='motion.mp4'").get();
    assert.ok(media);
    db.prepare('UPDATE media SET full_hash=NULL WHERE id=?').run(media.id);
    db.prepare('DELETE FROM live_fingerprints WHERE media_id=?').run(media.id);
    const proofName = 'proof-' + requestId + '.json';
    const proof = signTransfer('proof',{requestId,expiresAt:Date.now()+60000,groups:[resources],
      targetLabel:receiverTarget({id,targetLibraryId:1,targetFolderPath:''})});
    await writeFile(join(queue,proofName),JSON.stringify(proof));
    await using source = new ImportSource(inbox);
    assert.equal(await answerTransferProof(db,source,id,1,'',proofName,() => true),true);
    const response = JSON.parse(await readFile(join(queue,proofName),'utf8'));
    assert.equal(validTransfer('proof-reply',response),true);
    assert.deepEqual(response.catalogVerified,[true]);
    assert.equal(db.prepare('SELECT full_hash FROM media WHERE id=?').get(media.id)?.full_hash,receiptId);
    assert.equal(db.prepare('SELECT motion_hash FROM live_fingerprints WHERE media_id=?').get(media.id)?.motion_hash,resources[1].sha256);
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
  const cfg = createConfig({ dataDir: join(root, 'db'), port: 0, allowedRoots: [root] });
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
    await writeFile(join(queue, name), delivery(watcher.id,1,manifest));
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
     JOIN albums p ON p.id=a.parent_id WHERE p.parent_id IS NULL AND p.name='家庭' ORDER BY a.name`).all().map(x => x.name);
  assert.deepEqual(albums(), ['旅行','精选'].sort());
  const roots = () => db.prepare('SELECT name FROM albums WHERE parent_id IS NULL ORDER BY name').all().map(x => x.name);
  assert.deepEqual(roots(), ['家庭']);
  const history = () => db.prepare("SELECT * FROM transfer_history WHERE source='iphone' AND device_id='phone-id'").all();
  assert.equal(history().length, 1);
  assert.equal(history()[0].backup_verified, 0, 'test receipt must not claim a real secondary backup');

  db.prepare('UPDATE media SET full_hash=NULL').run();
  const update = await enqueue(['家庭/旅行','家庭/精选','家庭/节日'], {metadataOnly:true});
  assert.equal((await manager.runWatcherNow(watcher.id)).importedCount, 0);
  assert.equal(await ack(update), 'imported');
  assert.equal(db.prepare('SELECT full_hash FROM media').get()?.full_hash,sha256);
  assert.deepEqual(albums(), ['旅行','精选','节日'].sort());
  assert.equal(history().length, 1, 'a metadata update must not add a second history row');
  assert.deepEqual(await readdir(queue), ['acks']);

  await t.test('catalog proofs allow bounded clock skew but reject stale or unauthenticated requests', async () => {
    await using source = new ImportSource(inbox);
    for (const [ttl,authenticated,expected] of [
      [MAX_PROOF_MS + 10000,true,true],[-5000,true,true],[-30000,true,false],[60000,false,false],
    ] as const) {
      const requestId = randomUUID();
      const name = 'proof-' + requestId + '.json';
      const body = {requestId,expiresAt:Date.now()+ttl,groups:[[unit]],targetLabel:receiverTarget(watcher)};
      await writeFile(join(queue,name),JSON.stringify(authenticated ? signTransfer('proof',body) : body));
      assert.equal(await answerTransferProof(db,source,watcher.id,1,'',name,() => true),expected);
      const reply = JSON.parse(await readFile(join(queue,name),'utf8'));
      if (expected) {
        assert.ok(validTransfer('proof-reply',reply));
        assert.deepEqual(reply.catalogVerified,[true]);
      } else assert.equal(reply.catalogVerified,undefined);
      await rm(join(queue,name));
    }
  });

  await t.test('a metadata-only request for a purged binding fails and retires', async () => {
    const name = await enqueue([], {metadataOnly:true},'9'.repeat(64));
    const run = await manager.runWatcherNow(watcher.id);
    assert.equal(run.errorCount,1);
    assert.equal(await ack(name),'failed');
    assert.ok(!(await readdir(queue)).includes(name));
  });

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

  await t.test('top-level phone albums stay isolated from manual top-level albums with the same name', async () => {
    const now = new Date().toISOString();
    const manualId = Number(db.prepare(
      'INSERT INTO albums (name, description, parent_id, created_at, updated_at) VALUES (?, NULL, NULL, ?, ?)',
    ).run('日常', now, now).lastInsertRowid);
    const name = 'IMG_5555.jpg';
    const image = await sharp({ create: { width: 56, height: 40, channels: 3, background: 'green' } }).jpeg().toBuffer();
    const sha = createHash('sha256').update(image).digest('hex');
    const receipt = createHash('sha256').update('isolated-root').digest('hex');
    await writeFile(join(inbox, name), image);
    const reqName = await enqueue(['日常'], {
      exportedPaths: [name],
      resources: [{ ...unit, bytes: image.length, sha256: sha }],
    }, receipt);
    const res = await manager.runWatcherNow(watcher.id);
    assert.equal(res.importedCount, 1);
    assert.equal(res.errorCount, 0, res.errors.join(' '));
    assert.equal(await ack(reqName), 'imported');
    const mediaRow = db.prepare('SELECT id FROM media WHERE filename = ?').get(name) as { id: number | bigint } | undefined;
    assert.ok(mediaRow);
    const dailyAlbums = db.prepare(
      'SELECT id, description, parent_id FROM albums WHERE name = ? ORDER BY id',
    ).all('日常') as Array<{ id: number | bigint; description: string | null; parent_id: number | bigint | null }>;
    assert.equal(dailyAlbums.length, 2);
    const manualRow = dailyAlbums.find(a => Number(a.id) === manualId);
    const phoneRow = dailyAlbums.find(a => Number(a.id) !== manualId);
    assert.ok(manualRow && phoneRow);
    assert.equal(manualRow.description, null);
    assert.equal(manualRow.parent_id, null);
    assert.equal(phoneRow.parent_id, null);
    assert.equal(phoneRow.description, 'Lumina 上传助手 · 收件箱 ' + watcher.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM album_media WHERE album_id = ?').get(manualId)?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM album_media WHERE album_id = ? AND media_id = ?').get(phoneRow.id, mediaRow.id)?.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM albums WHERE name = 'iPhone'").get()?.n, 0);
  });

  await t.test('an upgraded watcher reuses its generated iPhone hierarchy without duplicating or moving albums', async () => {
    const label = 'Lumina 上传助手 · 收件箱 ' + watcher.id;
    const insert = db.prepare("INSERT INTO albums(name,description,created_at,updated_at) VALUES('iPhone',?,'','')");
    const manual = insert.run(null).lastInsertRowid;
    const wrapper = insert.run(label).lastInsertRowid;
    db.prepare('UPDATE albums SET parent_id=? WHERE parent_id IS NULL AND description=? AND id<>?').run(wrapper, label, wrapper);
    const family = db.prepare("SELECT id FROM albums WHERE parent_id=? AND name='家庭'").get(wrapper)!.id;
    const travel = db.prepare("SELECT id FROM albums WHERE parent_id=? AND name='旅行'").get(family)!.id;
    // Recreate the schema used before top-level imports, then simulate two launches.
    if (db.prepare('PRAGMA table_info(ingest_watchers)').all().some(c => c.name === 'legacy_album_root')) {
      db.exec('ALTER TABLE ingest_watchers DROP COLUMN legacy_album_root');
    }
    db.exec('PRAGMA user_version = 0');
    initSchema(db);
    initSchema(db);
    const name = await enqueue(['家庭/旅行', '家庭/升级后']);
    const result = await manager.runWatcherNow(watcher.id);
    assert.equal(result.errorCount, 0, result.errors.join(' '));
    assert.equal(await ack(name), 'duplicate', 'the last delivery of this receipt was a duplicate');
    assert.deepEqual(db.prepare('SELECT id FROM albums WHERE parent_id IS NULL AND description=?').all(label).map(a => a.id), [wrapper]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM albums WHERE name='旅行' AND id=? AND parent_id=?").get(travel, family)?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM albums a JOIN album_media am ON a.id=am.album_id WHERE a.name='升级后' AND a.parent_id=?").get(family)?.n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM albums WHERE parent_id=?').get(manual)?.n, 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

    db.prepare("INSERT INTO shares(token,title,share_type,album_id,created_at) VALUES('fixture','旧目录','album',?,'')").run(wrapper);
    const blocked = await enqueue(['家庭/不应写入']);
    assert.equal((await manager.runWatcherNow(watcher.id)).errorCount, 1);
    assert.equal(await ack(blocked), 'failed');
    assert.equal(db.prepare("SELECT count(*) AS n FROM albums WHERE name='不应写入'").get()?.n, 0);

    // Deleting the old wrapper opts out. A real album named iPhone must stay at the top after a restart.
    db.prepare('DELETE FROM albums WHERE id=?').run(wrapper);
    assert.equal(db.prepare('SELECT legacy_album_root FROM ingest_watchers WHERE id=?').get(watcher.id)?.legacy_album_root, null);
    const fresh = await enqueue(['iPhone/私人']);
    assert.equal((await manager.runWatcherNow(watcher.id)).errorCount, 0);
    assert.equal(await ack(fresh), 'duplicate');
    initSchema(db);
    const next = await enqueue(['iPhone/私人', '日出']);
    assert.equal((await manager.runWatcherNow(watcher.id)).errorCount, 0);
    assert.equal(await ack(next), 'duplicate');
    assert.deepEqual(db.prepare('SELECT name FROM albums WHERE parent_id IS NULL AND description=? ORDER BY name').all(label).map(a => a.name), ['iPhone', '日出']);
    assert.equal(db.prepare("SELECT count(*) AS n FROM albums WHERE name='私人'").get()?.n, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });

  await t.test('mismatched targets and unsigned requests cannot become ordinary inbox imports', async () => {
    await writeFile(join(inbox,'unclaimed.jpg'),photo);
    const name = await enqueue([], {targetLabel:'f'.repeat(64),exportedPaths:['unclaimed.jpg']});
    const pending = join(queue,name);
    await assert.rejects(manager.runWatcherNow(watcher.id),/目标与当前收件箱不符/);
    const rejected = JSON.parse(await readFile(join(acks,name),'utf8'));
    assert.equal(rejected.ingestStatus,'failed');
    assert.ok(validTransfer('ack',rejected));
    const manifest = JSON.parse(await readFile(pending,'utf8'));
    manifest.targetLabel = receiverTarget(watcher);
    await writeFile(pending,JSON.stringify(manifest));
    await assert.rejects(manager.runWatcherNow(watcher.id),/清单未通过验证/);
    assert.deepEqual(await readFile(join(inbox,'unclaimed.jpg')),photo);
  });
});
