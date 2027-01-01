import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmod,link,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {checkReceiverStorage,closeReceiver,receiver} from './server.mjs';
import {openDevices} from './devices.mjs';
import {receiptIdentity} from './receipts.mjs';
import {signTransfer,validTransfer} from './transferSigning.mjs';

process.env.LUMINA_TRANSFER_INBOX_KEY='s'.repeat(48);
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const data=Buffer.from('historical synthetic upload');
const sha256=createHash('sha256').update(data).digest('hex');
const resources=[{role:'photo',bytes:data.length,sha256}];
const token='t'.repeat(44),pairingKey='p'.repeat(44),owner='a'.repeat(32),revoked='c'.repeat(32);
function credential(id) {
  const body='lb1.'+id+'.iPhone';
  return body+'.'+createHmac('sha256',pairingKey).update(body).digest('hex');
}
const write=(file,x)=>writeFile(file,JSON.stringify(x),{mode:0o600});
const read=async file=>JSON.parse(await readFile(file,'utf8'));

async function fixture(t,restoreOwner=owner) {
  const root=await mkdtemp(join(await realpath(tmpdir()),'lumina-continuity-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const primary=join(root,'p'),backup=join(root,'b'),exportDir=join(root,'inbox');
  const queue=join(exportDir,'.lumina-transfer');
  for (const dir of [join(primary,'manifests'),join(primary,'objects'),join(backup,'objects'),join(queue,'acks')]) {
    await mkdir(dir,{recursive:true,mode:0o700});
  }
  const serverId=randomUUID();
  const registry=await openDevices(primary,pairingKey);
  try {
    assert.equal(registry.authenticate('Bearer '+credential(owner)),owner);
    registry.revoke(revoked);
  } finally { registry.close(); }
  const identity=join(primary,'.transfer-server.json');
  await write(identity,{id:serverId});
  const {dev,ino}=await stat(exportDir);
  const legacyLabel='old receiver',targetLabel='b'.repeat(64);
  const legacyTargetId=digest([serverId,legacyLabel,exportDir,ino]);
  const currentTargetId=digest([serverId,targetLabel,exportDir,ino]);
  const deviceId='original phone';
  const receiptId=receiptIdentity(legacyTargetId,deviceId,resources);
  const manifest=join(primary,'manifests',receiptId+'.json');
  const requestId=randomUUID(),requestFile=receiptId+'-'+requestId+'.json';
  const old={deviceId,resources,receiptId,requestId,requestFile,restoreOwner,targetId:legacyTargetId,
    exportedPaths:['before/photo.jpg'],syntheticOnly:true};
  await write(manifest,old);
  const sourceIdentity='synthetic-'+dev+':'+ino;
  const devicePins=['a'+digest(owner),'r'+digest(revoked)];
  const signed=overrides=>signTransfer('target-continuity-v2',{
    version:2,serverId,legacyLabel,legacyTargetId,currentTargetId,targetLabel,sourceIdentity,
    manifestDigest:digest([[receiptId,digest(old)]]),devicePins,...overrides,
  });
  const continuityFile=join(root,'grant.json');
  await write(continuityFile,signed());
  await write(join(queue,'acks',requestFile),{receiptId,requestId,ingestStatus:'imported'});
  for (const dir of [primary,backup]) await writeFile(join(dir,'objects',sha256),data);
  const options={primary,backup,exportDir,targetLabel,continuityFile,token,pairingKey,syntheticOnly:true};
  async function start(overrides) {
    const service=await receiver({...options,...overrides});
    service.listen(0,'127.0.0.1');
    await once(service,'listening');
    let running=true;
    const stop=async()=>{
      if (!running) return;
      running=false;
      const closed=once(service,'close');
      closeReceiver(service);
      await closed;
    };
    t.after(stop);
    const send=(path,auth=token,body)=>fetch('http://127.0.0.1:'+service.address().port+'/v1/'+path,{
      method:body?(Buffer.isBuffer(body)?'PUT':'POST'):'GET',
      headers:{authorization:'Bearer '+auth},body:Buffer.isBuffer(body)?body:JSON.stringify(body),
    });
    return {send,stop};
  }
  async function reply(binding) {
    for (let i=0;i<200;i++) {
      const name=(await readdir(queue)).find(n=>n.startsWith('proof-'));
      if (!name) { await sleep(10); continue; }
      const file=join(queue,name);
      const query=await read(file);
      assert.ok(validTransfer('proof',query));
      assert.equal(query.targetLabel,targetLabel);
      assert.equal(query.receiptId,receiptId);
      assert.deepEqual(query.keys,[sha256]);
      await write(file,signTransfer('proof-reply',{requestId:query.requestId,requestDigest:digest(query),binding}));
      return;
    }
    assert.fail('Missing catalog revalidation');
  }
  return {options,root,identity,legacyTargetId,currentTargetId,signed,start,reply,manifest,old,queue};
}

test('continuity preflight verifies both digests, the exact identity, grant and mount before any writes',async t=>{
  const {options,identity,signed,root}=await fixture(t);
  const {continuityFile,primary,exportDir}=options;
  const previous=await readdir(primary);
  const denied=async overrides=>assert.rejects(checkReceiverStorage({...options,...overrides}),/continuity/);
  await checkReceiverStorage(options);
  const {dev,ino}=await stat(exportDir);
  for (const change of [{version:1},{legacyTargetId:'0'.repeat(64)},{currentTargetId:'0'.repeat(64)},
    {sourceIdentity:'synthetic-'+(dev+1)+':'+ino},{manifestDigest:'0'.repeat(64)},
    {serverId:randomUUID()},{extra:true},{targetLabel:'0'.repeat(64)},{legacyLabel:'new label'}]) {
    await write(continuityFile,signed(change));
    await denied();
  }
  await write(continuityFile,{...signed(),mac:'0'.repeat(64)});
  await assert.rejects(receiver(options),/continuity/);
  await write(continuityFile,signed());
  await denied({targetLabel:'1'.repeat(64)});
  await denied({exportDir:undefined});
  const key=process.env.LUMINA_TRANSFER_INBOX_KEY;
  process.env.LUMINA_TRANSFER_INBOX_KEY='e'.repeat(48);
  try { await denied(); } finally { process.env.LUMINA_TRANSFER_INBOX_KEY=key; }
  await rename(exportDir,join(root,'moved'));
  await denied({exportDir:join(root,'moved')});
  await mkdir(exportDir);
  await denied();
  await unlink(identity);
  await assert.rejects(receiver(options),/continuity/);
  assert.deepEqual((await readdir(primary)).sort(),previous.filter(n=>n!=='.transfer-server.json').sort());
});

test('a missing or altered historical manifest blocks both preflight and initialization',async t=>{
  const {options,root,manifest,old}=await fixture(t);
  const denied=async()=>{
    const before=await readdir(options.primary);
    await assert.rejects(checkReceiverStorage(options),/continuity/);
    await assert.rejects(receiver(options),/continuity/);
    assert.deepEqual(await readdir(options.primary),before);
  };
  const directory=join(options.primary,'manifests');
  await rename(directory,join(root,'saved'));
  await denied();
  await mkdir(directory,{mode:0o700});
  await denied();
  await write(manifest,{...old,restoreOwner:null});
  await denied();
  await writeFile(manifest,'{');
  await denied();
});

test('continuity never bootstraps missing object stores or drops the original pairing setup',async t=>{
  const {options,root}=await fixture(t);
  const withoutPairing={...options,pairingKey:undefined};
  await assert.rejects(checkReceiverStorage(withoutPairing),/continuity/);
  await assert.rejects(receiver(withoutPairing),/continuity/);
  for (const dir of [options.primary,options.backup]) {
    const objects=join(dir,'objects'), saved=join(root,'saved');
    await rename(objects,saved);
    await assert.rejects(checkReceiverStorage(options),/continuity/);
    await assert.rejects(receiver(options),/continuity/);
    await assert.rejects(stat(objects),{code:'ENOENT'});
    await rename(saved,objects);
  }
  await checkReceiverStorage(options);
});

test('losing or changing a historical manifest at runtime never grants a new receipt',async t=>{
  const {start,manifest,old,queue}=await fixture(t);
  const {send}=await start();
  const otherId='b'.repeat(32),other=credential(otherId);
  assert.equal((await send('objects/'+sha256,other,data)).status,200);
  const submit=()=>send('items/commit',other,{deviceId:old.deviceId,resources});
  await unlink(manifest);
  assert.equal((await submit()).status,503);
  await assert.rejects(stat(manifest),{code:'ENOENT'});
  await write(manifest,{...old,restoreOwner:otherId});
  assert.equal((await submit()).status,503);
  assert.deepEqual(await readdir(queue),['acks']);
});

test('grant requires a real private file and directory outside all storage roots',async t=>{
  const {options,signed,root}=await fixture(t);
  const {continuityFile}=options;
  const denied=async (file=continuityFile)=>assert.rejects(checkReceiverStorage({...options,continuityFile:file}),/continuity/);
  const alias=join(root,'alias');
  await symlink(continuityFile,alias);
  await denied(alias);
  await unlink(alias);
  await link(continuityFile,alias);
  await denied();
  await unlink(alias);
  for (const dir of [options.primary,options.backup,options.exportDir]) {
    const file=join(dir,'grant');
    await write(file,signed());
    await denied(file);
  }
  await chmod(continuityFile,0o644);
  await denied();
  await chmod(continuityFile,0o600);
  await chmod(root,0o755);
  await denied();
});

test('continuity requires the original device registry before startup and preserves revocations',async t=>{
  const {options,start,root}=await fixture(t);
  const file=join(options.primary,'.lumina-devices.sqlite');
  const saved=join(root,'saved.sqlite');
  const original=await readFile(file);
  const denied=async()=>{
    const before=await readdir(options.primary);
    await assert.rejects(checkReceiverStorage(options),/registry/);
    await assert.rejects(receiver(options),/registry/);
    assert.deepEqual(await readdir(options.primary),before);
  };
  await rename(file,saved);
  await denied();
  await writeFile(file,'');
  await denied();
  assert.equal((await stat(file)).size,0);
  const other=new DatabaseSync(file);
  try { other.exec('CREATE TABLE other(id INTEGER PRIMARY KEY)'); } finally { other.close(); }
  const unrelated=await readFile(file);
  await denied();
  assert.deepEqual(await readFile(file),unrelated);
  await unlink(file);
  await symlink(saved,file);
  await denied();
  await unlink(file);
  await link(saved,file);
  await denied();
  await unlink(file);
  await writeFile(file,original);
  const stale=new DatabaseSync(file);
  try { stale.exec('UPDATE devices SET revoked=0'); } finally { stale.close(); }
  await denied();
  await unlink(file);
  const empty=await openDevices(options.primary,pairingKey);
  empty.close();
  await denied();
  await rename(saved,file);
  await checkReceiverStorage(options);
  assert.deepEqual(await readFile(file),original);
  const {send,stop}=await start();
  assert.equal((await send('status',credential(revoked))).status,401);
  assert.equal((await send('status',credential(owner))).status,200);
  assert.equal((await send('status',credential('b'.repeat(32)))).status,200);
  assert.equal((await send('devices/revoke',token,{id:owner})).status,200);
  await stop();
  const again=await start();
  for (const id of [owner,revoked]) assert.equal((await again.send('status',credential(id))).status,401);
  assert.equal((await again.send('status',credential('b'.repeat(32)))).status,200);
});

test('continuity rechecks the registry at open and never recreates it after a successful check',async t=>{
  const {options,root}=await fixture(t);
  const {registry}=await checkReceiverStorage(options);
  const file=join(options.primary,'.lumina-devices.sqlite');
  const saved=join(root,'saved.sqlite');
  const open=()=>openDevices(options.primary,pairingKey,undefined,registry);
  await rename(file,saved);
  await assert.rejects(open(),{code:'ENOENT'});
  await assert.rejects(stat(file),{code:'ENOENT'});
  await writeFile(file,await readFile(saved));
  await assert.rejects(open(),/registry/);
  await rename(saved,file);
  const db=new DatabaseSync(file);
  try { db.exec('UPDATE devices SET revoked=0'); } finally { db.close(); }
  await assert.rejects(open(),/registry/);
});

test('old device tables can be upgraded without dropping revocations or extending the lb1 window on restart',async t=>{
  const {options,start}=await fixture(t);
  const file=join(options.primary,'.lumina-devices.sqlite');
  const db=new DatabaseSync(file);
  try { db.exec('DROP TABLE pairing_dates; DROP TABLE pairing_epoch; DROP TABLE uploaded'); } finally { db.close(); }
  const before=await readFile(file);
  await checkReceiverStorage(options);
  assert.deepEqual(await readFile(file),before);
  const {send,stop}=await start();
  assert.equal((await send('status',credential(revoked))).status,401);
  assert.equal((await send('objects/'+sha256,credential(owner),data)).status,200);
  await stop();
  const upgraded=new DatabaseSync(file);
  try {
    assert.equal(upgraded.prepare('SELECT device FROM uploaded WHERE sha256=?').get(sha256).device,owner);
    upgraded.exec('UPDATE pairing_epoch SET started=0');
  } finally { upgraded.close(); }
  const again=await start();
  assert.equal((await again.send('status',credential(owner))).status,401);
});

test('continuity is explicit and never converts a historical ACK to a signed success',async t=>{
  const {start,legacyTargetId,currentTargetId,old}=await fixture(t);
  const original=await start({continuityFile:undefined});
  assert.equal((await (await original.send('status')).json()).targetId,currentTargetId);
  assert.equal((await original.send('receipts/'+old.receiptId)).status,404);
  await original.stop();
  const {send}=await start();
  assert.equal((await (await send('status')).json()).targetId,legacyTargetId);
  assert.equal((await (await send('receipts/'+old.receiptId,credential(owner))).json()).ingestStatus,'pending');
  assert.equal((await send('receipts/'+old.receiptId,credential('b'.repeat(32)))).status,404);
});

test('only fresh owner uploads and a linked catalog can renew without publishing any historical bytes',async t=>{
  const {options,start,old,manifest,queue,reply}=await fixture(t);
  const {send,stop}=await start();
  const device=credential(owner),other=credential('b'.repeat(32));
  const submit=auth=>send('items/commit',auth,{deviceId:old.deviceId,resources});
  const missing=await submit(device);
  assert.equal(missing.status,403);
  assert.deepEqual(await missing.json(),{error:'upload_required'});
  assert.equal((await submit(token)).status,409);
  for (const auth of [device,other]) assert.equal((await send('objects/'+sha256,auth,data)).status,200);
  assert.equal((await submit(other)).status,409);
  for (const [state,expected] of [['unavailable',503],['purged',409]]) {
    const [result]=await Promise.all([submit(device),reply(state)]);
    assert.equal(result.status,expected);
    assert.deepEqual(await readdir(queue),['acks']);
  }
  const [result]=await Promise.all([submit(device),reply('linked')]);
  assert.equal(result.status,200);
  assert.equal((await result.json()).ingestStatus,'pending');
  const lost=(await readdir(queue)).find(n=>n.startsWith(old.receiptId+'-'));
  await unlink(join(queue,lost));
  const [retry]=await Promise.all([submit(device),reply('linked')]);
  assert.equal(retry.status,200);
  const file=(await readdir(queue)).find(n=>n.startsWith(old.receiptId+'-'));
  assert.notEqual(file,lost);
  const fresh=await read(join(queue,file));
  assert.equal(fresh.metadataOnly,true);
  assert.notEqual(fresh.requestId,old.requestId);
  assert.ok(validTransfer('delivery',fresh));
  assert.equal(fresh.targetLabel,options.targetLabel);
  assert.deepEqual(await readdir(options.exportDir),['.lumina-transfer']);
  assert.deepEqual(await read(manifest),old);
  await write(join(queue,'acks',file),signTransfer('ack',{receiptId:old.receiptId,targetLabel:options.targetLabel,
    requestId:fresh.requestId,ingestStatus:'imported'}));
  await unlink(join(queue,file));
  await stop();
  const again=await start();
  const current=await (await again.send('receipts/'+old.receiptId,device)).json();
  assert.equal(current.ingestStatus,'imported');
  assert.deepEqual(await read(manifest),old);
});

test('an unbound receipt cannot be claimed by a new pairing with the same client label',async t=>{
  const {start,old,queue,manifest,reply}=await fixture(t,null);
  const {send}=await start();
  const paired=credential(owner);
  await send('objects/'+sha256,paired,data);
  const body={deviceId:old.deviceId,resources};
  assert.equal((await send('items/commit',paired,body)).status,409);
  assert.deepEqual(await readdir(queue),['acks']);
  const [res]=await Promise.all([send('items/commit',token,body),reply('linked')]);
  assert.equal(res.status,200);
  assert.deepEqual(await read(manifest),old);
});
