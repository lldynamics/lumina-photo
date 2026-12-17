// Standalone synthetic integration: node nas/bridge-check.mjs /path/to/photo/server
// Uses the checked-out photo project's local tsx and sharp dependencies.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {receiver} from './server.mjs';

if (!process.argv[2]) throw new Error('Pass the local photo/server directory');
const project = resolve(process.argv[2]);
const local = createRequire(join(project,'package.json'));
const sharp = local('sharp');
const {register} = local('tsx/esm/api');
const unregister = register();
const src = name => import(pathToFileURL(join(project,'src',name+'.ts')).href);
const {createConfig,ensureDataDirs} = await src('config');
const {openDatabase} = await src('db/connection');
const {initSchema} = await src('db/schema');
const {AutoIngestManager} = await src('media/autoIngest');
const {rootIdentity} = await src('media/libraryRoots');
const {ScanManager} = await src('media/scanner');
const {exiftool} = await src('media/metadata');

const root = await mkdtemp(join(tmpdir(),'lumina-bridge-check-'));
const [primary,backup,exportDir,library,dataDir] =
  ['primary','backup','inbox','library','data'].map(dir => join(root,dir));
let server, manager, db, scanner;
try {
  await Promise.all([primary,join(backup,'objects'),exportDir,library].map(dir => mkdir(dir,{recursive:true})));
  const cfg = createConfig({dataDir,port:0});
  ensureDataDirs(cfg);
  db = openDatabase(cfg.dbPath);
  initSchema(db);
  scanner = new ScanManager(db,cfg);
  const token = randomUUID();
  server = await receiver({primary,backup,exportDir,token,syntheticOnly:true});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  manager = new AutoIngestManager(db,cfg,scanner,{minFileAgeMs:100,settleDelayMs:200,awaitWriteStabilityMs:100});
  db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Fixture',?,?,?)")
    .run(library,rootIdentity(library),new Date().toISOString());
  manager.createWatcher({targetLibraryId:1,sourcePath:exportDir,enabled:true,structureMode:'flat'});
  const send = async (path,body,method = body ? 'POST' : 'GET') => {
    const res = await fetch('http://127.0.0.1:'+server.address().port+'/v1/'+path,{
      headers:{Authorization:'Bearer '+token},method,body:Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    assert.ok(res.ok, path+' HTTP '+res.status);
    return res.json();
  };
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
  const resources = [];
  for (const [role,background] of [['photo','red'],['adjusted-photo','green'],['adjustment-base-photo','yellow'],['adjustment-data',null]]) {
    const bytes = background ? await sharp({create:{width:72,height:54,channels:3,background}}).jpeg().toBuffer() : Buffer.from('<plist/>');
    const hash = createHash('sha256').update(bytes).digest('hex');
    await send('objects/'+hash,bytes,'PUT');
    resources.push({role,sha256:hash,bytes:bytes.length,filename:background ? 'edit.jpg' : 'edit.aae'});
  }
  const edited = await send('items/commit',{...item,filename:'edit.jpg',resources});
  assert.equal(edited.exportedPaths.length,4);
  assert.ok(edited.exportedPaths[2].endsWith('.lumina-base'));
  await expectImported(edited);
  assert.equal(db.prepare('SELECT count(*) AS count FROM media').get().count,3);
  assert.equal(db.prepare('SELECT count(*) AS count FROM media WHERE full_hash=?').get(resources[2].sha256).count,0);
  console.log('Verified edited original and render with archived base and adjustment data, no duplicate editing base.');
} finally {
  server?.closeAllConnections();
  server?.close();
  await manager?.stopAll();
  await scanner?.stopAll();
  db?.close();
  await exiftool.end();
  await unregister();
  await rm(root,{recursive:true,force:true});
}
