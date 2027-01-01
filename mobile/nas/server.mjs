import { debuglog } from 'node:util';
import {checkDeviceRegistry,openDevices,pairingKeyFromFile,pairingLifetime,stagingLease} from './devices.mjs';
import {checkContinuity, createReceiptStore, syncPath} from './receipts.mjs';
import {inboxKey} from './transferSigning.mjs';
import {createSealedUploads,openSealedFrame,sealedFingerprint} from './sealedUploads.mjs';
import {approved,loadDeferredUploads,restoreDeferred} from './deferredUploads.mjs';
import {BlockList,isIP} from 'node:net';
import {createServer} from 'node:http';
import {createHash, randomUUID, timingSafeEqual} from 'node:crypto';
import {createWriteStream, constants} from 'node:fs';
import {
  access, mkdir, stat, lstat, statfs, realpath, link, unlink, rename, open, opendir, readdir, rm, writeFile,
} from 'node:fs/promises';
import {join, resolve, isAbsolute} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {pathToFileURL} from 'node:url';

const debugFallback = debuglog('lumina');

const MAX = 16 * 1024 ** 3;
const MAX_DIRECT = 8 * 1024 ** 3;
const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
const MIN_CHUNK_SIZE = 64 * 1024;
const MAX_CHUNK_SIZE = 16 * 1024 * 1024;
const MAX_CHUNKS = 4096;
const MAX_CHUNK_SESSIONS = 64;
const MAX_PAIRED_PENDING_BYTES = 4 * MAX;
const CHUNK_SESSION_TTL_MS = 48 * 3600 * 1000;
const DEFAULT_MIN_FREE_BYTES = 1024 ** 3; // 1 GiB
const DEFAULT_AUTH_WINDOW_MS = 60 * 1000;
const DEFAULT_AUTH_MAX_FAILURES = 20;

const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UPLOAD_ID_RE = /^([a-f0-9]{64})-(\d{1,11})(?:-([a-f0-9]{32}))?$/;
// Keep the public pairing ID out of request paths. This suffix only separates
// staging directories. Authorization still uses the authenticated owner.
function scopedUploadId(hash, bytes, owner) {
  const tag = createHash('sha256').update(hash+':'+owner).digest('hex').slice(0,32);
  return hash+'-'+bytes+'-'+tag;
}
const CLEANUP_ROLE_SETS = new Set(['photo', 'video', 'live-photo,live-video']);
const BACKUP_ROLES = new Set([
  'photo', 'video', 'live-photo', 'live-video',
  'adjusted-photo', 'adjusted-video', 'raw-photo', 'adjustment-data', 'sidecar',
  'adjustment-base-photo', 'adjustment-base-video', 'adjustment-base-paired-video',
]);

const json = (res, code, body) => {
  res.writeHead(code, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(body));
};

// A reply permits an immediate retry or merge. Retire the request's temporary
// paths first, including on digest mismatch, while its session is reserved.
export async function finishUpload(res, paths, store) {
  let result;
  const failures = [];
  try {
    result = await store();
  } catch (error) {
    failures.push(error);
  }
  const cleanup = await Promise.allSettled(paths.map(file => unlink(file)));
  for (const entry of cleanup) {
    // A completed part was already renamed into place.
    if (entry.status === 'rejected' && entry.reason.code !== 'ENOENT') failures.push(entry.reason);
  }
  if (failures.length > 1) throw new AggregateError(failures, 'Upload or staging cleanup failed');
  if (failures.length) throw failures[0];
  return json(res, ...result);
}

// Share the I/O budget across simultaneous batches and direct uploads.
let activeHashes = 0;
const hashQueue = [];
async function digestFile(...args) {
  if (activeHashes >= 4) await new Promise(resolve => hashQueue.push(resolve));
  else activeHashes++;
  try { return await readDigest(...args); }
  finally {
    const next = hashQueue.shift();
    if (next) next();
    else activeHashes--;
  }
}

async function readDigest(filePath, bytes, dev, recent, forMetadataOnly = false) {
  let handle;
  try {
    if (await realpath(filePath)!==filePath) return null;
    handle=await open(filePath,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const start=await handle.stat({bigint:true});
    if (!start.isFile() || start.size!==BigInt(bytes) || (dev !== undefined && start.dev!==BigInt(dev))) return null;
    // Only metadata commits may reuse the immediately preceding verification,
    // keyed by the complete file revision. Verification never takes this path.
    const revision = [start.dev,start.ino,start.size,start.mtimeNs,start.ctimeNs].join(':');
    const cached = forMetadataOnly && recent?.get(filePath);
    let hash;
    if (cached && cached.revision === revision && Date.now() - cached.checkedAt < 120_000) {
      hash = cached.hash;
    } else {
      const h = createHash('sha256');
      for await (const chunk of handle.createReadStream({autoClose:false})) h.update(chunk);
      hash = h.digest('hex');
    }
    const end=await lstat(filePath,{bigint:true});
    if (start.dev!==end.dev || start.ino!==end.ino || start.size!==end.size ||
        start.ctimeNs!==end.ctimeNs || await realpath(filePath)!==filePath) return null;
    if (recent && !forMetadataOnly) {
      if (recent.size >= 256) recent.delete(recent.keys().next().value);
      recent.set(filePath, {hash, revision, checkedAt:Date.now()});
    }
    return hash;
  } catch (err) {
    if (['ENOENT','EACCES','ELOOP','ENOTDIR','ESTALE','EIO'].includes(err.code)) return null;
    throw err;
  } finally {await handle?.close();}
}

async function statFile(filePath, bytes, dev) {
  let handle;
  try {
    if (await realpath(filePath) !== filePath) return false;
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await handle.stat({bigint: true});
    return st.isFile() && st.size === BigInt(bytes) && (dev === undefined || st.dev === BigInt(dev));
  } catch (err) {
    if (['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR', 'ESTALE', 'EIO'].includes(err.code)) return false;
    throw err;
  } finally { await handle?.close(); }
}

async function mountedDirectory(dir, device, inode) {
  try {
    const current = await lstat(dir);
    return current.isDirectory() && current.dev === device &&
      (inode === undefined || current.ino === inode) && await realpath(dir) === dir;
  } catch { return false; }
}

async function getFreeBytes(dir) {
  try {
    const info = await statfs(dir);
    return Number(BigInt(info.bavail) * BigInt(info.bsize));
  } catch {
    return null;
  }
}

// A local index only locates candidates; hashes and current mount identities prove the receipt.
async function indexedPair(index, hash) {
  let handle;
  try {
    const filePath=join(index,hash+'.json');
    if (await realpath(filePath)!==filePath) return null;
    handle=await open(filePath,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info=await handle.stat();
    if (!info.isFile() || info.size>8192) return null;
    const buf=Buffer.alloc(8193);
    const {bytesRead}=await handle.read(buf,0,buf.length,0);
    if (bytesRead!==info.size) return null;
    return JSON.parse(buf.subarray(0,bytesRead).toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError || ['ENOENT','EACCES','ELOOP','ENOTDIR','ESTALE','EIO'].includes(err.code)) return null;
    throw err;
  } finally {await handle?.close();}
}

// Verify and stream the same open backup file. A read-back must never fall
// through to the receiver's copy, even when the original is still accessible.
async function sendBackupSample(res, file, dev, part) {
  let handle;
  try {
    if (await realpath(file) !== file) return false;
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({bigint:true});
    if (!before.isFile() || before.dev !== BigInt(dev) || before.size !== BigInt(part.bytes)) return false;
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({autoClose:false, start:0, end:part.bytes-1})) {
      if (res.destroyed) return false;
      hash.update(chunk);
    }
    const after = await lstat(file, {bigint:true});
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs ||
        before.size !== after.size || await realpath(file) !== file || hash.digest('hex') !== part.sha256) return false;
    res.writeHead(200, {'Content-Type':'application/octet-stream', 'Content-Length':part.bytes,
      'Cache-Control':'private, no-store', 'X-Lumina-Sample':'backup', 'X-Lumina-SHA256':part.sha256});
    await pipeline(handle.createReadStream({autoClose:false, start:0, end:part.bytes-1}), res);
    return true;
  } catch (err) {
    if (!res.headersSent && ['ENOENT','EACCES','ELOOP','ENOTDIR','ESTALE','EIO'].includes(err.code)) return false;
    throw err;
  } finally { await handle?.close(); }
}

async function verifyIndexedResource(root, expectedDev, rel, resource) {
  if (typeof rel!=='string' || isAbsolute(rel) ||
      rel.split('/').some(part=>!part || part==='.' || part==='..')) return false;
  return await digestFile(join(root,rel),resource.bytes,expectedDev)===resource.sha256;
}

async function precheckIndexedResource(root, expectedDev, rel, resource) {
  if (typeof rel!=='string' || isAbsolute(rel) ||
      rel.split('/').some(part=>!part || part==='.' || part==='..')) return false;
  return await statFile(join(root,rel),resource.bytes,expectedDev);
}

function validate(resources) {
  if (!Array.isArray(resources) || resources.length < 1 || resources.length > 8) return false;
  if (!resources.every(x => x && typeof x.sha256 === 'string' && HASH.test(x.sha256) &&
      Number.isSafeInteger(x.bytes) && x.bytes > 0 && x.bytes <= MAX && BACKUP_ROLES.has(x.role))) return false;
  const roles = new Set(resources.map(r => r.role));
  if (roles.size !== resources.length || ['photo','video','live-photo'].filter(r => roles.has(r)).length !== 1) return false;
  if (roles.has('video') && ['raw-photo','adjusted-photo','adjustment-base-photo'].some(r => roles.has(r))) return false;
  if (roles.has('photo') && roles.has('adjusted-video')) return false;
  if (!roles.has('video') && roles.has('adjustment-base-video')) return false;
  if (!roles.has('live-photo') && roles.has('adjustment-base-paired-video')) return false;
  const hasLivePhoto = resources.some(x => x.role === 'live-photo');
  const hasLiveVideo = resources.some(x => x.role === 'live-video');
  if (hasLivePhoto !== hasLiveVideo) return false;
  return true;
}

function isCleanupEligibleRoleSet(resources) {
  if (!Array.isArray(resources) || resources.length < 1 || resources.length > 2) return false;
  const kinds = resources.map(x => x.role).sort().join(',');
  return CLEANUP_ROLE_SETS.has(kinds);
}

async function readJSON(req, maxBytes = 96 * 1024) {
  const chunks=[]; let size=0;
  for await (const x of req) {
    size+=x.length; if (size > maxBytes) throw Object.assign(new Error(),{status:413});
    chunks.push(x);
  }
  try {return JSON.parse(Buffer.concat(chunks));} catch {throw Object.assign(new Error(),{status:400});}
}

function createAuthRateLimiter(maxFailures, windowMs) {
  const failures = new Map();
  function prune(now) {
    if (failures.size < 256) return;
    for (const [k, rec] of failures) {
      if (now - rec.windowStart >= windowMs) failures.delete(k);
    }
    while (failures.size > 1024) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  }
  return {
    isBlocked(ip) {
      const now = Date.now();
      const rec = failures.get(ip);
      if (!rec) return false;
      if (now - rec.windowStart >= windowMs) {
        failures.delete(ip);
        return false;
      }
      return rec.count >= maxFailures;
    },
    recordFailure(ip) {
      const now = Date.now();
      prune(now);
      const rec = failures.get(ip);
      if (!rec || now - rec.windowStart >= windowMs) {
        failures.set(ip, {count: 1, windowStart: now});
      } else {
        rec.count += 1;
      }
    },
  };
}

export function receiverMode(exportDir, targetLabel, ingestExpected = false) {
  if (!exportDir && ingestExpected) {
    throw new Error('The shared inbox requires docker-compose.ingest.yml and LUMINA_TRANSFER_TARGET_ID');
  }
  if (!exportDir && !targetLabel) return 'receive';
  if (exportDir && HASH.test(targetLabel ?? '')) return 'ingest';
  throw new Error('Automatic ingest requires LUMINA_TRANSFER_EXPORT_DIR and a matching 64-digit LUMINA_TRANSFER_TARGET_ID together');
}

function sameLocation(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function proxyAllowlist(value) {
  const peers = new BlockList();
  if (value) for (const entry of value.split(',')) {
    const [ip, count, ...rest] = entry.trim().split('/');
    const type = isIP(ip);
    if (!type || rest.length || (count !== undefined && (!/^\d{1,3}$/.test(count) || +count < 1 ||
        +count > (type === 6 ? 128 : 32)))) throw new Error('Invalid LUMINA_TRANSFER_TRUSTED_PROXIES');
    const family = type === 6 ? 'ipv6' : 'ipv4';
    if (count === undefined) peers.addAddress(ip, family);
    else peers.addSubnet(ip, +count, family);
  }
  return ip => Boolean(isIP(ip) && peers.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4'));
}

// Only touch receipt-store staging names bearing this receiver's random ID.
// Export folders are at most two levels deep (album, Unsorted, or year/month).
async function sweepStaging(dir,dev,prefix,depth=0,recoverMarker) {
  if (!await mountedDirectory(dir,dev)) return;
  for await (const entry of await opendir(dir)) {
    const path = join(dir,entry.name);
    if (entry.isDirectory() && depth && !entry.name.startsWith('.')) {
      // A concurrently removed album need not prevent startup. Recovery of
      // the root publication markers below is mandatory.
      await sweepStaging(path,dev,prefix,depth-1).catch(() => debugFallback('server.recoverExport'));
    } else if (entry.isFile() && entry.name.startsWith(prefix) && UUID.test(entry.name.slice(prefix.length))) {
      const info = await lstat(path);
      if (info.dev!==dev || !info.isFile() || await realpath(path)!==path) continue;
      if (recoverMarker) await recoverMarker(path, info, entry.name.slice(prefix.length));
      else await unlink(path);
    }
  }
}

export async function checkReceiverStorage({primary, backup, exportDir, token, pairingKey, existing, syntheticOnly=false,
  continuityFile,targetLabel,deferredUploads,deferredKey}) {
  if (typeof token!=='string' || token.length<32) throw new Error('A private bearer token of at least 32 characters is required');
  if (!primary || !backup || !isAbsolute(primary) || !isAbsolute(backup) || (exportDir && !isAbsolute(exportDir)))
    throw new Error('Use absolute primary, backup and export paths');
  const p = await realpath(resolve(primary));
  const b = await realpath(resolve(backup));
  const ps=await stat(p), bs=await stat(b);
  if (!ps.isDirectory() || !bs.isDirectory() || sameLocation(ps,bs) || p===b || p.startsWith(b+'/') || b.startsWith(p+'/'))
    throw new Error('Separate storage roots are required');
  if (!syntheticOnly && ps.dev===bs.dev) throw new Error('Backup must be on a separate mounted filesystem');
  let exportRoot = null;
  if (exportDir) {
    const resolvedExport = await realpath(resolve(exportDir));
    const es = await stat(resolvedExport);
    if (!es.isDirectory() || sameLocation(es,ps) || sameLocation(es,bs) || resolvedExport === p || resolvedExport === b ||
        resolvedExport.startsWith(p + '/') || p.startsWith(resolvedExport + '/') ||
        resolvedExport.startsWith(b + '/') || b.startsWith(resolvedExport + '/')) {
      throw new Error('Export directory must be a separate directory from inbox and backup');
    }
    exportRoot = {dir: resolvedExport, dev: es.dev, ino: es.ino};
  }

  const backupObjects=join(b,'objects');
  const current = await lstat(backupObjects).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (current && !await mountedDirectory(backupObjects,bs.dev)) throw new Error('Unexpected backup redirect');
  await access(p,constants.R_OK | constants.W_OK | constants.X_OK);
  await access(current ? backupObjects : b, constants.R_OK | constants.X_OK | (current ? 0 : constants.W_OK));
  if (exportRoot) await access(exportRoot.dir,constants.R_OK | constants.W_OK | constants.X_OK);
  for (const child of ['objects','.chunks','manifests']) {
    const dir = join(p,child);
    const info = await lstat(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && !await mountedDirectory(dir,ps.dev)) throw new Error('Unexpected storage redirect');
    if (info) await access(dir,constants.R_OK | constants.W_OK | constants.X_OK);
  }
  const secret = pairingKey ?? await pairingKeyFromFile(p);
  if (exportRoot && [token,secret].includes(inboxKey())) throw new Error('Use an independent inbox key');
  if (secret === token) throw new Error('Receiver and pairing credentials must be independent');
  if (secret !== undefined && !/^[!-~]{32,256}$/.test(secret)) throw new Error('Invalid receiver pairing key');
  let catalog;
  if (existing) {
    const [index, originals, copies]=await Promise.all(
      [existing.index,existing.originals,existing.backups].map(dir=>realpath(resolve(dir))));
    const [idx, originalDev, backupDev]=await Promise.all([stat(index),stat(originals),stat(copies)]);
    if (!idx.isDirectory() || !originalDev.isDirectory() || !backupDev.isDirectory() ||
        sameLocation(originalDev,backupDev) || originals===copies || originals.startsWith(copies+'/') || copies.startsWith(originals+'/') ||
        (!syntheticOnly && originalDev.dev===backupDev.dev))
      throw new Error('Catalog originals and independent backup roots must be separate');
    catalog={index,originals,copies,primaryDev:originalDev.dev,backupDev:backupDev.dev};
  }

  const grant=await checkContinuity(continuityFile,p,b,exportRoot,targetLabel,syntheticOnly);
  const deferred=await loadDeferredUploads(deferredUploads,deferredKey,{
    primaryDev:syntheticOnly ? undefined : BigInt(ps.dev),
    p,b,exportRoot,catalog,secret,token,continuity:grant,targetLabel,otherKeys:[process.env.LUMINA_TRANSFER_INBOX_KEY],
  });
  if ((grant || deferred.size) && ((!secret && grant?.devicePins.length) || !current || !await mountedDirectory(join(p,'objects'),ps.dev))) {
    throw new Error('Missing pairing key or object storage for continuity');
  }
  const pins=[...(grant?.devicePins ?? []),...[...deferred.values()].map(e=>e.ownerPin)];
  const registry=(grant || deferred.size) ? await checkDeviceRegistry(p,ps.dev,pins) : undefined;
  return {p,b,ps,bs,backupObjects,exportRoot,catalog,secret,registry,continuity:grant,deferred};
}

export async function receiver({
  primary,
  backup,
  token,
  pairingKey,
  syntheticOnly=false,
  existing,
  exportDir,
  targetLabel,
  continuityFile,
  deferredUploads,
  deferredKey,
  minFreeBytes=DEFAULT_MIN_FREE_BYTES,
  trustLoopbackProxy=false,
  trustedProxies,
  pairingTtlDays,
  authMaxFailures=DEFAULT_AUTH_MAX_FAILURES,
  authWindowMs=DEFAULT_AUTH_WINDOW_MS,
}, server=createServer()) {
  if (!syntheticOnly) receiverMode(exportDir, targetLabel);
  const isTrustedProxy = proxyAllowlist(trustedProxies);
  const {p,b,ps,bs,backupObjects,exportRoot,catalog,secret,registry,continuity,deferred} = await checkReceiverStorage({
    primary,backup,exportDir,token,pairingKey,existing,syntheticOnly,continuityFile,targetLabel,deferredUploads,deferredKey,
  });
  // Check the actual mount roots as well as their filesystem. Never recreate
  // a missing parent. A new directory at the old path needs fresh setup.
  const primaryMounted = () => mountedDirectory(p,ps.dev,ps.ino);
  const replicaMounted = () => mountedDirectory(b,bs.dev,bs.ino);
  const exportMounted = () => exportRoot && mountedDirectory(exportRoot.dir,exportRoot.dev,exportRoot.ino);
  const objects=join(p,'objects');
  const chunksRoot=join(p,'.chunks');
  const manifestsRoot=join(p,'manifests');
  const primaryOnline = async () => await primaryMounted() && await mountedDirectory(objects,ps.dev);
  const replicaOnline = async () => await replicaMounted() && await mountedDirectory(backupObjects,bs.dev);
  if (!await primaryMounted() || !await replicaMounted() || (exportRoot && !await exportMounted())) {
    throw new Error('Storage mount changed during setup');
  }
  // Existing read-only replicas stay supported.
  if (!await mountedDirectory(backupObjects,bs.dev)) {
    if (continuity || deferred.size) throw new Error('Backup storage changed during continuity setup');
    await mkdir(backupObjects,{mode:0o700}).catch(err => { if(err.code!=='EEXIST') throw err; });
    if (!await replicaOnline()) throw new Error('Unexpected backup redirect');
    await syncPath(b,true);
  }
  for (const dir of [objects, chunksRoot, manifestsRoot]) {
    if (!await primaryMounted()) throw new Error('Primary filesystem changed during setup');
    if (!continuity || dir === chunksRoot) {
      await mkdir(dir,{mode:0o700}).catch(err => { if(err.code!=='EEXIST') throw err; });
    }
    if (!await mountedDirectory(dir,ps.dev)) throw new Error('Unexpected storage redirect');
  }
  await syncPath(p, true);
  async function existingStatus(resource) {
    if (!catalog) return {present:false,backed:false,sourcePath:null};
    const pair=await indexedPair(catalog.index,resource.sha256);
    if (!pair || typeof pair!=='object') return {present:false,backed:false,sourcePath:null};
    const present=await verifyIndexedResource(catalog.originals,catalog.primaryDev,pair.original,resource);
    const backed=present && await verifyIndexedResource(catalog.copies,catalog.backupDev,pair.backup,resource);
    return {present,backed,sourcePath:present ? join(catalog.originals,pair.original) : null};
  }

  async function existingPrecheck(resource) {
    if (!catalog) return {present:false,backed:false};
    const pair=await indexedPair(catalog.index,resource.sha256);
    if (!pair || typeof pair!=='object') return {present:false,backed:false};
    const present=await precheckIndexedResource(catalog.originals,catalog.primaryDev,pair.original,resource);
    const backed=present && await precheckIndexedResource(catalog.copies,catalog.backupDev,pair.backup,resource);
    return {present,backed};
  }

  // Sessions hold the still missing parts plus one assembly. A completed part
  // moves from the reservation to actual disk use, which statfs already sees.
  const sessions = new Map();
  const protectedItems=[...deferred.values()];
  const protectedFor=(owner,sha256)=>protectedItems.find(e=>e.owner===owner && e.sha256===sha256);
  // A rollback can leave a newer copy in the other ID format. Keep it
  // intact for reconciliation, without protecting another device's upload.
  async function protectedSession(id) {
    if (!deferred.size) return;
    const exact=deferred.get(id);
    if (exact) return exact;
    const parsed=UPLOAD_ID_RE.exec(id);
    if (!parsed) return;
    const [,sha256,size,suffix]=parsed;
    const entries=protectedItems.filter(e=>e.sha256===sha256 && e.bytes===Number(size));
    if (suffix) return entries.find(e=>scopedUploadId(sha256,size,e.owner)===id);
    if (!entries.length || !await mountedDirectory(join(chunksRoot,id),ps.dev)) return;
    const meta=await readMeta(id);
    return entries.find(e=>e.owner===meta.owner);
  }
  let sealed;
  const pending = new Map();
  const blockSize = (await statfs(p)).bsize;
  let lastPrune = 0, pruning;
  function withinBudget(session) {
    let count=1, bytes=session.remaining;
    for (const other of sessions.values()) if (other.id!==session.id && other.owner===session.owner) {
      count++;
      bytes+=other.remaining;
    }
    return count<=16 && (session.owner==='master' || bytes<=MAX_PAIRED_PENDING_BYTES) &&
      (sessions.has(session.id) || sessions.size<MAX_CHUNK_SESSIONS);
  }
  function releaseExpiredHolds() {
    for (const entry of protectedItems) {
      const id=entry.id;
      if (!approved(entry) && !changing.has(id) && !writers.has(id) && sessions.delete(id)) {
        sealed?.retire(id);
      }
    }
  }
  // statfs sees bytes as the kernel writes them, not only after the final
  // rename. Retain just the unwritten portion of every in-flight reservation.
  function reservedBytes(hold) {
    let remaining=hold.bytes + hold.remaining + hold.sidecars;
    for (const {writer,sidecar} of hold.inFlight.values()) remaining-=writer.bytesWritten+sidecar;
    return remaining;
  }
  async function reserveSpace(dir, needed, session) {
    const dev = dir === p ? ps.dev : exportRoot.dev;
    if (dev===ps.dev && (pruning || Date.now()-lastPrune>60_000)) {
      pruning ??= pruneStaleChunkSessions().finally(()=>{ pruning=undefined; });
      await pruning;
    }
    const free = await getFreeBytes(dir);
    releaseExpiredHolds();
    let reserved = pending.get(dev) ?? 0;
    if (dev === ps.dev) {
      for (const [id, hold] of sessions) if (id !== session?.id) reserved += reservedBytes(hold);
    }
    if (free === null || free < Math.max(0, minFreeBytes) + reserved + (session ? reservedBytes(session) : needed)) return null;
    // No await between checking the budget and publishing the reservation.
    if (session) {
      if (session.owner!=='master' && !devices?.active(session.owner))
        throw Object.assign(new Error('Pairing revoked'),{status:401});
      if (!withinBudget(session)) throw Object.assign(new Error('Too many uploads'), {status:429});
      sessions.set(session.id, session);
      return () => sessions.delete(session.id);
    }
    pending.set(dev, (pending.get(dev) ?? 0) + needed);
    return () => pending.set(dev, pending.get(dev) - needed);
  }

  async function openPart(file, maxBytes) {
    if (await realpath(file) !== file) throw new Error('Unexpected upload redirect');
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.dev !== ps.dev || info.size > maxBytes || info.nlink !== 1) throw new Error('Invalid part');
      return handle;
    } catch (err) { await handle.close(); throw err; }
  }
  async function readText(file, maxBytes) {
    const handle = await openPart(file, maxBytes);
    try { return await handle.readFile('utf8'); } finally { await handle.close(); }
  }
  async function readMeta(id) {
    const meta = JSON.parse(await readText(join(chunksRoot, id, 'meta.json'), 4096));
    meta.owner ??= 'master';
    if (!HASH.test(meta.sha256) || (meta.owner !== 'master' && !/^[a-f0-9]{32}$/.test(meta.owner)) ||
        (meta.sha256 + '-' + meta.bytes !== id && scopedUploadId(meta.sha256,meta.bytes,meta.owner) !== id) ||
        !Number.isSafeInteger(meta.bytes) || meta.bytes < 1 || meta.bytes > MAX ||
        !Number.isSafeInteger(meta.chunkSize) || meta.chunkSize < MIN_CHUNK_SIZE || meta.chunkSize > MAX_CHUNK_SIZE ||
        meta.totalChunks !== Math.ceil(meta.bytes / meta.chunkSize) || meta.totalChunks > MAX_CHUNKS) {
      throw new Error('Invalid upload metadata');
    }
    return meta;
  }
  function reservation(id, meta, uploaded) {
    const remaining = meta.bytes - uploaded.reduce((sum, i) => sum + expectedChunkBytes(meta, i), 0);
    return {id, owner:meta.owner, bytes:meta.bytes, remaining, uploaded:new Set(uploaded),
      generation:sessions.get(id)?.generation ?? Symbol(),
      sidecars:(meta.totalChunks-uploaded.length)*blockSize, inFlight:new Map()};
  }
  async function retire(id) {
    if (!await primaryMounted() || !await mountedDirectory(chunksRoot,ps.dev))
      throw Object.assign(new Error('Storage changed'),{status:503});
    const path=join(chunksRoot,id);
    if (!await mountedDirectory(path,ps.dev)) throw new Error('Invalid session directory');
    const retiring=join(chunksRoot,'.retiring-'+randomUUID());
    await rename(path,retiring);
    sessions.delete(id);
    sealed?.retire(id);
    await syncPath(chunksRoot, true);
    await rm(retiring,{recursive:true,force:true}).catch(()=>debugFallback('server.removeRetiredSession'));
  }
  const revokedSessions=new Set();
  async function retireRevoked(id) {
    const release=reserve(id);
    if (!release) return; // Final writer will retire it.
    try {
      if (await mountedDirectory(join(chunksRoot,id),ps.dev)) await retire(id);
      revokedSessions.delete(id);
    } catch { debugFallback('server.retireRevoked'); }
    finally { release(); }
  }
  async function revokeSessions(owner) {
    for (const [id,session] of sessions) if (session.owner===owner) {
      sessions.delete(id);
      revokedSessions.add(id);
    }
    for (const id of revokedSessions) await retireRevoked(id);
  }

  async function publishVerifiedObject(temp, hash, bytes) {
    const dest = join(objects,hash);
    let alreadyPresent = false;
    try { await link(temp,dest); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // A concurrent winner unlinks its staging name after publishing. That
      // changes ctime and can invalidate our first read. Require a stable
      // full digest before treating the existing object as a successful retry.
      const digest = await digestFile(dest,bytes,ps.dev) ?? await digestFile(dest,bytes,ps.dev);
      if (digest !== hash) return [409, {error:'existing_object_needs_review'}];
      alreadyPresent = true;
    }
    await syncPath(objects,true);
    return [alreadyPresent ? 200 : 201, {stored:true,alreadyPresent}];
  }

  async function pruneStaleChunkSessions() {
    lastPrune=Date.now();
    try {
      if (!await primaryMounted() || !await mountedDirectory(chunksRoot,ps.dev)) return;
      const entries = await readdir(chunksRoot, {withFileTypes: true});
      const now = Date.now();
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith('.retiring-') && UUID.test(entry.name.slice(10))) {
          const dir=join(chunksRoot,entry.name);
          if (await mountedDirectory(dir,ps.dev)) await rm(dir,{recursive:true,force:true})
            .catch(()=>debugFallback('server.pruneRetired'));
          continue;
        }
        if (!entry.isDirectory() || (!UPLOAD_ID_RE.test(entry.name) && !/^\.init-[0-9a-f-]{36}$/.test(entry.name))) continue;
        const dir = join(chunksRoot, entry.name);
        try {
          // A concurrent init must not block a healthy session just to check
          // its age. Recheck under the writer lock before retiring stale parts.
          if (now - (await lstat(dir)).mtimeMs <= CHUNK_SESSION_TTL_MS) continue;
          const unlock = reserve(entry.name);
          if (!unlock) continue;
          try {
            const st = await lstat(dir);
            if (await protectedSession(entry.name)) continue;
            if (!st.isDirectory() || st.dev !== ps.dev || await realpath(dir) !== dir) continue;
            if (now - st.mtimeMs > CHUNK_SESSION_TTL_MS) await retire(entry.name);
          } finally { unlock(); }
        } catch { /* retry stale cleanup later */ debugFallback('server.removeStaleSession'); }
      }
    } catch { debugFallback('server.listStaleSessions'); }
  }

  function expectedChunkBytes(meta, index) {
    if (index < 0 || index >= meta.totalChunks) return -1;
    const start = index * meta.chunkSize;
    return Math.min(meta.chunkSize, meta.bytes - start);
  }

  async function listValidChunks(sessionDir, meta, rehash = false) {
    const found = [];
    const entries = await readdir(sessionDir).catch(() => []);
    for (const name of entries) {
      const m = name.match(/^part-(\d+)$/);
      if (!m) continue;
      const idx = Number(m[1]);
      const expected = expectedChunkBytes(meta, idx);
      if (expected <= 0) continue;
      try {
        const st = await lstat(join(sessionDir, name));
        if (!st.isFile() || st.dev !== ps.dev || st.nlink !== 1 || st.size !== expected) continue;
        if (rehash) {
          // Pre-v2 sessions have no digest; ask the device to resend those parts.
          const hash = await readText(join(sessionDir, name + '.sha256'), 64);
          if (!HASH.test(hash) || await digestFile(join(sessionDir, name), expected, ps.dev) !== hash) continue;
        }
        found.push(idx);
      } catch { debugFallback('server.inspectChunk'); }
    }
    return found.sort((a, b) => a - b);
  }

  const shutdown = new AbortController();
  const receipts = await createReceiptStore({
    primary:p, primaryIdentity:ps, manifestsRoot, exportRoot, digestFile, reserveSpace, syntheticOnly, targetLabel,
    continuity,
    isAuthorized: device => !device || devices.active(device), shutdown:shutdown.signal,
  });

  const incoming = () => join(objects,'.incoming-' + receipts.serverId + '-' + randomUUID());
  const owns = (device,hash,bytes) => !device || devices.owns(device,hash,bytes);
  const recentChecks = new Map();
  async function currentResource(resource, replicaReady, forMetadataOnly = false) {
    const {sha256, bytes} = resource;
    const object = join(objects, sha256);
    const present = (await digestFile(object, bytes, ps.dev, recentChecks, forMetadataOnly)) === sha256;
    const backed = present && replicaReady && (await digestFile(join(backupObjects, sha256), bytes, bs.dev, recentChecks, forMetadataOnly)) === sha256;
    const prior = backed ? {present:false, backed:false, sourcePath:null} : await existingStatus(resource);
    return {present:present || prior.present, backed:backed || prior.backed, sourcePath:present ? object : prior.sourcePath};
  }

  // A batch shares reads of identical resources only within this one request.
  // A subsequent verification (especially before cleanup) always re-reads both copies.
  async function verifyBatch(batch,device,signal) {
    const replicaReady = await replicaOnline();
    const checks = new Map();
    const output = new Array(batch.length);
    let next = 0;
    const worker = async () => {
      while (next < batch.length) {
        const index = next++;
        const {resources} = batch[index];
        const items = [];
        for (const resource of resources) {
          const {sha256, bytes, role} = resource;
          const key = sha256 + ':' + bytes;
          if (!checks.has(key)) checks.set(key, owns(device,sha256,bytes)
            ? currentResource(resource, replicaReady) : {present:false,backed:false});
          const {present, backed} = await checks.get(key);
          items.push({sha256, role, present, backed});
        }
        const complete = items.every(x => x.present);
        const backupVerified = complete && items.every(x => x.backed);
        output[index] = {
          items, complete, backupVerified, syntheticOnly,
          ...(exportRoot ? {catalogVerified:false} : {}),
          cleanupEligible:backupVerified && !syntheticOnly && !exportRoot && isCleanupEligibleRoleSet(resources),
        };
      }
    };
    await Promise.all(Array.from({length:Math.min(batch.length, 3)}, worker));
    if (exportRoot) {
      const candidates = batch.map((item,index) => ({...item,index})).filter(({resources,index}) =>
        output[index].backupVerified && isCleanupEligibleRoleSet(resources));
      // Fail closed with an old/unreachable gallery. Transfer and backup
      // status remain independent; only automatic local cleanup is gated.
      if (candidates.length && await exportMounted()) {
        const verified = await receipts.catalogProof(candidates.map(({resources}) =>
          resources.map(({sha256,bytes,role}) => ({sha256,bytes,role}))), signal);
        candidates.forEach(({index},i) => {
          output[index].catalogVerified = verified[i] === true;
          output[index].cleanupEligible = !syntheticOnly && output[index].catalogVerified;
        });
      }
    }
    return output;
  }

  // Lightweight stat-only precheck for preview UI. Never hashes bytes and never
  // grants cleanupEligible or backupVerified authority.
  async function precheckResource(resource, replicaReady) {
    const {sha256, bytes} = resource;
    const present = await statFile(join(objects, sha256), bytes, ps.dev);
    const backed = present && replicaReady && await statFile(join(backupObjects, sha256), bytes, bs.dev);
    const prior = backed ? {present:false, backed:false} : await existingPrecheck(resource);
    return {present:present || prior.present, backed:backed || prior.backed};
  }

  async function precheckBatch(batch,device) {
    const replicaReady = await replicaOnline();
    const checks = new Map();
    const output = new Array(batch.length);
    let next = 0;
    const worker = async () => {
      while (next < batch.length) {
        const index = next++;
        const {resources} = batch[index];
        const items = [];
        for (const resource of resources) {
          const {sha256, bytes, role} = resource;
          const key = sha256 + ':' + bytes;
          if (!checks.has(key)) checks.set(key, owns(device,sha256,bytes)
            ? precheckResource(resource, replicaReady) : {present:false,backed:false});
          const {present, backed} = await checks.get(key);
          items.push({sha256, role, present, backed});
        }
        const complete = items.every(x => x.present);
        const backupPresent = complete && items.every(x => x.backed);
        output[index] = {
          items, complete, backupPresent, syntheticOnly,
          cleanupRoleEligible: !syntheticOnly && isCleanupEligibleRoleSet(resources),
        };
      }
    };
    await Promise.all(Array.from({length:Math.min(batch.length, 6)}, worker));
    return output;
  }

  // Indexes within one file may transfer in parallel. Never merge, reset or
  // cancel the same session while one of its parts is still being written.
  const changing = new Set();
  const writers = new Map();
  function reserve(uploadId, index) {
    if (changing.has(uploadId)) return null;
    const parts = writers.get(uploadId) ?? new Set();
    if (index === undefined) {
      if (parts.size) return null;
      changing.add(uploadId);
      return () => changing.delete(uploadId);
    }
    if (parts.has(index)) return null;
    parts.add(index);
    writers.set(uploadId, parts);
    return () => {
      parts.delete(index);
      if (!parts.size) writers.delete(uploadId);
    };
  }

  if (protectedItems.some(e=>e.serverId!==receipts.serverId || e.targetId!==receipts.targetId)) {
    throw new Error('Deferred upload target changed');
  }
  const devices=await openDevices(p,secret,pairingTtlDays,registry);
  let lease;
  try {
    lease=await stagingLease(p,ps.dev,async()=>{
      if (!await primaryOnline()) throw new Error('Primary storage unavailable');
      await sweepStaging(objects,ps.dev,'.incoming-' + receipts.serverId + '-');
      if (await exportMounted()) await sweepStaging(exportRoot.dir,exportRoot.dev,
        '.lumina-export-' + receipts.serverId + '-',2,receipts.recoverMarker);
      await pruneStaleChunkSessions();
    });
    for (const id of await readdir(chunksRoot)) {
      if (!UPLOAD_ID_RE.test(id)) continue;
      try {
        const meta = await readMeta(id);
        if (meta.owner!=='master' && !devices?.active(meta.owner)) {
          if (devices?.revoked(meta.owner)) await retire(id);
          continue;
        }
        // An archived item must pass an authenticated resume init first.
        // It does not consume a slot while waiting for its original.
        if (deferred.has(id) || protectedFor(meta.owner,meta.sha256)) continue;
        const hold=reservation(id, meta, await listValidChunks(join(chunksRoot, id), meta));
        if (withinBudget(hold)) sessions.set(id, hold);
      } catch { /* Incomplete metadata is never resumed. */ debugFallback('server.parseSession'); }
    }
  } catch(err) {
    devices?.close();
    lease?.close();
    throw err;
  }
  sealed=await createSealedUploads(p,ps,receipts,shutdown.signal);
  const key=Buffer.from('Bearer '+token);
  const limiter = createAuthRateLimiter(authMaxFailures, authWindowMs);
  // Keep capacity for four iOS upload workers sending two chunks each, even
  // while another verification is waiting for a catalog proof.
  const limits = {control:3, upload:8, verify:2, precheck:2, receipts:4};
  const running = {control:0, upload:0, verify:0, precheck:0, receipts:0};
  const deviceRequests = new Map();
  let closed=false;
  function releaseStorageWhenIdle() {
    if (!closed || Object.values(running).some(Boolean)) return;
    try { devices?.close(); }
    finally { lease.close(); }
  }
  function requestPool(path) {
    if (['/v1/status','/v1/devices','/v1/devices/revoke'].includes(path)) return 'control';
    if (path === '/v1/verify/precheck') return 'precheck';
    if (path === '/v1/verify' || path === '/v1/verify/batch' || path === '/v1/restore/sample') return 'verify';
    if (path.startsWith('/v1/receipts/')) return 'receipts';
    return 'upload';
  }

  server.on('request',async (req,res)=>{
    req.setTimeout(60_000, () => { if (!req.complete) req.destroy(); });
    const peer = req.socket?.remoteAddress || 'unknown';
    const forwarded = isTrustedProxy(peer) || (trustLoopbackProxy && ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer))
      ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : '';
    const ip = isIP(forwarded) ? forwarded : peer;
    // With no trusted client address the peer may represent every family device.
    // Keep the failure budget but never lock a valid credential out of a shared peer.
    if (isIP(forwarded) && limiter.isBlocked(ip)) {
      req.resume();
      return json(res, 429, {error: 'too_many_requests'});
    }
    // Do not interpret a ticket as a bearer. It authorizes only a single PUT
    // to the validated path stored during the authenticated foreground POST.
    const ticket=req.method==='PUT' && /^\/v1\/bound\/sealed\/([a-f0-9]{64})$/.exec(req.url);
    const grant=ticket && sealed?.take(ticket[1]);
    if (ticket && ['authorization','x-lumina-server-id','x-lumina-target-id','x-chunk-sha256'].some(k=>req.headers[k]!==undefined)) {
      req.resume(); return json(res,400,{error:'invalid_sealed_headers'});
    }
    const header=Buffer.from(req.headers.authorization??'');
    const master=ticket ? Boolean(grant && !grant.device) : header.length===key.length && timingSafeEqual(key,header);
    const credential={};
    let device;
    try {
      if (ticket) {
        if (grant?.device && devices?.active(grant.device)) device=grant.device;
      } else if (!master && devices) device=devices.authenticate(req.headers.authorization,credential);
    }
    catch { req.resume(); return json(res,503,{error:'devices_unavailable'}); }
    if (!master && !device) {
      if (limiter.isBlocked(ip)) {
        req.resume();
        return json(res,429,{error:'too_many_requests'});
      }
      limiter.recordFailure(ip);
      req.resume();
      return json(res,401,{error:'unauthorized'});
    }

    const owner = device ?? 'master';
    // A long stream or assembly may outlive its authorization. Ticket expiry
    // is capped by pairing expiry. Plain paired uploads have no such ticket.
    const authorized=()=> (!device || devices.active(device)) &&
      (grant ? sealed.current(grant) : !device || credential.expiresAt>Date.now());
    let url;
    try { url = new URL(req.url,'http://localhost'); }
    catch { req.resume(); return json(res,400,{error:'bad_request'}); }
    // The distinct route also fails closed if an older receiver replaces the
    // one that answered /status. Check before reading or staging any body.
    const bound = url.pathname.startsWith('/v1/bound/');
    const expectedServer = req.headers['x-lumina-server-id'];
    const expectedTarget = req.headers['x-lumina-target-id'];
    if (bound || expectedServer !== undefined || expectedTarget !== undefined) {
      if (!grant && (expectedServer !== receipts.serverId || expectedTarget !== receipts.targetId)) {
        req.resume();
        return json(res,412,{error:'target_mismatch'});
      }
      res.setHeader('X-Lumina-Server-ID',receipts.serverId);
      res.setHeader('X-Lumina-Target-ID',receipts.targetId);
      if (bound) url.pathname = '/v1/' + (grant ? grant.path : url.pathname.slice('/v1/bound/'.length));
    }
    const pool = requestPool(url.pathname);
    if (running[pool] >= limits[pool]) { req.resume(); return json(res,503,{error:'busy'}); }
    running[pool]++;
    if (device) {
      if (!deviceRequests.has(device)) deviceRequests.set(device,new Set());
      deviceRequests.get(device).add(req);
    }
    let release, releaseSpace, plaintext;
    try {

      if (!master && (url.pathname==='/v1/devices' || url.pathname==='/v1/devices/revoke')) {
        req.resume();
        return json(res,403,{error:'master_required'});
      }
      const reporting = req.method==='GET' && url.pathname==='/v1/status';
      // Sample read-back needs the original receiver identity and manifest,
      // but must still work when the primary objects themselves are offline.
      if (!reporting && !await primaryMounted()) {
        req.resume();
        return json(res,503,{error:'storage_unavailable'});
      }
      if (exportRoot && (grant || (bound && url.pathname==='/v1/sealed') ||
          url.pathname==='/v1/items/commit' || url.pathname.startsWith('/v1/receipts/')) &&
          !await exportMounted()) {
        req.resume();
        return json(res,503,{error:'export_unavailable'});
      }
      if (devices && req.method==='GET' && url.pathname==='/v1/devices') {
        res.setHeader('Cache-Control','private, no-store');
        return json(res,200,{current:device??null,devices:devices.list(),legacyPairingExpiresAt:devices.legacyPairingExpiresAt});
      }
      if (devices && req.method==='POST' && url.pathname==='/v1/devices/revoke') {
        const id=(await readJSON(req))?.id;
        if (typeof id!=='string' || !/^[a-f0-9]{32}$/.test(id) || id===device) return json(res,400,{error:'invalid_device'});
        devices.revoke(id);
        sealed?.revoke(id);
        for (const active of deviceRequests.get(id) ?? []) active.destroy();
        await revokeSessions(id);
        return json(res,200,{ok:true});
      }
      if (reporting) {
        const [primaryReady, backupReady] = await Promise.all([primaryOnline(), replicaOnline()]);
        const backupMounted = primaryReady && backupReady && (syntheticOnly || ps.dev !== bs.dev);
        const exportReady = Boolean(await exportMounted());
        const targetBound = Boolean(exportReady && HASH.test(targetLabel ?? ''));
        const [primaryFreeBytes, backupFreeBytes] = await Promise.all([
          primaryReady ? getFreeBytes(p) : null,
          backupReady ? getFreeBytes(b) : null,
        ]);
        const setup = {primaryReady, backupMounted, targetBound, exportReady, syntheticOnly};
        if (exportReady && url.searchParams.get('health') !== '1') {
          await receipts.publishSetup(setup).catch(() => debugFallback('receiver.publishSetup'));
        }
        return json(res, 200, {
          ok: true,
          ...setup,
          independentFilesystem: backupMounted && !syntheticOnly && ps.dev !== bs.dev,
          mode: exportRoot ? 'ingest' : 'receive',
          primaryFreeBytes,
          backupFreeBytes,
          minFreeBytes,
          serverId:receipts.serverId,
          targetId:receipts.targetId,
          boundWritesSupported:true,
          sealedUploadKey:sealed?.publicKey,
          devicesSupported:master && Boolean(devices),
          pairingExpiresAt:credential.expiresAt,
          pairingExpiryWarningDays:credential.warningDays,
          verifyBatchSupported:true,
          precheckSupported:true,
          receiptBatchSupported:true,
          chunkHashSupported:true,
          receiptSupported:true,
          restoreSampleSupported:true,
          maxResourceBytes:MAX,
          exportFreeBytes:exportReady ? await getFreeBytes(exportRoot.dir) : null,
          chunkedUploadSupported: true,
          chunkSizeBytes: DEFAULT_CHUNK_SIZE,
          catalogConnected: Boolean(catalog),
          exportEnabled: Boolean(exportRoot),
        });
      }

      if (bound && req.method==='POST' && url.pathname==='/v1/sealed') {
        if (!sealed) { req.resume(); return json(res,503,{error:'sealed_unavailable'}); }
        const body=await readJSON(req,2048);
        if (body?.path==='objects/'+body?.sha256 && protectedFor(owner,body.sha256)) {
          return json(res,409,{error:'upload_deferred'});
        }
        const issued=await sealed.issue(body,device,credential.expiresAt,async (path,bytes)=>{
          const part=/^uploads\/([^/]+)\/(0|[1-9]\d{0,3})$/.exec(path);
          if (!part || !UPLOAD_ID_RE.test(part[1])) throw Object.assign(new Error('Invalid part'),{status:400});
          const [,id,index]=part;
          const archived=await protectedSession(id);
          if (archived && (archived.id!==id || !approved(archived))) throw Object.assign(new Error('Deferred upload'),{status:409});
          const generation=sessions.get(id)?.generation;
          if (!generation) throw Object.assign(new Error('Missing session'),{status:404});
          const meta=await readMeta(id);
          if (meta.owner!==owner) throw Object.assign(new Error('Wrong device'),{status:403});
          if (expectedChunkBytes(meta,Number(index))!==bytes) throw Object.assign(new Error('Invalid part size'),{status:400});
          return generation;
        });
        if (device && !authorized()) {
          sealed.revoke(device);
          return json(res,401,{error:'unauthorized'});
        }
        return json(res,201,issued);
      }
      if (grant) {
        plaintext=await openSealedFrame(req,grant);
        if (!sealed.current(grant) || (device && !devices.active(device))) return json(res,401,{error:'unauthorized'});
        if (!await primaryOnline() || (exportRoot && !await exportMounted())) return json(res,503,{error:'storage_unavailable'});
      }

      if (req.method==='POST' && url.pathname==='/v1/restore/sample') {
        const body = await readJSON(req);
        if (typeof body?.receiptId !== 'string' || !HASH.test(body.receiptId) ||
            !validate(body.resources) || !Number.isInteger(body.index) || body.index < 0 || body.index >= body.resources.length)
          return json(res,400,{error:'invalid_sample'});
        const part = await receipts.sample(body, master, device);
        if (!part || !owns(device,part.sha256,part.bytes)) return json(res,403,{error:'receipt_unavailable'});
        if (await replicaOnline() && await sendBackupSample(res, join(backupObjects, part.sha256), bs.dev, part)) return;
        if (catalog && !res.destroyed) {
          const pair = await indexedPair(catalog.index, part.sha256);
          const rel = pair?.backup;
          if (typeof rel==='string' && !isAbsolute(rel) && !rel.split(/[\\/]/).some(piece => !piece || piece==='.' || piece==='..') &&
              await sendBackupSample(res, join(catalog.copies, rel), catalog.backupDev, part)) return;
        }
        if (!res.destroyed) return json(res,409,{error:'backup_unreadable'});
        return;
      }

      if (req.method==='POST' && url.pathname==='/v1/diagnostics/speed') {
        const expected = 1024 * 1024;
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > expected) return json(res,413,{error:'invalid_probe_size'});
        }
        if (bytes !== expected) return json(res,400,{error:'invalid_probe_size'});
        return json(res,200,{bytes});
      }

      if (req.method==='POST' && ['/v1/verify','/v1/verify/batch'].includes(url.pathname)) {
        const body = await readJSON(req);
        const batched = url.pathname.endsWith('/batch');
        const batch = batched ? body?.items : [body];
        if (!Array.isArray(batch) || !batch.length || batch.length > 50 ||
            batch.some(item => !validate(item?.resources))) return json(res,400,{error:'invalid_resources'});
        if (batched) {
          let remaining = MAX;
          for (const item of batch) for (const part of item.resources) {
            remaining -= part.bytes;
            if (remaining < 0) return json(res,413,{error:'verification_batch_too_large',maxBytes:MAX});
          }
        }
        // Node requestTimeout covers receiving the body, not hashing after it.
        // Allow the same bounded response window as the phone on this route.
        res.setTimeout(1_800_000, () => res.destroy());
        const client = new AbortController();
        res.once('close', () => client.abort());
        const items = await verifyBatch(batch,device,client.signal);
        return json(res,200,batched ? {items} : items[0]);
      }

      if (req.method==='POST' && url.pathname==='/v1/verify/precheck') {
        const body = await readJSON(req, 256 * 1024);
        const batch = body?.items;
        if (!Array.isArray(batch) || !batch.length || batch.length > 100 ||
            batch.some(item => !validate(item?.resources))) return json(res,400,{error:'invalid_resources'});
        const items = await precheckBatch(batch,device);
        return json(res,200,{previewOnly:true, items});
      }

      // Chunked upload init / resume: POST /v1/uploads
      if (req.method==='POST' && url.pathname==='/v1/uploads') {
        const body = await readJSON(req);
        const sha256 = body?.sha256;
        const bytes = Number(body?.bytes);
        const requestedChunkSize = body?.chunkSize !== undefined ? Number(body.chunkSize) : DEFAULT_CHUNK_SIZE;
        if (typeof sha256 !== 'string' || !HASH.test(sha256) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX) {
          return json(res, 400, {error: 'invalid_upload_request'});
        }
        const chunkSize = Number.isSafeInteger(requestedChunkSize)
          ? Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, requestedChunkSize))
          : DEFAULT_CHUNK_SIZE;
        const totalChunks = Math.ceil(bytes / chunkSize);
        if (totalChunks < 1 || totalChunks > MAX_CHUNKS) {
          return json(res, 400, {error: 'invalid_chunk_count'});
        }
        if (await realpath(objects)!==objects || (await stat(objects)).dev!==ps.dev) {
          return json(res, 503, {error: 'storage_unavailable'});
        }
        const dest = join(objects, sha256);
        if (owns(device,sha256,bytes) &&
            (await digestFile(dest, bytes, ps.dev) === sha256 || (await existingStatus({sha256, bytes})).present)) {
          await syncPath(objects, true);
          return json(res, 200, {stored: true, alreadyPresent: true});
        }
        // A pre-upgrade directory is resumable by its original owner only.
        const legacyId = sha256+'-'+bytes;
        const archived=protectedFor(owner,sha256);
        if (archived && (!approved(archived) || archived.bytes!==bytes)) {
          return json(res,409,{error:'upload_deferred'});
        }
        const scopedId=scopedUploadId(sha256,bytes,owner);
        const uploadId = archived?.id ?? (sessions.get(legacyId)?.owner === owner ? legacyId : scopedId);
        release = reserve(uploadId);
        if (!release) return json(res,503,{error:'session_busy'});
        const sessionDir = join(chunksRoot, uploadId);
        if (archived) {
          // An interrupted import or a newer session for this owner must be
          // reconciled offline. Never overlay it with an older set of parts.
          const alternate=uploadId===legacyId ? scopedId : legacyId;
          const exists=path=>lstat(path).catch(e=>{if(e.code!=='ENOENT') throw e;});
          if (await exists(join(chunksRoot,alternate)) &&
              (alternate===scopedId || (await readMeta(alternate)).owner===owner)) {
            return json(res,409,{error:'session_conflict'});
          }
          if (!await mountedDirectory(chunksRoot,ps.dev)) return json(res,503,{error:'storage_unavailable'});
          if (!await exists(sessionDir)) {
            releaseSpace=await reserveSpace(p,archived.saved + blockSize*(archived.totalChunks+2));
            if (!releaseSpace) return json(res,507,{error:'insufficient_storage'});
          }
          try {
            await restoreDeferred(archived,deferredKey,chunksRoot,authorized);
          } catch (err) {
            if (!authorized()) return json(res,401,{error:'unauthorized'});
            if (!approved(archived)) return json(res,409,{error:'upload_deferred'});
            return err.status===409 ? json(res,409,{error:'session_conflict'}) : json(res,503,{error:'restore_unavailable'});
          } finally {
            releaseSpace?.();
            releaseSpace=undefined;
          }
        }
        let existingMeta;
        try { existingMeta = await readMeta(uploadId); }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
        if (archived && (!existingMeta || !approved(archived))) return json(res,409,{error:'upload_deferred'});
        if (existingMeta) {
          if (existingMeta.owner !== owner) return json(res,403,{error:'upload_owner_mismatch'});
          await syncPath(chunksRoot, true);
          const uploadedChunks = await listValidChunks(sessionDir, existingMeta, true);
          if (!authorized()) return json(res,401,{error:'unauthorized'});
          if (archived && !approved(archived)) return json(res,409,{error:'upload_deferred'});
          const hold = reservation(uploadId, existingMeta, uploadedChunks);
          if (!await reserveSpace(p, bytes + hold.remaining, hold)) return json(res,507,{error:'insufficient_storage'});
          return json(res, 200, {uploadId, chunkSize:existingMeta.chunkSize, totalChunks:existingMeta.totalChunks, uploadedChunks, resumed:true});
        }
        const meta = {owner, sha256, bytes, chunkSize, totalChunks, createdAt: Date.now()};
        const cancel = await reserveSpace(p, bytes * 2, reservation(uploadId, meta, []));
        if (!cancel) return json(res,507,{error:'insufficient_storage'});
        const stage = join(chunksRoot, '.init-' + randomUUID());
        let created = false;
        try {
          await mkdir(stage, {mode: 0o700});
          created = true;
          await writeFile(join(stage, 'meta.json'), JSON.stringify(meta), {flag:'wx', mode:0o600, flush:true});
          await syncPath(stage, true);
          await rename(stage, sessionDir);
          created = false;
          await syncPath(chunksRoot, true);
        } catch (err) {
          if (created) await rm(stage, {recursive:true,force:true}).catch(() => debugFallback('server.removeStage'));
          if (!await readMeta(uploadId).catch(() => null)) cancel();
          throw err;
        }
        return json(res, 201, {uploadId, chunkSize, totalChunks, uploadedChunks: [], resumed: false});
      }

      const uploadRoute = url.pathname.match(/^\/v1\/uploads\/([^/]+)(?:\/(complete|\d+))?$/);
      const parsed = uploadRoute && UPLOAD_ID_RE.exec(uploadRoute[1]);
      const archived=parsed && await protectedSession(parsed[0]);
      if (archived && owner!==archived.owner && !master) {
        req.resume(); return json(res,403,{error:'upload_owner_mismatch'});
      }
      if (archived && (archived.id!==parsed[0] || req.method==='DELETE' || !approved(archived))) {
        req.resume(); return json(res,409,{error:'upload_deferred'});
      }
      if (parsed && parsed[3] && !(master && req.method === 'DELETE') &&
          scopedUploadId(parsed[1],parsed[2],owner) !== parsed[0]) {
        // Enforce isolation even after completion removed the metadata.
        req.resume(); return json(res,403,{error:'upload_owner_mismatch'});
      }
      // Chunk upload: PUT /v1/uploads/:uploadId/:index
      if (req.method === 'PUT' && parsed && uploadRoute[2] && uploadRoute[2] !== 'complete') {
        const uploadId = parsed[0];
        const index = Number(uploadRoute[2]);
        if (!Number.isSafeInteger(index)) {
          req.resume(); return json(res, 400, {error: 'invalid_chunk_target'});
        }
        release = reserve(uploadId, index);
        if (!release) {req.resume(); return json(res,503,{error:'session_busy'});}
        const sessionDir = join(chunksRoot, uploadId);
        let meta;
        try {
          if (await realpath(sessionDir) !== sessionDir) {req.resume(); return json(res, 404, {error: 'upload_not_found'});}
          meta = await readMeta(uploadId);
        } catch {
          req.resume(); return json(res, 404, {error: 'upload_not_found'});
        }
        if (meta.owner !== owner) { req.resume(); return json(res,403,{error:'upload_owner_mismatch'}); }
        const expected = expectedChunkBytes(meta, index);
        if (expected <= 0) {req.resume(); return json(res, 400, {error: 'invalid_chunk_index'});}
        const length = grant?.bytes ?? Number(req.headers['content-length']);
        if (!Number.isSafeInteger(length) || length !== expected) {
          req.resume(); return json(res, 411, {error: 'invalid_chunk_length'});
        }
        const hold = sessions.get(uploadId);
        if (!hold) { req.resume(); return json(res,409,{error:'resume_required'}); }
        if (grant && hold.generation!==grant.generation) return json(res,401,{error:'unauthorized'});
        const fresh = !hold.uploaded.has(index);
        releaseSpace = await reserveSpace(p, fresh ? 0 : expected+blockSize);
        if (!releaseSpace) {
          req.resume(); return json(res, 507, {error: 'insufficient_storage'});
        }
        const tmpPart = join(sessionDir, `.part-${index}-${randomUUID()}`);
        const finalPart = join(sessionDir, `part-${index}`);
        const clientHash = grant?.sha256 ?? req.headers['x-chunk-sha256'];
        if (clientHash !== undefined && !HASH.test(clientHash)) {
          req.resume(); return json(res,400,{error:'invalid_chunk_hash'});
        }
        const chunkHasher = createHash('sha256');
        let received = 0;
        const counter = new Transform({
          transform(chunk, _enc, cb) {
            received += chunk.length;
            chunkHasher.update(chunk);
            if (received > expected) return cb(new Error('chunk too large'));
            cb(null, chunk);
          },
        });
        return await finishUpload(res, [tmpPart, tmpPart + '.sha256'], async () => {
          const writer = createWriteStream(tmpPart, {flush:true, flags: 'wx', mode: 0o600});
          if (fresh) {
            hold.inFlight.set(index,{writer,sidecar:0});
            const releaseReservation=releaseSpace;
            releaseSpace=()=>{ hold.inFlight.delete(index); releaseReservation(); };
          }
          await pipeline(plaintext ? [plaintext] : req, counter, writer);
          if (received !== expected) return [422, {error: 'chunk_length_mismatch'}];
          const sha256 = chunkHasher.digest('hex');
          if (clientHash && clientHash !== sha256) return [422, {error:'chunk_hash_mismatch'}];
          if (archived && archived.approval.parts[index]!==sha256) return [422,{error:'chunk_hash_mismatch'}];
          await writeFile(tmpPart + '.sha256', sha256, {flag:'wx', mode:0o600, flush:true});
          if (archived && !approved(archived)) return [409,{error:'upload_deferred'}];
          if (!authorized()) return [401,{error:'unauthorized'}];
          if (fresh) hold.inFlight.get(index).sidecar=blockSize;
          await rename(tmpPart, finalPart);
          await rename(tmpPart + '.sha256', finalPart + '.sha256');
          await syncPath(sessionDir, true);
          if (fresh) {
            hold.inFlight.delete(index);
            hold.sidecars-=blockSize;
            hold.uploaded.add(index);
            hold.remaining -= expected;
          }
          return [200, {ok: true, index, receivedBytes: received, sha256:grant ? undefined : sha256}];
        });
      }

      // Chunked upload complete: POST /v1/uploads/:uploadId/complete
      if (req.method === 'POST' && parsed && uploadRoute[2] === 'complete') {
        const uploadId = parsed[0];
        release = reserve(uploadId);
        if (!release) return json(res,503,{error:'session_busy'});
        const sessionDir = join(chunksRoot, uploadId);
        let meta;
        try {
          if (await realpath(sessionDir) !== sessionDir) return json(res, 404, {error: 'upload_not_found'});
          meta = await readMeta(uploadId);
        } catch {
          // A success response may have been lost after the session was retired.
          const [, hash, size] = parsed;
          if (Number.isSafeInteger(Number(size)) && Number(size) <= MAX && owns(device,hash,Number(size)) &&
              await digestFile(join(objects, hash), Number(size), ps.dev) === hash) {
            await syncPath(objects, true);
            return json(res,200,{stored:true,alreadyPresent:true});
          }
          return json(res, 404, {error: 'upload_not_found'});
        }
        if (meta.owner !== owner) return json(res,403,{error:'upload_owner_mismatch'});
        if (archived && !sessions.has(uploadId)) return json(res,409,{error:'resume_required'});
        const dest = join(objects, meta.sha256);
        if (owns(device,meta.sha256,meta.bytes) && await digestFile(dest, meta.bytes, ps.dev) === meta.sha256) {
          await syncPath(objects, true);
          await retire(uploadId);
          return json(res, 200, {stored: true, alreadyPresent: true});
        }
        const uploaded = await listValidChunks(sessionDir, meta);
        if (uploaded.length !== meta.totalChunks) {
          return json(res, 409, {error: 'missing_chunks', uploadedChunks: uploaded, totalChunks: meta.totalChunks});
        }
        if (!sessions.has(uploadId) || !await reserveSpace(p, meta.bytes, reservation(uploadId, meta, uploaded))) {
          return json(res, 507, {error: 'insufficient_storage'});
        }
        const temp = incoming();
        const hasher = createHash('sha256');
        let totalWritten = 0;
        async function* chunks() {
          for (let i = 0; i < meta.totalChunks; i++) {
            const part = await openPart(join(sessionDir, 'part-' + i), expectedChunkBytes(meta, i));
            try {
              for await (const buf of part.createReadStream({autoClose:false})) {
                hasher.update(buf);
                totalWritten += buf.length;
                yield buf;
              }
            } finally { await part.close(); }
          }
        }
        return await finishUpload(res, [temp], async () => {
          await pipeline(chunks(), createWriteStream(temp, {flush:true, flags:'wx',mode:0o600}));
          if (totalWritten !== meta.bytes || hasher.digest('hex') !== meta.sha256) {
            const valid = await listValidChunks(sessionDir, meta, true);
            if (!archived && valid.length === meta.totalChunks) {
              // The part digests match each part but the client's full hash
              // disagrees. Do not resume an unrecoverable set indefinitely.
              await retire(uploadId);
            }
            return [422, {error: 'content_mismatch'}];
          }
          if (!authorized()) return [401,{error:'unauthorized'}];
          if (archived && !approved(archived)) return [409,{error:'upload_deferred'}];
          const result = await publishVerifiedObject(temp,meta.sha256,meta.bytes);
          if (device && result[1].stored) devices.uploaded(device,meta.sha256,meta.bytes);
          if (result[1].stored) await retire(uploadId);
          return result;
        });
      }

      // Cancel chunked upload: DELETE /v1/uploads/:uploadId
      if (req.method === 'DELETE' && parsed && !uploadRoute[2]) {
        const uploadId = parsed[0];
        release = reserve(uploadId);
        if (!release) return json(res,503,{error:'session_busy'});
        try {
          const meta = await readMeta(uploadId);
          if (meta.owner !== owner && !master) return json(res,403,{error:'upload_owner_mismatch'});
          await retire(uploadId);
        } catch (err) { if (err.code !== 'ENOENT') throw err; }
        return json(res, 200, {ok: true, uploadId});
      }

      // Whole-file direct upload: PUT /v1/objects/:sha256
      const match=url.pathname.match(/^\/v1\/objects\/([a-f0-9]{64})$/);
      if (req.method==='PUT' && match) {
        const hash=match[1], length=grant?.bytes ?? Number(req.headers['content-length']);
        if (protectedFor(owner,hash)) {req.resume(); return json(res,409,{error:'upload_deferred'});}
        if (!Number.isSafeInteger(length) || length<1 || length>MAX_DIRECT) {
          req.resume(); return json(res,411,{error:'valid_content_length_required'});
        }
        const dest=join(objects,hash), temp=incoming();
        if (await realpath(objects)!==objects || (await stat(objects)).dev!==ps.dev) {
          req.resume(); return json(res,503,{error:'storage_unavailable'});
        }
        if (owns(device,hash,length) &&
            (await digestFile(dest,length,ps.dev)===hash || (await existingStatus({sha256:hash,bytes:length})).present)) {
          req.resume(); await syncPath(objects, true);
          return json(res,200,{stored:true,alreadyPresent:true});
        }
        releaseSpace = await reserveSpace(p, length);
        if (!releaseSpace) {
          req.resume(); return json(res,507,{error:'insufficient_storage'});
        }
        const h=createHash('sha256'); let bytes=0;
        const t=new Transform({transform(chunk,_encoding,callback){
          bytes+=chunk.length; if(bytes>length) return callback(new Error('too large'));
          h.update(chunk); callback(null,chunk);
        }});
        return await finishUpload(res, [temp], async () => {
          await pipeline(plaintext ? [plaintext] : req,t,createWriteStream(temp,{flush:true,flags:'wx',mode:0o600}));
          if (bytes!==length || h.digest('hex')!==hash) return [422, {error:'content_mismatch'}];
          if (!authorized()) return [401,{error:'unauthorized'}];
          const result=await publishVerifiedObject(temp,hash,length);
          if (device && result[1].stored) devices.uploaded(device,hash,length);
          return result;
        });
      }

      const receiptMatch = url.pathname.match(/^\/v1\/receipts\/([a-f0-9]{64})$/);
      if (req.method === 'GET' && receiptMatch) {
        const receipt = await receipts.get(receiptMatch[1],master,device);
        return receipt ? json(res,200,receipt) : json(res,404,{error:'unknown_receipt'});
      }
      if (req.method === 'POST' && url.pathname === '/v1/receipts/batch') {
        const body = await readJSON(req, 256 * 1024);
        const ids = body?.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
            ids.some(id => typeof id !== 'string' || !HASH.test(id))) {
          return json(res,400,{error:'invalid_receipt_ids'});
        }
        return json(res,200,{receipts: await receipts.getBatch(ids,master,device)});
      }
      if (req.method==='POST' && url.pathname==='/v1/items/commit') {
        const body = await readJSON(req);
        if (device && (typeof body?.deviceId !== 'string' || !body.deviceId.trim() || body.deviceId.length > 128)) {
          return json(res,400,{error:'invalid_device_id'});
        }
        if (!validate(body?.resources) ||
            body.resources.filter(r => ['photo', 'video', 'live-photo'].includes(r.role)).length !== 1 ||
            body.resources.filter(r => r.role === 'live-video').length > 1) {
          return json(res,400,{error:'invalid_resources'});
        }
        const resolved = [];
        const replicaReady = await replicaOnline();
        let backupVerified = true;
        for (const resource of body.resources) {
          if (!owns(device,resource.sha256,resource.bytes)) return json(res,403,{error:'upload_required'});
          const current = await currentResource(resource, replicaReady, true);
          if (!current.present || !current.sourcePath) return json(res,409,{error:'incomplete_item'});
          backupVerified &&= current.backed;
          resolved.push({...resource,sourcePath:current.sourcePath});
        }
        if (!await primaryOnline() || (exportRoot && !await exportMounted())) {
          return json(res,503,{error:'storage_unavailable'});
        }
        const receipt = await receipts.commit(body, resolved, isCleanupEligibleRoleSet(body.resources), backupVerified, device);
        if (device) devices.committed(device);
        return json(res,200,receipt);
      }

      req.resume(); return json(res,404,{error:'not_found'});
    } catch (err) {
      if (!res.headersSent && !res.destroyed) json(res,err.status??500,{error:err.status===400?'bad_request':'not_verified'});
    } finally {
      plaintext?.fill(0);
      release?.();
      releaseSpace?.();
      if (device) {
        const requests=deviceRequests.get(device);
        requests.delete(req);
        if (!requests.size) deviceRequests.delete(device);
      }
      if (release && revokedSessions.size) for (const id of revokedSessions) await retireRevoked(id);
      running[pool]--;
      releaseStorageWhenIdle();
    }
  });
  server.once('shutdown',()=>shutdown.abort());
  server.once('close',()=>{ shutdown.abort(); closed=true; releaseStorageWhenIdle(); });
  return server;
}

export function closeReceiver(server) {
  server.emit('shutdown');
  // Leave time inside Compose's stop_grace_period to unlink staging
  // files and close the registry even if a peer stopped sending bytes.
  const timeout=setTimeout(()=>server.closeAllConnections(),25_000);
  timeout.unref();
  server.close(()=>clearTimeout(timeout));
}

export function receiverAddress(env) {
  // Keep native installs on loopback. Only the container opts into listening
  // on its bridge interface, with its published port bound to host loopback.
  const host=env.LUMINA_TRANSFER_HOST || '127.0.0.1';
  const port=Number(env.LUMINA_TRANSFER_PORT || env.PORT || 18370);
  if (!['127.0.0.1','0.0.0.0'].includes(host) || !Number.isInteger(port) || port<1 || port>65535)
    throw new Error('Invalid transfer host or port');
  return {host,port};
}

// Native TLS uses this same CLI, including its read-only inspection modes.
export async function runReceiver(createHttpsListener) {
  if (process.argv.includes('--sealed-fingerprint')) {
    const primary=process.env.LUMINA_TRANSFER_INBOX;
    if (!primary || !isAbsolute(primary)) throw new Error('Set LUMINA_TRANSFER_INBOX to the absolute primary path');
    console.log(await sealedFingerprint(primary));
    return;
  }
  const address=receiverAddress(process.env);
  const root=process.env.LUMINA_TRANSFER_INBOX;
  const backup=process.env.LUMINA_TRANSFER_BACKUP;
  if (!root || !backup) throw new Error('Explicit inbox and independent backup locations are required');
  const [index,originals,backups]=['LUMINA_CATALOG_INDEX','LUMINA_CATALOG_ORIGINALS','LUMINA_CATALOG_BACKUPS'].map(k=>process.env[k]);
  if ((index || originals || backups) && !(index && originals && backups))
    throw new Error('All catalog settings are required together');
  const existing=index ? {index,originals,backups} : undefined;
  const exportDir=process.env.LUMINA_TRANSFER_EXPORT_DIR || undefined;
  const options = {primary:root,backup,trustLoopbackProxy:process.env.LUMINA_TRANSFER_TRUST_PROXY==='1',existing,
    deferredUploads:process.env.LUMINA_TRANSFER_DEFERRED_UPLOADS===undefined ? undefined :
      JSON.parse(process.env.LUMINA_TRANSFER_DEFERRED_UPLOADS),
    deferredKey:process.env.LUMINA_TRANSFER_DEFERRED_KEY,
    continuityFile:process.env.LUMINA_TRANSFER_CONTINUITY_FILE,
    trustedProxies:process.env.LUMINA_TRANSFER_TRUSTED_PROXIES,
    pairingTtlDays:process.env.LUMINA_TRANSFER_PAIRING_TTL_DAYS || undefined,
    exportDir,targetLabel:process.env.LUMINA_TRANSFER_TARGET_ID,pairingKey:process.env.LUMINA_TRANSFER_PAIRING_KEY || undefined,
    token:process.env.LUMINA_TRANSFER_TOKEN};
  const mode = receiverMode(exportDir,options.targetLabel,process.env.LUMINA_TRANSFER_EXPORT_EXPECTED === '1');
  // Load and validate the TLS pair before opening storage or starting any cleanup.
  const listener=await createHttpsListener?.(process.env);
  if (process.argv.includes('--check')) {
    proxyAllowlist(options.trustedProxies);
    pairingLifetime(options.pairingTtlDays);
    await checkReceiverStorage(options);
    console.log('Storage checks passed (' + mode + '). Verify the external replica and a sample separately.');
  } else {
    const server=await receiver(options,listener);
    let stopping=false;
    const shutdown=()=>{
      if (stopping) return;
      stopping=true;
      closeReceiver(server);
    };
    process.on('SIGTERM',shutdown);
    process.on('SIGINT',shutdown);
    if (listener) server.on('error',()=>{
      console.error('HTTPS receiver failed to listen or accept connections');
      process.exitCode=1;
      shutdown();
    });
    server.listen(address,()=>console.log(listener ? 'HTTPS transfer receiver ready (' + mode + ')' :
      'Transfer receiver ready (' + mode + '); use an authenticated trusted HTTPS reverse proxy for device access'));
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) await runReceiver();
