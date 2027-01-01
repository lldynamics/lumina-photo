import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs,{chmod,link,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,symlink,unlink,utimes,writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {recoverChunks} from './recoverChunks.mjs';
import {openDevices} from './devices.mjs';
import {receiver} from './server.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const put = (name,bytes) => writeFile(name,bytes,{mode:0o600});
const tool = fileURLToPath(new URL('./recoverChunks.mjs',import.meta.url));

async function fixture(t,scoped=false) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'lumina-rescue-')));
  t.after(() => rm(root,{recursive:true,force:true}));
  const source = join(root,'saved'), destination = join(root,'primary'), original = join(root,'original');
  const chunkSize = 65536;
  const data = randomBytes(7*chunkSize+137);
  const meta = {owner:'b'.repeat(32),sha256:hash(data),bytes:data.length,chunkSize,
    totalChunks:8,createdAt:Date.now()-60*3600*1000};
  const id = meta.sha256+'-'+meta.bytes+(scoped ? '-'+hash(meta.sha256+':'+meta.owner).slice(0,32) : '');
  const session = join(source,id);
  await mkdir(session,{recursive:true,mode:0o700});
  await put(original,data);
  await put(join(session,'meta.json'),JSON.stringify(meta));
  const part = i => data.subarray(i*chunkSize,(i+1)*chunkSize);
  const save = async (i,bytes=part(i)) => {
    await put(join(session,'part-'+i),bytes);
    await put(join(session,'part-'+i+'.sha256'),hash(bytes));
  };
  for (const i of [0,1,3,7]) await save(i);
  await utimes(session,new Date(meta.createdAt),new Date(meta.createdAt));
  return {root,source,destination,original,session,meta,id,data,part,save};
}

for (const scoped of [false,true]) {
  test('offline recovery resumes only missing chunks with original owner, '+(scoped?'scoped':'legacy'),async t => {
    const {root,source,destination,original,session,meta,id,data,part} = await fixture(t,scoped);
    const before = await stat(session);
    const report = await recoverChunks(source);
    assert.deepEqual(report,{savedParts:4,totalParts:8,savedBytes:3*65536+137,
      missingBytes:4*65536,complete:false,originalVerified:false});
    assert.deepEqual(await recoverChunks(session,{destination,original}),
      {...report,originalVerified:true,restored:true});
    const copy = join(destination,'.chunks',id);
    for (const name of await readdir(session)) {
      assert.deepEqual(await readFile(join(copy,name)),await readFile(join(session,name)));
      assert.equal((await stat(join(copy,name))).mode & 0o077,0);
    }
    assert.ok((await stat(copy)).mtimeMs > Date.now()-60_000);
    const pairingKey = randomBytes(32).toString('hex');
    const auth = owner => {
      const text = 'lb1.'+owner+'.iPhone';
      return 'Bearer '+text+'.'+createHmac('sha256',pairingKey).update(text).digest('hex');
    };
    const devices = await openDevices(destination,pairingKey);
    try { assert.equal(devices.authenticate(auth(meta.owner)),meta.owner); } finally { devices.close(); }
    const backup = join(root,'backup');
    await mkdir(backup);
    const s = await receiver({primary:destination,backup,syntheticOnly:true,pairingKey,token:randomBytes(32).toString('hex')});
    t.after(async () => { s.closeAllConnections(); await new Promise(resolve => s.close(resolve)); });
    s.listen(0,'127.0.0.1');
    await once(s,'listening');
    const send = (path,body,owner=meta.owner) => fetch('http://127.0.0.1:'+s.address().port+'/v1/uploads'+path,
      {method:Buffer.isBuffer(body)?'PUT':'POST',body,headers:{Authorization:auth(owner)}});
    const init = JSON.stringify({sha256:meta.sha256,bytes:meta.bytes,chunkSize:meta.chunkSize});
    const resumed = await (await send('',init)).json();
    assert.equal(resumed.resumed,true);
    assert.equal(resumed.uploadId,id);
    assert.deepEqual(resumed.uploadedChunks,[0,1,3,7]);
    assert.equal((await send('/'+id+'/2',part(2),'a'.repeat(32))).status,403);
    assert.equal((await send('/'+id+'/complete')).status,409);
    for (const i of [2,4,5,6]) assert.equal((await send('/'+id+'/'+i,part(i))).status,200);
    assert.equal((await send('/'+id+'/complete')).status,201);
    assert.deepEqual(await readFile(join(destination,'objects',meta.sha256)),data);
    assert.deepEqual(await recoverChunks(source),report);
    assert.equal((await stat(session)).mtimeMs,before.mtimeMs);
  });
}

test('original and complete session hashes are independent of part sidecars',async t => {
  const {source,original,destination,data,save,part} = await fixture(t);
  const damaged = Buffer.from(data);
  damaged[2*65536] ^= 1;
  await put(original,damaged);
  await assert.rejects(recoverChunks(source,{destination,original}),/Original digest mismatch/);
  await put(original,data);
  await save(0,part(1));
  await assert.rejects(recoverChunks(source,{destination,original}),/Part does not match/);
  for (const i of [2,4,5,6]) await save(i);
  await assert.rejects(recoverChunks(source,{destination}),/Assembled digest/);
  await assert.rejects(stat(destination),{code:'ENOENT'});
  await save(0);
  const report = await recoverChunks(source);
  assert.equal(report.complete,true);
  assert.equal(report.originalVerified,false);
});

test('reject invalid owners, changed lengths, damaged sidecars and unknown entries',async t => {
  const {source,destination,session,meta,save} = await fixture(t,true);
  const data = join(session,'meta.json');
  for (const change of [{owner:undefined},{owner:'master'},{totalChunks:7},{chunkSize:1},{bytes:meta.bytes-1}]) {
    await put(data,JSON.stringify({...meta,...change}));
    await assert.rejects(recoverChunks(source,{destination}));
  }
  await put(data,JSON.stringify(meta));
  await save(0,Buffer.alloc(65535));
  await assert.rejects(recoverChunks(source,{destination}),/size/);
  await save(0);
  await put(join(session,'part-0.sha256'),'a'.repeat(64));
  await assert.rejects(recoverChunks(source,{destination}),/digest mismatch/);
  await unlink(join(session,'part-0.sha256'));
  await assert.rejects(recoverChunks(source,{destination}));
  await save(0);
  await save(8,Buffer.alloc(1));
  await assert.rejects(recoverChunks(source,{destination}),/Unexpected/);
  await assert.rejects(stat(destination),{code:'ENOENT'});
});

test('refuse existing roots, overlap, linked data and public files',async t => {
  const {root,source,destination,session,original,save} = await fixture(t);
  await mkdir(destination);
  await assert.rejects(recoverChunks(source,{destination}),{code:'EEXIST'});
  assert.deepEqual(await readdir(destination),[]);
  await assert.rejects(recoverChunks(source,{destination:join(session,'nested')}),/overlaps/);
  const file = join(session,'part-0');
  await chmod(file,0o644);
  await assert.rejects(recoverChunks(source),/permissions/);
  await chmod(file,0o600);
  await link(file,join(root,'other'));
  await assert.rejects(recoverChunks(source),/permissions/);
  await unlink(file);
  await symlink(join(root,'other'),file);
  await assert.rejects(recoverChunks(source));
  await unlink(file);
  await save(0);
  const alias = join(root,'alias');
  await symlink(original,alias);
  await assert.rejects(recoverChunks(source,{original:alias}));
});

test('both input forms protect the saved collection, including aliases and multi-session .chunks',async t => {
  const {root,source,session,id,destination} = await fixture(t);
  const alias = join(root,'alias');
  await symlink(source,alias);
  for (const input of [source,session]) {
    await assert.rejects(recoverChunks(input,{destination:join(source,'recovered')}),/overlaps/);
    await assert.rejects(recoverChunks(input,{destination:join(alias,'recovered')}));
  }
  assert.deepEqual(await readdir(source),[id]);
  const chunks = join(root,'.chunks');
  await rename(source,chunks);
  const other = join(chunks,'other');
  await mkdir(other,{mode:0o700});
  await assert.rejects(recoverChunks(chunks),/single session/);
  await assert.rejects(recoverChunks(join(chunks,id),{destination:join(other,'nested')}),/overlaps/);
  assert.deepEqual(await readdir(other),[]);
  assert.equal((await recoverChunks(join(chunks,id),{destination})).restored,true);
});

test('a searchable but unlistable parent remains protected while permitting recovery elsewhere',async t => {
  const {source,session,destination} = await fixture(t);
  const opendir=fs.opendir;
  t.mock.method(fs,'opendir',async (path,...args) => {
    if (path === source) throw Object.assign(new Error('Cannot list'),{code:'EACCES'});
    return opendir(path,...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(recoverChunks(session,{destination:join(source,'nested')}),/overlaps/);
    assert.equal((await recoverChunks(session,{destination})).restored,true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a standalone session in a shared workspace permits a new sibling primary',async t => {
  const {root,session,id,destination,original} = await fixture(t);
  const standalone = join(root,id);
  await rename(session,standalone);
  assert.equal((await recoverChunks(standalone,{destination,original})).restored,true);
  assert.deepEqual(await recoverChunks(standalone),await recoverChunks(join(destination,'.chunks')));
});

test('an alias of a protected ancestor cannot hide behind a different absolute path',async t => {
  const {root,source,session} = await fixture(t);
  const alias = join(root,'mount'), parent = join(alias,'subdir');
  await mkdir(parent,{recursive:true,mode:0o700});
  // Model a bind mount without changing the machine's mount table.
  const lstat = fs.lstat;
  t.mock.method(fs,'lstat',(path,...args) => lstat(path === alias ? source : path,...args));
  syncBuiltinESMExports();
  try {
    await assert.rejects(recoverChunks(session,{destination:join(parent,'new')}),/overlaps/);
    assert.deepEqual(await readdir(parent),[]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('limit session entries to the maximum implied by metadata',async t => {
  const {session} = await fixture(t);
  for (let i=0; i<10; i++) await put(join(session,'extra-'+i),'x');
  await assert.rejects(recoverChunks(session),/Unexpected session files/);
});

test('do not publish a staged collection that gained another entry after verification',async t => {
  const {source,destination} = await fixture(t);
  const stage = join(destination,'.recovering');
  const open = fs.open;
  t.mock.method(fs,'open',async (path,...args) => {
    if (path === stage) await put(join(stage,'unexpected'),'x');
    return open(path,...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(recoverChunks(source,{destination}),/changed/i);
    await assert.rejects(stat(join(destination,'.chunks')),{code:'ENOENT'});
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('fail closed on a changed part, metadata, sidecar or original after it was read',async t => {
  const open = fs.open;
  for (const [name,duringCopy] of [['part-0',false],['part-0.sha256',false],['meta.json',true],['original',true]]) {
    const {session,original,destination,id} = await fixture(t);
    const target = name === 'original' ? original : join(session,name);
    const trigger = duringCopy ? join(destination,'.recovering',id,'part-7') : original;
    let changed = false;
    t.mock.method(fs,'open',async (path,...args) => {
      if (path === trigger && !changed) {
        changed = true;
        const bytes = await readFile(target);
        bytes[0] ^= 1;
        await put(target,bytes);
        await utimes(target,1,1);
      }
      return open(path,...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(recoverChunks(session,{original,destination:duringCopy ? destination : undefined}),/changed/i);
      assert.equal(changed,true);
      await assert.rejects(stat(join(destination,'.chunks')),{code:'ENOENT'});
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test('CLI gives totals only, with no private paths, digests or device IDs on failures',async t => {
  const {root,source,session,id,meta,original,destination} = await fixture(t);
  const run = (...args) => spawnSync(process.execPath,[tool,...args],{cwd:root,encoding:'utf8'});
  const result = run('verify',source,'--original',original);
  assert.equal(result.status,0);
  assert.equal(JSON.parse(result.stdout).originalVerified,true);
  assert.notEqual(run('restore',source,'--original').status,0);
  await assert.rejects(stat(join(root,'--original')),{code:'ENOENT'});
  const good = run('restore',source,destination);
  assert.equal(good.status,0);
  assert.equal(JSON.parse(good.stdout).restored,true);
  await put(join(session,'meta.json'),'{secret-data-broken');
  for (const fail of [run('verify',session),run('verify',join(session,'missing')),run('restore',session)]) {
    assert.notEqual(fail.status,0);
    assert.equal(fail.stdout,'');
    for (const secret of [source,id,meta.owner,meta.sha256,'secret-data-broken']) {
      assert.ok(!(result.stdout+good.stdout+fail.stderr).includes(secret));
    }
  }
});
