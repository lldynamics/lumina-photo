import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {request} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {closeReceiver,receiver} from './server.mjs';
import {createHttpsListener} from './httpsServer.mjs';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'lumina-https-receiver-'));
  let server;
  t.after(async()=>{
    if (server?.listening) {
      const closed=once(server,'close');
      closeReceiver(server);
      await closed;
    }
    await rm(root,{recursive:true,force:true});
  });
  const primary=join(root,'primary'),backup=join(root,'backup');
  await mkdir(primary); await mkdir(backup);
  const env={
    LUMINA_TRANSFER_TLS_CERT:join(root,'cert.pem'),
    LUMINA_TRANSFER_TLS_KEY:join(root,'key.pem'),
    LUMINA_TRANSFER_TLS_HOSTNAME:'localhost',
  };
  const generate=async()=>{
    const config=join(root,'openssl.cnf');
    await writeFile(config,[
      '[req]','distinguished_name=dn','prompt=no','x509_extensions=ext',
      '[dn]','CN=localhost','[ext]','subjectAltName=DNS:localhost',
    ].join('\n')+'\n');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes',
      '-keyout',env.LUMINA_TRANSFER_TLS_KEY,'-out',env.LUMINA_TRANSFER_TLS_CERT,
      '-days','1','-config',config],{stdio:'ignore'});
    return readFile(env.LUMINA_TRANSFER_TLS_CERT);
  };
  const token=randomBytes(32).toString('hex');
  const start=async()=>{
    server=await receiver({primary,backup,token,syntheticOnly:true},await createHttpsListener(env));
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    return server;
  };
  const send=async(ca,path='/v1/status',headers={authorization:'Bearer '+token},body)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,servername:'localhost',
      ca,agent:false,path,headers,method:body?'PUT':'GET',signal:AbortSignal.timeout(5000)});
    const response=once(req,'response');
    req.end(body);
    const [res]=await response;
    assert.equal(res.headers.location,undefined);
    const chunks=[];
    for await (const chunk of res) chunks.push(chunk);
    return {status:res.statusCode,headers:res.headers,body:JSON.parse(Buffer.concat(chunks))};
  };
  return {env,primary,backup,token,generate,start,send};
}

test('native HTTPS preserves legacy writes, target binding and rejection without redirects',async t=>{
  const {generate,start,send,primary,token}=await fixture(t);
  const ca=await generate();
  const server=await start();
  assert.equal(server.requestTimeout,3_600_000);
  assert.equal((await send(ca,'/v1/status',{})).status,401);
  const {body}=await send(ca);
  assert.equal(body.boundWritesSupported,true);
  const headers={authorization:'Bearer '+token};
  const data=Buffer.from('synthetic photo');
  const hash=createHash('sha256').update(data).digest('hex');
  const bound='/v1/bound/objects/'+hash;
  assert.equal((await send(ca,bound,headers,data)).status,412);
  assert.deepEqual(await readdir(join(primary,'objects')),[]);
  const binding={'x-lumina-server-id':body.serverId,'x-lumina-target-id':body.targetId};
  const stored=await send(ca,bound,{...headers,...binding},data);
  assert.equal(stored.status,201);
  for (const [k,v] of Object.entries(binding)) assert.equal(stored.headers[k],v);
  assert.deepEqual(await readFile(join(primary,'objects',hash)),data);
  assert.equal((await send(ca,'/v1/objects/'+hash,headers,data)).status,200);
  assert.equal((await send(ca,'/v1/bound/sealed/'+'0'.repeat(64),{},data)).status,401);
  await assert.rejects(fetch('http://127.0.0.1:'+server.address().port+'/v1/status',
    {redirect:'manual',signal:AbortSignal.timeout(5000)}),/fetch failed/);
});

test('bad TLS configuration cannot start the receiver or expose secrets in CLI diagnostics',async t=>{
  const {generate,env,primary,backup,token}=await fixture(t);
  await generate();
  await assert.rejects(createHttpsListener({...env,LUMINA_TRANSFER_TLS_HOSTNAME:'wrong.invalid'}));
  await assert.rejects(createHttpsListener({...env,LUMINA_TRANSFER_TLS_CERT:'relative.pem'}));
  const cli=fileURLToPath(new URL('./httpsServer.mjs',import.meta.url));
  for (const option of ['--check','--invalid']) {
    const result=spawnSync(process.execPath,[cli,option],{encoding:'utf8',timeout:5000,env:{
      ...env,LUMINA_TRANSFER_INBOX:primary,LUMINA_TRANSFER_BACKUP:backup,
      LUMINA_TRANSFER_TOKEN:token,LUMINA_TRANSFER_TLS_KEY:join(primary,'missing.key'),
    }});
    assert.equal(result.status,1);
    assert.match(result.stderr,/Cannot start or inspect HTTPS receiver/);
    for (const value of [token,primary,backup]) assert.ok(!(result.stdout+result.stderr).includes(value));
    assert.deepEqual(await readdir(primary),[]);
  }
});

test('native HTTPS retains the old TLS context on a partial rotation and reloads a matching pair',async t=>{
  const {generate,env,start,send}=await fixture(t);
  const before=process.listeners('SIGHUP');
  const first=await generate();
  const oldKey=await readFile(env.LUMINA_TRANSFER_TLS_KEY);
  const server=await start();
  const refresh=process.listeners('SIGHUP').find(f=>!before.includes(f));
  assert.ok(refresh);
  const next=await generate();
  const nextKey=await readFile(env.LUMINA_TRANSFER_TLS_KEY);
  await writeFile(env.LUMINA_TRANSFER_TLS_KEY,oldKey);
  const warning=t.mock.method(console,'error',()=>{});
  await refresh();
  assert.equal(warning.mock.callCount(),1);
  assert.equal((await send(first)).status,200);
  await writeFile(env.LUMINA_TRANSFER_TLS_KEY,nextKey);
  await refresh();
  assert.equal(warning.mock.callCount(),1);
  assert.equal((await send(next)).status,200);
  await assert.rejects(send(first));
  const closed=once(server,'close');
  closeReceiver(server);
  await closed;
  assert.ok(!process.listeners('SIGHUP').includes(refresh));
});
