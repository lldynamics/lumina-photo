import test from 'node:test';
import {MAX_PROOF_MS,signTransfer,validTransfer} from './transferSigning.mjs';
import {createReceiptStore,receiptIdentity} from './receipts.mjs';
import assert from 'node:assert/strict';
import {chmod,mkdtemp,mkdir,realpath,writeFile,readFile,stat,rm,unlink,symlink,readdir,rename} from 'node:fs/promises';
import {constants,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  createCipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
} from 'node:crypto';
import {once} from 'node:events';
import {request} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import {checkReceiverStorage,finishUpload,receiver,receiverAddress,receiverMode} from './server.mjs';
process.env.LUMINA_TRANSFER_INBOX_KEY = randomBytes(32).toString('hex');
const signedAck = value => JSON.stringify(signTransfer('ack',value));

test('failed storage and cleanup keep both causes and remove other staged files before replying', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumina-finish-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const part = join(root, 'part');
  await writeFile(part, 'synthetic');
  const failure = new Error('store failed');
  const response = {writeHead: () => assert.fail('unexpected success reply')};
  await assert.rejects(finishUpload(response, [root, part], () => { throw failure; }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], failure);
    assert.equal(error.errors[1].syscall, 'unlink');
    return true;
  });
  assert.deepEqual(await readdir(root), []);
});

test('receiver honors the container listener, defaults to loopback and fails closed without credentials', async () => {
  assert.deepEqual(receiverAddress({}), {host:'127.0.0.1',port:18370});
  assert.deepEqual(receiverAddress({PORT:'8021'}), {host:'127.0.0.1',port:8021});
  assert.deepEqual(receiverAddress({LUMINA_TRANSFER_HOST:'0.0.0.0',LUMINA_TRANSFER_PORT:'18371',PORT:'80'}), {host:'0.0.0.0',port:18371});
  for (const port of ['0','-1','65536','1.2','abc']) assert.throws(()=>receiverAddress({LUMINA_TRANSFER_PORT:port}));
  assert.throws(()=>receiverAddress({LUMINA_TRANSFER_HOST:'other'}));
  for (const token of [undefined,'','short']) await assert.rejects(receiver({token}), /at least 32/);
});
const data = Buffer.from('synthetic photo');
const video = Buffer.from('synthetic live video');
const resource = (body,role='photo')=>({sha256:createHash('sha256').update(body).digest('hex'),bytes:body.length,role});
const token='fixture-not-a-secretaaaaaaaaaaaaaaa';
test('authenticated transfer, exact duplicate, live pairing and explicit backup verification',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-transfer-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const p=join(root,'inbox'), b=join(root,'backup');
  await mkdir(p); await mkdir(join(b,'objects'),{recursive:true});
  await assert.rejects(receiver({primary:p,backup:b,token}),/separate mounted/);
  const s=await receiver({primary:p,backup:b,token,syntheticOnly:true});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections();s.close();});
  const base='http://127.0.0.1:'+s.address().port;
  const header={Authorization:'Bearer '+token};
  const verify=async(resources)=> (await fetch(base+'/v1/verify',{method:'POST',headers:header,body:JSON.stringify({resources})})).json();
  const put=(body,r)=>fetch(base+'/v1/objects/'+r.sha256,{method:'PUT',headers:header,body});
  const first=resource(data);
  assert.equal((await fetch(base+'/v1/verify',{method:'POST',body:'{}'})).status,401);
  assert.equal((await verify([first])).complete,false);
  assert.equal((await put(Buffer.from('invalid photo!!'),first)).status,422);
  assert.equal((await put(data,first)).status,201);
  assert.equal((await (await put(data,first)).json()).alreadyPresent,true);
  assert.deepEqual((await verify([first])).items.map(x=>[x.present,x.backed]),[[true,false]]);
  const left=resource(data,'live-photo'),right=resource(video,'live-video');
  assert.equal((await verify([left,right])).complete,false);
  assert.equal((await put(video,right)).status,201);
  await writeFile(join(b,'objects',left.sha256),data);
  await writeFile(join(b,'objects',right.sha256),Buffer.alloc(right.bytes));
  assert.equal((await verify([left,right])).backupVerified,false);
  await writeFile(join(b,'objects',right.sha256),video);
  const repeat=await verify([left,right]);
  assert.equal(repeat.complete,true);
  assert.equal(repeat.backupVerified,true);
  assert.equal(repeat.cleanupEligible,false,'synthetic success never enables deletion');
  await unlink(join(p,'objects',left.sha256));
  assert.equal((await verify([left,right])).complete,false,'no stale receipt if primary disappeared');
});

test('old iPhone copies skip transfer only for byte-matching originals, require fresh matching backup',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-catalog-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const [p,b,index,originals,backups]=['inbox','backup','index','originals','copies'].map(dir=>join(root,dir));
  for (const path of [p,join(b,'objects'),index,originals,backups]) await mkdir(path,{recursive:true});
  const s=await receiver({primary:p,backup:b,token,syntheticOnly:true,existing:{index,originals,backups}});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections();s.close();});
  const base='http://127.0.0.1:'+s.address().port;
  const headers={Authorization:'Bearer '+token};
  const verify=async(resources)=>(await fetch(base+'/v1/verify',{method:'POST',headers,body:JSON.stringify({resources})})).json();
  const photo=resource(data,'live-photo'), motion=resource(video,'live-video');
  const record=(r,original,backup)=>writeFile(join(index,r.sha256+'.json'),JSON.stringify({original,backup}));
  await record(photo,'older-name.heic','other-name.heic');
  await record(motion,'clip.mov','clip.mov');
  await writeFile(join(originals,'older-name.heic'),data);
  await writeFile(join(backups,'other-name.heic'),data);
  await symlink(join(backups,'other-name.heic'),join(originals,'clip.mov'));
  assert.equal((await verify([photo,motion])).complete,false);
  await unlink(join(originals,'clip.mov'));
  await writeFile(join(originals,'clip.mov'),video);
  const before=await verify([photo,motion]);
  assert.deepEqual(before.items.map(x=>[x.present,x.backed]),[[true,true],[true,false]]);
  const repeated=await fetch(base+'/v1/objects/'+photo.sha256,{method:'PUT',headers,body:data});
  assert.equal((await repeated.json()).alreadyPresent,true);
  assert.deepEqual(await readdir(join(p,'objects')),[]);
  await writeFile(join(backups,'clip.mov'),video);
  const ready=await verify([photo,motion]);
  assert.equal(ready.backupVerified,true);
  assert.equal(ready.cleanupEligible,false);
  await record(photo,'../copies/other-name.heic','other-name.heic');
  assert.equal((await verify([photo,motion])).complete,false);
  await record(photo,'older-name.heic','other-name.heic');
  await writeFile(join(originals,'older-name.heic'),Buffer.alloc(data.length,1));
  assert.equal((await verify([photo,motion])).complete,false,'stale catalog and equal length are insufficient');
});

test('receipt identities match the iOS space release vectors for a first pairing and a new owner', () => {
  const parts = [{role:'photo',sha256:'b'.repeat(64),bytes:13}];
  const key = owner => receiptIdentity('a'.repeat(64),'ios-test',parts,owner);
  assert.equal(key(), 'd4f62accfcdb5423fd3ef07664af37878958446fcb2da1838288a4e95b60c40c');
  assert.equal(key('0123456789abcdef0123456789abcdef'), 'db0e3195f92593c11c0610a1dfce5f541287b6d49e0bbe17347dde4a9be250cb');
});

test('sample restore reads only the matching independent parts of a device receipt, without changing cleanup', async t=>{
  const {createHmac}=await import('node:crypto');
  const root=await mkdtemp(join(tmpdir(),'lumina-readback-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const primary=join(root,'primary'),backup=join(root,'backup'),pairingKey='i'.repeat(48);
  await mkdir(primary); await mkdir(join(backup,'objects'),{recursive:true});
  const srv=await receiver({primary,backup,token,pairingKey,syntheticOnly:true});
  srv.listen(0,'127.0.0.1'); await once(srv,'listening');
  t.after(()=>{srv.closeAllConnections();srv.close();});
  const base='http://127.0.0.1:'+srv.address().port+'/v1/';
  const credential = letter => {
    const identity='lb1.'+letter.repeat(32)+'.iPhone';
    return identity+'.'+createHmac('sha256',pairingKey).update(identity).digest('hex');
  };
  const a=credential('a'), other=credential('b');
  const call=(path,auth=a,payload)=>fetch(base+path,{method:payload?'POST':'GET',headers:{Authorization:'Bearer '+auth},
    body:payload?JSON.stringify(payload):undefined, signal:AbortSignal.timeout(8000)});
  const {serverId,targetId,restoreSampleSupported}=await (await call('status')).json();
  assert.equal(restoreSampleSupported,true);
  const resources=[resource(data,'live-photo'),resource(video,'live-video')];
  for(const [index,part] of resources.entries()) await writeFile(join(primary,'objects',part.sha256),[data,video][index]);
  const commit={deviceId:'uploading phone',filename:'fixture.heic',resources};
  assert.equal((await call('items/commit',a,{...commit,deviceId:'  '})).status,400);
  const prove=(auth,i,body=[data,video][i])=>fetch(base+'objects/'+resources[i].sha256,{
    method:'PUT',headers:{Authorization:'Bearer '+auth},body,
  });
  assert.equal((await call('items/commit',a,commit)).status,403);
  assert.equal((await prove(a,0,Buffer.alloc(data.length))).status,422);
  assert.equal((await prove(a,0)).status,200);
  assert.equal((await call('items/commit',a,commit)).status,403);
  assert.equal((await prove(a,1)).status,200);
  const {receiptId,committedAt}=await (await call('items/commit',a,commit)).json();
  // iOS verifies this exact identity both at commit and before releasing originals.
  const identity = [targetId,commit.deviceId,resources.map(r => r.role + ':' + r.sha256).sort()];
  const receiptDigest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  assert.equal(receiptId, receiptDigest(identity), 'first pairing must keep the legacy iOS receipt ID');
  const body={...commit,serverId,targetId,receiptId,index:0};
  const sample=(changes,auth=a)=>call('restore/sample',auth,{...body,...changes});
  assert.equal((await sample({})).status,409);
  assert.equal((await sample({index:2})).status,400);
  assert.equal((await sample({targetId:'changed'})).status,403);
  assert.equal((await sample({serverId:'wrong'})).status,403);
  assert.equal((await sample({deviceId:'different'})).status,403);
  assert.equal((await sample({resources:[resource(data)]})).status,403);
  const photo=join(backup,'objects',resources[0].sha256);
  await writeFile(photo,Buffer.alloc(data.length,0));
  assert.equal((await sample({})).status,409);
  await unlink(photo); await symlink(join(primary,'objects',resources[0].sha256),photo);
  assert.equal((await sample({})).status,409);
  await unlink(photo); await writeFile(photo,data);
  const motion=join(backup,'objects',resources[1].sha256);
  await writeFile(motion,video);
  assert.equal((await call('items/commit',other,{...commit,favorite:true})).status,403);
  assert.equal((await call('items/commit',other,{...commit,deviceId:'independent'})).status,403);
  const retry=await (await call('items/commit',a,commit)).json();
  assert.equal(retry.receiptId,receiptId);
  assert.equal(retry.committedAt,committedAt);
  assert.equal((await call('receipts/'+receiptId,other)).status,404);
  assert.equal((await call('receipts/'+receiptId,token)).status,200);
  assert.equal((await (await call('receipts/batch',other,{ids:[receiptId]})).json()).receipts[receiptId],null);
  assert.equal((await (await call('verify',other,{resources})).json()).complete,false);
  assert.equal((await (await call('verify/precheck',other,{items:[commit]})).json()).items[0].complete,false);
  assert.equal((await sample({},other)).status,403);
  for (const i of [0,1]) assert.equal((await prove(other,i)).status,200);
  const independent=await (await call('items/commit',other,{...commit,favorite:true})).json();
  assert.notEqual(independent.receiptId,receiptId);
  assert.equal(independent.receiptId,receiptDigest([...identity,'b'.repeat(32)]));
  const pairedRetry=await (await call('items/commit',other,{...commit,favorite:true})).json();
  assert.equal(pairedRetry.receiptId,independent.receiptId);
  assert.equal(pairedRetry.committedAt,independent.committedAt);
  assert.equal((await sample({receiptId:independent.receiptId},other)).status,200);
  assert.equal((await sample({},other)).status,403);
  assert.equal((await sample({receiptId:independent.receiptId},a)).status,403);
  assert.equal((await sample({},'unpaired')).status,401);
  const verdict=await (await call('verify',a,{resources})).json();
  assert.equal(verdict.cleanupEligible,false);
  const restore=async(index,expected)=>{
    const res=await sample({index});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('x-lumina-sample'),'backup');
    assert.equal(res.headers.get('x-lumina-sha256'),resources[index].sha256);
    assert.match(res.headers.get('cache-control'),/no-store/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),expected);
  };
  await restore(1,video);
  assert.deepEqual(await (await call('verify',a,{resources})).json(),verdict);
  await unlink(join(primary,'objects',resources[0].sha256));
  await restore(0,data);
  await rename(join(primary,'objects'),join(primary,'objects-offline'));
  assert.equal((await (await call('status')).json()).primaryReady,false);
  await restore(0,data);
  await unlink(motion);
  assert.equal((await sample({index:1})).status,409);
  assert.deepEqual(await readFile(photo),data);
  await call('devices/revoke',token,{id:'a'.repeat(32)});
  assert.equal((await sample({})).status,401);
});

test('sample restore uses an indexed backup after the source is offline, and rejects redirected paths', async t=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-index-readback-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const [primary,backup,index,originals,backups]=['inbox','backup','index','originals','copies'].map(dir=>join(root,dir));
  for(const p of [primary,join(backup,'objects'),index,originals,backups]) await mkdir(p,{recursive:true});
  const srv=await receiver({primary,backup,token,syntheticOnly:true,existing:{index,originals,backups}});
  srv.listen(0,'127.0.0.1'); await once(srv,'listening');
  t.after(()=>{srv.closeAllConnections();srv.close();});
  const body=Buffer.alloc(256*1024+19,0x54),part=resource(body,'video');
  const call=(p,b)=>fetch('http://127.0.0.1:'+srv.address().port+'/v1/'+p,{
    method:b?'POST':'GET',headers:{Authorization:'Bearer '+token},body:b?JSON.stringify(b):undefined,signal:AbortSignal.timeout(8000)});
  const {targetId,serverId}=await (await call('status')).json();
  await writeFile(join(originals,'a.mov'),body); await writeFile(join(backups,'b.mov'),body);
  const point=path=>writeFile(join(index,part.sha256+'.json'),JSON.stringify({original:'a.mov',backup:path}));
  await point('b.mov');
  const entry={deviceId:'fixture',resources:[part]};
  const {receiptId}=await (await call('items/commit',entry)).json();
  const read=()=>call('restore/sample',{targetId,serverId,receiptId,index:0,...entry});
  await point('../originals/a.mov'); assert.equal((await read()).status,409);
  await unlink(join(originals,'a.mov')); await point('b.mov');
  assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),body);
});

test('an interrupted whole-file transfer is not verified; a full retry stores one object',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-retry-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const p=join(root,'inbox'), b=join(root,'backup');
  await mkdir(p);
  await mkdir(join(b,'objects'),{recursive:true});
  const s=await receiver({primary:p,backup:b,token,syntheticOnly:true});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections();s.close();});
  const headers={Authorization:'Bearer '+token};
  const base='http://127.0.0.1:'+s.address().port;
  const bytes=Buffer.alloc(512*1024,123);
  const entry=resource(bytes,'video');
  const dest=base+'/v1/objects/'+entry.sha256;
  const objects=join(p,'objects');
  async function waitFor(check) {
    for (let attempt=0; attempt<100; attempt++) {
      if (await check()) return;
      await sleep(20);
    }
    assert.fail('timed out waiting for synthetic request');
  }
  const req=request(dest,{method:'PUT',headers:{...headers,'Content-Length':bytes.length}});
  try {
    req.on('error',()=>{});
    req.write(bytes.subarray(0,64*1024));
    await waitFor(async()=>(await readdir(objects)).some(name=>name.startsWith('.incoming-')));
    req.destroy();
    await waitFor(async()=>(await readdir(objects)).length===0);
  } finally {req.destroy();}
  const verify=async()=>(await fetch(base+'/v1/verify',{method:'POST',headers,body:JSON.stringify({resources:[entry]})})).json();
  assert.equal((await verify()).complete,false);
  assert.equal((await fetch(dest,{method:'PUT',headers,body:bytes})).status,201);
  assert.deepEqual(await readdir(objects),[entry.sha256]);
  assert.equal((await verify()).complete,true);
  assert.equal((await (await fetch(dest,{method:'PUT',headers,body:bytes})).json()).alreadyPresent,true);
  assert.deepEqual(await readdir(objects),[entry.sha256]);
});

test('upload responses wait for staging files to be removed on success and mismatch', async t => {
  const pending = [];
  const replies = [];
  // Inspect at the instant the server writes headers, before network timing
  // can hide an outstanding unlink. Nothing waits or polls after the reply.
  const {send,p} = await transferFixture(t,false, (req,res) => {
    const writeHead = res.writeHead;
    t.mock.method(res, 'writeHead', function (status, ...args) {
      replies.push(status);
      const objects = readdirSync(join(p,'objects'));
      pending.push(...objects.filter(name => name.startsWith('.incoming-')));
      for (const id of readdirSync(join(p,'.chunks'))) {
        const parts = readdirSync(join(p,'.chunks',id));
        pending.push(...parts.filter(name => name.startsWith('.part-')));
      }
      return writeHead.call(this,status,...args);
    });
  });
  const path = 'objects/'+resource(data).sha256;
  assert.equal((await (await send(path,Buffer.alloc(data.length),{},'PUT')).json()).error,'content_mismatch');
  assert.equal((await (await send(path,data,{},'PUT')).json()).stored,true);
  const bytes = Buffer.alloc(64*1024,9);
  const meta = {...resource(bytes,'video'),chunkSize:bytes.length};
  const {uploadId} = await (await send('uploads',meta)).json();
  const part = 'uploads/'+uploadId+'/0';
  assert.equal((await (await send(part,bytes,{'X-Chunk-SHA256':'0'.repeat(64)},'PUT')).json()).error,'chunk_hash_mismatch');
  assert.equal((await (await send(part,bytes,{},'PUT')).json()).ok,true);
  assert.equal((await (await send('uploads/'+uploadId+'/complete',{})).json()).stored,true);
  assert.deepEqual(replies,[422,201,201,422,200,201]);
  assert.deepEqual(pending,[]);
  assert.deepEqual(await readFile(join(p,'objects',meta.sha256)),bytes);
});

test('status endpoint, disk space 507 guard, and auth 429 rate limiting',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-guard-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const p=join(root,'inbox'), b=join(root,'backup');
  await mkdir(p); await mkdir(join(b,'objects'),{recursive:true});

  // Normal status + auth rate limit (max 3 failures)
  const s=await receiver({primary:p,backup:b,token,syntheticOnly:true,authMaxFailures:3,authWindowMs:60_000});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections();s.close();});
  const base='http://127.0.0.1:'+s.address().port;

  const statusRes=await fetch(base+'/v1/status',{headers:{Authorization:'Bearer '+token}});
  assert.equal(statusRes.status,200);
  const st=await statusRes.json();
  assert.equal(st.ok,true);
  assert.equal(st.syntheticOnly,true);
  assert.equal(st.backupMounted,true);
  assert.equal(st.chunkedUploadSupported,true);
  assert.equal(typeof st.primaryFreeBytes,'number');

  for (let i=0;i<3;i++) {
    assert.equal((await fetch(base+'/v1/status',{headers:{Authorization:'Bearer wrong-token'}})).status,401);
  }
  assert.equal((await fetch(base+'/v1/status',{headers:{Authorization:'Bearer '+token}})).status,200);
  assert.equal((await fetch(base+'/v1/status',{headers:{Authorization:'Bearer wrong-token'}})).status,429);
  const proxy=await receiver({primary:p,backup:b,token,syntheticOnly:true,trustLoopbackProxy:true,authMaxFailures:1});
  proxy.listen(0,'127.0.0.1'); await once(proxy,'listening');
  t.after(()=>{proxy.closeAllConnections();proxy.close();});
  const status=(address,credential)=>fetch('http://127.0.0.1:'+proxy.address().port+'/v1/status',
    {headers:{Authorization:'Bearer '+credential,'X-Forwarded-For':address}}).then(r=>r.status);
  assert.equal(await status('192.0.2.1','wrong'),401);
  assert.equal(await status('192.0.2.2',token),200);
  assert.equal(await status('192.0.2.3, 192.0.2.1','wrong'),429);

  // Impossible minFreeBytes triggers 507 insufficient_storage on writes while /v1/status still works
  const tight=await receiver({primary:p,backup:b,token,syntheticOnly:true,minFreeBytes:Number.MAX_SAFE_INTEGER});
  tight.listen(0,'127.0.0.1'); await once(tight,'listening');
  t.after(()=>{tight.closeAllConnections();tight.close();});
  const tightBase='http://127.0.0.1:'+tight.address().port;
  const r=resource(data);
  assert.equal((await fetch(tightBase+'/v1/status',{headers:{Authorization:'Bearer '+token}})).status,200);
  assert.equal((await fetch(tightBase+'/v1/objects/'+r.sha256,{method:'PUT',headers:{Authorization:'Bearer '+token},body:data})).status,507);
  assert.equal((await fetch(tightBase+'/v1/uploads',{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({sha256:r.sha256,bytes:r.bytes})})).status,507);
});

test('chunked resumable uploads assemble, verify SHA-256, resume mid-stream, and support cancellation',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-chunk-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const p=join(root,'inbox'), b=join(root,'backup');
  await mkdir(p); await mkdir(join(b,'objects'),{recursive:true});
  const s=await receiver({primary:p,backup:b,token,syntheticOnly:true});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections();s.close();});
  const base='http://127.0.0.1:'+s.address().port;
  const headers={Authorization:'Bearer '+token};

  const payload=Buffer.alloc(200*1024);
  for (let i=0;i<payload.length;i++) payload[i]=(i*31)&0xff;
  const entry=resource(payload,'video');
  const chunkSize=64*1024;

  // Init 4-chunk upload
  const init1=await fetch(base+'/v1/uploads',{method:'POST',headers,body:JSON.stringify({sha256:entry.sha256,bytes:entry.bytes,chunkSize})});
  assert.equal(init1.status,201);
  const meta1=await init1.json();
  assert.equal(meta1.totalChunks,4);
  assert.deepEqual(meta1.uploadedChunks,[]);

  // Upload chunks 0 and 1, then simulate disconnect & resume
  for (const idx of [0,1]) {
    const slice=payload.subarray(idx*chunkSize,Math.min(payload.length,(idx+1)*chunkSize));
    const putChunk=await fetch(`${base}/v1/uploads/${meta1.uploadId}/${idx}`,{method:'PUT',headers,body:slice});
    assert.equal(putChunk.status,200);
  }
  const resumeRes=await fetch(base+'/v1/uploads',{method:'POST',headers,body:JSON.stringify({sha256:entry.sha256,bytes:entry.bytes,chunkSize})});
  assert.equal(resumeRes.status,200);
  const meta2=await resumeRes.json();
  assert.equal(meta2.resumed,true);
  assert.deepEqual(meta2.uploadedChunks,[0,1]);

  // Premature complete returns 409
  assert.equal((await fetch(`${base}/v1/uploads/${meta1.uploadId}/complete`,{method:'POST',headers})).status,409);

  // Upload remaining chunks 2 and 3, then complete
  for (const idx of [2,3]) {
    const slice=payload.subarray(idx*chunkSize,Math.min(payload.length,(idx+1)*chunkSize));
    assert.equal((await fetch(`${base}/v1/uploads/${meta1.uploadId}/${idx}`,{method:'PUT',headers,body:slice})).status,200);
  }
  const done=await fetch(`${base}/v1/uploads/${meta1.uploadId}/complete`,{method:'POST',headers});
  assert.equal(done.status,201);
  assert.equal((await done.json()).stored,true);
  assert.equal(Buffer.compare(await readFile(join(p,'objects',entry.sha256)),payload),0);

  // Re-init after completion reports alreadyPresent
  const afterInit=await fetch(base+'/v1/uploads',{method:'POST',headers,body:JSON.stringify({sha256:entry.sha256,bytes:entry.bytes,chunkSize})});
  assert.equal(afterInit.status,200);
  assert.equal((await afterInit.json()).alreadyPresent,true);

  // Cancel cleans up session directory
  const other=resource(Buffer.alloc(90*1024,7),'video');
  const initCancel=await (await fetch(base+'/v1/uploads',{method:'POST',headers,body:JSON.stringify({sha256:other.sha256,bytes:other.bytes,chunkSize})})).json();
  assert.equal((await fetch(`${base}/v1/uploads/${initCancel.uploadId}`,{method:'DELETE',headers})).status,200);
  assert.equal((await fetch(`${base}/v1/uploads/${initCancel.uploadId}/complete`,{method:'POST',headers})).status,404);
});

test('chunked receiver restart resumes confirmed parts and preserves one exact object and receipt',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-chunk-restart-fixture-'));
  const primary=join(root,'primary'), backup=join(root,'backup');
  await mkdir(primary); await mkdir(join(backup,'objects'),{recursive:true});
  let server;
  const stop=async()=>{
    if (!server) return;
    const closed=once(server,'close');
    server.closeAllConnections(); server.close(); await closed; server=null;
  };
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});});
  const start=async()=>{
    server=await receiver({primary,backup,token,syntheticOnly:true});
    server.listen(0,'127.0.0.1'); await once(server,'listening');
  };
  const call=(path,body,method='POST')=>fetch('http://127.0.0.1:'+server.address().port+'/v1/'+path,{
    method, headers:{Authorization:'Bearer '+token}, body:Buffer.isBuffer(body)?body:JSON.stringify(body),
  });
  const bytes=Buffer.alloc(200*1024); for(let i=0;i<bytes.length;i++)bytes[i]=(i*17+3)&255;
  const part=resource(bytes,'video'); const chunkSize=64*1024;
  const meta={sha256:part.sha256,bytes:part.bytes,chunkSize};
  await start();
  const uploaded=await (await call('uploads',meta)).json();
  for(const i of [0,1]) assert.equal((await call(`uploads/${uploaded.uploadId}/${i}`,bytes.subarray(i*chunkSize,(i+1)*chunkSize),'PUT')).status,200);
  await stop(); await start();
  const resumed=await (await call('uploads',meta)).json();
  assert.equal(resumed.uploadId,uploaded.uploadId); assert.deepEqual(resumed.uploadedChunks,[0,1]);
  for(const i of [2,3]) assert.equal((await call(`uploads/${uploaded.uploadId}/${i}`,bytes.subarray(i*chunkSize,(i+1)*chunkSize),'PUT')).status,200);
  assert.equal((await call(`uploads/${uploaded.uploadId}/complete`,{})).status,201);
  assert.deepEqual(await readFile(join(primary,'objects',part.sha256)),bytes);
  assert.deepEqual(await readdir(join(primary,'objects')),[part.sha256]);
  const body={deviceId:'fixture',deviceName:'Fixture',filename:'synthetic.mov',resources:[part]};
  const first=await (await call('items/commit',body)).json();
  await stop(); await start();
  const retry=await (await call('items/commit',body)).json();
  assert.equal(retry.receiptId,first.receiptId); assert.equal(retry.committedAt,first.committedAt);
  await writeFile(join(backup,'objects',part.sha256),bytes);
  const verified=await (await call('verify',{resources:[part]})).json();
  assert.equal(verified.backupVerified,true); assert.equal(verified.cleanupEligible,false);
});

test('backup-only edited/RAW roles never become cleanupEligible, and commit exports paired Live Photos with mtime',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-commit-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const p=join(root,'inbox'), b=join(root,'backup'), exp=join(root,'lumina-inbox');
  await mkdir(p); await mkdir(join(b,'objects'),{recursive:true}); await mkdir(exp);
  const s=await receiver({primary:p,backup:b,exportDir:exp,token,syntheticOnly:true});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections();s.close();});
  const base='http://127.0.0.1:'+s.address().port;
  const headers={Authorization:'Bearer '+token};

  const origPhoto=resource(data,'live-photo');
  const origMov=resource(video,'live-video');
  const editedData=Buffer.from('adjusted jpeg pixels');
  const adjSidecar=Buffer.from('<plist>edit</plist>');
  const adjPhoto=resource(editedData,'adjusted-photo');
  const aae=resource(adjSidecar,'adjustment-data');

  for (const [buf,r] of [[data,origPhoto],[video,origMov],[editedData,adjPhoto],[adjSidecar,aae]]) {
    assert.equal((await fetch(`${base}/v1/objects/${r.sha256}`,{method:'PUT',headers,body:buf})).status,201);
    await writeFile(join(b,'objects',r.sha256),buf);
  }

  // Verify edited Live Photo set: backed=true, but cleanupEligible MUST stay false
  const editedVerdict=await (await fetch(base+'/v1/verify',{
    method:'POST',headers,body:JSON.stringify({resources:[origPhoto,origMov,adjPhoto,aae]}),
  })).json();
  assert.equal(editedVerdict.complete,true);
  assert.equal(editedVerdict.backupVerified,true);
  assert.equal(editedVerdict.cleanupEligible,false);

  // Commit metadata + verify exportDir materializes paired stem + preserves mtime
  const takenMs=Date.UTC(2025,4,10,8,30,0);
  const commitRes=await fetch(base+'/v1/items/commit',{
    method:'POST',
    headers,
    body:JSON.stringify({
      filename:'IMG_1234.HEIC',
      albumName:'京都旅行',
      mtimeMs:takenMs,
      resources:[
        {...origPhoto,filename:'IMG_1234.HEIC'},
        {...origMov,filename:'IMG_9999.MOV'},
      ],
    }),
  });
  assert.equal(commitRes.status,200);
  const committed=await commitRes.json();
  assert.equal(committed.manifestStored,true);
  assert.deepEqual(committed.exportedPaths.sort(),['京都旅行/IMG_1234.HEIC','京都旅行/IMG_1234.MOV']);
  const exportedStat=await stat(join(exp,'京都旅行','IMG_1234.HEIC'));
  assert.ok(Math.abs(exportedStat.mtimeMs-takenMs)<2000,'exported file mtime must match capture timestamp');
});

async function transferFixture(t, exportEnabled = true, observeRequest) {
  const root = await mkdtemp(join(tmpdir(),'lumina-v2-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const p = join(root,'inbox'), b = join(root,'backup'), exp = join(root,'export');
  for (const dir of [p,join(b,'objects'),exp]) await mkdir(dir,{recursive:true});
  const connect = async (targetLabel = '') => {
    const s = await receiver({primary:p,backup:b,exportDir:exportEnabled ? exp : undefined,token,syntheticOnly:true,targetLabel});
    if (observeRequest) s.prependListener('request', observeRequest);
    s.listen(0,'127.0.0.1');
    await once(s,'listening');
    t.after(() => {s.closeAllConnections();s.close();});
    const base = 'http://127.0.0.1:' + s.address().port;
    return (path,body,headers={},method=body === undefined ? 'GET' : 'POST') => fetch(base+'/v1/'+path, {
      method, headers:{Authorization:'Bearer '+token,...headers},
      body:Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  };
  return {p,b,exp,connect,send:await connect()};
}

test('bound writes reject a new target on the same receiver before staging, retrying, cancelling or committing', async t => {
  const {send,connect,p} = await transferFixture(t, false);
  const first = await (await send('status')).json();
  assert.equal(first.boundWritesSupported,true);
  const headers = {'X-Lumina-Server-ID':first.serverId,'X-Lumina-Target-ID':first.targetId};
  const photo = resource(data);
  const path = 'bound/objects/'+photo.sha256;
  const entry = {filename:'synthetic.jpg',deviceId:'test-device',resources:[photo]};
  const other = await connect('new-library');
  const second = await (await other('status')).json();
  assert.equal(first.serverId,second.serverId);
  assert.notEqual(first.targetId,second.targetId);

  for (const invalid of [{},{'X-Lumina-Server-ID':first.serverId},{...headers,'X-Lumina-Server-ID':'different'}]) {
    assert.equal((await send(path,data,invalid,'PUT')).status,412);
  }
  const rejected = await other(path,data,headers,'PUT');
  assert.equal(rejected.status,412);
  assert.deepEqual(await rejected.json(),{error:'target_mismatch'});
  assert.equal((await other('bound/uploads',photo,headers)).status,412);
  assert.deepEqual(await readdir(join(p,'.chunks')),[]);
  assert.deepEqual(await readdir(join(p,'objects')),[]);

  const session = await (await send('bound/uploads',photo,headers)).json();
  const upload = 'bound/uploads/'+session.uploadId;
  assert.equal((await other(upload+'/0',data,headers,'PUT')).status,412);
  assert.deepEqual((await (await send('bound/uploads',photo,headers)).json()).uploadedChunks,[]);
  assert.equal((await send(upload+'/0',data,headers,'PUT')).status,200);
  assert.equal((await other(upload,undefined,headers,'DELETE')).status,412);
  assert.equal((await other(upload+'/complete',{},headers)).status,412);
  assert.deepEqual(await readdir(join(p,'objects')),[]);
  assert.equal((await send(upload+'/complete',{},headers)).status,201);
  assert.equal((await other(path,data,headers,'PUT')).status,412);
  assert.equal((await other('bound/verify',entry,headers)).status,412);
  for (const [route,body] of [['verify/batch',{items:[entry]}],['verify/precheck',{items:[entry]}],
    ['receipts/batch',{ids:['1'.repeat(64)]}]]) {
    assert.equal((await other('bound/'+route,body,headers)).status,412);
    const verified=await send('bound/'+route,body,headers);
    assert.equal(verified.status,200);
    for (const [name,value] of Object.entries(headers)) assert.equal(verified.headers.get(name),value);
  }
  assert.equal((await other('bound/items/commit',entry,headers)).status,412);
  assert.deepEqual(await readdir(join(p,'manifests')),[]);
  for (const reply of [await send(path,data,headers,'PUT'),await send('bound/verify',entry,headers),
                       await send('bound/items/commit',entry,headers)]) {
    assert.equal(reply.status,200);
    for (const [name,value] of Object.entries(headers)) assert.equal(reply.headers.get(name),value);
    const body = await reply.json();
    if (reply.url.endsWith('/commit')) {
      const expected = createHash('sha256').update(JSON.stringify([first.targetId,entry.deviceId,['photo:'+photo.sha256]])).digest('hex');
      assert.equal(body.receiptId,expected);
      assert.equal((await send('receipts/'+expected)).status,200);
    }
  }
});

// Independent wire client. Keep the fixed combined frame in sync with the
// Swift fixture so changes to either side cannot silently change v1.
function sealedFrame(status, ticket, meta, plain, privateKey, nonce=randomBytes(12)) {
  const x=Buffer.from(status.sealedUploadKey,'base64').toString('base64url');
  const publicKey=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'X25519',x}});
  const secret=diffieHellman({privateKey,publicKey});
  const key=hkdfSync('sha256',secret,Buffer.from(ticket,'hex'),'lumina-sealed-upload-v1',32);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from([ticket,status.serverId,status.targetId,meta.path,meta.bytes,meta.sha256].join('\n')));
  return Buffer.concat([nonce,cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
}

test('sealed upload v1 matches the Swift fixed binary frame',()=>{
  const sequence=(first,count)=>Buffer.from(Array.from({length:count},(_,i)=>first+i));
  const privateKey=createPrivateKey({format:'jwk',key:{
    kty:'OKP',crv:'X25519',d:sequence(0,32).toString('base64url'),
    x:Buffer.from('j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8=','base64').toString('base64url'),
  }});
  const status={serverId:'12345678-1234-4567-8901-123456789abc',targetId:'a'.repeat(64),
    sealedUploadKey:'NYBy1jZYgNGu6jKa35EhODhR7SGijjt16WXQ0s0WYlQ='};
  const plain=Buffer.from('Lumina\0fixture\n');
  const meta={...resource(plain),path:'objects/'+resource(plain).sha256};
  const frame=sealedFrame(status,sequence(64,32).toString('hex'),meta,plain,privateKey,sequence(96,12));
  assert.equal(frame.toString('hex'),'606162636465666768696a6b129fc32e981e75af8b2fb1188f14a1ae3b22c565378f129b6fddbc773f1508');
});

async function sealedFixture(t, withExport=false) {
  const root=await mkdtemp(join(tmpdir(),'lumina-sealed-'));
  const primary=join(root,'primary'),backup=join(root,'backup');
  const exportDir=withExport ? join(root,'export') : undefined;
  const pairingKey=randomBytes(32).toString('hex');
  const id='5'.repeat(32);
  function credential(device,issued=Date.now()) {
    const prefix='lb2.'+device+'.iPhone.'+issued;
    return 'Bearer '+prefix+'.'+createHmac('sha256',pairingKey).update(prefix).digest('hex');
  }
  const phone=credential(id),other=credential('6'.repeat(32));
  let server,base;
  async function stop(){
    if (!server?.listening) return;
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
  t.after(async()=>{ await stop(); await rm(root,{recursive:true,force:true}); });
  await mkdir(primary); await mkdir(backup);
  if (exportDir) await mkdir(exportDir);
  async function start(){
    server=await receiver({primary,backup,token,syntheticOnly:true,pairingKey,exportDir});
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    base='http://127.0.0.1:'+server.address().port+'/v1/';
    return (await fetch(base+'status',{headers:{Authorization:phone}})).json();
  }
  const status=await start();
  assert.match(status.sealedUploadKey,/^[A-Za-z0-9+/]{43}=$/);
  const binding={'X-Lumina-Server-ID':status.serverId,'X-Lumina-Target-ID':status.targetId};
  const cancel=id=>fetch(base+'bound/uploads/'+id,{method:'DELETE',headers:{Authorization:phone,...binding}});
  const post=(path,body,auth=phone,headers=binding)=>fetch(base+path,{
    method:'POST',headers:{'Content-Type':'application/json',...headers,...(auth ? {Authorization:auth} : {})},body:JSON.stringify(body),
  });
  const put=(ticket,body,headers={})=>fetch(base+'bound/sealed/'+ticket,{
    method:'PUT',body,headers:{'Content-Type':'application/octet-stream',...headers},
  });
  async function duringPut({ticket,body},action) {
    const accepted=once(server,'request');
    const client=request(base+'bound/sealed/'+ticket,{
      method:'PUT',headers:{'Content-Length':body.length,Connection:'close'},
    });
    try {
      const result=once(client,'response');
      client.write(body.subarray(0,12));
      await accepted; // The receiver has already consumed the one-use ticket.
      await action();
      client.end(body.subarray(12));
      const [res]=await result;
      res.resume();
      return res.statusCode;
    } finally { client.destroy(); }
  }
  function prepare(plain,path='objects/'+resource(plain).sha256) {
    const {privateKey,publicKey}=generateKeyPairSync('x25519');
    const clientKey=Buffer.from(publicKey.export({format:'jwk'}).x,'base64url').toString('base64');
    const meta={path,bytes:plain.length,sha256:resource(plain).sha256,clientKey};
    const frame=(ticket,content=plain,identity=status)=>sealedFrame(identity,ticket,meta,content,privateKey);
    return {meta,frame};
  }
  async function issue(plain,path,auth=phone) {
    const {meta,frame}=prepare(plain,path);
    const res=await post('bound/sealed',meta,auth);
    assert.equal(res.status,201);
    checkBinding(res);
    const {ticket}=await res.json();
    assert.match(ticket,/^[a-f0-9]{64}$/);
    return {ticket,body:frame(ticket),frame};
  }
  function checkBinding(res){
    for (const [key,value] of Object.entries(binding)) assert.equal(res.headers.get(key),value);
  }
  return {id,primary,exportDir,phone,other,status,binding,post,put,duringPut,prepare,issue,checkBinding,start,stop,cancel,credential};
}

// The receiver deliberately keeps its foreground-only mode on systems
// without POSIX key storage. Exercise that path on every supported platform.
const hasPrivateKeyStorage=Boolean(process.getuid && constants.O_NOFOLLOW);
test('sealed upload requires a private key file and preserves the foreground route when unavailable',async t=>{
  const {p,connect,send}=await transferFixture(t,false);
  const key=join(p,'.lumina-sealed-upload.key');
  if (hasPrivateKeyStorage) {
    assert.ok((await (await send('status')).json()).sealedUploadKey);
    await chmod(key,0o644);
  } else {
    await assert.rejects(stat(key),{code:'ENOENT'});
  }
  const foreground=await connect();
  const status=await (await foreground('status')).json();
  assert.equal(status.sealedUploadKey,undefined);
  const headers={'X-Lumina-Server-ID':status.serverId,'X-Lumina-Target-ID':status.targetId};
  assert.equal((await foreground('bound/sealed',{},headers)).status,503);
  assert.equal((await foreground('bound/objects/'+resource(data).sha256,data,headers,'PUT')).status,201);
  assert.deepEqual(await readFile(join(p,'objects',resource(data).sha256)),data);
});

if (hasPrivateKeyStorage) {
  test('sealed upload only issues tickets to an authenticated bound client for valid byte ranges',async t=>{
    const {post,prepare,binding,phone,primary}=await sealedFixture(t);
    const {meta}=prepare(data);
    assert.equal((await post('bound/sealed',meta,null)).status,401);
    assert.equal((await post('bound/sealed',meta,phone,{})).status,412);
    assert.equal((await post('bound/sealed',meta,phone,{...binding,'X-Lumina-Target-ID':'b'.repeat(64)})).status,412);
    assert.equal((await post('sealed',meta,phone,{})).status,404);
    for (const invalid of [{bytes:0},{bytes:16*1024**2+1},{bytes:1.5},{clientKey:undefined},{clientKey:'invalid'},
      {clientKey:Buffer.alloc(32).toString('base64')},{sha256:resource(video).sha256},{path:'/'+meta.path},{path:'items/commit'}]) {
      assert.equal((await post('bound/sealed',{...meta,...invalid})).status,400);
    }
    assert.deepEqual(await readdir(join(primary,'objects')),[]);
  });

  test('sealed upload grants only the issuing device ownership and consumes a concurrent retry once',async t=>{
    const {issue,put,post,other,checkBinding,primary}=await sealedFixture(t);
    const {ticket,body}=await issue(data);
    assert.equal(body.length,data.length+28);
    const replies=await Promise.all([put(ticket,body),put(ticket,body)]);
    assert.deepEqual(replies.map(r=>r.status).sort(),[201,401]);
    const created=replies.find(r=>r.status===201);
    checkBinding(created);
    assert.deepEqual(await created.json(),{stored:true,alreadyPresent:false});
    const item={resources:[resource(data)]};
    assert.equal((await (await post('bound/verify',item)).json()).complete,true);
    assert.equal((await (await post('bound/verify',item,other)).json()).complete,false);
    const retry=await issue(data);
    const existing=await put(retry.ticket,retry.body);
    assert.equal(existing.status,200);
    assert.deepEqual(await existing.json(),{stored:true,alreadyPresent:true});
    assert.deepEqual(await readFile(join(primary,'objects',resource(data).sha256)),data);
  });

  test('sealed upload errors never publish bytes or permit a second attempt with the same ticket',async t=>{
    const {primary,issue,put,phone,binding,status}=await sealedFixture(t);
    for (const headers of [{Authorization:phone},binding,{'X-Chunk-SHA256':resource(data).sha256}]) {
      const {ticket,body}=await issue(data);
      assert.equal((await put(ticket,body,headers)).status,400);
      assert.equal((await put(ticket,body)).status,401);
    }
    for (const fault of ['length','tag','content','target']) {
      const {ticket,body,frame}=await issue(data);
      let bad=Buffer.from(body);
      if (fault==='length') bad=body.subarray(1);
      if (fault==='tag') bad[bad.length-1]^=1;
      if (fault==='content') bad=frame(ticket,Buffer.alloc(data.length));
      if (fault==='target') bad=frame(ticket,data,{...status,targetId:'f'.repeat(64)});
      assert.equal((await put(ticket,bad)).status,fault==='length'?411:422,fault);
      assert.equal((await put(ticket,body)).status,401,fault);
    }
    assert.deepEqual(await readdir(join(primary,'objects')),[]);
  });

  test('sealed upload cancellation retires pending tickets even if the same session ID is reused',async t=>{
    const {primary,post,issue,put,duringPut,cancel}=await sealedFixture(t);
    const begin=async()=>(await (await post('bound/uploads',resource(data))).json()).uploadId;
    const id=await begin();
    const pending=await issue(data,'uploads/'+id+'/0');
    const active=await issue(data,'uploads/'+id+'/0');
    assert.equal(await duringPut(active,async()=>{
      assert.equal((await cancel(id)).status,200);
      assert.equal(await begin(),id);
    }),401);
    assert.equal((await put(pending.ticket,pending.body)).status,401);
    assert.deepEqual(await readdir(join(primary,'.chunks',id)),['meta.json']);
  });

  test('sealed upload rejects a replaced export mount during delivery and before issuing another ticket',async t=>{
    const {primary,exportDir,post,issue,duringPut,prepare}=await sealedFixture(t,true);
    const active=await issue(data);
    assert.equal(await duringPut(active,async()=>{
      await rename(exportDir,exportDir+'-old');
      await mkdir(exportDir);
    }),503);
    assert.equal((await post('bound/sealed',prepare(data).meta)).status,503);
    assert.deepEqual(await readdir(join(primary,'objects')),[]);
    assert.deepEqual(await readdir(exportDir),[]);
  });

  test('sealed upload supports resumable chunks without exposing the chunk digest in the PUT reply',async t=>{
    const {primary,post,put,issue,prepare,other,checkBinding}=await sealedFixture(t);
    const first=Buffer.alloc(65536,13),plain=Buffer.concat([first,data]);
    const request={...resource(plain,'video'),chunkSize:first.length};
    const begin=()=>post('bound/uploads',request);
    const {uploadId}=await (await begin()).json();
    assert.ok(uploadId);
    const path='uploads/'+uploadId+'/';
    const {meta}=prepare(first,path+'0');
    assert.equal((await post('bound/sealed',meta,other)).status,403);
    assert.equal((await post('bound/sealed',{...meta,bytes:first.length-1})).status,400);
    const chunk=await issue(first,path+'0');
    const reply=await put(chunk.ticket,chunk.body);
    assert.equal(reply.status,200);
    checkBinding(reply);
    assert.deepEqual(await reply.json(),{ok:true,index:0,receivedBytes:first.length});
    const retry=await issue(first,path+'0');
    assert.equal((await put(retry.ticket,retry.frame(retry.ticket,Buffer.alloc(first.length)))).status,422);
    assert.deepEqual((await (await begin()).json()).uploadedChunks,[0]);
    const last=await issue(data,path+'1');
    assert.equal((await put(last.ticket,last.body)).status,200);
    assert.equal((await post('bound/'+path+'complete',{})).status,201);
    assert.deepEqual(await readFile(join(primary,'objects',request.sha256)),plain);
    assert.deepEqual(await readdir(join(primary,'.chunks')),[]);
  });

  test('sealed upload tickets expire and device revocation immediately blocks pending writes',async t=>{
    const {primary,post,issue,put,id,credential}=await sealedFixture(t);
    const nearingExpiry=credential('7'.repeat(32),Date.now()-365*86_400_000+60_000);
    const expiring=await issue(video,undefined,nearingExpiry);
    const old=await issue(data);
    const now=Date.now();
    let current=now+61_000;
    t.mock.method(Date,'now',()=>current);
    assert.equal((await put(expiring.ticket,expiring.body)).status,401);
    current=now+901_000;
    assert.equal((await put(old.ticket,old.body)).status,401);
    const pending=await issue(video);
    assert.equal((await post('bound/devices/revoke',{id},'Bearer '+token)).status,200);
    assert.equal((await put(pending.ticket,pending.body)).status,401);
    assert.deepEqual(await readdir(join(primary,'objects')),[]);
  });

  test('sealed upload ticket limits are per device and expire without blocking the next batch',async t=>{
    const {post,prepare,other}=await sealedFixture(t);
    const request=auth=>post('bound/sealed',prepare(data).meta,auth);
    for (let i=0;i<64;i++) {
      const res=await request();
      assert.equal(res.status,201);
      await res.json();
    }
    assert.equal((await request()).status,429);
    assert.equal((await request(other)).status,201);
    const later=Date.now()+901_000;
    t.mock.method(Date,'now',()=>later);
    assert.equal((await request()).status,201);
  });

  test('sealed upload key persists across restart and damaged key material disables only sealed uploads',async t=>{
    const {sealedFingerprint}=await import('./sealedUploads.mjs');
    const {primary,start,stop,status,post,put,issue,prepare}=await sealedFixture(t);
    const digest=resource(Buffer.from(status.sealedUploadKey,'base64')).sha256;
    assert.equal(await sealedFingerprint(primary),digest);
    const pending=await issue(data);
    await stop();
    assert.equal((await start()).sealedUploadKey,status.sealedUploadKey);
    assert.equal((await put(pending.ticket,pending.body)).status,401);
    const active=await issue(video);
    const file=join(primary,'.lumina-sealed-upload.key');
    assert.equal((await stat(file)).mode & 0o077,0);
    await writeFile(file,'damaged');
    assert.equal((await put(active.ticket,active.body)).status,401);
    await assert.rejects(sealedFingerprint(primary));
    await stop();
    const next=await start();
    assert.equal(next.ok,true);
    assert.equal(next.sealedUploadKey,undefined);
    assert.equal((await post('bound/sealed',prepare(data).meta)).status,503);
    assert.equal(await readFile(file,'utf8'),'damaged');
    await stop();
    await unlink(file);
    await assert.rejects(sealedFingerprint(primary),{code:'ENOENT'});
    await assert.rejects(stat(file),{code:'ENOENT'});
  });
}

test('verification saturation leaves eight uploads, receipt reads, prechecks and status available', {timeout:15000}, async t => {
  const pending = [];
  let received = 0;
  const ready = Promise.withResolvers();
  const {send} = await transferFixture(t, false, req => {
    if (['/v1/verify','/v1/uploads'].includes(req.url) && ++received === 9) ready.resolve();
  });
  const base = (await send('status')).url.replace(/status$/, '');
  try {
    // Leave one of the original eight upload slots for the complete PUT below.
    for (let i = 0; i < 9; i++) {
      const req = request(base + (i < 2 ? 'verify' : 'uploads'), {method:'POST', headers:{Authorization:'Bearer ' + token}});
      pending.push(req);
      req.on('error', () => {});
      req.write('{');
    }
    await ready.promise;
    const resources = [resource(data)];
    assert.equal((await send('verify/batch', {items:[{resources}]})).status, 503);
    assert.equal((await send('objects/' + resources[0].sha256, data, {}, 'PUT')).status, 201);
    assert.equal((await send('receipts/batch', {ids:[resources[0].sha256]})).status, 200);
    assert.equal((await send('verify/precheck', {items:[{resources}]})).status, 200);
    assert.equal((await send('status')).status, 200);
  } finally {
    for (const req of pending) req.destroy();
  }
});

test('status rejects runtime backup symlinks and batched verification has a byte budget', async t => {
  const {send, b} = await transferFixture(t);
  const part = {...resource(video,'video'), bytes: 8 * 1024 ** 3};
  const item = {resources:[part]};
  assert.equal((await send('verify/batch', {items:[item, item]})).status, 200);
  assert.equal((await send('verify/batch', {items:[item, item, item]})).status, 413);
  assert.equal((await (await send('status')).json()).backupMounted, true);
  await rename(join(b,'objects'),join(b,'original'));
  await symlink(join(b,'original'),join(b,'objects'),process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await (await send('status')).json()).backupMounted, false);
});

test('edited still requires a separate type 16 attachment in addition to adjustment data', async t => {
  const {send,b,exp} = await transferFixture(t);
  const buffers = [Buffer.from('original'),Buffer.from('render'),Buffer.from('<plist/>'),Buffer.from([0,255,2,7,0])];
  const roles = ['photo','adjusted-photo','adjustment-data','sidecar'];
  const names = ['edit.heic','render.jpg','edit.aae','edit.heic.com.apple.photos.apple-adjustment-envelope.bin'];
  const resources = roles.map((role,i) => ({...resource(buffers[i],role),filename:names[i]}));
  const commit = () => send('items/commit',{filename:names[0],resources});
  const verify = async () => (await (await send('verify/batch',{items:[{resources}]})).json()).items[0];
  for (const [i,part] of resources.entries()) {
    if (i === 3) {
      const partial = await verify();
      assert.equal(partial.complete,false);
      assert.deepEqual(partial.items.map(item => item.present),[true,true,true,false]);
      assert.equal((await commit()).status,409);
    }
    assert.equal((await send('objects/'+part.sha256,buffers[i],{},'PUT')).status,201);
    if (i === 3) {
      const single = await verify();
      assert.ok(single.complete && !single.backupVerified && !single.cleanupEligible);
    }
    await writeFile(join(b,'objects',part.sha256),buffers[i]);
  }
  const complete = await verify();
  assert.ok(complete.complete && complete.backupVerified && !complete.cleanupEligible);
  assert.deepEqual(complete.items.map(item => item.role),roles);
  const response = await commit();
  assert.equal(response.status,200);
  const receipt = await response.json();
  assert.equal(receipt.exportedPaths.length,4);
  assert.ok(receipt.exportedPaths[3].endsWith('_sidecar.bin'));
  for (const [i,path] of receipt.exportedPaths.entries()) assert.deepEqual(await readFile(join(exp,path)),buffers[i]);
  assert.equal((await send('verify',{resources:[...resources,resources[3]]})).status,400);
  await writeFile(join(b,'objects',resources[3].sha256),Buffer.alloc(buffers[3].length));
  const damaged = await verify();
  assert.ok(!damaged.backupVerified && !damaged.cleanupEligible);
});

test('all seven edited Live resources are mandatory, verified and preserved as a single backup', async t => {
  const {send,b,exp} = await transferFixture(t);
  const roles = ['live-photo','live-video','adjusted-photo','adjusted-video','adjustment-data',
    'adjustment-base-photo','adjustment-base-paired-video'];
  const buffers = roles.map(role => Buffer.from('edited Live ' + role));
  const resources = roles.map((role,i) => resource(buffers[i],role));
  const verify = async () => (await send('verify',{resources})).json();
  for (const [i,part] of resources.entries()) {
    assert.equal((await send('objects/'+part.sha256,buffers[i],{},'PUT')).status,201);
    if (i < 6) await writeFile(join(b,'objects',part.sha256),buffers[i]);
  }
  const missingBase = await verify();
  assert.equal(missingBase.complete,true);
  assert.equal(missingBase.backupVerified,false);
  assert.equal(missingBase.items[6].backed,false);
  await writeFile(join(b,'objects',resources[6].sha256),buffers[6]);
  const verdict = await verify();
  assert.equal(verdict.backupVerified,true);
  assert.equal(verdict.cleanupEligible,false);
  const response = await send('items/commit',{filename:'Edit.HEIC',resources});
  assert.equal(response.status,200);
  const receipt = await response.json();
  assert.equal(receipt.exportedPaths.length,7);
  for (const [i,path] of receipt.exportedPaths.entries()) {
    assert.equal(path.endsWith('.lumina-base'),i >= 5);
    assert.deepEqual(await readFile(join(exp,path)),buffers[i]);
  }
  assert.equal((await send('verify',{resources:[...resources,...resources.slice(2,4)]})).status,400);
});

test('server and target identities, bounded batch verification, speed probe, and 10 GiB session arithmetic', async t => {
  const {send,connect,p,b} = await transferFixture(t);
  const info = await (await send('status')).json();
  const restart = await (await (await connect())('status')).json();
  const other = await (await (await connect('new-library'))('status')).json();
  assert.ok(info.verifyBatchSupported && info.chunkHashSupported);
  assert.equal(restart.serverId, info.serverId);
  assert.equal(restart.targetId, info.targetId);
  assert.notEqual(other.targetId, info.targetId);
  assert.deepEqual(await (await send('diagnostics/speed',Buffer.alloc(1048576))).json(),{bytes:1048576});
  assert.equal((await send('diagnostics/speed',Buffer.alloc(33))).status,400);
  assert.deepEqual(await readdir(join(p,'objects')),[]);
  const photo = resource(data);
  const motion = resource(video,'video');
  const request = {items:[{resources:[photo]}, {resources:[motion]}, {resources:[photo]}]};
  await send('objects/'+photo.sha256,data,{},'PUT');
  await writeFile(join(b,'objects',photo.sha256),data);
  const verified = await (await send('verify/batch',request)).json();
  assert.deepEqual(verified.items.map(({complete,backupVerified,cleanupEligible}) => [complete,backupVerified,cleanupEligible]),
    [[true,true,false],[false,false,false],[true,true,false]]);
  await unlink(join(b,'objects',photo.sha256));
  assert.equal((await (await send('verify/batch',request)).json()).items[0].backupVerified,false);
  assert.equal((await send('verify/batch',{items:Array(51).fill(request.items[0])})).status,400);

  const large = {sha256:motion.sha256,bytes:10*1024**3,chunkSize:4*1024**2};
  const init = await send('uploads',large);
  if (info.primaryFreeBytes < 2 * large.bytes + info.minFreeBytes) {
    assert.equal(init.status,507);
  } else {
    assert.equal(init.status,201);
    const meta = await init.json();
    assert.equal(meta.totalChunks,2560);
    assert.deepEqual(await readdir(join(p,'.chunks',meta.uploadId)),['meta.json']);
  }
  assert.equal((await send('uploads',{...large,bytes:16*1024**3+1})).status,400);
  assert.equal((await send('uploads',{...large,chunkSize:1024**2})).status,400);
});

test('chunk digest mismatch is rejected and a damaged part is excluded from resume', async t => {
  const {send,p} = await transferFixture(t,false);
  const buf = Buffer.alloc(128*1024,5);
  const init = {...resource(buf,'video'),chunkSize:64*1024};
  const {uploadId} = await (await send('uploads',init)).json();
  const piece = buf.subarray(0,64*1024);
  const part = idx => 'uploads/'+uploadId+'/'+idx;
  const put = (idx,hash) => send(part(idx),piece,{'X-Chunk-SHA256':hash},'PUT');
  assert.equal((await put(0,'a'.repeat(64))).status,422);
  const expected = resource(piece).sha256;
  const uploaded = await Promise.all([put(0,expected),put(1,expected)]);
  assert.deepEqual(uploaded.map(r => r.status), [200,200]);
  await writeFile(join(p,'.chunks',uploadId,'part-0'), Buffer.alloc(piece.length,2));
  const resumed = await (await send('uploads',{...init,chunkSize:init.chunkSize*2})).json();
  assert.deepEqual(resumed.uploadedChunks,[1]);
  assert.equal(resumed.chunkSize,init.chunkSize);
  assert.equal((await put(0,expected)).status,200);
  assert.equal((await send('uploads/'+uploadId+'/complete',{})).status,201);
  assert.deepEqual(await readFile(join(p,'objects',init.sha256)),buf);
  assert.equal((await send('uploads/'+uploadId+'/complete',{})).status,200,'retry after a lost final acknowledgement');
  const committed = await (await send('items/commit',{resources:[init]})).json();
  assert.equal(committed.ingestStatus,'disabled');
  assert.deepEqual(committed.exportedPaths,[]);
});

test('receipt follows the exact handoff, retries reuse files, and album changes do not re-export the photo', async t => {
  const {send,exp} = await transferFixture(t);
  const r = resource(data);
  const entry = {deviceId:'iPhone-A',deviceName:'Test phone',filename:'same.jpg',
    albumPaths:['旅行/露营','最爱','最爱'],favorite:true,resources:[r]};
  assert.equal((await send('items/commit',entry)).status,409);
  await send('objects/'+r.sha256,data,{},'PUT');
  const commit = async body => (await send('items/commit',body)).json();
  const first = await commit(entry);
  assert.equal(first.ingestStatus,'pending');
  assert.deepEqual(await commit(entry),first);
  assert.equal(first.exportedPaths.length,1);
  const queue = join(exp,'.lumina-transfer');
  const requests = async () => (await readdir(queue)).filter(n => n.endsWith('.json'));
  assert.equal((await requests()).length,1);
  const name = (await requests())[0];
  const req = JSON.parse(await readFile(join(queue,name),'utf8'));
  assert.deepEqual(req.albumPaths,[...new Set(entry.albumPaths)].sort());
  assert.equal(req.favorite,true);
  const poll = async () => (await send('receipts/'+first.receiptId)).json();
  const ack = {receiptId:first.receiptId,targetLabel:req.targetLabel,requestId:req.requestId,ingestStatus:'imported'};
  await writeFile(join(queue,'acks',name),JSON.stringify({...ack,requestId:'stale'}));
  assert.equal((await poll()).ingestStatus,'pending');
  assert.ok(validTransfer('delivery',req));
  await writeFile(join(queue,'acks',name),JSON.stringify(ack));
  assert.equal((await poll()).ingestStatus,'pending','an unsigned ACK cannot settle a receipt');
  await writeFile(join(queue,'acks',name),'');
  assert.equal((await poll()).ingestStatus,'pending','invalid JSON is isolated to its receipt');
  await writeFile(join(queue,'acks',name),signedAck(ack));
  await unlink(join(exp,first.exportedPaths[0]));
  await unlink(join(queue,name));
  assert.equal((await poll()).ingestStatus,'imported');
  assert.equal((await commit(entry)).ingestStatus,'imported');
  const update = await commit({...entry,albumPaths:['旅行/露营','纪念']});
  assert.equal(update.receiptId,first.receiptId);
  assert.equal(update.ingestStatus,'pending');
  assert.deepEqual(update.exportedPaths,first.exportedPaths);
  await assert.rejects(stat(join(exp,first.exportedPaths[0])),{code:'ENOENT'});
  assert.equal((await requests()).length,1);
  const newName = (await requests())[0];
  const next = JSON.parse(await readFile(join(queue,newName),'utf8'));
  await writeFile(join(queue,'acks',newName),signedAck({...ack,requestId:next.requestId,ingestStatus:'failed'}));
  assert.equal((await poll()).ingestStatus,'failed');
  const retry = await commit({...entry,albumPaths:['旅行/露营','纪念']});
  assert.equal(retry.ingestStatus,'pending');
  assert.deepEqual(await readFile(join(exp,retry.exportedPaths[0])),data);
});

test('old gallery cannot turn an historical ACK and two receiver copies into a live cleanup proof', async t => {
  const {connect,exp,b} = await transferFixture(t);
  const send = await connect('a'.repeat(64));
  const part = resource(data);
  await send('objects/'+part.sha256,data,{},'PUT');
  await writeFile(join(b,'objects',part.sha256),data);
  const receipt = await (await send('items/commit',{deviceId:'fixture',filename:'fixture.jpg',resources:[part]})).json();
  const queue = join(exp,'.lumina-transfer');
  const name = (await readdir(queue)).find(name=>name.endsWith('.json'));
  const entry = JSON.parse(await readFile(join(queue,name),'utf8'));
  await writeFile(join(queue,'acks',name),signedAck({receiptId:entry.receiptId,targetLabel:entry.targetLabel,requestId:entry.requestId,ingestStatus:'imported'}));
  // No main-service proof handler is started (old gallery). The receiver
  // must not treat the old ACK as current, even though backup bytes match.
  const verdict = await (await send('verify',{resources:[part]})).json();
  assert.equal(verdict.backupVerified,true);
  assert.equal(verdict.catalogVerified,false);
  assert.equal(verdict.cleanupEligible,false);
  assert.equal((await (await send('receipts/'+receipt.receiptId)).json()).ingestStatus,'imported');
  assert.equal((await readdir(queue)).some(name=>name.startsWith('proof-')),false);
});

test('paired devices use independent credentials, persistent revocation and no self-revoke',async t=>{
  const {createHmac}=await import('node:crypto');
  const root=await mkdtemp(join(tmpdir(),'lumina-device-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const primary=join(root,'inbox'),backup=join(root,'backup'),pairingKey='x'.repeat(44);
  await mkdir(primary); await mkdir(join(backup,'objects'),{recursive:true});
  const start=async()=>{
    const s=await receiver({primary,backup,token,pairingKey,syntheticOnly:true});
    s.listen(0,'127.0.0.1'); await once(s,'listening');
    t.after(()=>{s.closeAllConnections();s.close();});
    return s;
  };
  let s=await start();
  const send=(auth,path='status',id)=>fetch('http://127.0.0.1:'+s.address().port+'/v1/'+path,{
    method:id?'POST':'GET',headers:{Authorization:'Bearer '+auth},body:id?JSON.stringify({id}):undefined});
  const signed=identity=>identity+'.'+createHmac('sha256',pairingKey).update(identity).digest('hex');
  const a='a'.repeat(32),b='b'.repeat(32),phone=signed('lb1.'+a+'.iPhone'),pad=signed('lb1.'+b+'.iPad');
  assert.equal((await send(phone.replace('iPhone','iPad'))).status,401);
  assert.equal((await send(phone)).status,200);
  assert.equal((await send(pad)).status,200);
  const upload = (auth, path, method, body) => fetch('http://127.0.0.1:'+s.address().port+'/v1/uploads'+path, {
    method, headers:{Authorization:'Bearer '+auth}, body,
  });
  const entry = JSON.stringify(resource(data));
  const {uploadId} = await (await upload(phone, '', 'POST', entry)).json();
  assert.ok(uploadId);
  await new Promise(resolve=>s.close(resolve));
  s=await start();
  const resumed = await (await upload(phone, '', 'POST', entry)).json();
  assert.equal(resumed.uploadId,uploadId);
  assert.equal(resumed.resumed,true);
  // Starting an independent session must not grant access to the phone's.
  const independent = await upload(pad, '', 'POST', entry);
  assert.equal(independent.status,201);
  const padSession = await independent.json();
  assert.notEqual(padSession.uploadId,uploadId);
  assert.equal(padSession.resumed,false);
  assert.deepEqual(padSession.uploadedChunks,[]);
  const denied = await upload(pad, '/'+uploadId+'/0', 'PUT', data);
  assert.equal(denied.status,403);
  assert.deepEqual(await denied.json(),{error:'upload_owner_mismatch'});
  assert.equal((await upload(pad, '/'+uploadId+'/complete','POST')).status,403);
  assert.equal((await upload(pad, '/'+uploadId, 'DELETE')).status,403);
  assert.equal((await upload(phone, '/'+padSession.uploadId, 'DELETE')).status,403);
  assert.equal((await upload(phone, '/'+uploadId, 'DELETE')).status,200);
  assert.equal((await upload(pad, '/'+padSession.uploadId+'/0', 'PUT', data)).status,200);
  assert.equal((await upload(pad, '/'+padSession.uploadId+'/complete','POST')).status,201);
  assert.equal((await upload(pad, '/'+padSession.uploadId+'/complete','POST')).status,200);
  assert.equal((await upload(phone, '/'+padSession.uploadId+'/complete','POST')).status,403);
  assert.equal((await send(phone,'devices')).status,403);
  assert.equal((await (await send(phone)).json()).devicesSupported,false);
  const devices=await (await send(token,'devices')).json();
  assert.equal(devices.current,null);
  assert.deepEqual(devices.devices.map(d=>d.id).sort(),[a,b]);
  assert.equal((await send(phone,'devices/revoke',a)).status,403);
  assert.equal((await send(phone,'devices/revoke',b)).status,403);
  assert.equal((await send(pad)).status,200);
  const chunks=join(primary,'.chunks');
  const extra=JSON.stringify(resource(video,'video'));
  const pending=await (await upload(pad,'','POST',extra)).json();
  const leftover=await readFile(join(chunks,pending.uploadId,'meta.json'));
  assert.equal((await send(token,'devices/revoke',b)).status,200);
  assert.deepEqual(await readdir(chunks),[]);
  assert.equal((await send(pad)).status,401);
  await new Promise(resolve=>s.close(resolve));
  // A power loss between durable revocation and cleanup cannot restore
  // the reservation, even if the entire staging directory is still there.
  await mkdir(join(chunks,pending.uploadId));
  await writeFile(join(chunks,pending.uploadId,'meta.json'),leftover);
  s=await start();
  assert.deepEqual(await readdir(chunks),[]);
  assert.equal((await send(pad)).status,401);
  assert.equal((await send(phone)).status,200);
  assert.equal((await send(token)).status,200);
});

test('chunk sessions isolate device retries, keep legacy parts across restarts and deduplicate the completed object', async t => {
  const {createHmac} = await import('node:crypto');
  const root = await mkdtemp(join(tmpdir(),'lumina-device-chunks-'));
  const primary = join(root,'primary'), backup = join(root,'backup'), pairingKey = 'y'.repeat(44);
  let server;
  async function stop() {
    if (!server) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = null;
  }
  t.after(async () => { await stop(); await rm(root,{recursive:true,force:true}); });
  await mkdir(primary); await mkdir(backup);
  async function start() {
    server = await receiver({primary,backup,token,pairingKey,syntheticOnly:true});
    server.listen(0,'127.0.0.1'); await once(server,'listening');
  }
  function device(id) {
    const identity = 'lb1.'+id.repeat(32)+'.iPhone';
    const auth = identity+'.'+createHmac('sha256',pairingKey).update(identity).digest('hex');
    return (path,body,method='POST') => fetch('http://127.0.0.1:'+server.address().port+'/v1/uploads'+path,{
      method, headers:{Authorization:'Bearer '+auth}, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  }
  const phone = device('a'), pairedAgain = device('b');
  const chunkSize = 64*1024;
  const bytes = Buffer.concat([Buffer.alloc(chunkSize,3),Buffer.alloc(chunkSize,7),Buffer.alloc(97,13)]);
  const meta = {...resource(bytes,'video'),chunkSize};
  const legacy = meta.sha256+'-'+meta.bytes;
  const chunks = join(primary,'.chunks');
  await start();
  const initial = await (await phone('',meta)).json();
  assert.equal((await phone('/'+initial.uploadId+'/0',bytes.subarray(0,chunkSize),'PUT')).status,200);
  await stop();
  // The previous receiver used one content-only ID, even for paired devices.
  if (initial.uploadId !== legacy) await rename(join(chunks,initial.uploadId),join(chunks,legacy));
  await start();
  const both = await Promise.all([phone('',meta),pairedAgain('',{...meta,chunkSize:chunkSize*2})]);
  assert.deepEqual(both.map(r=>r.status),[200,201]);
  const [first,next] = await Promise.all(both.map(r=>r.json()));
  assert.equal(first.uploadId,legacy);
  assert.deepEqual(first.uploadedChunks,[0]);
  assert.notEqual(next.uploadId,legacy);
  assert.deepEqual(next.uploadedChunks,[]);
  assert.equal(next.totalChunks,2);
  assert.equal((await pairedAgain('/'+legacy+'/complete')).status,403);
  assert.equal((await pairedAgain('/'+legacy,undefined,'DELETE')).status,403);
  assert.equal((await pairedAgain('/'+next.uploadId+'/1',bytes.subarray(2*chunkSize),'PUT')).status,200);
  await stop(); await start();
  const resumed = await (await pairedAgain('',meta)).json();
  assert.equal(resumed.uploadId,next.uploadId);
  assert.equal(resumed.chunkSize,2*chunkSize);
  assert.deepEqual(resumed.uploadedChunks,[1]);
  assert.deepEqual((await (await phone('',meta)).json()).uploadedChunks,[0]);
  assert.equal((await pairedAgain('/'+next.uploadId+'/0',bytes.subarray(0,2*chunkSize),'PUT')).status,200);
  assert.equal((await pairedAgain('/'+next.uploadId+'/complete')).status,201);
  // A different pairing's upload is not evidence that this device has
  // the remaining bytes. Resume them before accepting the duplicate.
  assert.equal((await phone('/'+legacy+'/complete')).status,409);
  assert.equal((await phone('/'+legacy+'/1',bytes.subarray(chunkSize,2*chunkSize),'PUT')).status,200);
  assert.equal((await phone('/'+legacy+'/2',bytes.subarray(2*chunkSize),'PUT')).status,200);
  assert.equal((await phone('/'+legacy+'/complete')).status,200);
  assert.deepEqual(await readdir(chunks),[]);
  assert.deepEqual(await readdir(join(primary,'objects')),[meta.sha256]);
  assert.deepEqual(await readFile(join(primary,'objects',meta.sha256)),bytes);

  // Both devices may finish the last chunk before either sees the object.
  const concurrent = Buffer.alloc(2*1024*1024,37);
  const other = resource(concurrent,'video');
  const sessions = await Promise.all([phone,pairedAgain].map(async send => {
    const init = await send('',other);
    assert.equal(init.status,201);
    const {uploadId} = await init.json();
    assert.equal((await send('/'+uploadId+'/0',concurrent,'PUT')).status,200);
    return () => send('/'+uploadId+'/complete');
  }));
  const replies = await Promise.all(sessions.map(complete=>complete()));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,201]);
  const results = await Promise.all(replies.map(r=>r.json()));
  assert.deepEqual(results.map(r=>r.alreadyPresent).sort(),[false,true]);
  assert.deepEqual(await readdir(chunks),[]);
  assert.deepEqual(await readFile(join(primary,'objects',other.sha256)),concurrent);
});

test('private pairing file, separate master and unsafe configuration rejection', {skip: process.platform==='win32'}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-private-pair-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const primary=join(root,'primary'),backup=join(root,'backup'),file=join(primary,'.pairing-key');
  await mkdir(primary); await mkdir(join(backup,'objects'),{recursive:true});
  const start=()=>receiver({primary,backup,token,syntheticOnly:true});
  await writeFile(file,token,{mode:0o600});
  await assert.rejects(start,/independent/);
  await writeFile(file,'x'.repeat(64));
  const s=await start();
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  try {
    const r=await fetch('http://127.0.0.1:'+s.address().port+'/v1/status',{headers:{authorization:'Bearer '+token}});
    assert.equal((await r.json()).devicesSupported,true);
  } finally { await new Promise(resolve=>s.close(resolve)); }
  const {chmod,rename}=await import('node:fs/promises');
  await chmod(file,0o644);
  await assert.rejects(start,/permissions/);
  await chmod(file,0o600);
  await rename(file,file+'.saved');
  await symlink(file+'.saved',file);
  await assert.rejects(start);
});

test('lightweight batch precheck and batch receipt lookup advertise capabilities without granting cleanup authority', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumina-precheck-test-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const [p, b, exp, index, originals, copies] = ['inbox', 'backup', 'export', 'index', 'originals', 'copies'].map(d => join(root, d));
  for (const dir of [p, join(b, 'objects'), exp, index, originals, copies]) await mkdir(dir, {recursive: true});
  const s = await receiver({primary: p, backup: b, exportDir: exp, token, syntheticOnly: true, existing: {index, originals, backups: copies}});
  s.listen(0, '127.0.0.1'); await once(s, 'listening');
  t.after(() => { s.closeAllConnections(); s.close(); });
  const base = 'http://127.0.0.1:' + s.address().port;
  const headers = {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'};

  const status = await (await fetch(base + '/v1/status', {headers})).json();
  assert.equal(status.precheckSupported, true);
  assert.equal(status.receiptBatchSupported, true);

  const photo = resource(data, 'photo');
  const clip = resource(Buffer.from('synthetic-video-payload-12345'), 'video');
  const catPhoto = resource(Buffer.from('catalog-photo-bytes'), 'photo');
  const missing = resource(Buffer.from('missing-bytes'), 'photo');

  assert.equal((await fetch(base + '/v1/objects/' + photo.sha256, {method: 'PUT', headers: {Authorization: 'Bearer ' + token}, body: data})).status, 201);
  assert.equal((await fetch(base + '/v1/objects/' + clip.sha256, {method: 'PUT', headers: {Authorization: 'Bearer ' + token}, body: Buffer.from('synthetic-video-payload-12345')})).status, 201);
  // Put matching backup for photo, wrong size for clip, and catalog pair for catPhoto
  await writeFile(join(b, 'objects', photo.sha256), data);
  await writeFile(join(b, 'objects', clip.sha256), Buffer.from('short'));
  await writeFile(join(originals, 'cat.heic'), Buffer.from('catalog-photo-bytes'));
  await writeFile(join(copies, 'cat.heic'), Buffer.from('catalog-photo-bytes'));
  await writeFile(join(index, catPhoto.sha256 + '.json'), JSON.stringify({original: 'cat.heic', backup: 'cat.heic'}));

  const preRes = await fetch(base + '/v1/verify/precheck', {
    method: 'POST', headers,
    body: JSON.stringify({items: [{resources: [photo]}, {resources: [clip]}, {resources: [catPhoto]}, {resources: [missing]}]}),
  });
  assert.equal(preRes.status, 200);
  const pre = await preRes.json();
  assert.equal(pre.previewOnly, true);
  assert.equal(pre.items.length, 4);
  assert.equal(pre.items[0].complete, true);
  assert.equal(pre.items[0].backupPresent, true);
  assert.equal(pre.items[0].cleanupEligible, undefined);
  assert.equal(pre.items[0].backupVerified, undefined);
  assert.equal(pre.items[0].cleanupRoleEligible, false, 'syntheticOnly receiver keeps cleanupRoleEligible false');
  assert.equal(pre.items[1].complete, true);
  assert.equal(pre.items[1].backupPresent, false, 'size mismatch fails backupPresent');
  assert.equal(pre.items[2].complete, true);
  assert.equal(pre.items[2].backupPresent, true, 'catalog pair passes precheck');
  assert.equal(pre.items[3].complete, false);
  assert.equal(pre.items[3].backupPresent, false);

  // Symlink redirect must be rejected by statFile
  await unlink(join(b, 'objects', photo.sha256));
  await symlink(join(p, 'objects', photo.sha256), join(b, 'objects', photo.sha256));
  const symPre = await (await fetch(base + '/v1/verify/precheck', {
    method: 'POST', headers, body: JSON.stringify({items: [{resources: [photo]}]}),
  })).json();
  assert.equal(symPre.items[0].complete, true);
  assert.equal(symPre.items[0].backupPresent, false, 'symlink backup must be rejected');

  // Limit and validation checks
  const over = Array.from({length: 101}, () => ({resources: [photo]}));
  assert.equal((await fetch(base + '/v1/verify/precheck', {method: 'POST', headers, body: JSON.stringify({items: over})})).status, 400);
  assert.equal((await fetch(base + '/v1/verify/precheck', {method: 'POST', headers, body: JSON.stringify({items: []})})).status, 400);

  // Commit two items and verify POST /v1/receipts/batch
  const c1 = await (await fetch(base + '/v1/items/commit', {
    method: 'POST', headers,
    body: JSON.stringify({filename: 'IMG_1.HEIC', deviceId: 'dev-1', resources: [photo]}),
  })).json();
  const c2 = await (await fetch(base + '/v1/items/commit', {
    method: 'POST', headers,
    body: JSON.stringify({filename: 'VID_1.MOV', deviceId: 'dev-1', resources: [clip]}),
  })).json();
  const queueDir = join(exp, '.lumina-transfer');
  const reqFiles = (await readdir(queueDir)).filter(f => f.endsWith('.json'));
  for (const name of reqFiles) {
    const reqObj = JSON.parse(await readFile(join(queueDir, name), 'utf8'));
    if (reqObj.receiptId === c1.receiptId) {
      await writeFile(join(queueDir, 'acks', name), signedAck({targetLabel:reqObj.targetLabel,requestId: reqObj.requestId, receiptId: reqObj.receiptId, ingestStatus: 'imported'}));
    }
  }
  const corrupt = reqFiles.find(name => name.startsWith(c2.receiptId + '-'));
  assert.ok(corrupt);
  await writeFile(join(queueDir,'acks',corrupt),'{');
  const unknownId = '0'.repeat(64);
  const rbRes = await fetch(base + '/v1/receipts/batch', {
    method: 'POST', headers, body: JSON.stringify({ids: [c1.receiptId, c2.receiptId, unknownId, c1.receiptId]}),
  });
  assert.equal(rbRes.status, 200);
  const rb = await rbRes.json();
  assert.equal(rb.receipts[c1.receiptId].ingestStatus, 'imported');
  assert.equal(rb.receipts[c2.receiptId].ingestStatus, 'pending');
  assert.equal(rb.receipts[unknownId], null);
  assert.equal((await fetch(base + '/v1/receipts/batch', {method: 'POST', headers, body: JSON.stringify({ids: ['not-a-hash']})})).status, 400);
  assert.equal((await fetch(base + '/v1/receipts/batch', {method: 'POST', headers, body: JSON.stringify({ids: Array.from({length: 101}, () => unknownId)})})).status, 400);
});

test('fresh roots are checked before initialization, independent volumes remain mandatory and redirects are rejected', async t => {
  const root = await mkdtemp(join(tmpdir(),'lumina-startup-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const primary=join(root,'primary'), backup=join(root,'backup');
  await mkdir(primary);
  await mkdir(backup);
  await assert.rejects(receiver({primary,backup,token}),/separate mounted/);
  assert.deepEqual(await readdir(backup),[]);
  assert.deepEqual(await readdir(primary),[]);
  const options={primary,backup,token,syntheticOnly:true};
  await checkReceiverStorage(options);
  await assert.rejects(checkReceiverStorage({...options, pairingKey: token}), /independent/);
  await assert.rejects(receiver({...options, pairingKey:'too-short'}), /pairing key/);
  await assert.rejects(checkReceiverStorage({...options, exportDir:primary}), /separate directory/);
  assert.deepEqual(await readdir(primary),[]);
  assert.deepEqual(await readdir(backup),[]);
  const server = await receiver(options);
  server.close();
  assert.ok((await stat(join(backup,'objects'))).isDirectory());
  await rename(join(backup,'objects'),join(backup,'saved'));
  await symlink(join(backup,'saved'),join(backup,'objects'),process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(receiver(options),/Unexpected backup redirect/);
  assert.equal(receiverMode(), 'receive');
  assert.throws(() => receiverMode(undefined, undefined, true), /docker-compose\.ingest/);
  assert.equal(receiverMode('/export','a'.repeat(64),true), 'ingest');
  assert.equal(receiverMode('/export','a'.repeat(64)), 'ingest');
  for (const [dir, label] of [['/export',undefined], ['/export','bad'], [undefined,'a'.repeat(64)]]) {
    assert.throws(() => receiverMode(dir,label), /TARGET_ID/);
  }
});

test('deployment status reports binding separately from a verified copy and never publishes credentials', async t => {
  const {send, exp, connect} = await transferFixture(t);
  const unbound=await (await send('status')).json();
  assert.equal(unbound.mode,'ingest');
  assert.equal(unbound.targetBound,false);
  assert.equal(unbound.independentFilesystem,false);
  const bound=await connect('c'.repeat(64));
  const result=await (await bound('status')).json();
  assert.equal(result.targetBound,true);
  const marker=await readFile(join(exp,'.lumina-transfer','receiver-status.json'),'utf8');
  assert.equal(JSON.parse(marker).targetLabel,'c'.repeat(64));
  assert.ok(!marker.includes(token) && !marker.includes(exp));
  const verification=await (await bound('verify',{resources:[resource(data)]})).json();
  assert.equal(verification.backupVerified,false);
});

test('receiver keeps storage identity across same-volume directory replacement', async t => {
  const {p,b,exp,connect}=await transferFixture(t);
  const send=await connect('f'.repeat(64));
  const part=resource(data);
  const entry={deviceId:'demo',resources:[part]};
  const status=async ()=>(await send('status')).json();
  assert.equal((await send('objects/'+part.sha256,data,{},'PUT')).status,201);
  await writeFile(join(b,'objects',part.sha256),data);
  assert.equal((await (await send('verify',entry)).json()).backupVerified,true);
  assert.equal((await status()).targetBound,true);

  await rename(b,b+'-old');
  await mkdir(join(b,'objects'),{recursive:true});
  await writeFile(join(b,'objects',part.sha256),data);
  assert.equal((await status()).backupMounted,false);
  const degraded=await (await send('verify',entry)).json();
  assert.equal(degraded.complete,true);
  assert.equal(degraded.backupVerified,false);
  const preview=await (await send('verify/precheck',{items:[entry]})).json();
  assert.equal(preview.items[0].backupPresent,false);

  await rename(exp,exp+'-old');
  await mkdir(exp);
  assert.equal((await status()).targetBound,false);
  const offlineProof=await (await send('verify',entry)).json();
  assert.equal(offlineProof.catalogVerified,false);
  assert.equal(offlineProof.cleanupEligible,false);
  assert.equal((await send('items/commit',entry)).status,503);
  assert.deepEqual(await readdir(exp),[]);

  await rename(p,p+'-old');
  await mkdir(join(p,'objects'),{recursive:true});
  assert.equal((await status()).primaryReady,false);
  assert.equal((await send('objects/'+part.sha256,data,{},'PUT')).status,503);
  assert.deepEqual(await readdir(join(p,'objects')),[]);
});

test('pairing expiry reports only the authenticated credential and warns at 90, 30 and 7 days',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-pairing-expiry-'));
  const primary=join(root,'primary'),backup=join(root,'backup'),pairingKey=randomBytes(32).toString('hex');
  const day=86_400_000, epoch=Date.now(), legacyEnd=epoch+365*day;
  let now=epoch;
  t.mock.method(Date,'now',()=>now);
  await mkdir(primary); await mkdir(backup);
  let server;
  const stop=async()=>{
    if (!server?.listening) return;
    const done=once(server,'close');
    server.close(); server.closeAllConnections(); await done;
  };
  t.after(async()=>{ await stop(); await rm(root,{recursive:true,force:true}); });
  const start=async()=>{
    server=await receiver({primary,backup,token,pairingKey,syntheticOnly:true});
    server.listen(0,'127.0.0.1'); await once(server,'listening');
  };
  const sign=identity=>identity+'.'+createHmac('sha256',pairingKey).update(identity).digest('hex');
  const a='1'.repeat(32),b='2'.repeat(32),old=sign('lb1.'+a+'.iPhone');
  const issued=epoch-275*day,modern=sign('lb2.'+b+'.iPad.'+issued);
  const call=(auth,path='status',headers={},id)=>fetch('http://127.0.0.1:'+server.address().port+'/v1/'+path,{
    headers:{Authorization:'Bearer '+auth,...headers},method:id?'POST':'GET',body:id?JSON.stringify({id}):undefined,
    signal:AbortSignal.timeout(5000)});
  await start();
  const admin=await (await call(token)).json();
  for (const key of ['pairingExpiresAt','pairingExpiryWarningDays','legacyPairingExpiresAt']) assert.ok(!(key in admin));
  const status=await (await call(old)).json();
  assert.equal(status.pairingExpiresAt,legacyEnd);
  assert.ok(!('pairingExpiryWarningDays' in status));
  const bound={'X-Lumina-Server-ID':status.serverId,'X-Lumina-Target-ID':status.targetId};
  const reply=await call(modern,'bound/status',bound);
  assert.match(reply.headers.get('cache-control'),/no-store/);
  const own=await reply.json();
  assert.equal(own.pairingExpiresAt,issued+365*day);
  assert.equal(own.pairingExpiryWarningDays,90);
  assert.ok(!('legacyPairingExpiresAt' in own) && !JSON.stringify(own).includes(a));
  assert.equal((await call(modern,'devices')).status,403);
  await stop();
  now=epoch+90*day;
  await start();
  assert.equal((await call(modern)).status,401);
  const listing=await (await call(token,'devices')).json();
  assert.equal(listing.legacyPairingExpiresAt,legacyEnd);
  assert.equal(listing.devices.find(d=>d.id===a).expiresAt,legacyEnd);
  assert.equal(listing.devices.find(d=>d.id===b).expiresAt,issued+365*day);
  for (const [remaining,warning] of [[90*day+1,undefined],[90*day,90],[30*day+1,90],[30*day,30],[7*day+1,30],[7*day,7],[1,7]]) {
    now=legacyEnd-remaining;
    const info=await (await call(old)).json();
    assert.equal(info.pairingExpiresAt,legacyEnd);
    assert.equal(info.pairingExpiryWarningDays,warning);
  }
  now=legacyEnd;
  assert.equal((await call(old)).status,401);
  assert.equal((await call(token,'devices/revoke',{},a)).status,200);
  assert.deepEqual((await (await call(token,'devices')).json()).devices.map(d=>d.id),[b]);
});

test('pairing expiry never derives an issue date from last use or ambiguous credentials',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {openDevices}=await import('./devices.mjs');
  const root=await realpath(await mkdtemp(join(tmpdir(),'lumina-pairing-dates-')));
  const key=randomBytes(32).toString('hex'),id='3'.repeat(32),issued=Date.now()-600_000;
  const db=new DatabaseSync(join(root,'.lumina-devices.sqlite'));
  try {
    db.exec('CREATE TABLE devices(id TEXT PRIMARY KEY, model TEXT NOT NULL, seen INTEGER NOT NULL, commits INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0)');
    db.prepare("INSERT INTO devices(id,model,seen) VALUES(?,'iPhone',?)").run(id,Date.now());
  } finally { db.close(); }
  const sign=time=>{
    const prefix='lb2.'+id+'.iPhone.'+time;
    return 'Bearer '+prefix+'.'+createHmac('sha256',key).update(prefix).digest('hex');
  };
  let devices=await openDevices(root,key,100);
  t.after(async()=>{ devices.close(); await rm(root,{recursive:true,force:true}); });
  assert.equal(devices.authenticate(sign(issued).replace('iPhone','iPad')),null);
  assert.equal(devices.list()[0].expiresAt,undefined);
  assert.equal(devices.authenticate(sign(issued)),id);
  assert.equal(devices.list()[0].expiresAt,issued+100*86_400_000);
  devices.close();
  devices=await openDevices(root,key,101);
  assert.equal(devices.list()[0].expiresAt,issued+101*86_400_000);
  assert.equal(devices.authenticate(sign(issued+100)),id);
  assert.equal(devices.list()[0].expiresAt,undefined);
  assert.equal(devices.authenticate(sign(issued)),id);
  assert.equal(devices.list()[0].expiresAt,undefined);
});

test('pairing expiry refuses a damaged migration clock instead of starting another legacy window',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {openDevices,checkDeviceRegistry}=await import('./devices.mjs');
  const root=await realpath(await mkdtemp(join(tmpdir(),'lumina-pairing-epoch-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const key=randomBytes(32).toString('hex'),file=join(root,'.lumina-devices.sqlite');
  const {dev}=await stat(root);
  (await openDevices(root,key)).close();
  for (const sql of ["UPDATE pairing_epoch SET started='invalid'",'DELETE FROM pairing_epoch','DROP TABLE pairing_epoch','DROP TABLE uploaded']) {
    const db=new DatabaseSync(file);
    try { db.exec(sql); } finally { db.close(); }
    const before=await readFile(file);
    await assert.rejects(checkDeviceRegistry(root,dev,[]),/registry/);
    await assert.rejects(openDevices(root,key),/pairing epoch/);
    assert.deepEqual(await readFile(file),before);
  }
});

test('pairing expiry refuses a missing upload ledger even with a valid migration clock',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {openDevices,checkDeviceRegistry}=await import('./devices.mjs');
  const root=await realpath(await mkdtemp(join(tmpdir(),'lumina-pairing-ledger-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const key=randomBytes(32).toString('hex'),file=join(root,'.lumina-devices.sqlite');
  const {dev}=await stat(root);
  const devices=await openDevices(root,key,1);
  const revoked='9'.repeat(32);
  try { devices.revoke(revoked); } finally { devices.close(); }
  const db=new DatabaseSync(file);
  try {
    db.exec('DROP TABLE uploaded');
    assert.equal(db.prepare('SELECT started FROM pairing_epoch WHERE id=1').get().started,
      devices.legacyPairingExpiresAt-86_400_000);
    assert.equal(db.prepare('SELECT revoked FROM devices WHERE id=?').get(revoked).revoked,1);
  } finally { db.close(); }
  const before=await readFile(file);
  await assert.rejects(checkDeviceRegistry(root,dev,[]),/registry/);
  assert.deepEqual(await readFile(file),before);
  await assert.rejects(openDevices(root,key),/Missing upload ledger/);
  assert.deepEqual(await readFile(file),before);
});

test('pairing expiry rolls back interrupted initialization and preserves an old device table',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {openDevices}=await import('./devices.mjs');
  const root=await realpath(await mkdtemp(join(tmpdir(),'lumina-pairing-init-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const key=randomBytes(32).toString('hex'),file=join(root,'.lumina-devices.sqlite');
  const id='7'.repeat(32);
  const exec=DatabaseSync.prototype.exec;
  const interrupted=t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
    if (/CREATE TABLE IF NOT EXISTS pairing_dates/.test(sql)) throw new Error('Interrupted initialization');
    return exec.call(this,sql);
  });
  for (const tables of [[],['devices']]) {
    await assert.rejects(openDevices(root,key),/Interrupted initialization/);
    const db=new DatabaseSync(file);
    try {
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name),tables);
      if (!tables.length) {
        db.exec('CREATE TABLE devices(id TEXT PRIMARY KEY, model TEXT NOT NULL, seen INTEGER NOT NULL, commits INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0)');
        db.prepare("INSERT INTO devices(id,model,seen,revoked) VALUES(?,'iPhone',0,1)").run(id);
      }
    } finally { db.close(); }
  }
  interrupted.mock.restore();
  const devices=await openDevices(root,key);
  try { assert.ok(devices.revoked(id)); } finally { devices.close(); }
});

test('device lifetimes, pre-enrollment revocation and statistics remain independent of object authorization', async t=>{
  const {createHmac}=await import('node:crypto');
  const {DatabaseSync}=await import('node:sqlite');
  const {openDevices}=await import('./devices.mjs');
  const {realpath}=await import('node:fs/promises');
  const root=await realpath(await mkdtemp(join(tmpdir(),'lumina-paired-test-')));
  t.after(async()=>rm(root,{recursive:true,force:true}));
  const pairingKey=randomBytes(32).toString('hex');
  const device='3'.repeat(32);
  const sign=identity=>'Bearer '+identity+'.'+createHmac('sha256',pairingKey).update(identity).digest('hex');
  const issue=at=>sign('lb2.'+device+'.iPhone.'+at);
  const legacy=sign('lb1.'+device+'.iPhone');
  const valid=issue(Date.now());
  const unused='4'.repeat(32);
  const registry=join(root,'.lumina-devices.sqlite');
  await assert.rejects(openDevices(root,pairingKey,0),/TTL_DAYS/);
  let devices=await openDevices(root,pairingKey,1);
  try {
    assert.equal(devices.authenticate(issue(Date.now()-86_401_000)),null);
    assert.equal(devices.authenticate(issue(Date.now()+61_000)),null);
    assert.equal(devices.authenticate(valid),device);
    assert.equal(devices.authenticate(legacy),device);
    devices.revoke(unused);
    assert.equal(devices.authenticate(sign('lb2.'+unused+'.iPhone.'+Date.now())),null);
    const hash=resource(data).sha256;
    devices.uploaded(device,hash,data.length);
    assert.equal(devices.owns(device,hash,data.length),true);
    const db=new DatabaseSync(registry);
    try {
      db.exec('UPDATE devices SET seen=0; UPDATE pairing_epoch SET started=0; BEGIN IMMEDIATE');
      assert.equal(devices.authenticate(valid),device);
      devices.committed(device);
      assert.throws(()=>devices.revoke(device),/locked/);
    } finally { db.close(); }
    devices.close();
    devices=await openDevices(root,pairingKey,1);
    assert.equal(devices.authenticate(legacy),null);
    assert.equal(devices.authenticate(valid),device);
    assert.equal(devices.owns(device,hash,data.length),true);
    assert.equal(devices.authenticate(sign('lb1.'+unused+'.iPad')),null);
    await rename(registry,registry+'.saved');
    await writeFile(registry,'replacement');
    assert.throws(()=>devices.authenticate(valid),/changed/);
    devices.committed(device);
    assert.equal(await readFile(registry,'utf8'),'replacement');
  } finally { devices.close(); }
});

test('receiver recovery reaps only owned orphan files after the last live lease closes', async t=>{
  const {randomUUID}=await import('node:crypto');
  const root=await mkdtemp(join(tmpdir(),'lumina-staging-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const primary=join(root,'primary'),backup=join(root,'backup'),exportDir=join(root,'export');
  for(const dir of [primary,backup,exportDir]) await mkdir(dir);
  const start=async()=>{
    const s=await receiver({primary,backup,exportDir,token,syntheticOnly:true});
    s.listen(0,'127.0.0.1');
    await once(s,'listening');
    t.after(()=>{ if (s.listening) s.close(); });
    return s;
  };
  const first=await start();
  const {id}=JSON.parse(await readFile(join(primary,'.transfer-server.json'),'utf8'));
  const incoming=join(primary,'objects','.incoming-'+id+'-'+randomUUID());
  const marker=join(exportDir,'.lumina-export-'+id+'-'+randomUUID());
  const nested=join(exportDir,'2026','07','.lumina-export-'+id+'-'+randomUUID());
  const other=join(exportDir,'.lumina-export-'+randomUUID()+'-'+randomUUID());
  const retiring=join(primary,'.chunks','.retiring-'+randomUUID());
  await mkdir(join(exportDir,'2026','07'),{recursive:true});
  await mkdir(retiring);
  for(const f of [incoming,marker,nested,other,join(retiring,'part-1')]) await writeFile(f,data);
  const second=await start();
  for(const f of [incoming,marker,nested,other]) assert.deepEqual(await readFile(f),data);
  await new Promise(resolve=>first.close(resolve));
  await new Promise(resolve=>second.close(resolve));
  const third=await start();
  for(const f of [incoming,marker,nested,retiring]) await assert.rejects(stat(f),{code:'ENOENT'});
  assert.deepEqual(await readFile(other),data);
  await new Promise(resolve=>third.close(resolve));
});

test('only explicitly trusted proxy IPs and CIDRs may set the right-most forwarded address',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lumina-proxy-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const primary=join(root,'primary'),backup=join(root,'backup');
  await mkdir(primary); await mkdir(backup);
  const options={primary,backup,token,syntheticOnly:true,authMaxFailures:1};
  for (const value of ['*','127.0.0.1/0','::1/129','127.0.0.1/32/32'])
    await assert.rejects(receiver({...options,trustedProxies:value}),/TRUSTED_PROXIES/);
  for (const trustedProxies of ['192.0.2.0/24','127.0.0.1','10.1.1.1, 127.0.0.0/8']) {
    const s=await receiver({...options,trustedProxies});
    s.listen(0,'127.0.0.1');
    await once(s,'listening');
    try {
      const query=credential=>fetch('http://127.0.0.1:'+s.address().port+'/v1/status',
        {headers:{Authorization:'Bearer '+credential,'X-Forwarded-For':'192.0.2.2, 192.0.2.9'}});
      assert.equal((await query('wrong')).status,401);
      assert.equal((await query(token)).status,trustedProxies==='192.0.2.0/24'?200:429);
    } finally { await new Promise(resolve=>s.close(resolve)); }
  }
});

async function syntheticReceiptStore(t, beforeHash) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'lumina-publish-')));
  t.after(() => rm(root,{recursive:true,force:true}));
  const primary = join(root,'primary'), dir = join(root,'export'), manifestsRoot = join(primary,'manifests');
  await mkdir(manifestsRoot,{recursive:true});
  await mkdir(dir);
  const {dev,ino} = await stat(dir);
  const receipts = await createReceiptStore({
    primary, manifestsRoot, exportRoot:{dir,dev,ino}, targetLabel:'7'.repeat(64), syntheticOnly:true,
    reserveSpace: async () => () => {}, isAuthorized: () => true,
    async digestFile(file) {
      await beforeHash?.();
      return resource(await readFile(file)).sha256;
    },
  });
  const sourcePath = join(primary,'source.jpg');
  await writeFile(sourcePath,data);
  return {primary,dir,receipts,queue:join(dir,'.lumina-transfer'),photo:{...resource(data),sourcePath}};
}

test('phone publication rolls back only its own files and rejects duplicate live resource names', async t => {
  const {dir,receipts,photo,queue} = await syntheticReceiptStore(t);
  const entry = {filename:'img.JPG'};
  const still = {...photo,role:'live-photo'};
  const movie = {...resource(video,'live-video'),filename:'img.mov',sourcePath:join(dir,'absent.mov')};
  await assert.rejects(receipts.commit(entry,[still,{...movie,filename:'img.jpg'}]),{status:400});
  await assert.rejects(receipts.commit(entry,[still,movie]),{code:'ENOENT'});
  const folder = join(dir,'Unsorted');
  assert.deepEqual(await readdir(folder),[]);
  await writeFile(join(folder,entry.filename),data);
  await assert.rejects(receipts.commit(entry,[still,movie]),{code:'ENOENT'});
  assert.deepEqual(await readFile(join(folder,entry.filename)),data);
  assert.deepEqual(await readdir(queue),['acks']);
});

test('interrupted export without a journal keeps the scan barrier and all originals',async t=>{
  const {randomUUID}=await import('node:crypto');
  const {primary,dir,receipts}=await syntheticReceiptStore(t);
  const backup=join(primary,'..','backup');
  await mkdir(backup);
  const serverId=receipts.serverId;
  const marker=join(dir,'.lumina-export-'+serverId+'-'+randomUUID());
  const record=JSON.stringify({serverId,receiptId:'f'.repeat(64)});
  await writeFile(marker,record);
  await writeFile(join(dir,'still.jpg'),data);
  await assert.rejects(receiver({primary,backup,exportDir:dir,token,syntheticOnly:true}),/Missing interrupted delivery/);
  assert.equal(await readFile(marker,'utf8'),record);
  assert.deepEqual(await readFile(join(dir,'still.jpg')),data);
});

for (const smb of [false,true]) test('interrupted ' + (smb ? 'SMB copy' : 'Live link') + ' stays fenced until recovery and retry',async t=>{
  const {default:fs}=await import('node:fs/promises');
  const {syncBuiltinESMExports}=await import('node:module');
  const {primary,dir,receipts,photo,queue}=await syntheticReceiptStore(t);
  const backup=join(primary,'..','backup');
  await mkdir(backup);
  const still={...photo,role:'live-photo'};
  const motion={...resource(video,'live-video'),filename:'img.mov',sourcePath:join(primary,'movie')};
  const dest=join(dir,'Unsorted','img.jpg');
  const commit=()=>receipts.commit({filename:'img.jpg'},[still,motion]);
  const originalUnlink=fs.unlink;
  // Stop rollback at the first file, leaving exactly the on-disk state of
  // a receiver killed between publishing the still and publishing the movie.
  const blocked=t.mock.method(fs,'unlink',async file=>{
    if (file===dest) throw Object.assign(new Error('interrupted'),{code:'EBUSY'});
    return originalUnlink(file);
  });
  const noLinks=smb && t.mock.method(fs,'link',async()=>{ throw Object.assign(new Error('SMB'),{code:'ENOTSUP'}); });
  syncBuiltinESMExports();
  try { await assert.rejects(commit(),{code:'EBUSY'}); }
  finally {
    blocked.mock.restore();
    if (noLinks) noLinks.mock.restore();
    syncBuiltinESMExports();
  }
  if (smb) await fs.truncate(dest,4);
  const requestFile=(await readdir(queue)).find(name=>name.endsWith('.json'));
  const draft=JSON.parse(await readFile(join(queue,requestFile)));
  assert.ok(validTransfer('publication',draft));
  assert.equal(validTransfer('delivery',draft),false);
  const start=(label='7')=>receiver({primary,backup,exportDir:dir,token,syntheticOnly:true,targetLabel:label.repeat(64)});
  await assert.rejects(start('6'),/original export target/);
  await rename(dest,dest+'.old');
  await writeFile(dest,'unrelated replacement');
  await assert.rejects(start(),/Interrupted delivery changed/);
  assert.equal(await readFile(dest,'utf8'),'unrelated replacement');
  assert.deepEqual(JSON.parse(await readFile(join(queue,requestFile))),draft);
  await rename(dest,join(dir,'other.jpg'));
  await rename(dest+'.old',dest);
  const server=await start();
  t.after(()=>server.close());
  assert.equal((await readdir(dir)).some(name=>name.startsWith('.lumina-export-')),false);
  assert.deepEqual(await readdir(join(dir,'Unsorted')),[]);
  const recovered=(await readdir(queue)).find(name=>name.startsWith('.recovered-'));
  assert.deepEqual(await readFile(join(queue,recovered,'img.jpg')),smb ? data.subarray(0,4) : data);
  assert.equal(await readFile(join(dir,'other.jpg'),'utf8'),'unrelated replacement');
  await writeFile(motion.sourcePath,video);
  assert.deepEqual((await commit()).exportedPaths,['Unsorted/img.jpg','Unsorted/img.mov']);
  const files=(await readdir(queue)).filter(name=>name.endsWith('.json'));
  assert.equal(files.length,1);
  assert.ok(validTransfer('delivery',JSON.parse(await readFile(join(queue,files[0])))));
  assert.deepEqual(await readFile(dest),data);
  assert.deepEqual(await readFile(join(dir,'Unsorted','img.mov')),video);
});

test('phone publication rechecks waiting commits and setup against the original directory identity', async t => {
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  const {primary,dir,receipts,photo} = await syntheticReceiptStore(t,async () => {
    started.resolve();
    await proceed.promise;
  });
  const first = receipts.commit({filename:'first.jpg'},[photo]);
  await started.promise;
  const second = receipts.commit({filename:'second.jpg'},[photo]);
  const checked = Promise.all([first,second].map(p => assert.rejects(p,{status:503})));
  try {
    await rename(primary,primary+'-old');
    await mkdir(join(primary,'manifests'),{recursive:true});
  } finally { proceed.resolve(); }
  await checked;
  await assert.rejects(receipts.publishSetup({targetBound:true}),{status:503});
  assert.deepEqual(await readdir(join(dir,'Unsorted')),[]);
  assert.deepEqual(await readdir(join(primary,'manifests')),[]);
});

test('large proof waits use the phone budget and require a signed reply on the original inode', async t => {
  const {queue,receipts} = await syntheticReceiptStore(t);
  const pending = receipts.catalogProof([[{...resource(video,'video'),bytes:16*1024**3}]]);
  let name;
  for (let i=0; i<100 && !name; i++) {
    name = (await readdir(queue)).find(file => file.startsWith('proof-'));
    if (!name) await sleep(10);
  }
  assert.ok(name);
  const file = join(queue,name);
  const bytes = await readFile(file), req = JSON.parse(bytes);
  assert.ok(validTransfer('proof',req));
  const remaining = req.expiresAt - Date.now();
  assert.ok(remaining > 120_000 && remaining <= MAX_PROOF_MS);
  const response = {requestId:req.requestId,requestDigest:resource(bytes).sha256,catalogVerified:[true]};
  await writeFile(file,JSON.stringify(response));
  await sleep(250);
  await rename(file,file+'.saved');
  await writeFile(file,JSON.stringify(signTransfer('proof-reply',response)));
  await sleep(400);
  await rename(file+'.saved',file);
  await writeFile(file,JSON.stringify(signTransfer('proof-reply',{...response,catalogVerified:[false]})));
  assert.deepEqual(await pending,[false]);
  assert.deepEqual(await readdir(queue),['acks']);
});

test('chunk reservations count only unwritten bytes and direct uploads retire expired sessions', async t=>{
  const {default:fs}=await import('node:fs/promises');
  const {syncBuiltinESMExports}=await import('node:module');
  const {p,send}=await transferFixture(t,false);
  const chunkSize=256*1024;
  const bytes=Buffer.alloc(2*chunkSize,93);
  const meta={...resource(bytes,'video'),chunkSize};
  const info=await (await send('status')).json();
  const {bsize}=await fs.statfs(p);
  const budget=info.minFreeBytes+2*bytes.length+2*bsize;
  let written=0;
  // Model just enough free blocks for the upload, its digests and assembly.
  // Verify the real pipeline using a deterministic free-space measurement.
  const meter=t.mock.method(fs,'statfs',async()=>({bsize,bavail:Math.ceil((budget-written)/bsize)}));
  syncBuiltinESMExports();
  try {
    const first=await send('uploads',meta);
    assert.equal(first.status,201);
    const {uploadId}=await first.json();
    const chunkPath='uploads/'+uploadId+'/';
    const client=request(new URL(first.url+'/'+uploadId+'/0'),{
      method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Length':chunkSize},
    });
    client.on('error',()=>{});
    try {
      const response=once(client,'response');
      client.write(bytes.subarray(0,chunkSize/2));
      const dir=join(p,'.chunks',uploadId);
      for (let attempts=0; attempts<200; attempts++) {
        const name=(await readdir(dir)).find(name=>name.startsWith('.part-0-'));
        if (name && (await stat(join(dir,name))).size===chunkSize/2) break;
        if (attempts===199) assert.fail('partial write was not staged');
        await sleep(10);
      }
      written=chunkSize/2;
      assert.equal((await send(chunkPath+'1',bytes.subarray(chunkSize),{},'PUT')).status,200);
      client.end(bytes.subarray(chunkSize/2,chunkSize));
      const [res]=await response;
      res.resume();
      assert.equal(res.statusCode,200);
    } finally { client.destroy(); }
    written=bytes.length+2*bsize;
    assert.equal((await send(chunkPath+'complete',{})).status,201);
    written=0;
    const stale=await (await send('uploads',resource(video,'video'))).json();
    const dir=join(p,'.chunks',stale.uploadId);
    const old=new Date(Date.now()-49*3600_000);
    await fs.utimes(dir,old,old);
    const later=Date.now()+65_000;
    t.mock.method(Date,'now',()=>later);
    assert.equal((await send('objects/'+resource(data).sha256,data,{},'PUT')).status,201);
    await assert.rejects(stat(dir),{code:'ENOENT'});
  } finally {
    meter.mock.restore();
    syncBuiltinESMExports();
  }
});

test('receiver shutdown cancels a pending gallery proof without approving cleanup', {timeout:5000},async t=>{
  const {closeReceiver}=await import('./server.mjs');
  const root=await mkdtemp(join(tmpdir(),'lumina-stop-proof-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const [primary,backup,exportDir]=['primary','backup','export'].map(name=>join(root,name));
  for(const dir of [primary,backup,exportDir]) await mkdir(dir);
  const s=await receiver({primary,backup,exportDir,token,syntheticOnly:true,targetLabel:'8'.repeat(64)});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections(); if (s.listening) s.close();});
  const part=resource(data);
  for (const dir of [primary,backup]) await writeFile(join(dir,'objects',part.sha256),data);
  const result=fetch('http://127.0.0.1:'+s.address().port+'/v1/verify',{
    method:'POST',headers:{Authorization:'Bearer '+token,Connection:'close'},body:JSON.stringify({resources:[part]}),
  }).then(res=>res.json());
  const queue=join(exportDir,'.lumina-transfer');
  const hasProof=async()=>(await readdir(queue)).some(name=>name.startsWith('proof-'));
  for(let i=0; i<100 && !await hasProof(); i++) await sleep(10);
  assert.ok(await hasProof());
  const closed=once(s,'close');
  closeReceiver(s);
  const verdict=await result;
  await closed;
  assert.equal(verdict.backupVerified,true);
  assert.equal(verdict.catalogVerified,false);
  assert.equal(verdict.cleanupEligible,false);
  assert.equal(await hasProof(),false);
});

test('receiver shutdown drains an active direct upload before releasing staging',async t=>{
  const {closeReceiver}=await import('./server.mjs');
  const root=await mkdtemp(join(tmpdir(),'lumina-shutdown-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const primary=join(root,'primary'), backup=join(root,'backup');
  await mkdir(primary); await mkdir(backup);
  const s=await receiver({primary,backup,token,syntheticOnly:true});
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  t.after(()=>{s.closeAllConnections(); if (s.listening) s.close();});
  const body=Buffer.alloc(128*1024,4),hash=resource(body).sha256;
  const client=request('http://127.0.0.1:'+s.address().port+'/v1/objects/'+hash,{
    method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Length':body.length,'Connection':'close'},
  });
  try {
    const start=once(s,'request'),result=once(client,'response');
    client.write(body.subarray(0,8192));
    await start;
    const closed=once(s,'close');
    closeReceiver(s);
    assert.equal(s.listening,false);
    client.end(body.subarray(8192));
    const [res]=await result;
    res.resume();
    assert.equal(res.statusCode,201);
    await closed;
    assert.deepEqual(await readdir(join(primary,'objects')),[hash]);
    assert.deepEqual(await readFile(join(primary,'objects',hash)),body);
  } finally { client.destroy(); }
});
