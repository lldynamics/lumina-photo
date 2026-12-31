// Exercise the production receiver and Swift download, readback and decoding
// on loopback. All inputs are generated test files in a disposable directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { receiver } from '../../nas/server.mjs';
import { sealedFingerprint } from '../../nas/sealedUploads.mjs';

const [program, scratch, heic] = process.argv.slice(2);
const root = await mkdtemp(join(tmpdir(), 'lumina-sample-receiver-'));
const primary = join(root, 'primary'), backup = join(root, 'backup');
const token = randomUUID(), deviceId = 'sample-device';
const pairingKey = randomBytes(32).toString('hex');
const prefix = 'lb2.' + randomBytes(16).toString('hex') + '.iPhone.' + Date.now();
const uploadToken = prefix + '.' + createHmac('sha256',pairingKey).update(prefix).digest('hex');
let server, redirect;
try {
  await mkdir(primary);
  await mkdir(join(backup,'objects'), {recursive:true});
  server = await receiver({primary,backup,token,pairingKey,syntheticOnly:true});
  const fingerprint = await sealedFingerprint(primary);
  const uploads = [];
  server.on('request',req=>{
    if (req.method!=='PUT') return;
    const privateHeaders=['authorization','cookie','x-lumina-server-id','x-lumina-target-id','x-chunk-sha256'];
    uploads.push({ticketOnly:/^\/v1\/bound\/sealed\/[a-f0-9]{64}$/.test(req.url),
      restricted:privateHeaders.some(name=>req.headers[name]!==undefined),bytes:Number(req.headers['content-length'])});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port + '/v1/';
  const call = async (path, body, credential = token) => {
    const response = await fetch(base + path, {method:body ? 'POST' : 'GET',
      headers:{Authorization:'Bearer ' + credential}, body:body ? JSON.stringify(body) : undefined,
      signal:AbortSignal.timeout(10000)});
    assert.ok(response.ok, path + ' HTTP ' + response.status);
    return response.json();
  };
  const {serverId,targetId,restoreSampleSupported,syntheticOnly} = await call('status');
  assert.ok(restoreSampleSupported && syntheticOnly);
  const samples = [];
  const video = await readFile(join(scratch,'test.mov'));
  async function sample(files, missingRole) {
    const parts = [];
    for (const [role,filename,body] of files) {
      const sha256 = createHash('sha256').update(body).digest('hex');
      parts.push({sha256,bytes:body.length,role,filename});
      await writeFile(join(primary,'objects',sha256),body);
      if (role !== missingRole) await writeFile(join(backup,'objects',sha256),body);
    }
    const label = files[0][1];
    const {receiptId} = await call('items/commit',{filename:label,deviceId,resources:parts});
    assert.equal(receiptId.length,64);
    samples.push({id:label,label,parts,receiptId,resourceCount:parts.length,
      totalBytes:parts.reduce((sum,p)=>sum+p.bytes,0),reused:false,fromLocalCache:false,
      cleanupAllowedByAsset:false,backupVerified:false,serverEligible:false,syntheticOnly:true,
      ingestStatus:'pending',isVideo:parts[0].role==='video',scope:'fixture'});
  }
  await sample([['photo','fixture.heic',await readFile(heic)]]);
  await sample([['video','fixture.mov',video]]);
  await sample([['live-photo','still.jpg',await readFile(join(scratch,'paired.jpg'))],['live-video','motion.mov',video]]);
  await sample([['photo','missing.jpg',Buffer.from('primary without a copy')]],'photo');
  const edited = [
    ['photo','original.heic',await readFile(heic)],
    ['adjusted-photo','edited.jpg',await readFile(join(scratch,'paired.jpg'))],
    ['adjustment-data','edit.aae',Buffer.from('<plist><dict/></plist>')],
    ['sidecar','edit.com.apple.photos.apple-adjustment-envelope.bin',Buffer.from([0,126,255,17,0,1])]
  ];
  await sample(edited);
  await sample([...edited.slice(0,3),['sidecar','missing.bin',Buffer.from('only attachment missing')]],'sidecar');
  await sample([edited[0],['adjusted-photo','unreadable.jpg',Buffer.from('not an image')],...edited.slice(2)]);
  const attached = await call('verify',{resources:samples[4].parts});
  assert.ok(attached.complete && attached.backupVerified && !attached.cleanupEligible);
  assert.equal((await call('verify',{resources:samples[5].parts})).backupVerified,false);
  const before = await call('verify',{resources:samples[2].parts});
  assert.equal(before.cleanupEligible,false);

  let redirected = false;
  redirect = createServer((req,res) => {
    if (req.url === '/v1/restore/sample') res.writeHead(307,{Location:'/must-not-follow'});
    else { redirected = true; res.writeHead(403); }
    res.end();
  });
  redirect.listen(0,'127.0.0.1');
  await once(redirect,'listening');
  const temporary = join(root,'client');
  await mkdir(temporary);
  const child = spawn(program, ['--receiver'], {stdio:['pipe','inherit','inherit'],
    env:{...process.env,TMPDIR:temporary+'/'},timeout:60000});
  const result = once(child,'close');
  child.stdin.end(JSON.stringify({port,redirectPort:redirect.address().port,token,serverId,targetId,deviceId,samples,uploadToken,fingerprint}));
  const [code,signal] = await result;
  assert.equal(code,0,signal ?? 'Swift sample client failed');
  assert.equal(redirected,false);
  assert.deepEqual((await readdir(temporary)).filter(name => name.startsWith('LuminaSample-') || name.startsWith('LuminaSealed-')),[]);
  assert.deepEqual(await call('verify',{resources:samples[2].parts}),before);
  assert.deepEqual(await call('verify',{resources:samples[4].parts}),attached);
  assert.deepEqual(uploads,[5,65536,3].map(bytes=>({ticketOnly:true,restricted:false,bytes:bytes+28})));
  for (const plain of [Buffer.from([0,255,32,128,10]),Buffer.concat([Buffer.alloc(65536,42),Buffer.from([0,3,255])])]) {
    const sha256 = createHash('sha256').update(plain).digest('hex');
    assert.deepEqual(await readFile(join(primary,'objects',sha256)),plain);
    const proof = await call('verify',{resources:[{sha256,bytes:plain.length,role:'photo'}]},uploadToken);
    assert.equal(proof.complete,true);
    assert.equal(proof.cleanupEligible,false);
  }
  assert.deepEqual(await readdir(join(primary,'.chunks')),[]);
  console.log('PASS sealed loopback: all PUTs ticket-only, decrypted files identical, device ownership verified');
  console.log('PASS sample loopback: receiver status and cleanup eligibility unchanged, temporary samples removed');
} finally {
  for (const srv of [redirect,server]) {
    if (!srv?.listening) continue;
    srv.closeAllConnections();
    await new Promise(resolve=>srv.close(resolve));
  }
  await rm(root, {recursive:true, force:true});
}
