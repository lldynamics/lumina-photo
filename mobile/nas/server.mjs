import {openDevices,pairingKeyFromFile} from './devices.mjs';
import {createReceiptStore} from './receipts.mjs';
import {isIP} from 'node:net';
import {createServer} from 'node:http';
import {createHash, randomUUID, timingSafeEqual} from 'node:crypto';
import {createReadStream, createWriteStream, constants} from 'node:fs';
import {
  mkdir, stat, lstat, statfs, realpath, link, unlink, rename, open, readdir, rm, writeFile, readFile,
} from 'node:fs/promises';
import {join, resolve, isAbsolute} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {pathToFileURL} from 'node:url';

const MAX = 16 * 1024 ** 3;
const MAX_DIRECT = 8 * 1024 ** 3;
const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
const MIN_CHUNK_SIZE = 64 * 1024;
const MAX_CHUNK_SIZE = 16 * 1024 * 1024;
const MAX_CHUNKS = 4096;
const MAX_CHUNK_SESSIONS = 64;
const CHUNK_SESSION_TTL_MS = 48 * 3600 * 1000;
const DEFAULT_MIN_FREE_BYTES = 1024 ** 3; // 1 GiB
const DEFAULT_AUTH_WINDOW_MS = 60 * 1000;
const DEFAULT_AUTH_MAX_FAILURES = 20;

const HASH = /^[a-f0-9]{64}$/;
const UPLOAD_ID_RE = /^([a-f0-9]{64})-(\d+)$/;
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
async function finishUpload(res, paths, store) {
  let result;
  try {
    result = await store();
  } finally {
    const cleanup = await Promise.allSettled(paths.map(file => unlink(file)));
    for (const entry of cleanup) {
      // A completed part was already renamed into place.
      if (entry.status === 'rejected' && entry.reason.code !== 'ENOENT') throw entry.reason;
    }
  }
  return json(res, ...result);
}

async function digestFile(filePath, bytes, dev, recent, forMetadataOnly = false) {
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
  const hasPrimary = resources.some(x => ['photo', 'video', 'live-photo'].includes(x.role));
  if (!hasPrimary) return false;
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

export async function receiver({
  primary,
  backup,
  token,
  pairingKey,
  syntheticOnly=false,
  existing,
  exportDir,
  targetLabel,
  minFreeBytes=DEFAULT_MIN_FREE_BYTES,
  trustLoopbackProxy=false,
  authMaxFailures=DEFAULT_AUTH_MAX_FAILURES,
  authWindowMs=DEFAULT_AUTH_WINDOW_MS,
}) {
  if (typeof token!=='string' || token.length<32) throw new Error('A private bearer token of at least 32 characters is required');
  const p = await realpath(resolve(primary));
  const b = await realpath(resolve(backup));
  const ps=await stat(p), bs=await stat(b);
  if (!ps.isDirectory() || !bs.isDirectory() || p===b || p.startsWith(b+'/') || b.startsWith(p+'/'))
    throw new Error('Separate storage roots are required');
  if (!syntheticOnly && ps.dev===bs.dev) throw new Error('Backup must be on a separate mounted filesystem');
  const objects=join(p,'objects');
  const chunksRoot=join(p,'.chunks');
  const manifestsRoot=join(p,'manifests');
  await mkdir(objects,{recursive:true,mode:0o700});
  await mkdir(chunksRoot,{recursive:true,mode:0o700});
  await mkdir(manifestsRoot,{recursive:true,mode:0o700});
  for (const dir of [objects, chunksRoot, manifestsRoot]) {
    if (await realpath(dir)!==dir) throw new Error('Unexpected storage redirect');
  }
  const backupObjects=join(b,'objects');
  if (await realpath(backupObjects)!==backupObjects) throw new Error('Unexpected backup redirect');

  let exportRoot = null;
  if (exportDir) {
    const resolvedExport = await realpath(resolve(exportDir));
    const es = await stat(resolvedExport);
    if (!es.isDirectory() || resolvedExport === p || resolvedExport === b ||
        resolvedExport.startsWith(p + '/') || p.startsWith(resolvedExport + '/') ||
        resolvedExport.startsWith(b + '/') || b.startsWith(resolvedExport + '/')) {
      throw new Error('Export directory must be a separate directory from inbox and backup');
    }
    exportRoot = {dir: resolvedExport, dev: es.dev, ino: es.ino};
  }

  let catalog;
  if (existing) {
    const [index, originals, copies]=await Promise.all(
      [existing.index,existing.originals,existing.backups].map(dir=>realpath(resolve(dir))));
    const [idx, originalDev, backupDev]=await Promise.all([stat(index),stat(originals),stat(copies)]);
    if (!idx.isDirectory() || !originalDev.isDirectory() || !backupDev.isDirectory() ||
        originals===copies || originals.startsWith(copies+'/') || copies.startsWith(originals+'/') ||
        (!syntheticOnly && originalDev.dev===backupDev.dev))
      throw new Error('Catalog originals and independent backup roots must be separate');
    catalog={index,originals,copies,primaryDev:originalDev.dev,backupDev:backupDev.dev};
  }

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

  async function checkSpace(dir, neededBytes = 0) {
    if (!Number.isFinite(minFreeBytes) || minFreeBytes <= 0) return true;
    const free = await getFreeBytes(dir);
    if (free === null) return true;
    return free >= minFreeBytes + Math.max(0, neededBytes);
  }

  async function pruneStaleChunkSessions() {
    try {
      const entries = await readdir(chunksRoot, {withFileTypes: true});
      const now = Date.now();
      for (const entry of entries) {
        if (!entry.isDirectory() || changing.has(entry.name) || writers.has(entry.name)) continue;
        const dir = join(chunksRoot, entry.name);
        try {
          const st = await stat(dir);
          if (now - st.mtimeMs > CHUNK_SESSION_TTL_MS) {
            await rm(dir, {recursive: true, force: true});
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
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
        if (!st.isFile() || st.size !== expected) continue;
        if (rehash) {
          // Pre-v2 sessions have no digest; ask the device to resend those parts.
          const hash = await readFile(join(sessionDir, name + '.sha256'), 'utf8');
          if (!HASH.test(hash) || await digestFile(join(sessionDir, name), expected, ps.dev) !== hash) continue;
        }
        found.push(idx);
      } catch { /* ignore */ }
    }
    return found.sort((a, b) => a - b);
  }

  const receipts = await createReceiptStore({
    primary:p, manifestsRoot, exportRoot, digestFile, checkSpace, syntheticOnly, targetLabel,
  });

  const recentChecks = new Map();
  async function currentResource(resource, forMetadataOnly = false) {
    const {sha256, bytes} = resource;
    const object = join(objects, sha256);
    const present = (await digestFile(object, bytes, ps.dev, recentChecks, forMetadataOnly)) === sha256;
    const backed = present && (await digestFile(join(backupObjects, sha256), bytes, bs.dev, recentChecks, forMetadataOnly)) === sha256;
    const prior = backed ? {present:false, backed:false, sourcePath:null} : await existingStatus(resource);
    return {present:present || prior.present, backed:backed || prior.backed, sourcePath:present ? object : prior.sourcePath};
  }

  // A batch shares reads of identical resources only within this one request.
  // A subsequent verification (especially before cleanup) always re-reads both copies.
  async function verifyBatch(batch) {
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
          if (!checks.has(key)) checks.set(key, currentResource(resource));
          const {present, backed} = await checks.get(key);
          items.push({sha256, role, present, backed});
        }
        const complete = items.every(x => x.present);
        const backupVerified = complete && items.every(x => x.backed);
        output[index] = {
          items, complete, backupVerified, syntheticOnly,
          cleanupEligible:backupVerified && !syntheticOnly && isCleanupEligibleRoleSet(resources),
        };
      }
    };
    await Promise.all(Array.from({length:Math.min(batch.length, 3)}, worker));
    return output;
  }

  // Lightweight stat-only precheck for preview UI. Never hashes bytes and never
  // grants cleanupEligible or backupVerified authority.
  async function precheckResource(resource) {
    const {sha256, bytes} = resource;
    const present = await statFile(join(objects, sha256), bytes, ps.dev);
    const backed = present && await statFile(join(backupObjects, sha256), bytes, bs.dev);
    const prior = backed ? {present:false, backed:false} : await existingPrecheck(resource);
    return {present:present || prior.present, backed:backed || prior.backed};
  }

  async function precheckBatch(batch) {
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
          if (!checks.has(key)) checks.set(key, precheckResource(resource));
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

  const key=Buffer.from('Bearer '+token);
  const limiter = createAuthRateLimiter(authMaxFailures, authWindowMs);
  let jobs=0;

  const secret=pairingKey ?? await pairingKeyFromFile(p);
  if (secret===token) throw new Error('Receiver and pairing credentials must be independent');
  const devices=await openDevices(p,secret);
  const server=createServer(async (req,res)=>{
    const peer = req.socket?.remoteAddress || 'unknown';
    const forwarded = trustLoopbackProxy && ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer)
      ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : '';
    const ip = isIP(forwarded) ? forwarded : peer;
    // With no trusted client address the peer may represent every family device.
    // Keep the failure budget but never lock a valid credential out of a shared peer.
    if (isIP(forwarded) && limiter.isBlocked(ip)) {
      req.resume();
      return json(res, 429, {error: 'too_many_requests'});
    }
    const header=Buffer.from(req.headers.authorization??'');
    const master=header.length===key.length && timingSafeEqual(key,header);
    let device;
    try { if (!master && devices) device=devices.authenticate(req.headers.authorization); }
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

    if (jobs>=8) {req.resume(); return json(res,503,{error:'busy'});}
    jobs++;
    let release;
    try {
      const url=new URL(req.url,'http://localhost');

      if (!master && (url.pathname==='/v1/devices' || url.pathname==='/v1/devices/revoke')) {
        req.resume();
        return json(res,403,{error:'master_required'});
      }
      if (devices && req.method==='GET' && url.pathname==='/v1/devices') {
        res.setHeader('Cache-Control','private, no-store');
        return json(res,200,{current:device??null,devices:devices.list()});
      }
      if (devices && req.method==='POST' && url.pathname==='/v1/devices/revoke') {
        const id=(await readJSON(req))?.id;
        if (typeof id!=='string' || !/^[a-f0-9]{32}$/.test(id) || id===device) return json(res,400,{error:'invalid_device'});
        return devices.revoke(id) ? json(res,200,{ok:true}) : json(res,404,{error:'unknown_device'});
      }
      if (req.method==='GET' && url.pathname==='/v1/status') {
        const [primaryFreeBytes, backupFreeBytes, curP, curB] = await Promise.all([
          getFreeBytes(p),
          getFreeBytes(b),
          stat(p).catch(() => null),
          stat(backupObjects).catch(() => null),
        ]);
        const backupMounted = Boolean(
          curP && curB && curP.dev === ps.dev && curB.dev === bs.dev && (syntheticOnly || curP.dev !== curB.dev),
        );
        return json(res, 200, {
          ok: true,
          syntheticOnly,
          backupMounted,
          primaryFreeBytes,
          backupFreeBytes,
          minFreeBytes,
          serverId:receipts.serverId,
          targetId:receipts.targetId,
          devicesSupported:master && Boolean(devices),
          verifyBatchSupported:true,
          precheckSupported:true,
          receiptBatchSupported:true,
          chunkHashSupported:true,
          receiptSupported:true,
          restoreSampleSupported:true,
          maxResourceBytes:MAX,
          exportFreeBytes:exportRoot ? await getFreeBytes(exportRoot.dir) : null,
          chunkedUploadSupported: true,
          chunkSizeBytes: DEFAULT_CHUNK_SIZE,
          catalogConnected: Boolean(catalog),
          exportEnabled: Boolean(exportRoot),
        });
      }

      if (req.method==='POST' && url.pathname==='/v1/restore/sample') {
        const body = await readJSON(req);
        if (typeof body?.receiptId !== 'string' || !HASH.test(body.receiptId) ||
            !validate(body.resources) || !Number.isInteger(body.index) || body.index < 0 || body.index >= body.resources.length)
          return json(res,400,{error:'invalid_sample'});
        const part = await receipts.sample(body, master, device);
        if (!part) return json(res,403,{error:'receipt_unavailable'});
        if (await sendBackupSample(res, join(backupObjects, part.sha256), bs.dev, part)) return;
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
        const items = await verifyBatch(batch);
        return json(res,200,batched ? {items} : items[0]);
      }

      if (req.method==='POST' && url.pathname==='/v1/verify/precheck') {
        const body = await readJSON(req, 256 * 1024);
        const batch = body?.items;
        if (!Array.isArray(batch) || !batch.length || batch.length > 100 ||
            batch.some(item => !validate(item?.resources))) return json(res,400,{error:'invalid_resources'});
        const items = await precheckBatch(batch);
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
        if (await digestFile(dest, bytes, ps.dev) === sha256 || (await existingStatus({sha256, bytes})).present) {
          return json(res, 200, {stored: true, alreadyPresent: true});
        }
        if (!(await checkSpace(p, bytes))) {
          return json(res, 507, {error: 'insufficient_storage'});
        }
        await pruneStaleChunkSessions();
        const uploadId = `${sha256}-${bytes}`;
        release = reserve(uploadId);
        if (!release) return json(res,503,{error:'session_busy'});
        const sessionDir = join(chunksRoot, uploadId);
        const metaPath = join(sessionDir, 'meta.json');
        let existingMeta = null;
        try {
          existingMeta = JSON.parse(await readFile(metaPath, 'utf8'));
        } catch { /* fresh session */ }
        if (existingMeta && existingMeta.sha256 === sha256 && existingMeta.bytes === bytes &&
            Number.isSafeInteger(existingMeta.chunkSize) && existingMeta.chunkSize >= MIN_CHUNK_SIZE &&
            existingMeta.chunkSize <= MAX_CHUNK_SIZE && existingMeta.totalChunks <= MAX_CHUNKS &&
            existingMeta.totalChunks === Math.ceil(bytes / existingMeta.chunkSize)) {
          // Preserve the original layout even if a retry advertises a new preferred size.
          const uploadedChunks = await listValidChunks(sessionDir, existingMeta, true);
          const remaining = bytes - uploadedChunks.reduce((sum, i) => sum + expectedChunkBytes(existingMeta, i), 0);
          if (!(await checkSpace(p, bytes + remaining))) return json(res,507,{error:'insufficient_storage'});
          return json(res, 200, {uploadId, chunkSize:existingMeta.chunkSize, totalChunks:existingMeta.totalChunks, uploadedChunks, resumed:true});
        }
        // The parts coexist with the assembled file until its final digest is verified.
        if (!(await checkSpace(p, bytes * 2))) return json(res,507,{error:'insufficient_storage'});
        const activeDirs = (await readdir(chunksRoot, {withFileTypes: true}).catch(() => []))
          .filter(d => d.isDirectory()).length;
        if (!existingMeta && activeDirs >= MAX_CHUNK_SESSIONS) {
          return json(res, 429, {error: 'too_many_upload_sessions'});
        }
        await rm(sessionDir, {recursive: true, force: true});
        await mkdir(sessionDir, {recursive: true, mode: 0o700});
        const meta = {sha256, bytes, chunkSize, totalChunks, createdAt: Date.now()};
        await writeFile(metaPath, JSON.stringify(meta), {mode: 0o600});
        return json(res, 201, {uploadId, chunkSize, totalChunks, uploadedChunks: [], resumed: false});
      }

      // Chunk upload: PUT /v1/uploads/:uploadId/:index
      const chunkMatch = url.pathname.match(/^\/v1\/uploads\/([a-f0-9]{64}-\d+)\/(\d+)$/);
      if (req.method === 'PUT' && chunkMatch) {
        const uploadId = chunkMatch[1];
        const index = Number(chunkMatch[2]);
        if (!UPLOAD_ID_RE.test(uploadId) || !Number.isSafeInteger(index)) {
          req.resume(); return json(res, 400, {error: 'invalid_chunk_target'});
        }
        release = reserve(uploadId, index);
        if (!release) {req.resume(); return json(res,503,{error:'session_busy'});}
        const sessionDir = join(chunksRoot, uploadId);
        let meta;
        try {
          if (await realpath(sessionDir) !== sessionDir) {req.resume(); return json(res, 404, {error: 'upload_not_found'});}
          meta = JSON.parse(await readFile(join(sessionDir, 'meta.json'), 'utf8'));
        } catch {
          req.resume(); return json(res, 404, {error: 'upload_not_found'});
        }
        const expected = expectedChunkBytes(meta, index);
        if (expected <= 0) {req.resume(); return json(res, 400, {error: 'invalid_chunk_index'});}
        const length = Number(req.headers['content-length']);
        if (!Number.isSafeInteger(length) || length !== expected) {
          req.resume(); return json(res, 411, {error: 'invalid_chunk_length'});
        }
        if (!(await checkSpace(p, expected))) {
          req.resume(); return json(res, 507, {error: 'insufficient_storage'});
        }
        const tmpPart = join(sessionDir, `.part-${index}-${randomUUID()}`);
        const finalPart = join(sessionDir, `part-${index}`);
        const clientHash = req.headers['x-chunk-sha256'];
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
          await pipeline(req, counter, createWriteStream(tmpPart, {flags: 'wx', mode: 0o600}));
          if (received !== expected) return [422, {error: 'chunk_length_mismatch'}];
          const sha256 = chunkHasher.digest('hex');
          if (clientHash && clientHash !== sha256) return [422, {error:'chunk_hash_mismatch'}];
          await writeFile(tmpPart + '.sha256', sha256, {flag:'wx', mode:0o600});
          await rename(tmpPart, finalPart);
          await rename(tmpPart + '.sha256', finalPart + '.sha256');
          return [200, {ok: true, index, receivedBytes: received, sha256}];
        });
      }

      // Chunked upload complete: POST /v1/uploads/:uploadId/complete
      const completeMatch = url.pathname.match(/^\/v1\/uploads\/([a-f0-9]{64}-\d+)\/complete$/);
      if (req.method === 'POST' && completeMatch) {
        const uploadId = completeMatch[1];
        release = reserve(uploadId);
        if (!release) return json(res,503,{error:'session_busy'});
        const sessionDir = join(chunksRoot, uploadId);
        let meta;
        try {
          if (await realpath(sessionDir) !== sessionDir) return json(res, 404, {error: 'upload_not_found'});
          meta = JSON.parse(await readFile(join(sessionDir, 'meta.json'), 'utf8'));
        } catch {
          // A success response may have been lost after the session was retired.
          const [, hash, size] = UPLOAD_ID_RE.exec(uploadId);
          if (Number.isSafeInteger(Number(size)) && Number(size) <= MAX &&
              await digestFile(join(objects, hash), Number(size), ps.dev) === hash) {
            return json(res,200,{stored:true,alreadyPresent:true});
          }
          return json(res, 404, {error: 'upload_not_found'});
        }
        const dest = join(objects, meta.sha256);
        if (await digestFile(dest, meta.bytes, ps.dev) === meta.sha256) {
          await rm(sessionDir, {recursive: true, force: true});
          return json(res, 200, {stored: true, alreadyPresent: true});
        }
        const uploaded = await listValidChunks(sessionDir, meta);
        if (uploaded.length !== meta.totalChunks) {
          return json(res, 409, {error: 'missing_chunks', uploadedChunks: uploaded, totalChunks: meta.totalChunks});
        }
        if (!(await checkSpace(p, meta.bytes))) {
          return json(res, 507, {error: 'insufficient_storage'});
        }
        const temp = join(objects, '.incoming-' + randomUUID());
        const hasher = createHash('sha256');
        let totalWritten = 0;
        async function* chunks() {
          for (let i = 0; i < meta.totalChunks; i++) {
            for await (const buf of createReadStream(join(sessionDir, 'part-' + i))) {
              hasher.update(buf);
              totalWritten += buf.length;
              yield buf;
            }
          }
        }
        return await finishUpload(res, [temp], async () => {
          await pipeline(chunks(), createWriteStream(temp, {flags:'wx',mode:0o600}));
          if (totalWritten !== meta.bytes || hasher.digest('hex') !== meta.sha256) {
            const valid = await listValidChunks(sessionDir, meta, true);
            if (valid.length === meta.totalChunks) {
              // The part digests match each part but the client's full hash
              // disagrees. Do not resume an unrecoverable set indefinitely.
              await rm(sessionDir, {recursive:true, force:true});
            }
            return [422, {error: 'content_mismatch'}];
          }
          try {
            await link(temp, dest);
          } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            if (await digestFile(dest, meta.bytes, ps.dev) !== meta.sha256) {
              return [409, {error: 'existing_object_needs_review'}];
            }
          }
          await rm(sessionDir, {recursive: true, force: true});
          return [201, {stored: true, alreadyPresent: false}];
        });
      }

      // Cancel chunked upload: DELETE /v1/uploads/:uploadId
      const cancelMatch = url.pathname.match(/^\/v1\/uploads\/([a-f0-9]{64}-\d+)$/);
      if (req.method === 'DELETE' && cancelMatch) {
        const uploadId = cancelMatch[1];
        release = reserve(uploadId);
        if (!release) return json(res,503,{error:'session_busy'});
        const sessionDir = join(chunksRoot, uploadId);
        await rm(sessionDir, {recursive: true, force: true});
        return json(res, 200, {ok: true, uploadId});
      }

      // Whole-file direct upload: PUT /v1/objects/:sha256
      const match=url.pathname.match(/^\/v1\/objects\/([a-f0-9]{64})$/);
      if (req.method==='PUT' && match) {
        const hash=match[1], length=Number(req.headers['content-length']);
        if (!Number.isSafeInteger(length) || length<1 || length>MAX_DIRECT) {
          req.resume(); return json(res,411,{error:'valid_content_length_required'});
        }
        const dest=join(objects,hash), temp=join(objects,'.incoming-'+randomUUID());
        if (await realpath(objects)!==objects || (await stat(objects)).dev!==ps.dev) {
          req.resume(); return json(res,503,{error:'storage_unavailable'});
        }
        if (await digestFile(dest,length,ps.dev)===hash || (await existingStatus({sha256:hash,bytes:length})).present) {
          req.resume(); return json(res,200,{stored:true,alreadyPresent:true});
        }
        if (!(await checkSpace(p, length))) {
          req.resume(); return json(res,507,{error:'insufficient_storage'});
        }
        const h=createHash('sha256'); let bytes=0;
        const t=new Transform({transform(chunk,_encoding,callback){
          bytes+=chunk.length; if(bytes>length) return callback(new Error('too large'));
          h.update(chunk); callback(null,chunk);
        }});
        return await finishUpload(res, [temp], async () => {
          await pipeline(req,t,createWriteStream(temp,{flags:'wx',mode:0o600}));
          if (bytes!==length || h.digest('hex')!==hash) return [422, {error:'content_mismatch'}];
          try { await link(temp,dest); }
          catch (err) {
            if (err.code!=='EEXIST') throw err;
            if (await digestFile(dest,length,ps.dev)!==hash) return [409, {error:'existing_object_needs_review'}];
          }
          return [201, {stored:true,alreadyPresent:false}];
        });
      }

      const receiptMatch = url.pathname.match(/^\/v1\/receipts\/([a-f0-9]{64})$/);
      if (req.method === 'GET' && receiptMatch) {
        const receipt = await receipts.get(receiptMatch[1]);
        return receipt ? json(res,200,receipt) : json(res,404,{error:'unknown_receipt'});
      }
      if (req.method === 'POST' && url.pathname === '/v1/receipts/batch') {
        const body = await readJSON(req, 256 * 1024);
        const ids = body?.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
            ids.some(id => typeof id !== 'string' || !HASH.test(id))) {
          return json(res,400,{error:'invalid_receipt_ids'});
        }
        return json(res,200,{receipts: await receipts.getBatch(ids)});
      }
      if (req.method==='POST' && url.pathname==='/v1/items/commit') {
        const body = await readJSON(req);
        if (!validate(body?.resources) ||
            body.resources.filter(r => ['photo', 'video', 'live-photo'].includes(r.role)).length !== 1 ||
            body.resources.filter(r => r.role === 'live-video').length > 1) {
          return json(res,400,{error:'invalid_resources'});
        }
        const resolved = [];
        let backupVerified = true;
        for (const resource of body.resources) {
          const current = await currentResource(resource, true);
          if (!current.present || !current.sourcePath) return json(res,409,{error:'incomplete_item'});
          backupVerified &&= current.backed;
          resolved.push({...resource,sourcePath:current.sourcePath});
        }
        const receipt = await receipts.commit(body, resolved, isCleanupEligibleRoleSet(body.resources), backupVerified, device);
        if (device) devices.committed(device);
        return json(res,200,receipt);
      }

      req.resume(); return json(res,404,{error:'not_found'});
    } catch (err) {
      if (!res.headersSent && !res.destroyed) json(res,err.status??500,{error:err.status===400?'bad_request':'not_verified'});
    } finally {release?.(); jobs--;}
  });
  server.once('close',()=>devices?.close());
  return server;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const root=process.env.LUMINA_TRANSFER_INBOX;
  const backup=process.env.LUMINA_TRANSFER_BACKUP;
  if (!root || !backup) throw new Error('Explicit inbox and independent backup locations are required');
  const [index,originals,backups]=['LUMINA_CATALOG_INDEX','LUMINA_CATALOG_ORIGINALS','LUMINA_CATALOG_BACKUPS'].map(k=>process.env[k]);
  if ((index || originals || backups) && !(index && originals && backups))
    throw new Error('All catalog settings are required together');
  const existing=index ? {index,originals,backups} : undefined;
  const exportDir=process.env.LUMINA_TRANSFER_EXPORT_DIR || undefined;
  const server=await receiver({primary:root,backup,trustLoopbackProxy:process.env.LUMINA_TRANSFER_TRUST_PROXY==="1",existing,exportDir,targetLabel:process.env.LUMINA_TRANSFER_TARGET_ID,pairingKey:process.env.LUMINA_TRANSFER_PAIRING_KEY,token:process.env.LUMINA_TRANSFER_TOKEN});
  server.listen(Number(process.env.PORT||18370),'127.0.0.1',()=>console.log('Listening on loopback; use an authenticated trusted HTTPS reverse proxy for device access'));
}
