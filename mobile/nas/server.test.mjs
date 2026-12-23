import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,stat,rm,unlink,symlink,readdir} from 'node:fs/promises';
import {readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {request} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import {receiver} from './server.mjs';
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
  const {receiptId,committedAt}=await (await call('items/commit',a,commit)).json();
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
  const retry=await (await call('items/commit',other,{...commit,favorite:true})).json();
  assert.equal(retry.receiptId,receiptId);
  assert.equal(retry.committedAt,committedAt);
  assert.equal((await sample({},other)).status,403);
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
  const ack = {receiptId:first.receiptId,requestId:req.requestId,ingestStatus:'imported'};
  await writeFile(join(queue,'acks',name),JSON.stringify({...ack,requestId:'stale'}));
  assert.equal((await poll()).ingestStatus,'pending');
  await writeFile(join(queue,'acks',name),JSON.stringify(ack));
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
  await writeFile(join(queue,'acks',newName),JSON.stringify({...ack,requestId:next.requestId,ingestStatus:'failed'}));
  assert.equal((await poll()).ingestStatus,'failed');
  const retry = await commit({...entry,albumPaths:['旅行/露营','纪念']});
  assert.equal(retry.ingestStatus,'pending');
  assert.deepEqual(await readFile(join(exp,retry.exportedPaths[0])),data);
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
  assert.equal((await upload(pad, '', 'POST', entry)).status,403);
  assert.equal((await upload(pad, '/'+uploadId+'/0', 'PUT', data)).status,403);
  assert.equal((await upload(pad, '/'+uploadId+'/complete','POST')).status,403);
  assert.equal((await upload(pad, '/'+uploadId, 'DELETE')).status,403);
  assert.equal((await upload(phone, '/'+uploadId, 'DELETE')).status,200);
  assert.equal((await send(phone,'devices')).status,403);
  assert.equal((await (await send(phone)).json()).devicesSupported,false);
  const devices=await (await send(token,'devices')).json();
  assert.equal(devices.current,null);
  assert.deepEqual(devices.devices.map(d=>d.id).sort(),[a,b]);
  assert.equal((await send(phone,'devices/revoke',a)).status,403);
  assert.equal((await send(phone,'devices/revoke',b)).status,403);
  assert.equal((await send(pad)).status,200);
  assert.equal((await send(token,'devices/revoke',b)).status,200);
  assert.equal((await send(pad)).status,401);
  await new Promise(resolve=>s.close(resolve));
  s=await start();
  assert.equal((await send(pad)).status,401);
  assert.equal((await send(phone)).status,200);
  assert.equal((await send(token)).status,200);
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
      await writeFile(join(queueDir, 'acks', name), JSON.stringify({requestId: reqObj.requestId, receiptId: reqObj.receiptId, ingestStatus: 'imported'}));
    }
  }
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
