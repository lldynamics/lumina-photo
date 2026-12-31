// Standalone synthetic integration: node nas/bridge-check.mjs /path/to/photo/server
// Uses the checked-out photo project's local tsx and sharp dependencies.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {receiver} from './server.mjs';

if (!process.argv[2]) throw new Error('Pass the local photo/server directory');
const project = resolve(process.argv[2]);
const local = createRequire(join(project,'package.json'));
const sharp = local('sharp');
await import(pathToFileURL(local.resolve('tsx/esm')).href);
const src = name => import(pathToFileURL(join(project,'src',name+'.ts')).href);
const {createConfig,ensureDataDirs} = await src('config');
const {openDatabase} = await src('db/connection');
const {initSchema} = await src('db/schema');
const {AutoIngestManager} = await src('media/autoIngest');
const {rootIdentity} = await src('media/libraryRoots');
const {ScanManager} = await src('media/scanner');
const {exiftool} = await src('media/metadata');

process.env.LUMINA_TRANSFER_INBOX_KEY = randomUUID();
const root = await mkdtemp(join(tmpdir(),'lumina-bridge-check-'));
const [primary,backup,exportDir,library,dataDir] =
  ['primary','backup','inbox','library','data'].map(dir => join(root,dir));
let server, manager, db, scanner;
try {
  await Promise.all([primary,backup,exportDir,library].map(dir => mkdir(dir,{recursive:true})));
  const cfg = createConfig({dataDir,port:0,allowedRoots:[root]});
  ensureDataDirs(cfg);
  db = openDatabase(cfg.dbPath);
  initSchema(db);
  scanner = new ScanManager(db,cfg);
  const token = randomUUID();
  db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Fixture',?,?,?)")
    .run(library,rootIdentity(library),new Date().toISOString());
  // The receiver creates its queue before the main watcher starts.
  const targetLabel = createHash('sha256').update(JSON.stringify([1,1,''])).digest('hex');
  server = await receiver({primary,backup,exportDir,token,syntheticOnly:true,targetLabel});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  manager = new AutoIngestManager(db,cfg,scanner,{minFileAgeMs:100,settleDelayMs:200,awaitWriteStabilityMs:100});
  const watcher = manager.createWatcher({targetLibraryId:1,sourcePath:exportDir,enabled:true,structureMode:'flat'});
  assert.equal(watcher.id,1);
  const send = async (path,body,method = body ? 'POST' : 'GET') => {
    const res = await fetch('http://127.0.0.1:'+server.address().port+'/v1/'+path,{
      headers:{Authorization:'Bearer '+token},method,body:Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    assert.ok(res.ok, path+' HTTP '+res.status);
    return res.json();
  };
  assert.equal((await manager.receiverSetup(watcher.id)).state,'unseen');
  const status = await send('status');
  assert.equal(status.targetBound,true);
  assert.equal(status.independentFilesystem,false);
  const setup = await manager.receiverSetup(watcher.id);
  assert.equal(setup.state,'matched');
  assert.equal(setup.syntheticOnly,true);
  const inboxKey = process.env.LUMINA_TRANSFER_INBOX_KEY;
  try {
    process.env.LUMINA_TRANSFER_INBOX_KEY = randomUUID();
    assert.equal((await manager.receiverSetup(watcher.id)).state,'unavailable');
  } finally { process.env.LUMINA_TRANSFER_INBOX_KEY = inboxKey; }
  const data = await sharp({create:{width:64,height:64,channels:3,background:'blue'}}).jpeg().toBuffer();
  const sha256 = createHash('sha256').update(data).digest('hex');
  const item = {filename:'phone.jpg',deviceId:'iphone-fixture',deviceName:'Fixture',favorite:true,
    albumPaths:['家庭/旅行','家庭/精选'],resources:[{sha256,bytes:data.length,role:'photo'}]};
  const expectImported = async receipt => {
    let observed = receipt;
    for (let i=0; i<100 && observed.ingestStatus==='pending'; i++) {
      await wait(100);
      observed = await send('receipts/'+receipt.receiptId);
    }
    assert.equal(observed.ingestStatus,'imported',JSON.stringify(manager.listWatchers()));
  };

  await send('objects/'+sha256,data,'PUT');
  const first = await send('items/commit',item);
  await expectImported(first);
  const second = await send('items/commit',{...item,albumPaths:[...item.albumPaths,'家庭/新相册']});
  assert.equal(first.receiptId,second.receiptId);
  await expectImported(second);
  assert.equal(db.prepare('SELECT count(*) AS count FROM media WHERE is_favorite=1').get().count,1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM album_media').get().count,3);
  assert.equal(db.prepare("SELECT count(*) AS count FROM transfer_history WHERE source='iphone' AND status='success'").get().count,1);
  console.log('Verified synthetic receiver, watcher, original, favorite, 3 album links, history and 2 correlated receipts.');
  // Both receiver copies survive a later gallery-side trash/removal. A past
  // ACK must not let that item pass fresh automatic-space-release verification.
  await writeFile(join(backup,'objects',sha256),data);
  const proof = () => send('verify',{resources:item.resources});
  db.prepare('UPDATE media SET full_hash=NULL').run();
  let verdict = await proof();
  assert.equal(db.prepare('SELECT full_hash FROM media').get().full_hash,sha256);
  assert.equal(verdict.backupVerified,true);
  assert.equal(verdict.catalogVerified,true);
  assert.equal(verdict.cleanupEligible,false,'synthetic fixture never permits deletion');
  const row = db.prepare('SELECT id,rel_path FROM media WHERE full_hash=?').get(sha256);
  assert.ok(row);
  db.prepare('UPDATE media SET deleted_at=? WHERE id=?').run(new Date().toISOString(),row.id);
  verdict = await proof();
  assert.equal(verdict.backupVerified,true);
  assert.equal(verdict.catalogVerified,false);
  assert.equal((await send('receipts/'+first.receiptId)).ingestStatus,'imported','historic ACK alone is not current proof');
  db.prepare('UPDATE media SET deleted_at=NULL,missing_since=? WHERE id=?').run(new Date().toISOString(),row.id);
  assert.equal((await proof()).catalogVerified,false);
  db.prepare('UPDATE media SET missing_since=NULL WHERE id=?').run(row.id);
  assert.equal((await proof()).catalogVerified,true);
  const original=join(library,row.rel_path);
  const actual=await readFile(original);
  const changed=Buffer.from(actual); changed[changed.length-1] ^= 1;
  await writeFile(original,changed);
  assert.equal((await proof()).catalogVerified,false,'same length changed gallery file cannot authorize cleanup');
  await writeFile(original,actual);
  assert.equal((await proof()).catalogVerified,true);
  db.prepare('UPDATE ingest_watchers SET target_folder_path=? WHERE id=?').run('Changed',watcher.id);
  assert.equal((await proof()).catalogVerified,false,'target rebind invalidates live membership proof');
  db.prepare('UPDATE ingest_watchers SET target_folder_path=? WHERE id=?').run('',watcher.id);
  assert.equal((await proof()).catalogVerified,true);
  console.log('Verified live catalog proof and refusal for trashed, missing, changed or rebound gallery items despite intact receiver copies and historical ACK.');
  const resources = [];
  for (const [role,background] of [['photo','red'],['adjusted-photo','green'],['adjustment-base-photo','yellow'],['adjustment-data',null]]) {
    const bytes = background ? await sharp({create:{width:72,height:54,channels:3,background}}).jpeg().toBuffer() : Buffer.from('<plist/>');
    const hash = createHash('sha256').update(bytes).digest('hex');
    await send('objects/'+hash,bytes,'PUT');
    resources.push({role,sha256:hash,bytes:bytes.length,filename:background ? 'edit.jpg' : 'edit.aae'});
  }
  const envelope = Buffer.from([0x00,0x02,0xFE,0x05,0x10]);
  const attachmentHash = createHash('sha256').update(envelope).digest('hex');
  await send('objects/'+attachmentHash,envelope,'PUT');
  resources.push({role:'sidecar',sha256:attachmentHash,bytes:envelope.length,filename:'edit.com.apple.photos.apple-adjustment-envelope.bin'});
  const edited = await send('items/commit',{...item,filename:'edit.jpg',resources});
  assert.equal(edited.exportedPaths.length,5);
  assert.ok(edited.exportedPaths[2].endsWith('.lumina-base'));
  assert.ok(edited.exportedPaths[4].endsWith('_sidecar.bin'));
  await expectImported(edited);
  assert.deepEqual(await readFile(join(exportDir,edited.exportedPaths[4])),envelope);
  assert.equal(db.prepare('SELECT count(*) AS count FROM media').get().count,3);
  assert.equal(db.prepare('SELECT count(*) AS count FROM media WHERE full_hash=?').get(resources[2].sha256).count,0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM media WHERE full_hash=?').get(attachmentHash).count,0);
  console.log('Verified edited original and render with archived base, adjustment data and separate binary attachment.');
  db.prepare('DELETE FROM media WHERE id=?').run(row.id);
  assert.equal((await proof()).catalogVerified,false,'purged catalog row cannot authorize cleanup despite intact receiver copies');
  console.log('Verified purged catalog row remains ineligible.');
  const still = await sharp({create:{width:60,height:40,channels:3,background:'teal'}}).jpeg().toBuffer();
  const movie = join(root,'synthetic-live.mov');
  const {FFMPEG_BIN} = await src('media/videoPipeline');
  await promisify(execFile)(FFMPEG_BIN,['-loglevel','error','-f','lavfi','-i','color=teal:s=60x40:d=1','-c:v','libx264',movie]);
  const motion = await readFile(movie);
  const liveParts = [still,motion].map((bytes,index) => ({sha256:createHash('sha256').update(bytes).digest('hex'),
    bytes:bytes.length,role:index ? 'live-video' : 'live-photo',filename:index ? 'live.mov' : 'live.jpg'}));
  for (const [i,part] of liveParts.entries()) {
    const bytes = [still,motion][i];
    await send('objects/'+part.sha256,bytes,'PUT');
    await writeFile(join(backup,'objects',part.sha256),bytes);
  }
  const live = await send('items/commit',{...item,filename:'live.jpg',resources:liveParts});
  await expectImported(live);
  const liveProof = () => send('verify',{resources:liveParts});
  assert.equal((await liveProof()).catalogVerified,true);
  const liveRow = db.prepare('SELECT id,live_photo_rel_path FROM media WHERE full_hash=?').get(liveParts[0].sha256);
  assert.ok(liveRow?.live_photo_rel_path);
  const motionPath = join(library,liveRow.live_photo_rel_path);
  const savedMotion = await readFile(motionPath);
  const changedMotion = Buffer.from(savedMotion); changedMotion[changedMotion.length-1] ^= 1;
  await writeFile(motionPath,changedMotion);
  const liveVerdict = await liveProof();
  assert.equal(liveVerdict.backupVerified,true);
  assert.equal(liveVerdict.catalogVerified,false,'changed motion cannot authorize the still alone');
  await writeFile(motionPath,savedMotion);
  assert.equal((await liveProof()).catalogVerified,true);
  console.log('Verified Live Photo uses both current gallery resources as one exact catalog binding.');
  const batch=await send('verify/batch',{items:[{resources:item.resources},{resources:liveParts}]});
  assert.deepEqual(batch.items.map(item=>[item.backupVerified,item.catalogVerified,item.cleanupEligible]),
    [[true,false,false],[true,true,false]]);
  console.log('Verified ordered batch proof preserves purged rejection and current Live Photo success.');
  await rm(original);
  const redelivered = await send('items/commit',{...item,albumPaths:[...item.albumPaths,'家庭/新相册']});
  assert.equal(redelivered.receiptId,second.receiptId);
  assert.notEqual(redelivered.committedAt,second.committedAt);
  await expectImported(redelivered);
  assert.equal((await proof()).catalogVerified,true);
  console.log('Verified explicit redelivery after the catalog binding was purged.');
} finally {
  server?.closeAllConnections();
  server?.close();
  await manager?.stopAll();
  await scanner?.stopAll();
  db?.close();
  await exiftool.end();
  await rm(root,{recursive:true,force:true});
}
