// A private, offline archive is the source of truth. Receivers read it, never
// update it. An approval is scoped to ONE signed inventory and is not a login.
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {copyChunkFiles,inspectChunkCopy,recoverChunks} from './recoverChunks.mjs';
import {existingReceiverIdentity,syncPath} from './receipts.mjs';

const lifetime=24*60*60*1000;
const hash=/^[a-f0-9]{64}$/;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const contains=(a,b)=>a==='/' || a===b || b.startsWith(a+'/');
const same=(a,b)=>a.ino===b.ino && a.dev===b.dev;
const stamp=s=>[s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join(':');
const absent=async p=>!(await lstat(p).catch(e=>{ if(e.code!=='ENOENT') throw e; }));
function check(ok,status=503) {
  if(!ok) throw Object.assign(new Error('Deferred upload verification failed'),{status});
}
function mac(key,kind,data) {
  check(typeof key==='string' && hash.test(key));
  return createHmac('sha256',Buffer.from(key,'hex')).update(JSON.stringify(['lumina-deferred-v1',kind,data])).digest('hex');
}
async function privateDir(dir) {
  const s=await lstat(dir,{bigint:true});
  check(s.isDirectory() && s.uid===BigInt(process.getuid()) && !(s.mode&0o077n) && await realpath(dir)===dir);
  return s;
}
async function publish(file,key,kind,data) {
  const dir=dirname(file);
  await privateDir(dir);
  const body=JSON.stringify({data,signature:mac(key,kind,data)});
  await writeFile(file,body,{mode:0o600,flag:'wx',flush:true});
  await syncPath(dir,true);
}
async function readSigned(file,key,kind) {
  await privateDir(dirname(file));
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=await handle.stat({bigint:true});
    check(s.isFile() && s.nlink===1n && s.size<=320000n && s.uid===BigInt(process.getuid()) &&
      !(s.mode&0o077n) && await realpath(file)===file);
    const {data,signature}=JSON.parse(await handle.readFile('utf8'));
    check(typeof signature==='string' && hash.test(signature) &&
      timingSafeEqual(Buffer.from(signature),Buffer.from(mac(key,kind,data))));
    check(stamp(s)===stamp(await lstat(file,{bigint:true})));
    return {data,signature};
  } finally { await handle.close(); }
}
function inventory(files) {
  return digest([...files].sort(([a],[b])=>a<b?-1:a>b?1:0));
}
async function inspectVault(vault,original) {
  await privateDir(vault);
  const dir=join(vault,'.chunks');
  await privateDir(dir);
  const names=await readdir(dir);
  check(names.length===1);
  const id=names[0], source=join(dir,id);
  const inspected=await inspectChunkCopy(source,original);
  check(inspected.meta.owner!=='master' && !inspected.report.complete);
  return {id,source,inspected};
}
export async function protectUpload(source,vault,{serverId,targetId,key}) {
  check(typeof serverId==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(serverId) &&
    typeof targetId==='string' && hash.test(targetId) && typeof key==='string' && hash.test(key));
  vault=resolve(vault);
  await recoverChunks(source,{destination:vault});
  const {id,inspected}=await inspectVault(vault);
  await inspected.unchanged();
  await publish(join(vault,'deferred.json'),key,'inventory',
    {serverId,targetId,id,inventory:inventory(inspected.files)});
  return inspected.report;
}
async function verified(vault,key,original) {
  const {data,signature}=await readSigned(join(vault,'deferred.json'),key,'inventory');
  const info=await inspectVault(vault,original);
  check(info.id===data.id && inventory(info.inspected.files)===data.inventory);
  return {...info,signature,serverId:data.serverId,targetId:data.targetId};
}
export async function verifyVault(vault,key) {
  const {inspected,id,serverId,targetId}=await verified(resolve(vault),key);
  return {...inspected.report,...inspected.meta,id,serverId,targetId};
}
export async function approveUpload(vault,original,approval,key) {
  vault=resolve(vault);
  approval=resolve(approval);
  check(!contains(vault,approval) && original && !contains(vault,resolve(original)));
  const {signature,inspected}=await verified(vault,key,resolve(original));
  await inspected.unchanged();
  const issuedAt=Date.now();
  await publish(approval,key,'resume',{signature,issuedAt,parts:inspected.parts});
  return {...inspected.report,expiresAt:issuedAt+lifetime};
}

async function approvalFor(file,key,signature,count) {
  if(!file) return;
  const {data}=await readSigned(file,key,'resume');
  check(data.signature===signature && Number.isSafeInteger(data.issuedAt) && data.issuedAt>0 &&
    Array.isArray(data.parts) && data.parts.length===count && data.parts.every(h=>typeof h==='string' && hash.test(h)));
  return data;
}
export function approved(entry) {
  const now=Date.now();
  return Boolean(entry.approval && now>=entry.approval.issuedAt && now<entry.approval.issuedAt+lifetime);
}

// Fail before opening a new registry, generating an identity, or starting the
// normal stale-session sweep. Neither manifests nor approval paths come from HTTP.
export async function loadDeferredUploads(settings,key,storage) {
  const result=new Map();
  if(settings===undefined && key===undefined) return result;
  const {p,b,exportRoot,catalog,secret,token,continuity,targetLabel,otherKeys,primaryDev}=storage;
  check(secret && typeof key==='string' && hash.test(key) && ![secret,token,...otherKeys].includes(key));
  check(Array.isArray(settings) && settings.length>0 && settings.length<=16);
  const identity=await existingReceiverIdentity(p,exportRoot,targetLabel,continuity);
  const roots=[p,b,exportRoot?.dir,catalog?.originals,catalog?.copies,catalog?.index].filter(Boolean);
  const seen=new Set();
  for(const item of settings) {
    check(item && Object.keys(item).every(k=>k==='vault'||k==='approval'));
    const {vault,approval:file}=item;
    for(const path of file===undefined?[vault]:[vault,file]) {
      check(typeof path==='string' && isAbsolute(path) && resolve(path)===path &&
        !roots.some(r=>contains(r,path)||contains(path,r)));
    }
    check(!file || !contains(vault,file));
    const {inspected,signature,id,serverId,targetId}=await verified(vault,key);
    // Even a separate mount path can refer to the primary filesystem.
    check(inspected.sessionInfo.dev!==primaryDev);
    check(serverId===identity.serverId && targetId===identity.targetId);
    const {meta}=inspected, tag=[meta.sha256,meta.owner].join(':');
    check(!result.has(id) && !seen.has(tag));
    seen.add(tag);
    const approval=await approvalFor(file,key,signature,meta.totalChunks);
    result.set(id,{...meta,id,vault,file,signature,serverId,targetId,approval,
      saved:inspected.report.savedBytes,ownerPin:'a'+digest(meta.owner)});
  }
  return result;
}

// Called only while holding the receiver's per-upload exclusive reservation.
// Never merge data into an existing session. Accept extra progress only when
// every byte is backed by the approved original, including after a restart.
export async function restoreDeferred(entry,key,root,stillAllowed) {
  const {id,vault,file,signature,approval}=entry;
  const auth=await approvalFor(file,key,signature,entry.totalChunks);
  check(approved(entry) && auth.issuedAt===approval.issuedAt);
  const {source,inspected,signature:current}=await verified(vault,key);
  check(current===signature);
  const dest=join(root,id);
  if(!await absent(dest)) {
    const live=await inspectChunkCopy(dest).catch(()=>null);
    check(live,409);
    for(const [name,f] of inspected.files) check(live.files.get(name)?.hash===f.hash,409);
    for(const [name,f] of live.files) {
      const m=/^part-(\d+)$/.exec(name);
      if(m) check(f.hash===approval.parts[Number(m[1])],409);
    }
    await live.unchanged();
    check(stillAllowed() && approved(entry));
    return;
  }
  const before=await lstat(root);
  check(before.isDirectory() && await realpath(root)===root);
  const stage=join(root,'.init-'+randomUUID()), copy=join(stage,id);
  await mkdir(stage,{mode:0o700});
  const created=await privateDir(stage);
  const ownStage=async()=>same(before,await lstat(root)) && same(created,await privateDir(stage));
  try {
    await mkdir(copy,{mode:0o700});
    const copied=await copyChunkFiles(source,copy,inspected);
    await copied.unchanged();
    check(await ownStage() && await absent(dest),409);
    check(stillAllowed() && approved(entry));
    await rename(copy,dest);
    await syncPath(root,true);
  } finally {
    if (await ownStage()) await rm(stage,{recursive:true,force:true});
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {positionals:[action,src,dest,...rest],values}=parseArgs({
      allowPositionals:true,options:{server:{type:'string'},target:{type:'string'},original:{type:'string'}}
    });
    const key=process.env.LUMINA_TRANSFER_DEFERRED_KEY;
    check(src && rest.length===0);
    let result;
    if(action==='protect' && dest && !values.original) {
      result=await protectUpload(src,dest,{key,serverId:values.server,targetId:values.target});
    } else if(action==='approve' && dest && values.original && !values.server && !values.target) {
      result=await approveUpload(src,values.original,dest,key);
    } else {
      check(action==='verify' && !dest && !Object.keys(values).length);
      result=(await verified(resolve(src),key)).inspected.report;
    }
    console.log(JSON.stringify(result));
  } catch {
    console.error('Cannot verify or publish deferred upload. Check command, private paths, identity, key and input files.');
    process.exitCode=1;
  }
}
