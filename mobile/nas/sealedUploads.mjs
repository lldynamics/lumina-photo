import {
  createDecipheriv, createHash, createPrivateKey, createPublicKey, createSecretKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID,
} from 'node:crypto';
import {constants, lstatSync} from 'node:fs';
import {link, lstat, open, realpath, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {debuglog} from 'node:util';
import {syncPath} from './receipts.mjs';

const debugFallback=debuglog('lumina');
const KEY_FILE='.lumina-sealed-upload.key';
const TTL=900_000;
const MAX_TICKETS=1024;
const MAX_PER_OWNER=64;
const MAX_BYTES=16*1024**2;
const INFO=Buffer.from('lumina-sealed-upload-v1');
const fail=status=>Object.assign(new Error('Sealed upload unavailable'),{status});
const sameRevision=(a,b)=>a.dev===b.dev && a.ino===b.ino && a.ctimeNs===b.ctimeNs && a.size===b.size;
const safeFile=(info,dev)=>info.isFile() && info.dev===BigInt(dev) && info.nlink===1n &&
  info.uid===BigInt(process.getuid()) && (info.mode & 0o777n)===0o600n && info.size>0n && info.size<=256n;

async function generateOnce(root,file) {
  // Both names remain hidden and excluded by the repository's *.key rules.
  // A failed first start must never truncate or replace a provisioned key.
  const tmp=join(root,'.lumina-sealed-'+randomUUID()+'.key');
  const handle=await open(tmp,'wx',0o600);
  try {
    try {
      const {privateKey}=generateKeyPairSync('x25519');
      const encoded=privateKey.export({type:'pkcs8',format:'der'});
      try { await handle.writeFile(encoded); await handle.sync(); }
      finally { encoded.fill(0); }
    } finally { await handle.close(); }
    try { await link(tmp,file); }
    catch (err) { if (err.code!=='EEXIST') throw err; }
  } finally { await unlink(tmp); }
  await syncPath(root,true);
}

async function readIdentity(root,expected,create) {
  if (!process.getuid || !constants.O_NOFOLLOW) throw fail(503);
  const parent=await lstat(root);
  if (!parent.isDirectory() || parent.dev!==expected.dev || parent.ino!==expected.ino || await realpath(root)!==root)
    throw fail(503);
  const file=join(root,KEY_FILE);
  if (create) {
    const existing=await lstat(file).catch(err=>{if (err.code!=='ENOENT') throw err;});
    if (!existing) await generateOnce(root,file);
  }
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const bytes=Buffer.alloc(257);
  try {
    const info=await handle.stat({bigint:true});
    if (!safeFile(info,expected.dev)) throw fail(503);
    const size=Number(info.size);
    if ((await handle.read(bytes,0,bytes.length,0)).bytesRead!==size || await realpath(file)!==file ||
        !sameRevision(info,await lstat(file,{bigint:true}))) throw fail(503);
    const privateKey=createPrivateKey({key:bytes.subarray(0,size),type:'pkcs8',format:'der'});
    if (privateKey.asymmetricKeyType!=='x25519') throw fail(503);
    const canonical=privateKey.export({type:'pkcs8',format:'der'});
    try { if (!canonical.equals(bytes.subarray(0,size))) throw fail(503); }
    finally { canonical.fill(0); }
    const raw=Buffer.from(createPublicKey(privateKey).export({format:'jwk'}).x,'base64url');
    return {privateKey,raw,current:()=>sameRevision(info,lstatSync(file,{bigint:true}))};
  } finally { bytes.fill(0); await handle.close(); }
}

// Administrative read-only query. Never provision a missing identity here.
export async function sealedFingerprint(primary) {
  const root=await realpath(primary);
  const {raw}=await readIdentity(root,await lstat(root),false);
  return createHash('sha256').update(raw).digest('hex');
}

function sessionKey(privateKey,clientKey,salt) {
  if (typeof clientKey!=='string' || clientKey.length!==44) throw fail(400);
  const bytes=Buffer.from(clientKey,'base64');
  if (bytes.length!==32 || bytes.toString('base64')!==clientKey) throw fail(400);
  try {
    const publicKey=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'X25519',x:bytes.toString('base64url')}});
    const shared=diffieHellman({privateKey,publicKey});
    try {
      if (shared.every(byte=>byte===0)) throw fail(400);
      const derived=Buffer.from(hkdfSync('sha256',shared,salt,INFO,32));
      try { return createSecretKey(derived); }
      finally { derived.fill(0); }
    } finally { shared.fill(0); }
  } catch { throw fail(400); }
}

// The foreground client authenticates with the normal credential and pins the
// receiver. The system-managed request carries only an opaque one-use ticket.
// Tickets contain no bearer and never survive a receiver restart.
export async function createSealedUploads(root,identity,{serverId,targetId},signal) {
  let keys;
  try { keys=await readIdentity(root,identity,true); }
  catch { debugFallback('sealed.identityUnavailable'); return null; }
  const tickets=new Map();
  const discard=predicate=>{
    for (const [ticket,grant] of tickets) if (predicate(grant)) tickets.delete(ticket);
  };
  const expired=grant=>Date.now()>=grant.expiresAt || performance.now()>=grant.deadline;
  const timer=setInterval(()=>discard(expired),60_000);
  timer.unref();
  const stop=()=>{ clearInterval(timer); tickets.clear(); keys=null; };
  signal.addEventListener('abort',stop,{once:true});
  function ready() {
    try { if (keys?.current() && !signal.aborted) return true; }
    catch { debugFallback('sealed.identityChanged'); }
    stop();
    return false;
  }
  return {
    get publicKey() { return ready() ? keys.raw.toString('base64') : undefined; },
    revoke:device=>discard(grant=>grant.device===device),
    retire:id=>discard(grant=>grant.path.startsWith('uploads/'+id+'/')),
    async issue(body,device,credentialExpiry,checkPart) {
      const {path,bytes,sha256,clientKey}=body ?? {};
      if (typeof path!=='string' || path.length>128 || !Number.isSafeInteger(bytes) || bytes<1 || bytes>MAX_BYTES ||
          typeof sha256!=='string' || !/^[a-f0-9]{64}$/.test(sha256)) throw fail(400);
      const generation=path==='objects/'+sha256 ? undefined : await checkPart(path,bytes);
      if (!ready()) throw fail(503);
      const expiresAt=Math.min(Date.now()+TTL,credentialExpiry ?? Infinity);
      if (expiresAt<=Date.now()) throw fail(401);
      discard(expired);
      let count=0;
      for (const grant of tickets.values()) if (grant.device===device) count++;
      if (count>=MAX_PER_OWNER || tickets.size>=MAX_TICKETS) throw fail(429);
      const salt=randomBytes(32),ticket=salt.toString('hex');
      const key=sessionKey(keys.privateKey,clientKey,salt);
      const aad=Buffer.from([ticket,serverId,targetId,path,String(bytes),sha256].join('\n'));
      tickets.set(ticket,{key,aad,path,bytes,sha256,device,generation,expiresAt,deadline:performance.now()+TTL});
      return {ticket};
    },
    take(ticket) {
      const grant=tickets.get(ticket);
      tickets.delete(ticket);
      return grant && !expired(grant) && ready() ? grant : null;
    },
    current:grant=>!expired(grant) && ready(),
  };
}

// One bounded CryptoKit AES.GCM combined frame. Authenticate the complete
// plaintext before exposing any bytes to the ordinary object or chunk writer.
export async function openSealedFrame(req,grant) {
  const size=grant.bytes+12+16;
  if (req.headers['content-length']!==String(size)) { req.resume(); throw fail(411); }
  const frame=Buffer.allocUnsafe(size);
  let offset=0;
  for await (const part of req) {
    if (part.length>size-offset) throw fail(411);
    offset+=part.copy(frame,offset);
  }
  if (offset!==size) throw fail(411);
  const decipher=createDecipheriv('aes-256-gcm',grant.key,frame.subarray(0,12),{authTagLength:16});
  decipher.setAAD(grant.aad);
  decipher.setAuthTag(frame.subarray(size-16));
  const plaintext=decipher.update(frame.subarray(12,size-16));
  try {
    decipher.final();
    if (plaintext.length!==grant.bytes || createHash('sha256').update(plaintext).digest('hex')!==grant.sha256) throw fail(422);
    return plaintext;
  } catch { plaintext.fill(0); throw fail(422); }
}
