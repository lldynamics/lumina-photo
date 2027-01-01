import { debuglog } from 'node:util';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {constants, existsSync} from 'node:fs';
import {mkdir, lstat, realpath, link, unlink, rename, open, readdir, writeFile, copyFile, utimes} from 'node:fs/promises';
import {basename, dirname, extname, isAbsolute, join, relative, sep} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {MAX_PROOF_MS, signTransfer, validTransfer} from './transferSigning.mjs';

const debugFallback = debuglog('lumina');

export async function syncPath(path, directory = false) {
  if (directory && process.platform === 'win32') return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (directory ? !info.isDirectory() : !info.isFile()) throw failed(503, 'Storage unavailable');
    await handle.sync();
  } finally { await handle.close(); }
}

function sanitizeSegment(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, 120).replace(/[.\s]+$/, '');
  if (/^(?:acks|lumina-transfer|lumina-export-.*)$/i.test(cleaned)) return fallback;
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

function splitNameAndExt(rawName, fallbackExt) {
  const safe = sanitizeSegment(basename(typeof rawName === 'string' ? rawName : ''), '');
  if (!safe) return {stem: 'IMG', ext: fallbackExt};
  const ext = extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  return {
    stem: sanitizeSegment(stem, 'IMG'),
    ext: ext && ext.length <= 12 ? ext : fallbackExt,
  };
}

function defaultExtForRole(role) {
  switch (role) {
    case 'photo':
    case 'live-photo':
    case 'adjustment-base-photo':
    case 'adjusted-photo': return '.heic';
    case 'video':
    case 'live-video':
    case 'adjustment-base-video':
    case 'adjustment-base-paired-video':
    case 'adjusted-video': return '.mov';
    case 'raw-photo': return '.dng';
    case 'adjustment-data': return '.aae';
    default: return '.bin';
  }
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Keep in sync with PhotoReleasePlan.receiptID. Only a collision between
// different owners needs the authenticated pairing ID as a fourth field.
export function receiptIdentity(targetId, deviceId, resources, pairing) {
  const fields = [targetId, deviceId, resources.map(r => r.role + ':' + r.sha256).sort()];
  if (pairing) fields.push(pairing);
  return digest(fields);
}
const failed = (status, message) => Object.assign(new Error(message), {status});
const uuid = /^[a-f0-9-]{36}$/;

async function directory(parent, name, expectedDev) {
  const dir = join(parent, name);
  await mkdir(dir, {mode: 0o700}).catch(err => {
    if (err.code !== 'EEXIST') throw err;
  });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.dev !== expectedDev || await realpath(dir) !== dir) {
    throw failed(503, 'Export directory unavailable');
  }
  await syncPath(parent, true);
  return dir;
}

const sameLocation = (a, b) => a.dev === b.dev && a.ino === b.ino;

async function atomicJSON(dir, name, value, beforePublish, onRename) {
  const temp = join(dir, '.' + randomUUID() + '.tmp');
  let own;
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      own = await handle.stat();
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally { await handle.close(); }
    await beforePublish?.();
    if (!sameLocation(await lstat(temp),own)) throw failed(503,'Draft changed');
    await rename(temp, join(dir, name));
    onRename?.(own);
    await syncPath(dir, true);
    return own;
  } finally {
    if (own) await removeOwn(temp, own);
  }
}

async function removeOwn(file, own, required = false) {
  try {
    const current = await lstat(file);
    if (current.isFile() && sameLocation(current,own)) await unlink(file);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    if (required) throw error;
    debugFallback('receipts.discardDraft');
  }
}

async function loadJSON(file, expected) {
  let handle;
  try {
    if (await realpath(file) !== file) throw failed(503, 'Unexpected receipt path');
    const before = expected ?? await lstat(file);
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || !sameLocation(before,info) || info.size > 256 * 1024) {
      throw failed(503, 'Unexpected receipt');
    }
    const content = Buffer.alloc(info.size);
    for (let offset = 0; offset < content.length;) {
      const {bytesRead} = await handle.read(content,offset,content.length - offset,offset);
      if (!bytesRead) throw failed(503, 'Receipt changed');
      offset += bytesRead;
    }
    const after = await lstat(file);
    if (!sameLocation(info,after) || after.nlink !== 1 || info.ctimeMs !== after.ctimeMs ||
        info.size !== after.size) throw failed(503, 'Receipt changed');
    return JSON.parse(content.toString('utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  } finally { await handle?.close(); }
}

export async function existingReceiverIdentity(primary, exportRoot, targetLabel, grant) {
  const serverId=(await loadJSON(join(primary,'.transfer-server.json')))?.id;
  if (!uuid.test(serverId ?? '') || (grant && grant.serverId!==serverId)) throw new Error('Missing original receiver identity');
  return {serverId,targetId:targetIdentity(serverId,exportRoot,targetLabel,grant)};
}

function targetIdentity(serverId,exportRoot,targetLabel,grant) {
  return grant?.legacyTargetId ?? digest([serverId, targetLabel ?? '', exportRoot?.dir, exportRoot?.ino]);
}

async function stableId(root) {
  const file = join(root, '.transfer-server.json');
  const current = await loadJSON(file);
  if (current && uuid.test(current.id)) return current.id;
  if (current) throw new Error('Invalid transfer server identity');
  const id = randomUUID();
  const temp = join(root, '.identity-' + randomUUID());
  try {
    await writeFile(temp, JSON.stringify({id}), {flag:'wx', mode:0o600, flush:true});
    await link(temp, file);
    await syncPath(root, true);
  } finally { await unlink(temp).catch(() => debugFallback('receipts.discardIdDraft')); }
  return id;
}

// Match the stable Linux volume identifiers used by gallery libraryRoots.
// Neither a recycled dev_t nor an inode alone identifies the original volume.
async function continuitySource(root,syntheticOnly) {
  const handle=await open(root.dir,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const current=await handle.stat({bigint:true});
    if (!current.isDirectory() || current.ino !== BigInt(root.ino) || current.dev !== BigInt(root.dev)) throw new Error();
    if (syntheticOnly === true) return 'synthetic-' + root.dev + ':' + root.ino;
    if (process.platform !== 'linux') throw new Error();
    const stat=existsSync('/usr/bin/stat') ? '/usr/bin/stat' : '/bin/stat';
    const result=execFileSync(stat,['-f','-c','%t %i','/proc/self/fd/3'],{
      encoding:'utf8',stdio:['ignore','pipe','ignore',handle.fd],timeout:2000,killSignal:'SIGKILL',
    }).trim();
    if (!/^(?:ef53|58465342|9123683e|2fc12fc1) (?!0+$)[a-f0-9]+$/.test(result)) throw new Error();
    return 'fsid-' + result.replace(' ','-') + ':' + current.ino;
  } finally { await handle.close(); }
}

// New signed-target commits can add files. Only the audited historical set
// is immutable. Keep its hashes for revalidation on each lookup as well.
async function legacyManifestIndex(primary,grant) {
  const dir=join(primary,'manifests');
  const info=await lstat(dir);
  if (!info.isDirectory() || info.dev !== (await lstat(primary)).dev || await realpath(dir) !== dir) throw new Error();
  const index=new Map();
  for (const name of (await readdir(dir)).sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const entry=await loadJSON(join(dir,name));
    if (!entry || entry.receiptId !== name.slice(0,-5)) throw new Error();
    if (!Object.hasOwn(entry,'targetLabel')) index.set(entry.receiptId,digest(entry));
  }
  if (!index.size || digest([...index]) !== grant.manifestDigest || !sameLocation(info,await lstat(dir))) throw new Error();
  return index;
}

// A pre-binding receiver used a human-readable label in its public target
// digest. An offline audit can pin that exact identity to one signed rule.
// The grant never substitutes for a device credential, an ACK or a proof.
export async function checkContinuity(file,primary,backup,exportRoot,targetLabel,syntheticOnly) {
  if (file === undefined) return;
  try {
    if (!exportRoot || typeof targetLabel !== 'string' || !/^[0-9a-f]{64}$/.test(targetLabel) ||
        !isAbsolute(file) || await realpath(file) !== file ||
        [primary,backup,exportRoot.dir].some(root=>file === root || file.startsWith(root+sep))) throw new Error();
    const uid=process.getuid();
    const parent=await lstat(dirname(file));
    const info=await lstat(file);
    if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) ||
        !info.isFile() || info.uid !== uid || (info.mode & 0o7777) !== 0o600 ||
        info.nlink !== 1 || info.size > 256 * 1024) throw new Error();
    const grant=await loadJSON(file,info);
    const after=await lstat(file);
    if (!sameLocation(info,after) || info.ctimeMs !== after.ctimeMs ||
        !sameLocation(parent,await lstat(dirname(file))) || !validTransfer('target-continuity-v2',grant) ||
        Object.keys(grant).length !== 10 || grant.version !== 2 || grant.targetLabel !== targetLabel ||
        !Array.isArray(grant.devicePins) || !grant.devicePins.every(pin=>typeof pin === 'string' && /^[ar][0-9a-f]{64}$/.test(pin)) ||
        grant.sourceIdentity !== await continuitySource(exportRoot,syntheticOnly) ||
        typeof grant.legacyLabel !== 'string' || !grant.legacyLabel || grant.legacyLabel.length > 256 ||
        grant.legacyLabel.trim() !== grant.legacyLabel || /\p{Cc}/u.test(grant.legacyLabel) ||
        /^[a-f0-9]{64}$/i.test(grant.legacyLabel)) throw new Error();
    // Never create a replacement identity, including during --check.
    const server=await loadJSON(join(primary,'.transfer-server.json'));
    if (!server || typeof server.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(server.id) ||
        grant.serverId !== server.id ||
        grant.legacyTargetId !== digest([server.id,grant.legacyLabel,exportRoot.dir,exportRoot.ino]) ||
        grant.currentTargetId !== digest([server.id,targetLabel,exportRoot.dir,exportRoot.ino])) throw new Error();
    return {...grant,legacyIndex:await legacyManifestIndex(primary,grant)};
  } catch {
    throw new Error('Cannot verify the private target continuity grant');
  }
}

function albumPaths(body) {
  const raw = body.albumPaths ?? (body.albumName ? [body.albumName] : []);
  if (!Array.isArray(raw) || raw.length > 256) throw failed(400, 'Invalid albums');
  return [...new Set(raw.map(item => {
    if (typeof item !== 'string' || item.length > 1024) throw failed(400, 'Invalid album');
    const parts = item.split('/');
    if (parts.length > 16) throw failed(400, 'Album too deep');
    return parts.map(name => sanitizeSegment(name, '未命名相册')).join('/');
  }))].sort();
}

function fileName(r, primary, base, stem, index, all) {
  if (r === primary) return stem + base.ext;
  const suffix = r.role === 'live-video' ? '' : '_' + r.role;
  const count = all.slice(0, index).filter(x => x.role === r.role).length;
  // Preserve the base as a sidecar, so the gallery never imports an editing
  // intermediate as a separate photo or as the motion half of another asset.
  const ext = splitNameAndExt(r.filename, defaultExtForRole(r.role)).ext;
  return stem + suffix + (count ? '_' + (count + 1) : '') + ext +
    (r.role.startsWith('adjustment-base-') ? '.lumina-base' : '');
}

// Publish each original from a temporary name without overwriting unrelated files.
// The queue request is visible only after the complete set (including motion) is ready.
async function publish(resources, manifest, root, digestFile, reserveSpace, serverId, created, assertMounted, journal) {
  const primary = resources.find(r => ['photo', 'video', 'live-photo'].includes(r.role));
  const base = splitNameAndExt(manifest.filename || primary.filename, defaultExtForRole(primary.role));
  const when = manifest.createdAt && new Date(manifest.createdAt);
  const folder = manifest.albumName ? [sanitizeSegment(manifest.albumName, 'iPhone')]
    : when ? [String(when.getUTCFullYear()), String(when.getUTCMonth()+1).padStart(2,'0')] : ['Unsorted'];
  let dir = root.dir;
  for (const part of folder) dir = await directory(dir, part, root.dev);

  for (let n = 1; n <= 999; n++) {
    const stem = n === 1 ? base.stem : base.stem + '_' + n;
    const names = resources.map((r, i) => fileName(r, primary, base, stem, i, resources));
    if (new Set(names.map(name => name.normalize('NFC').toLowerCase())).size !== names.length) {
      throw failed(400, 'Conflicting resource names');
    }
    const missing = [];
    let collision = false;
    for (const [i, name] of names.entries()) {
      const dest = join(dir, name);
      const entry = await lstat(dest).catch(err => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if (!entry) missing.push(i);
      else if (await digestFile(dest, resources[i].bytes, root.dev) !== resources[i].sha256) {
        collision = true;
        break;
      }
    }
    if (collision) continue;
    const needed = missing.reduce((acc, i) => acc + resources[i].bytes, 0);
    const release = await reserveSpace(root.dir, needed + Math.max(0, ...missing.map(i => resources[i].bytes)));
    if (!release) throw failed(507, 'Insufficient export storage');
    try {
      for (const i of missing) {
        const tmp = join(dir, '.lumina-export-' + serverId + '-' + randomUUID());
        const r = resources[i];
        let own;
        try {
          await assertMounted();
          await copyFile(r.sourcePath, tmp, constants.COPYFILE_EXCL);
          own = await lstat(tmp);
          if (when) await utimes(tmp, when, when);
          await syncPath(tmp);
          if (await digestFile(tmp, r.bytes, root.dev) !== r.sha256) throw failed(409, 'Source changed');
          const dest = join(dir, names[i]);
          await journal(dest, own);
          try {
            await link(tmp, dest);
            created.set(dest, own);
          } catch (err) {
            if (err.code === 'EEXIST') {
              if (await digestFile(dest, r.bytes, root.dev) !== r.sha256) throw failed(409, 'Export filename taken');
            } else if (['EPERM','ENOTSUP','EOPNOTSUPP','ENOSYS'].includes(err.code)) {
              // SMB shares may disallow hard links. The top-level export marker blocks scans.
              const output = await open(dest,'wx',0o600);
              try {
                created.set(dest, await output.stat());
                await journal(dest, created.get(dest));
                const input = await open(tmp,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                try {
                  if (!sameLocation(await input.stat(),own)) throw failed(409,'Export changed');
                  await output.writeFile(input.createReadStream({autoClose:false}));
                } finally { await input.close(); }
                if (when) await output.utimes(when, when);
                await output.sync();
              } finally { await output.close(); }
              if (await digestFile(dest, r.bytes, root.dev) !== r.sha256) throw failed(409, 'Export changed');
            } else throw err;
          }
        } finally { if (own) await removeOwn(tmp, own); }
      }
      await syncPath(dir, true);
      return names.map(name => [...folder, name].join('/'));
    } finally { release(); }
  }
  throw failed(409, 'No free export name');
}

export async function createReceiptStore({primary, primaryIdentity, manifestsRoot, exportRoot, digestFile, reserveSpace, syntheticOnly, targetLabel, isAuthorized, shutdown, continuity:grant}) {
  // Use the same verified grant as the registry. A file replacement between
  // storage checks and startup must not select a different device history.
  if (grant && (await loadJSON(join(primary,'.transfer-server.json')))?.id !== grant.serverId) {
    throw new Error('Server identity changed during continuity setup');
  }
  const serverId = grant?.serverId ?? await stableId(primary);
  const targetId = targetIdentity(serverId,exportRoot,targetLabel,grant);
  const renewed = grant && await directory(primary,'.renewed-manifests',primaryIdentity.dev);
  const queue = exportRoot && await directory(exportRoot.dir, '.lumina-transfer', exportRoot.dev);
  const replies = queue && await directory(queue, 'acks', exportRoot.dev);
  const storage = new Map();
  for (const dir of [primary,manifestsRoot,renewed,queue,replies].filter(Boolean)) storage.set(dir,await lstat(dir));
  if (primaryIdentity) storage.set(primary,primaryIdentity);
  if (exportRoot) storage.set(exportRoot.dir,exportRoot);
  async function assertMounted() {
    await Promise.all([...storage].map(async ([dir, expected]) => {
      const info = await lstat(dir).catch(() => null);
      if (!info?.isDirectory() || !sameLocation(info,expected) || await realpath(dir) !== dir) {
        throw failed(503, 'Storage changed');
      }
    }));
  }
  let lastSetup = 0;
  async function publishSetup(setup) {
    // Diagnostic only. No credentials, paths or device IDs. Never read by proof/cleanup code.
    if (!queue || Date.now() - lastSetup < 5000) return;
    await assertMounted();
    const at = Date.now();
    const status = signTransfer('setup',{at, targetLabel:setup.targetBound ? targetLabel : null, ...setup});
    await atomicJSON(queue, 'receiver-status.json', status, assertMounted);
    lastSetup = at;
  }
  const read = async receiptId => {
    const name=receiptId + '.json';
    const replacement=renewed && await loadJSON(join(renewed,name));
    const original=await loadJSON(join(manifestsRoot,name));
    const pin=grant?.legacyIndex.get(receiptId);
    if (grant && ((pin && (!original || digest(original) !== pin)) ||
        (!pin && (replacement || (original && !Object.hasOwn(original,'targetLabel')))) ||
        (replacement && (replacement.restoreOwner ?? null) !== (original?.restoreOwner ?? null)))) {
      throw failed(503,'Historical receipt changed');
    }
    const manifest=replacement ?? original;
    if (grant && manifest && (manifest.targetId !== targetId || manifest.receiptId !== receiptId ||
        (replacement && replacement.renewed !== true) ||
        ((replacement || Object.hasOwn(manifest,'targetLabel')) && manifest.targetLabel !== targetLabel))) {
      throw failed(503,'Receipt target mismatch');
    }
    return manifest;
  };
  const legacy = manifest => grant && manifest && !Object.hasOwn(manifest,'targetLabel');
  const requestName = manifest => /^[a-f0-9]{64}$/.test(manifest.receiptId) && uuid.test(manifest.requestId) &&
    manifest.requestFile === manifest.receiptId + '-' + manifest.requestId + '.json';

  async function status(manifest) {
    if (!queue) return 'disabled';
    if (legacy(manifest) || !requestName(manifest)) return 'pending';
    try {
      await assertMounted();
      const reply = await loadJSON(join(replies, manifest.requestFile));
      if (validTransfer('ack',reply) && reply.requestId === manifest.requestId && reply.receiptId === manifest.receiptId &&
          reply.targetLabel === manifest.targetLabel && ['imported','duplicate','failed'].includes(reply.ingestStatus)) {
        await assertMounted();
        return reply.ingestStatus;
      }
    } catch { debugFallback('receipts.invalidAck'); }
    return 'pending';
  }
  // Proofs and receipt retries share a nonce-bound, authenticated round trip.
  // Only the byte-verifying mode can produce a catalogVerified verdict.
  async function queryCatalog(query, timeout, signal = shutdown) {
    if (signal?.aborted || !queue || !/^[a-f0-9]{64}$/.test(targetLabel ?? '')) return null;
    const requestId = randomUUID();
    const payload = signTransfer('proof',{requestId, targetLabel, expiresAt:Date.now() + timeout, ...query});
    const requestDigest = digest(payload);
    const name = 'proof-' + requestId + '.json';
    const file = join(queue, name);
    let ownRequest;
    try {
      await assertMounted();
      ownRequest = await atomicJSON(queue, name, payload, assertMounted);
      let delay = 100;
      while (!signal?.aborted && Date.now() < payload.expiresAt) {
        // The server updates this exact inode in place. Ignore partial JSON.
        const reply = await loadJSON(file,ownRequest).catch(() => null);
        if (reply?.requestId === requestId && reply.requestDigest === requestDigest &&
            validTransfer('proof-reply',reply)) {
          await assertMounted();
          if (!signal?.aborted && Date.now() < payload.expiresAt) return reply;
        }
        await sleep(delay, undefined, {signal});
        delay = Math.min(1000, delay + 50);
      }
      return null;
    } catch { return null; }
    finally { if (ownRequest) await removeOwn(file, ownRequest); }
  }
  async function catalogProof(groups, signal) {
    const total = groups.flat().reduce((sum, part) => sum + part.bytes, 0);
    const timeout = Math.min(MAX_PROOF_MS, Math.max(8_000, Math.ceil(total / (4 * 1024 ** 2) * 1000) + 6_000));
    const reply = await queryCatalog({groups}, timeout, signal && shutdown ? AbortSignal.any([signal,shutdown]) : signal);
    const verified = reply?.catalogVerified;
    return Array.isArray(verified) && verified.length === groups.length && verified.every(x => typeof x === 'boolean')
      ? verified : groups.map(() => false);
  }
  async function summary(manifest) {
    return {
      ok:true, manifestStored:true, receiptId:manifest.receiptId, exportedPaths:manifest.exportedPaths,
      ingestStatus:await status(manifest), committedAt:manifest.committedAt,
    };
  }

  // Called under the exclusive staging lease. A crash may have left a visible
  // still without its movie, or a partially written SMB file. Preserve those
  // bytes outside the scan tree until the phone retries from the originals.
  async function recoverMarker(marker, info, requestId) {
    await assertMounted();
    const entry = await loadJSON(marker,info).catch(err => {
      if (!(err instanceof SyntaxError)) throw err; // No export before marker fsync.
    });
    if (entry?.serverId === serverId && /^[a-f0-9]{64}$/.test(entry.receiptId)) {
      const name = entry.receiptId + '-' + requestId + '.json';
      const file = join(queue,name);
      const st = await lstat(file).catch(err => { if (err.code !== 'ENOENT') throw err; });
      // Older markers did not reserve a queue slot before linking files. A
      // missing request therefore cannot prove there was nothing to publish.
      if (!st && entry.journaled !== true) {
        throw failed(503,'Missing interrupted delivery record. Inspect the export directory before retrying');
      }
      const draft = st && await loadJSON(file,st);
      if (draft && validTransfer('publication',draft)) {
        if (draft.serverId !== serverId || draft.targetId !== targetId || draft.requestFile !== name) {
          throw failed(503,'Restore the original export target to recover an interrupted delivery');
        }
        let quarantine;
        for (const saved of draft.files) {
          const dest = join(exportRoot.dir,saved.rel);
          const current = await lstat(dest).catch(err => { if (err.code !== 'ENOENT') throw err; });
          if (!current) continue;
          if (!current.isFile() || !sameLocation(current,saved) || current.birthtimeMs !== saved.birthtimeMs ||
              await realpath(dest) !== dest || relative(exportRoot.dir,dest) !== saved.rel) {
            throw failed(503,'Interrupted delivery changed. Inspect the export directory before retrying');
          }
          await assertMounted();
          if (!quarantine) {
            quarantine = join(queue,'.recovered-' + randomUUID());
            await mkdir(quarantine,{mode:0o700});
            await syncPath(queue,true);
          }
          await rename(dest,join(quarantine,basename(dest)));
          await syncPath(quarantine,true);
          await syncPath(dirname(dest),true);
        }
        await removeOwn(file,st,true);
        await syncPath(queue,true);
      } else if (st && (!validTransfer('delivery',draft) || draft.requestId !== requestId ||
          draft.receiptId !== entry.receiptId)) {
        throw failed(503,'Cannot verify interrupted delivery. Check the inbox key and shared storage');
      }
    }
    await removeOwn(marker,info,true);
    await syncPath(exportRoot.dir,true);
  }

  async function commit(body, sources, cleanupEligibleRoleSet, backupVerified, authorizedDevice) {
    async function assertWritable() {
      await assertMounted();
      if (!isAuthorized(authorizedDevice)) throw failed(401, 'Pairing revoked');
    }
    await assertWritable();
    const paths = albumPaths(body);
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0,128) : '';
    const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0,120) : '';
    const created = Number(body.mtimeMs) > 0 ? new Date(Number(body.mtimeMs)) : new Date(body.createdAt ?? NaN);
    const createdAt = Number.isFinite(created.getTime()) ? created.toISOString() : null;
    const resources = sources.map(({sha256,bytes,role,filename}) => ({
      sha256,bytes,role,...(typeof filename === 'string' ? {filename:filename.slice(0,255)} : {}),
    }));
    // Preserve an old receipt only for the pairing which originally earned it.
    // A new pairing with the same phone label gets an independent receipt.
    let receiptId = receiptIdentity(targetId, deviceId, resources);
    let prev = await read(receiptId);
    // A historical receipt cannot be converted to an independent new pairing
    // by taking the collision fallback. Keep the original manifest immutable.
    const renewing=legacy(prev) || (renewed && prev && prev.renewed === true);
    if (renewing && (prev.restoreOwner ?? null) !== (authorizedDevice ?? null)) {
      throw failed(409,'Receipt owner mismatch');
    }
    if (!renewing && authorizedDevice && prev && prev.restoreOwner !== authorizedDevice) {
      receiptId = receiptIdentity(targetId, deviceId, resources, authorizedDevice);
      prev = await read(receiptId);
      if (prev && prev.restoreOwner !== authorizedDevice) throw failed(403, 'Receipt owner mismatch');
    }
    const destination=renewing ? renewed : manifestsRoot;
    if (prev) await syncPath(legacy(prev) ? manifestsRoot : destination, true);
    const attrs = {
      receiptId, targetId, targetLabel, deviceId, deviceName, albumPaths:paths, favorite:body.favorite === true,
      filename:typeof body.filename === 'string' ? body.filename.slice(0,255) : null,
      albumName:typeof body.albumName === 'string' ? body.albumName.slice(0,120) : paths[0]?.split('/').at(-1) || null,
      createdAt, resources, cleanupEligibleRoleSet, syntheticOnly,
      backupVerified: !syntheticOnly && backupVerified,
    };
    const fingerprint = digest(attrs);
    const previousStatus = prev && await status(prev);
    let settled = previousStatus === 'imported' || previousStatus === 'duplicate';
    const metadataChanged = prev && (prev.favorite !== attrs.favorite || prev.albumName !== attrs.albumName ||
      JSON.stringify(prev.albumPaths) !== JSON.stringify(paths));
    if (renewing || (settled && targetLabel && !metadataChanged)) {
      // A purge removes bindings. Only that positive signal permits re-export:
      // a timeout, lock or trashed item must not silently recreate originals.
      const motion = resources.find(r => r.role === 'live-video');
      const keys = resources.filter(r => ['photo','video','live-photo','raw-photo','adjusted-photo','adjusted-video'].includes(r.role))
        .map(r => r.role === 'live-photo' ? r.sha256 + ':' + motion?.sha256 : r.sha256);
      const answer = await queryCatalog({receiptId, keys}, 8_000);
      if (renewing && answer?.binding === 'purged') throw failed(409,'Historical binding removed');
      if (!['linked','purged'].includes(answer?.binding)) {
        throw failed(503,'Gallery binding unavailable');
      }
      settled = answer.binding === 'linked';
    }
    if (previousStatus === 'pending' && !legacy(prev) && !requestName(prev)) throw failed(503,'Invalid receipt request');
    const pending = previousStatus === 'pending' && !legacy(prev) && await loadJSON(join(queue, prev.requestFile));
    if (pending && (!validTransfer('delivery',pending) || pending.requestId !== prev.requestId ||
        pending.receiptId !== receiptId || pending.targetLabel !== targetLabel)) throw failed(503,'Invalid pending delivery');
    // A fresh binding probe does not acknowledge the last request. Reissue
    // a lost metadata-only request when neither ACK nor delivery survives.
    if (!legacy(prev) && prev?.fingerprint === fingerprint && previousStatus !== 'failed' &&
        ((settled && previousStatus !== 'pending') || !queue || pending)) {
      await assertWritable();
      return summary(prev);
    }

    const requestId = randomUUID();
    const requestFile = receiptId + '-' + requestId + '.json';
    const createdFiles = new Map();
    await assertWritable();
    const manifest = {...attrs, fingerprint, requestId, requestFile, committedAt:new Date().toISOString(), exportedPaths:[]};
    const marker = exportRoot && join(exportRoot.dir, '.lumina-export-' + serverId + '-' + requestId);
    let markerCreated;
    const planned = new Map();
    let draft;
    // Reserve the actual queue filename before making any original visible.
    // A publication record is deliberately not a valid delivery. Even if the
    // scanner ignores a day-old marker, it must stop rather than import loose files.
    async function journal(dest, {dev,ino,birthtimeMs}) {
      const rel = relative(exportRoot.dir,dest);
      planned.set(rel,{rel,dev,ino,birthtimeMs});
      const record = signTransfer('publication',{serverId,targetId,requestFile,files:[...planned.values()]});
      await atomicJSON(queue, requestFile, record, assertWritable, own => { draft = own; });
    }
    try {
      if (marker) {
        const handle = await open(marker,'wx',0o600);
        try {
          markerCreated = await handle.stat();
          await handle.writeFile(JSON.stringify({serverId,receiptId,journaled:true}));
          await handle.sync();
        } finally { await handle.close(); }
        await syncPath(exportRoot.dir, true);
      }
      if (queue) {
        // Metadata-only updates target the already linked receipt. Never copy a
        // second original just because the asset joined a different album.
        manifest.metadataOnly = settled || pending?.metadataOnly === true;
        if (renewing) {
          // Metadata-only deliveries use these as opaque per-resource labels.
          // Never sign a path taken from an unsigned historical document.
          manifest.exportedPaths = resources.map((_,i) => 'renewal/' + receiptId + '-' + i);
        } else if (settled || pending) {
          const oldByKey = new Map(prev.resources.map((r,i) => [r.role + r.sha256, prev.exportedPaths[i]]));
          manifest.exportedPaths = resources.map(r => oldByKey.get(r.role + r.sha256));
        } else {
          manifest.exportedPaths = await publish(sources, manifest, exportRoot, digestFile, reserveSpace,
            serverId, createdFiles, assertWritable, journal);
        }
        await assertWritable();
        const signed = signTransfer('delivery',manifest);
        if (Buffer.byteLength(JSON.stringify(signed)) > 256 * 1024) throw failed(400,'Delivery metadata too large');
        await atomicJSON(queue, requestFile, signed, assertWritable, () => {
          createdFiles.clear(); // A visible request now owns the exported set.
          draft = undefined;
        });
      }
      // The authenticated pairing (never a client-provided device label) owns read-back.
      // Keep this identifier out of the export queue. A retry or metadata change cannot
      // transfer a previous receipt to a different device, including legacy receipts.
      const restoreOwner = prev ? prev.restoreOwner ?? null : authorizedDevice ?? null;
      await assertWritable();
      await atomicJSON(destination, receiptId + '.json', {...manifest, restoreOwner, ...(renewing ? {renewed:true} : {})}, assertWritable);
      return summary(manifest);
    } finally {
      // Keep the scan barrier until every newly linked file is rolled back.
      for (const [file, own] of createdFiles) {
        await removeOwn(file, own, true);
        await syncPath(dirname(file),true);
      }
      if (draft) {
        await removeOwn(join(queue,requestFile),draft,true);
        await syncPath(queue,true);
      }
      if (markerCreated) {
        await removeOwn(marker, markerCreated, true);
        await syncPath(exportRoot.dir, true);
      }
    }
  }

  // Serialize only publication, not hashing or data transfers. This makes two
  // concurrent commits select distinct stems and collapse retries atomically.
  let publishing = Promise.resolve();
  async function get(receiptId, master, device) {
    const manifest = await read(receiptId);
    return manifest?.targetId === targetId && manifest.receiptId === receiptId &&
      (master || (device && manifest.restoreOwner === device)) ? summary(manifest) : null;
  }
  async function getBatch(ids, master, device) {
    const unique = [...new Set(ids)];
    const out = Object.create(null);
    let next = 0;
    const worker = async () => {
      while (next < unique.length) {
        const id = unique[next++];
        out[id] = await get(id, master, device);
      }
    };
    await Promise.all(Array.from({length: Math.min(unique.length, 8)}, worker));
    return out;
  }
  return {
    serverId, targetId, publishSetup, recoverMarker,
    get,
    getBatch,
    catalogProof,
    async sample(body, master, device) {
      if (body.targetId !== targetId || body.serverId !== serverId ||
          typeof body.deviceId !== 'string' || !body.deviceId) return null;
      const manifest = await read(body.receiptId);
      if (manifest?.targetId !== targetId || manifest.receiptId !== body.receiptId ||
          manifest.syntheticOnly !== syntheticOnly || manifest.deviceId !== body.deviceId ||
          (!master && (!device || manifest.restoreOwner !== device)) ||
          manifest.resources?.length !== body.resources.length) return null;
      const key = r => JSON.stringify([r.role, r.sha256, r.bytes]);
      const expected = manifest.resources.map(key).sort();
      if (body.resources.map(key).sort().some((part,i) => part !== expected[i])) return null;
      return body.resources[body.index];
    },
    commit(...args) {
      const result = publishing.then(() => commit(...args));
      publishing = result.catch(() => debugFallback('receipts.resumePublishQueue'));
      return result;
    },
  };
}
