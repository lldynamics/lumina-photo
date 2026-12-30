import { debuglog } from 'node:util';
import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir, lstat, realpath, link, unlink, rename, open, writeFile, copyFile, utimes} from 'node:fs/promises';
import {basename, extname, join} from 'node:path';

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

async function atomicJSON(dir, name, value) {
  const temp = join(dir, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(value), {flag:'wx', mode:0o600, flush:true});
    await rename(temp, join(dir, name));
    await syncPath(dir, true);
  } finally {
    await unlink(temp).catch(() => debugFallback('receipts.discardDraft'));
  }
}

async function loadJSON(file) {
  let handle;
  try {
    if (await realpath(file) !== file) throw failed(503, 'Unexpected receipt path');
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > 256 * 1024) throw failed(503, 'Unexpected receipt');
    return JSON.parse(await handle.readFile('utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  } finally { await handle?.close(); }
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
async function publish(resources, manifest, root, digestFile, reserveSpace) {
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
        const tmp = join(dir, '.lumina-export-' + randomUUID());
        const r = resources[i];
        try {
          await copyFile(r.sourcePath, tmp, constants.COPYFILE_EXCL);
          if (when) await utimes(tmp, when, when);
          await syncPath(tmp);
          if (await digestFile(tmp, r.bytes, root.dev) !== r.sha256) throw failed(409, 'Source changed');
          const dest = join(dir, names[i]);
          try {
            await link(tmp, dest);
          } catch (err) {
            if (err.code === 'EEXIST') {
              if (await digestFile(dest, r.bytes, root.dev) !== r.sha256) throw failed(409, 'Export filename taken');
            } else if (['EPERM','ENOTSUP','EOPNOTSUPP','ENOSYS'].includes(err.code)) {
              // SMB shares may disallow hard links. The top-level export marker blocks scans.
              await copyFile(tmp, dest, constants.COPYFILE_EXCL);
              if (when) await utimes(dest, when, when);
              await syncPath(dest);
              if (await digestFile(dest, r.bytes, root.dev) !== r.sha256) throw failed(409, 'Export changed');
            } else throw err;
          }
        } finally { await unlink(tmp).catch(() => debugFallback('receipts.discardPublishDraft')); }
      }
      await syncPath(dir, true);
      return names.map(name => [...folder, name].join('/'));
    } finally { release(); }
  }
  throw failed(409, 'No free export name');
}

export async function createReceiptStore({primary, manifestsRoot, exportRoot, digestFile, reserveSpace, syntheticOnly, targetLabel}) {
  const serverId = await stableId(primary);
  const targetId = digest([serverId, targetLabel ?? '', exportRoot?.dir, exportRoot?.ino]);
  const queue = exportRoot && await directory(exportRoot.dir, '.lumina-transfer', exportRoot.dev);
  const replies = queue && await directory(queue, 'acks', exportRoot.dev);
  let lastSetup = 0;
  async function publishSetup(setup) {
    // Diagnostic only. No credentials, paths or device IDs. Never read by proof/cleanup code.
    if (!queue || Date.now() - lastSetup < 5000) return;
    const info = await lstat(queue);
    if (!info.isDirectory() || info.dev !== exportRoot.dev || await realpath(queue) !== queue) return;
    const at = Date.now();
    await atomicJSON(queue, 'receiver-status.json', {at, targetLabel:setup.targetBound ? targetLabel : null, ...setup});
    lastSetup = at;
  }
  const read = receiptId => loadJSON(join(manifestsRoot, receiptId + '.json'));

  async function status(manifest) {
    if (!queue) return 'disabled';
    const reply = await loadJSON(join(replies, manifest.requestFile));
    if (reply?.requestId === manifest.requestId && reply.receiptId === manifest.receiptId &&
      ['imported','duplicate','failed'].includes(reply.ingestStatus)) return reply.ingestStatus;
    return 'pending';
  }
  // Historical ACKs confirm handoff, not current catalog membership. Ask the
  // main service for a fresh, nonce-bound reply through the existing inbox.
  async function catalogProof(groups) {
    if (!queue || !/^[a-f0-9]{64}$/.test(targetLabel ?? '')) return groups.map(() => false);
    const requestId = randomUUID();
    const total = groups.flat().reduce((sum, part) => sum + part.bytes, 0);
    const timeout = Math.min(120_000, Math.max(8_000, Math.ceil(total / (4 * 1024 ** 2) * 1000) + 6_000));
    const payload = {requestId, targetLabel, expiresAt:Date.now() + timeout, groups};
    const requestDigest = digest(payload);
    const name = 'proof-' + requestId + '.json';
    const file = join(queue, name);
    const rejected = () => groups.map(() => false);
    let ownRequest;
    try {
      const info = await lstat(queue);
      if (!info.isDirectory() || info.dev !== exportRoot.dev || await realpath(queue) !== queue) return rejected();
      await atomicJSON(queue, name, payload);
      ownRequest = await lstat(file);
      while (Date.now() < payload.expiresAt) {
        // A response replaces the contents of the original request inode; a
        // reader may briefly see partial JSON. Never accept a stale response.
        const reply = await loadJSON(file).catch(() => null);
        if (Date.now() < payload.expiresAt && reply?.requestId === requestId && reply.requestDigest === requestDigest &&
            Array.isArray(reply.catalogVerified) && reply.catalogVerified.length === groups.length &&
            reply.catalogVerified.every(x => typeof x === 'boolean')) return reply.catalogVerified;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return rejected();
    } catch { return rejected(); }
    finally {
      const current = ownRequest && await lstat(file).catch(() => null);
      if (current?.isFile() && current.ino === ownRequest.ino && current.dev === ownRequest.dev) {
        await unlink(file).catch(() => debugFallback('receipts.discardProofRequest'));
      }
    }
  }
  async function summary(manifest) {
    return {
      ok:true, manifestStored:true, receiptId:manifest.receiptId, exportedPaths:manifest.exportedPaths,
      ingestStatus:await status(manifest), committedAt:manifest.committedAt,
    };
  }

  async function commit(body, sources, cleanupEligibleRoleSet, backupVerified, authorizedDevice) {
    const paths = albumPaths(body);
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0,128) : '';
    const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0,120) : '';
    const created = Number(body.mtimeMs) > 0 ? new Date(Number(body.mtimeMs)) : new Date(body.createdAt ?? NaN);
    const createdAt = Number.isFinite(created.getTime()) ? created.toISOString() : null;
    const resources = sources.map(({sha256,bytes,role,filename}) => ({
      sha256,bytes,role,...(typeof filename === 'string' ? {filename:filename.slice(0,255)} : {}),
    }));
    const receiptId = digest([targetId, deviceId, resources.map(r => r.role + ':' + r.sha256).sort()]);
    const prev = await read(receiptId);
    // Preserve the deterministic receipt on retries without publishing a metadata
    // update for an asset whose original pairing is different or unknown.
    if (prev) {
      await syncPath(manifestsRoot, true);
      if (authorizedDevice && prev.restoreOwner !== authorizedDevice) return summary(prev);
    }
    const attrs = {
      receiptId, targetId, deviceId, deviceName, albumPaths:paths, favorite:body.favorite === true,
      filename:typeof body.filename === 'string' ? body.filename.slice(0,255) : null,
      albumName:typeof body.albumName === 'string' ? body.albumName.slice(0,120) : paths[0]?.split('/').at(-1) || null,
      createdAt, resources, cleanupEligibleRoleSet, syntheticOnly,
      backupVerified: !syntheticOnly && backupVerified,
    };
    const fingerprint = digest(attrs);
    const previousStatus = prev && await status(prev);
    const settled = previousStatus === 'imported' || previousStatus === 'duplicate';
    if (prev?.fingerprint === fingerprint && previousStatus !== 'failed' &&
        (settled || !queue || await loadJSON(join(queue, prev.requestFile)))) {
      return summary(prev);
    }

    const requestId = randomUUID();
    const requestFile = receiptId + '-' + requestId + '.json';
    const manifest = {...attrs, fingerprint, requestId, requestFile, committedAt:new Date().toISOString(), exportedPaths:[]};
    const marker = exportRoot && join(exportRoot.dir, '.lumina-export-' + requestId);
    if (marker) {
      await writeFile(marker, receiptId, {flag:'wx',mode:0o600, flush:true});
      await syncPath(exportRoot.dir, true);
    }
    try {
      if (queue) {
        // Metadata-only updates target the already linked receipt. Never copy a
        // second original just because the asset joined a different album.
        if (settled || (previousStatus === 'pending' && await loadJSON(join(queue, prev.requestFile)))) {
          const oldByKey = new Map(prev.resources.map((r,i) => [r.role + r.sha256, prev.exportedPaths[i]]));
          manifest.exportedPaths = resources.map(r => oldByKey.get(r.role + r.sha256));
        } else {
          manifest.exportedPaths = await publish(sources, manifest, exportRoot, digestFile, reserveSpace);
        }
        await atomicJSON(queue, requestFile, manifest);
      }
      // The authenticated pairing (never a client-provided device label) owns read-back.
      // Keep this identifier out of the export queue. A retry or metadata change cannot
      // transfer a previous receipt to a different device, including legacy receipts.
      const restoreOwner = prev ? prev.restoreOwner ?? null : authorizedDevice ?? null;
      await atomicJSON(manifestsRoot, receiptId + '.json', {...manifest, restoreOwner});
      return summary(manifest);
    } finally {
      if (marker) {
        await unlink(marker);
        await syncPath(exportRoot.dir, true);
      }
    }
  }

  // Serialize only publication, not hashing or data transfers. This makes two
  // concurrent commits select distinct stems and collapse retries atomically.
  let publishing = Promise.resolve();
  async function get(receiptId) {
    const manifest = await read(receiptId);
    return manifest?.targetId === targetId ? summary(manifest) : null;
  }
  async function getBatch(ids) {
    const unique = [...new Set(ids)];
    const out = Object.create(null);
    let next = 0;
    const worker = async () => {
      while (next < unique.length) {
        const id = unique[next++];
        out[id] = await get(id);
      }
    };
    await Promise.all(Array.from({length: Math.min(unique.length, 8)}, worker));
    return out;
  }
  return {
    serverId, targetId, publishSetup,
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
