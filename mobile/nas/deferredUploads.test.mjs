import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs,{chmod,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,utimes,writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {approveUpload,protectUpload,restoreDeferred,verifyVault} from './deferredUploads.mjs';
import {checkReceiverStorage,receiver} from './server.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const secret=()=>randomBytes(32).toString('hex');
const write=(file,bytes)=>writeFile(file,bytes,{mode:0o600});
const absent=file=>assert.rejects(stat(file),{code:'ENOENT'});
const day=86_400_000;

async function inventory(root) {
  const files={};
  for (const name of (await readdir(root,{recursive:true})).sort()) {
    const file=join(root,name), info=await stat(file);
    if (info.isFile()) files[name]=[hash(await readFile(file)),info.mtimeMs];
  }
  return files;
}

async function fixture(t,scoped=false) {
  const root=await mkdtemp(join(await realpath(tmpdir()),'lumina-deferred-'));
  const primary=join(root,'primary'), backup=join(root,'backup'), chunks=join(primary,'.chunks');
  const vault=join(root,'vault'), approval=join(root,'approval'), original=join(root,'original');
  const key=secret(), token=secret(), pairingKey=secret(), owner='a'.repeat(32);
  const auth=id=>{
    const prefix='lb1.'+id+'.iPhone';
    return prefix+'.'+createHmac('sha256',pairingKey).update(prefix).digest('hex');
  };
  const device=auth(owner), other=auth('b'.repeat(32));
  const options={primary,backup,pairingKey,token,syntheticOnly:true};
  const waiting={deferredKey:key,deferredUploads:[{vault}]};
  const approved={deferredKey:key,deferredUploads:[{vault,approval}]};
  let service;
  async function stop() {
    if (!service) return;
    const closed=once(service,'close');
    service.close();
    service.closeAllConnections();
    await closed;
    service=undefined;
  }
  t.after(async()=>{
    await stop();
    await rm(root,{recursive:true,force:true});
  });
  async function start(overrides) {
    await stop();
    service=await receiver({...options,...overrides});
    service.listen(0,'127.0.0.1');
    await once(service,'listening');
  }
  async function send(path,body,credential=device,method) {
    const raw=Buffer.isBuffer(body);
    const res=await fetch('http://127.0.0.1:'+service.address().port+'/v1/'+path,{
      method:method??(raw?'PUT':body===undefined?'GET':'POST'),
      headers:{authorization:'Bearer '+credential},body:raw?body:JSON.stringify(body),
    });
    return {code:res.status,body:await res.json()};
  }
  await mkdir(primary,{mode:0o700});
  await mkdir(backup,{mode:0o700});
  const chunkSize=65536, data=randomBytes(7*chunkSize+71);
  const part=i=>data.subarray(i*chunkSize,(i+1)*chunkSize);
  const init={sha256:hash(data),bytes:data.length,chunkSize};
  await write(original,data);
  await start();
  const {serverId,targetId}=(await send('status')).body;
  const session=(await send('uploads',init)).body.uploadId;
  for (let i=0;i<4;i++) assert.equal((await send('uploads/'+session+'/'+i,part(i))).code,200);
  await stop();
  // An unscoped legacy directory has the same on-disk metadata and sidecars.
  const id=scoped?session:init.sha256+'-'+init.bytes;
  const source=join(chunks,id);
  if (!scoped) await rename(join(chunks,session),source);
  const old=new Date(Date.now()-3*day);
  await utimes(source,old,old);
  const binding={serverId,targetId,key};
  await protectUpload(scoped?source:chunks,vault,binding);
  const approve=()=>approveUpload(vault,original,approval,key);
  return {root,options,primary,chunks,vault,approval,original,key,owner,device,other,token,
    binding,init,part,data,id,source,approve,start,stop,send,waiting,approved};
}

test('preflight refuses mismatched target, key, duplicate protection or tampered approval before cleanup',async t=>{
  const {root,primary,source,options,vault,key,waiting,approved,approval,approve}=await fixture(t);
  const before=await inventory(source);
  const denied=async settings=>{
    const input={...options,...waiting,...settings};
    await assert.rejects(checkReceiverStorage(input));
    await assert.rejects(receiver(input));
    assert.deepEqual(await inventory(source),before);
  };
  await denied({targetLabel:'1'.repeat(64)});
  await denied({deferredKey:undefined});
  await denied({deferredKey:secret()});
  await denied({pairingKey:key});
  await denied({pairingKey:undefined});
  await denied({deferredUploads:[{vault},{vault}]});
  for (const name of ['.transfer-server.json','.lumina-devices.sqlite']) {
    const live=join(primary,name), saved=join(root,name);
    await rename(live,saved);
    await denied({});
    await absent(live);
    await rename(saved,live);
  }
  await approve();
  await checkReceiverStorage({...options,...approved});
  await chmod(approval,0o644);
  await denied(approved);
  await chmod(approval,0o600);
  const changed=await readFile(approval);
  changed[0]^=1;
  await write(approval,changed);
  await denied(approved);
});

test('a vault nested in an existing catalog backup is refused before any cleanup',async t=>{
  const {root,source,options,waiting,vault}=await fixture(t);
  const existing={index:join(root,'index'),originals:join(root,'originals'),backups:join(root,'copies')};
  for (const dir of Object.values(existing)) await mkdir(dir,{mode:0o700});
  await checkReceiverStorage({...options,...waiting,existing});
  const nested=join(existing.backups,'vault');
  const before=await inventory(source), saved=await inventory(vault);
  await rename(vault,nested);
  const input={...options,...waiting,existing,deferredUploads:[{vault:nested}]};
  await assert.rejects(checkReceiverStorage(input));
  await assert.rejects(receiver(input));
  assert.deepEqual(await inventory(source),before);
  assert.deepEqual(await inventory(nested),saved);
});

test('changes to a protected part cannot be authorized by replacing its sidecar too',async t=>{
  const {options,waiting,key,vault,source,approve,approval,id}=await fixture(t);
  const before=await inventory(source);
  const part=join(vault,'.chunks',id,'part-0');
  const bytes=await readFile(part);
  bytes[0]^=1;
  await write(part,bytes);
  await write(part+'.sha256',hash(bytes));
  await assert.rejects(verifyVault(vault,key));
  await assert.rejects(approve());
  await absent(approval);
  await assert.rejects(receiver({...options,...waiting}));
  assert.deepEqual(await inventory(source),before);
});

test('a conflicting live session is never overwritten or merged with the archived copy',async t=>{
  const {source,vault,start,send,init,approve,approved}=await fixture(t);
  const saved=await inventory(vault);
  await approve();
  await start(approved);
  const part=join(source,'part-0'), bytes=await readFile(part);
  bytes[0]^=1;
  await write(part,bytes);
  await write(part+'.sha256',hash(bytes));
  const changed=await inventory(source);
  assert.equal((await send('uploads',init)).code,409);
  assert.deepEqual(await inventory(source),changed);
  assert.deepEqual(await inventory(vault),saved);
});

test('an old scoped conflict survives the startup sweep before a legacy restore',async t=>{
  const {source,vault,chunks,owner,id,init,part,start,send,approve,approved}=await fixture(t);
  const sibling=id+'-'+hash(init.sha256+':'+owner).slice(0,32);
  const scoped=join(chunks,sibling);
  await rename(source,scoped);
  await write(join(scoped,'part-4'),part(4));
  await write(join(scoped,'part-4.sha256'),hash(part(4)));
  const old=new Date(Date.now()-3*day);
  await utimes(scoped,old,old);
  const before=await inventory(scoped), saved=await inventory(vault);
  await approve();
  await start(approved);
  const result=await send('uploads',init);
  assert.equal(result.code,409);
  assert.equal(result.body.error,'session_conflict');
  const route='uploads/'+sibling;
  assert.equal((await send(route+'/5',part(5))).code,409);
  assert.equal((await send(route+'/complete',{})).code,409);
  assert.equal((await send(route,undefined,undefined,'DELETE')).code,409);
  await absent(source);
  assert.deepEqual(await inventory(scoped),before);
  assert.deepEqual(await inventory(vault),saved);
});

test('the approval and preserved bytes are revalidated on init after startup',async t=>{
  const {root,source,vault,approval,start,send,init,approve,approved,id}=await fixture(t);
  await rename(source,join(root,'offline'));
  await approve();
  await start(approved);
  const approvedBytes=await readFile(approval);
  await write(approval,'{}');
  assert.equal((await send('uploads',init)).code,503);
  await absent(source);
  await write(approval,approvedBytes);
  await start(approved);
  const part=join(vault,'.chunks',id,'part-0');
  await write(part,randomBytes(init.chunkSize));
  assert.equal((await send('uploads',init)).code,503);
  await absent(source);
});

test('offline protection verifies both the saved bytes and the entire original before approval',async t=>{
  const {source,vault,approval,original,binding,data,key,approve}=await fixture(t);
  const before=await inventory(source), saved=await inventory(vault);
  const info=await verifyVault(vault,key);
  assert.equal(info.savedParts,4);
  assert.equal(info.totalParts,8);
  assert.equal(info.missingBytes,data.length-4*65536);
  assert.equal(info.complete,false);
  assert.equal(info.originalVerified,false);
  await assert.rejects(protectUpload(source,vault,binding));
  await assert.rejects(verifyVault(vault,secret()));
  for (const index of [0,data.length-1]) {
    const wrong=Buffer.from(data);
    wrong[index]^=1;
    await write(original,wrong);
    await assert.rejects(approve());
    await absent(approval);
  }
  await write(original,data);
  await chmod(original,0o644);
  await assert.rejects(approve());
  await absent(approval);
  await chmod(original,0o600);
  await approve();
  const granted=await readFile(approval);
  assert.equal((await stat(approval)).mode&0o077,0);
  await assert.rejects(approve());
  assert.deepEqual(await readFile(approval),granted);
  assert.deepEqual(await inventory(source),before);
  assert.deepEqual(await inventory(vault),saved);
});

test('the offline CLI emits only aggregate counts and never replaces existing files',async t=>{
  const {root,source,original,binding,id,owner}=await fixture(t);
  const {serverId,targetId,key}=binding;
  const tool=fileURLToPath(new URL('./deferredUploads.mjs',import.meta.url));
  const vault=join(root,'cli'), approval=join(root,'cli-approval');
  function run(status,...args) {
    const out=spawnSync(process.execPath,[tool,...args],{encoding:'utf8',timeout:15000,
      env:{...process.env,LUMINA_TRANSFER_DEFERRED_KEY:key}});
    assert.equal(out.status,status);
    for (const value of [key,root,id,owner,serverId,targetId]) {
      assert.equal((out.stdout+out.stderr).includes(value),false);
    }
    if (!status) return JSON.parse(out.stdout);
    assert.equal(out.stdout,'');
  }
  const report=run(0,'protect',source,vault,'--server',serverId,'--target',targetId);
  assert.deepEqual(report,{savedParts:4,totalParts:8,savedBytes:4*65536,missingBytes:3*65536+71,
    complete:false,originalVerified:false});
  assert.deepEqual(run(0,'verify',vault),report);
  run(1,'approve',vault,approval);
  await absent(approval);
  const approved=run(0,'approve',vault,approval,'--original',original);
  assert.equal(approved.originalVerified,true);
  assert.ok(approved.expiresAt>Date.now());
  const before=await readFile(approval);
  run(1,'approve',vault,approval,'--original',original);
  assert.deepEqual(await readFile(approval),before);
});

test('a protected legacy upload survives cleanup while unrelated stale sessions expire',async t=>{
  const {chunks,vault,source,init,id,data,part,other,token,start,send,waiting}=await fixture(t);
  const obsolete=join(chunks,'c'.repeat(64)+'-70000');
  await mkdir(obsolete,{mode:0o700});
  const old=new Date(Date.now()-3*day);
  await utimes(obsolete,old,old);
  const saved=await inventory(vault), live=await inventory(source);
  await start(waiting);
  await absent(obsolete);
  const pending=await send('uploads',init);
  assert.equal(pending.code,409);
  assert.equal(pending.body.error,'upload_deferred');
  const route='uploads/'+id;
  assert.equal((await send(route+'/4',part(4))).code,409);
  assert.equal((await send(route+'/complete',{})).code,409);
  assert.equal((await send(route,undefined,undefined,'DELETE')).code,409);
  assert.equal((await send(route,undefined,token,'DELETE')).code,409);
  assert.equal((await send('objects/'+init.sha256,data)).code,409);
  const fresh=await send('uploads',init,other);
  assert.equal(fresh.code,201);
  assert.notEqual(fresh.body.uploadId,id);
  assert.deepEqual(fresh.body.uploadedChunks,[]);
  assert.equal((await send('uploads/'+fresh.body.uploadId+'/0',part(0),other)).code,200);
  await start(waiting);
  assert.equal((await send('uploads',init)).code,409);
  assert.deepEqual(await inventory(source),live);
  assert.deepEqual(await inventory(vault),saved);
});

test('the offline copy survives default cleanup and a later opt-in restore still checks pairing expiry',async t=>{
  const {source,vault,root,key,original,waiting,approved,approve,start,stop,send,init}=await fixture(t);
  const saved=await inventory(vault);
  await start(waiting);
  const expiry=(await send('status')).body.pairingExpiresAt;
  assert.equal((await send('uploads',init)).code,409);
  // A receiver without the optional configuration has the ordinary 48h TTL.
  await start();
  await absent(source);
  await stop();
  let now=expiry-7*day;
  t.mock.method(Date,'now',()=>now);
  await approve();
  await start(approved);
  assert.equal((await send('status')).body.pairingExpiryWarningDays,7);
  assert.deepEqual((await send('uploads',init)).body.uploadedChunks,[0,1,2,3]);
  await stop();
  await rename(source,join(root,'restored'));
  now=expiry-1;
  const approval=join(root,'near-expiration');
  await approveUpload(vault,original,approval,key);
  now=expiry;
  await start({...approved,deferredUploads:[{vault,approval}]});
  assert.equal((await send('uploads',init)).code,401);
  await absent(source);
  assert.deepEqual(await inventory(vault),saved);
});

for (const scoped of [false,true]) {
  test('approved '+(scoped?'scoped':'legacy')+' upload restores an absent session only on matching owner init',async t=>{
    const {root,chunks,primary,source,id,vault,init,data,part,other,key,approve,approved,start,stop,send}=await fixture(t,scoped);
    const saved=await inventory(vault), live=await inventory(source);
    const removed=join(root,'previous');
    await rename(source,removed);
    const sibling=randomBytes(31), keep=join(primary,'objects',hash(sibling));
    await write(keep,sibling);
    await approve();
    await start(approved);
    await absent(source);
    const unrelated=await send('uploads',init,other);
    assert.equal(unrelated.code,201);
    assert.deepEqual(unrelated.body.uploadedChunks,[]);
    await absent(source);
    const resumed=await send('uploads',init);
    assert.equal(resumed.code,200);
    assert.equal(resumed.body.resumed,true);
    assert.equal(resumed.body.uploadId,id);
    assert.deepEqual(resumed.body.uploadedChunks,[0,1,2,3]);
    const upload='uploads/'+id+'/';
    assert.equal((await send(upload+'4',part(4),other)).code,403);
    assert.equal((await send(upload+'complete',{})).code,409);
    assert.equal((await send(upload+'4',part(3))).code,422);
    await absent(join(source,'part-4'));
    assert.equal((await send(upload+'4',part(4))).code,200);
    assert.equal((await send(upload+'4',part(3))).code,422);
    assert.deepEqual(await readFile(join(source,'part-4')),part(4));
    assert.equal(await readFile(join(source,'part-4.sha256'),'utf8'),hash(part(4)));
    await start(approved);
    assert.deepEqual((await send('uploads',init)).body.uploadedChunks,[0,1,2,3,4]);
    for (const i of [5,6,7]) assert.equal((await send(upload+i,part(i))).code,200);
    assert.equal((await send(upload+'complete',{})).code,201);
    assert.deepEqual(await readFile(join(primary,'objects',init.sha256)),data);
    await absent(source);
    assert.equal((await send('uploads',init)).body.alreadyPresent,true);
    await stop();
    assert.deepEqual(await readdir(chunks),[unrelated.body.uploadId]);
    assert.deepEqual(await readFile(keep),sibling);
    assert.deepEqual(await inventory(removed),live);
    assert.deepEqual(await inventory(vault),saved);
    assert.equal((await verifyVault(vault,key)).complete,false);
  });
}

test('expired recovery approval blocks subsequent parts across restart without extending the pairing',async t=>{
  const {source,vault,start,send,approve,approved,id,init,part}=await fixture(t);
  const saved=await inventory(vault);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await approve();
  await start(approved);
  const expiresAt=(await send('status')).body.pairingExpiresAt;
  assert.ok(expiresAt>now+day);
  assert.deepEqual((await send('uploads',init)).body.uploadedChunks,[0,1,2,3]);
  assert.equal((await send('uploads/'+id+'/4',part(4))).code,200);
  const before=await inventory(source);
  now+=day;
  assert.equal((await send('uploads/'+id+'/5',part(5))).code,409);
  assert.equal((await send('uploads/'+id+'/complete',{})).code,409);
  await start(approved);
  assert.equal((await send('status')).body.pairingExpiresAt,expiresAt);
  const pending=await send('uploads',init);
  assert.equal(pending.code,409);
  assert.equal(pending.body.error,'upload_deferred');
  assert.deepEqual(await inventory(source),before);
  assert.deepEqual(await inventory(vault),saved);
});

for (const expiring of ['pairing','approval']) {
  test('expiry during recovery reports the correct '+expiring+' error and retains the offline copy',async t=>{
    const {root,source,vault,chunks,waiting,approved,start,send,init,approve}=await fixture(t);
    await start(waiting);
    const expiry=(await send('status')).body.pairingExpiresAt;
    let now=expiry-(expiring==='pairing' ? 60_000 : 2*day);
    t.mock.method(Date,'now',()=>now);
    const grant=await approve();
    await rename(source,join(root,'offline'));
    const saved=await inventory(vault);
    await start(approved);
    const original=fs.writeFile;
    const stub=t.mock.method(fs,'writeFile',async (file,...args)=>{
      await original(file,...args);
      if (file.startsWith(chunks+'/.init-') && file.endsWith('/part-2')) {
        now=Math.min(expiry,grant.expiresAt);
      }
    });
    syncBuiltinESMExports();
    try {
      const response=await send('uploads',init);
      assert.equal(response.code,expiring==='pairing' ? 401 : 409);
      assert.equal(response.body.error,expiring==='pairing' ? 'unauthorized' : 'upload_deferred');
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await readdir(chunks),[]);
    assert.deepEqual(await inventory(vault),saved);
  });
}

test('a pairing that expires during a plain PUT cannot publish the staged part',async t=>{
  const {source,id,waiting,approved,start,send,init,part,approve}=await fixture(t);
  await start(waiting);
  const expiry=(await send('status')).body.pairingExpiresAt;
  let now=expiry-60_000;
  t.mock.method(Date,'now',()=>now);
  await approve();
  await start(approved);
  assert.deepEqual((await send('uploads',init)).body.uploadedChunks,[0,1,2,3]);
  const before=await inventory(source);
  const writePart=fs.writeFile;
  const stub=t.mock.method(fs,'writeFile',async (file,...args)=>{
    await writePart(file,...args);
    if (file.startsWith(source+'/.part-4-') && file.endsWith('.sha256')) now=expiry;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await send('uploads/'+id+'/4',part(4))).code,401);
    assert.equal(now,expiry);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await inventory(source),before);
});

test('expiry returns the reserved slot without restarting or discarding the historical parts',async t=>{
  const {source,vault,start,send,approve,approved,init}=await fixture(t);
  const saved=await inventory(vault), live=await inventory(source);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await approve();
  await start(approved);
  assert.deepEqual((await send('uploads',init)).body.uploadedChunks,[0,1,2,3]);
  now+=day+1;
  for (let i=0;i<16;i++) {
    const fresh=await send('uploads',{...init,sha256:hash('new-'+i)});
    assert.equal(fresh.code,201);
  }
  assert.equal((await send('uploads',{...init,sha256:hash('over-limit')})).code,429);
  assert.equal((await send('uploads',init)).body.error,'upload_deferred');
  assert.deepEqual(await inventory(source),live);
  assert.deepEqual(await inventory(vault),saved);
});

test('revocation takes precedence over a valid approval and never removes the offline archive',async t=>{
  const {owner,token,vault,approved,approve,init,send,start}=await fixture(t);
  const before=await inventory(vault);
  await approve();
  await start(approved);
  assert.equal((await send('uploads',init)).code,200);
  assert.equal((await send('devices/revoke',{id:owner},token)).code,200);
  assert.equal((await send('uploads',init)).code,401);
  await start(approved);
  assert.equal((await send('status')).code,401);
  assert.equal((await send('uploads',init)).code,401);
  assert.deepEqual(await inventory(vault),before);
});

test('loss of authorization just before publication leaves no restored session or staging files',async t=>{
  const {source,root,vault,chunks,approved,approve,id,key,options}=await fixture(t);
  const saved=await inventory(vault);
  await rename(source,join(root,'offline'));
  await approve();
  const {deferred}=await checkReceiverStorage({...options,...approved});
  const stillAllowed=t.mock.fn(()=>false);
  await assert.rejects(restoreDeferred(deferred.get(id),key,chunks,stillAllowed),{status:503});
  assert.equal(stillAllowed.mock.callCount(),1);
  await absent(source);
  assert.deepEqual(await readdir(chunks),[]);
  assert.deepEqual(await inventory(vault),saved);
});

test('low space or interrupted copying never exposes a partial restore and a new attempt succeeds',async t=>{
  const {source,root,vault,chunks,approved,approve,init,start,send}=await fixture(t);
  const saved=await inventory(vault);
  await rename(source,join(root,'offline'));
  await approve();
  await start({...approved,minFreeBytes:Number.MAX_SAFE_INTEGER});
  assert.equal((await send('uploads',init)).code,507);
  assert.deepEqual(await readdir(chunks),[]);
  await start(approved);
  const original=fs.writeFile;
  let failed=false;
  const stub=t.mock.method(fs,'writeFile',async (file,...args)=>{
    if (!failed && file.startsWith(chunks+'/') && file.endsWith('/part-2')) {
      failed=true;
      throw Object.assign(new Error('interrupted copy'),{code:'EIO'});
    }
    return original(file,...args);
  });
  syncBuiltinESMExports();
  try {
    const response=await send('uploads',init);
    assert.equal(failed,true);
    assert.ok(response.code>=500);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  await absent(source);
  assert.deepEqual(await readdir(chunks),[]);
  assert.deepEqual(await inventory(vault),saved);
  assert.deepEqual((await send('uploads',init)).body.uploadedChunks,[0,1,2,3]);
});
