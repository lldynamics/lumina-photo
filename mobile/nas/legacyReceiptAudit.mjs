// Offline inventory for an immutable, private copy of the pre-signature receiver.
// Never import these results into the queue. Every item needs fresh authorization
// and proof on the new target, including items with two matching object copies.
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, readdir, realpath, writeFile} from 'node:fs/promises';
import {dirname, isAbsolute, join, resolve, sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {signTransfer} from './transferSigning.mjs';

const usage = 'node legacyReceiptAudit.mjs --primary DIR --backup DIR --inbox DIR ' +
  '--legacy-path /inbox --legacy-inode N --legacy-label LABEL [--expected N] ' +
  '[--catalog SNAPSHOT_DB --watcher N [--project-root DIR [--allow-pre-request-id]]] [--details NEW_PRIVATE_FILE] ' +
  '[--continuity-out NEW_PRIVATE_FILE --expected-source-identity ID --expected-target-label DIGEST]';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const primaryRoles = ['photo', 'video', 'live-photo'];
const indexed = [...primaryRoles, 'raw-photo', 'adjusted-photo', 'adjusted-video'];
const roles = new Set([...indexed, 'live-video', 'adjustment-data', 'sidecar',
  'adjustment-base-photo', 'adjustment-base-video', 'adjustment-base-paired-video']);
const contains = (dir, file) => dir === file || file.startsWith(dir + sep);
const positive = n => Number.isSafeInteger(n) && n > 0;
const count = (counts, key) => counts[key] = (counts[key] ?? 0) + 1;
const check = valid => { if (!valid) throw new Error('Invalid offline inventory'); };
const stamp = st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');

// Use receiver-visible identity captured before the copy. A restored inbox
// normally has a different path and inode. Never infer either from its files.
function validManifest(m, id, target) {
  if (!m || m.receiptId !== id || m.targetId !== target || m.syntheticOnly !== false ||
      typeof m.deviceId !== 'string' || !m.deviceId || m.deviceId.trim() !== m.deviceId || m.deviceId.length > 128 ||
      !uuid(m.requestId) || m.requestFile !== id + '-' + m.requestId + '.json' ||
      !Array.isArray(m.resources) || !m.resources.length || m.resources.length > 8 ||
      !m.resources.every(r => roles.has(r?.role) && sha(r.sha256) && positive(r.bytes) && r.bytes <= 16 * 1024 ** 3) ||
      !Array.isArray(m.exportedPaths) || m.exportedPaths.length !== m.resources.length ||
      !m.exportedPaths.every(p => typeof p === 'string' && p.split('/').every(s => s && !s.startsWith('.') && !s.includes('\\'))) ||
      'mac' in m || 'targetLabel' in m) return false;
  const kinds = new Set(m.resources.map(r => r.role));
  if (kinds.size !== m.resources.length || primaryRoles.filter(k => kinds.has(k)).length !== 1 ||
      kinds.has('live-photo') !== kinds.has('live-video') ||
      (kinds.has('video') && ['raw-photo','adjusted-photo','adjustment-base-photo'].some(k => kinds.has(k))) ||
      (kinds.has('photo') && kinds.has('adjusted-video')) ||
      (!kinds.has('video') && kinds.has('adjustment-base-video')) ||
      (!kinds.has('live-photo') && kinds.has('adjustment-base-paired-video'))) return false;
  const attrs = ['receiptId', 'targetId', 'deviceId', 'deviceName', 'albumPaths', 'favorite',
    'filename', 'albumName', 'createdAt', 'resources', 'cleanupEligibleRoleSet', 'syntheticOnly', 'backupVerified'];
  return id === hash([target, m.deviceId, m.resources.map(r => r.role + ':' + r.sha256).sort()]) &&
    attrs.every(k => Object.hasOwn(m, k)) && m.fingerprint === hash(Object.fromEntries(attrs.map(k => [k, m[k]])));
}

// Cross-check catalog links separately. A matching old ack can outlive a
// deletion, a replacement or an entire database restore.
function catalogState(m, rows, preRequest) {
  const motion = m.resources.find(r => r.role === 'live-video');
  const keys = new Map();
  for (const part of m.resources.filter(r => indexed.includes(r.role))) {
    keys.set(part.role === 'live-photo' ? part.sha256 + ':' + motion.sha256 : part.sha256, part);
  }
  if (!rows || rows.length !== keys.size) return 'incomplete';
  let deleted = false;
  for (const row of rows) {
    const part = keys.get(row.content_key);
    if (!part || (!preRequest && row.request_id !== m.requestId) || row.library_id !== row.target_library_id ||
        row.full_hash !== part.sha256 || row.file_size !== part.bytes || row.missing_since != null ||
        Boolean(row.live_photo_rel_path) !== (part.role === 'live-photo') ||
        (part.role === 'live-photo' && (row.motion_hash !== motion.sha256 || row.live_photo_size !== motion.bytes))) {
      return 'mismatch';
    }
    keys.delete(row.content_key);
    deleted ||= row.deleted_at != null;
  }
  return deleted ? 'trashed' : 'linked';
}

export async function auditLegacyReceipts(options) {
  const {primary, backup, inbox, catalog, watcher, expected, details,
    legacyPath, legacyInode, legacyLabel, projectRoot, continuityOut, expectedSourceIdentity, expectedTargetLabel,
    allowPreRequestId = false} = options;
  const roots = [primary, backup, inbox];
  check(roots.every(p => isAbsolute(p) && resolve(p) === p && dirname(p) !== p &&
    roots.filter(q => contains(q, p)).length === 1));
  check(isAbsolute(legacyPath) && resolve(legacyPath) === legacyPath && positive(legacyInode) &&
    typeof legacyLabel === 'string' && legacyLabel.length && (expected === undefined || positive(expected)));
  check(catalog === undefined ? watcher === undefined : isAbsolute(catalog) && positive(watcher));
  check(typeof allowPreRequestId === 'boolean' && (!allowPreRequestId || projectRoot));
  if (projectRoot !== undefined) check(catalog && isAbsolute(projectRoot) && resolve(projectRoot) === projectRoot &&
    dirname(projectRoot) !== projectRoot);
  const photos = projectRoot && join(projectRoot, 'Photos');
  if (continuityOut !== undefined) {
    // These two values must come from independent pre-migration records,
    // not from the possibly misconfigured copy being inspected.
    check(sha(expectedTargetLabel) && typeof expectedSourceIdentity === 'string' &&
      /^fsid-(?:ef53|58465342|9123683e|2fc12fc1)-(?!0+:)[a-f0-9]+:[1-9]\d*$/.test(expectedSourceIdentity) &&
      expectedSourceIdentity.endsWith(':' + legacyInode));
    check(photos && positive(expected) && continuityOut !== details && legacyLabel.trim() === legacyLabel &&
      legacyLabel.length <= 256 && !/^[a-f0-9]{64}$/i.test(legacyLabel) && !/\p{Cc}/u.test(legacyLabel));
  } else check(expectedSourceIdentity === undefined && expectedTargetLabel === undefined);
  for (const output of [details,continuityOut]) {
    if (output === undefined) continue;
    const parent = dirname(output);
    const info = await lstat(parent);
    check(isAbsolute(output) && resolve(output) === output && await realpath(parent) === parent &&
      info.isDirectory() && !(info.mode & 0o077) && info.uid === process.getuid() &&
      !roots.some(p => contains(p, output)) && (!catalog || !contains(dirname(catalog), output)) &&
      (!projectRoot || !contains(projectRoot, output)));
  }
  const original = new Map();
  async function inspect(path, directory = false) {
    const info = await lstat(path, {bigint:true});
    check((directory ? info.isDirectory() : info.isFile() && info.nlink === 1n) && await realpath(path) === path);
    if (original.has(path)) check(stamp(info) === original.get(path));
    original.set(path, stamp(info));
    return info;
  }
  async function read(path, resource) {
    const info = await inspect(path);
    check(resource ? info.size === BigInt(resource.bytes) : info.size > 0n && info.size <= 256n * 1024n);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      check(stamp(await file.stat({bigint:true})) === stamp(info));
      if (!resource) return JSON.parse(await file.readFile('utf8'));
      const h = createHash('sha256');
      for await (const chunk of file.createReadStream({autoClose:false})) h.update(chunk);
      return h.digest('hex') === resource.sha256;
    } finally { await file.close(); }
  }
  async function requireCold(path) {
    for (const suffix of ['-wal','-shm','-journal']) {
      check(!await lstat(path + suffix).catch(e => { if (e.code !== 'ENOENT') throw e; return null; }));
    }
  }
  async function snapshot(path, load) {
    await inspect(path);
    await requireCold(path);
    const db = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', {readOnly:true});
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
      check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok');
      check(!db.prepare('PRAGMA foreign_key_check').get());
      return load(db);
    } finally { db.close(); }
  }
  const manifests = join(primary, 'manifests');
  const queue = join(inbox, '.lumina-transfer');
  const acks = join(queue, 'acks');
  const copies = [primary, backup].map(root => join(root, 'objects'));
  const directories = [...roots, manifests, queue, acks, ...copies];
  if (photos) directories.push(photos);
  const identities = new Set();
  for (const dir of directories) {
    const stat = await inspect(dir, true);
    identities.add(stat.dev + ':' + stat.ino);
  }
  check(identities.size === directories.length);
  // Map only the legacy container's photo subtree into the isolated copy.
  // Soft deletion retains the original paths. Never search by basename or
  // fall back to a device object, a detached record or the live library.
  async function verifyGallery(rows) {
    for (const row of rows) {
      const base = '/project/Photos';
      check(typeof row.root_path === 'string' && contains(base, row.root_path));
      const subdir = row.root_path === base ? [] : row.root_path.slice(base.length + 1).split('/');
      if (row.detached || (row.deleted_at != null && row.had_motion != null &&
          (Boolean(row.had_motion) !== Boolean(row.live_photo_rel_path) ||
           (row.trash_primary != null && row.trash_primary !== row.full_hash) ||
           (row.trash_motion != null && row.trash_motion !== row.motion_hash)))) return false;
      const files = [[row.rel_path, row.full_hash, row.file_size]];
      if (row.live_photo_rel_path) files.push([row.live_photo_rel_path, row.motion_hash, row.live_photo_size]);
      for (const [rel, sha256, bytes] of files) {
        check(typeof rel === 'string');
        const parts = [...subdir, ...rel.split('/')];
        check(parts.every(s => s && !s.startsWith('.') && !s.includes('\\') && !s.includes('\0')));
        const path = join(photos, ...parts);
        check(contains(photos, path) && !roots.some(root => contains(root, path)));
        if (!await read(path, {sha256, bytes})) return false;
      }
    }
    return true;
  }
  const {id} = await read(join(primary, '.transfer-server.json'));
  check(uuid(id));
  const target = hash([id, legacyLabel, legacyPath, legacyInode]);
  const devices = await snapshot(join(primary, '.lumina-devices.sqlite'), db => {
    const result = new Map();
    if (continuityOut) {
      check(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='devices'").get());
      db.prepare('SELECT model,seen,commits FROM devices LIMIT 0').get();
    }
    for (const row of db.prepare('SELECT id,revoked FROM devices').iterate()) {
      check(typeof row.id === 'string' && /^[a-f0-9]{32}$/.test(row.id) && [0,1].includes(row.revoked) && !result.has(row.id));
      result.set(row.id, row.revoked ? 'revoked' : 'registered');
    }
    return result;
  });
  let targetLabel;
  const bindings = catalog && await snapshot(catalog, db => {
    check(db.prepare('SELECT 1 FROM ingest_watchers WHERE id=?').get(watcher));
    if (continuityOut) {
      const rule = db.prepare('SELECT target_library_id,target_folder_path,source_identity FROM ingest_watchers WHERE id=? AND enabled=1').get(watcher);
      check(positive(rule?.target_library_id) && rule.source_identity === expectedSourceIdentity);
      targetLabel = hash([watcher, rule.target_library_id, String(rule.target_folder_path ?? '')]);
      check(targetLabel === expectedTargetLabel);
    }
    const links = new Map();
    for (const row of db.prepare(`SELECT b.receipt,b.content_key,b.request_id,w.target_library_id,
        m.library_id,m.file_size,m.full_hash,m.live_photo_rel_path,m.live_photo_size,
        m.deleted_at,m.missing_since,lf.motion_hash
        ${photos ? ',l.root_path,m.rel_path,t.detached,t.had_motion,t.primary_hash trash_primary,t.motion_hash trash_motion' : ''}
      FROM transfer_ingest_bindings b JOIN ingest_watchers w ON w.id=b.watcher_id
      LEFT JOIN media m ON m.id=b.media_id LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
      ${photos ? 'LEFT JOIN libraries l ON l.id=m.library_id LEFT JOIN trash_fingerprints t ON t.media_id=m.id' : ''}
      WHERE b.watcher_id=?`).iterate(watcher)) {
      if (!links.has(row.receipt)) links.set(row.receipt, []);
      links.get(row.receipt).push(row);
    }
    return links;
  });
  const names = (await readdir(manifests)).sort();
  check(names.length && names.every(n => /^[0-9a-f]{64}\.json$/.test(n)));
  const summary = {legacyUnsigned:true, cleanupAuthorized:false, requiresFreshProof:names.length,
    pending:(await readdir(queue)).filter(n => /^[a-f0-9]{64}-[a-f0-9-]{36}\.json$/.test(n)).length,
    exportMarkers:(await readdir(inbox)).filter(n => n.startsWith('.lumina-export-')).length,
    manifests:names.length, countMatches:expected === undefined ? null : names.length === expected,
    consistent:0, contentOnly:0, unverifiedRequestBindings:0, galleryBindingsVerified:0,
    owners:{}, acknowledgements:{}, catalog:{}, problems:{}};
  const entries = [], objects = new Map(), manifestPins = [];
  if (bindings) {
    const known = new Set(names.map(n => n.slice(0,-5)));
    for (const receipt of bindings.keys()) {
      if (!known.has(receipt)) count(summary.problems,'orphanBinding');
    }
  }
  for (const name of names) {
    const receiptId = name.slice(0, -5);
    const problems = [];
    const entry = {receiptId, problems};
    entries.push(entry);
    const m = await read(join(manifests, name)).catch(() => null);
    if (!validManifest(m, receiptId, target)) {
      problems.push('manifest');
    } else {
      if (continuityOut) manifestPins.push([receiptId,hash(m)]);
      entry.owner = m.restoreOwner == null ? 'unbound' : devices.get(m.restoreOwner) ?? 'unknown';
      count(summary.owners, entry.owner);
      if (entry.owner === 'unknown') problems.push('owner');
      const ack = await read(join(acks, m.requestFile)).catch(() => null);
      if (ack?.receiptId === receiptId && ack.requestId === m.requestId &&
          Object.keys(ack).length === 3 && ['imported','duplicate'].includes(ack.ingestStatus)) {
        entry.ack = ack.ingestStatus;
        count(summary.acknowledgements, entry.ack);
      } else problems.push('ack');
      if (bindings) {
        const rows = bindings.get(receiptId);
        // The historical ALTER TABLE left request_id NULL on existing rows.
        // The old ack alone cannot prove which attempt produced those links.
        // Reject partial backfills and all non-NULL conflicting values.
        const preRequest = allowPreRequestId && rows?.length > 0 && rows.every(r => r.request_id === null);
        entry.catalog = catalogState(m, rows, preRequest);
        count(summary.catalog, entry.catalog);
        if (!['linked','trashed'].includes(entry.catalog)) problems.push('catalog');
        else if (photos) {
          if (await verifyGallery(rows).catch(() => false)) summary.galleryBindingsVerified += rows.length;
          else problems.push('gallery');
        }
        if (preRequest) entry.requestIdentity = 'unavailable';
      }
      for (const r of m.resources) {
        if (!objects.has(r.sha256)) {
          const matches = [];
          const paths = copies.map(dir => join(dir, r.sha256));
          for (const file of paths) matches.push(await read(file, r).catch(() => false));
          if (matches.every(Boolean)) {
            // A file bind mount can alias a single inode even with nlink=1.
            const [a,b] = await Promise.all(paths.map(file => inspect(file)));
            if (a.dev === b.dev && a.ino === b.ino) matches[1] = false;
          }
          objects.set(r.sha256, {bytes:r.bytes, matches});
        }
        const {bytes, matches} = objects.get(r.sha256);
        if (r.bytes !== bytes) problems.push('size');
        if (!matches[0]) problems.push('primary');
        if (!matches[1]) problems.push('backup');
      }
    }
    if (!problems.length && entry.requestIdentity === 'unavailable') {
      summary.contentOnly++;
      summary.unverifiedRequestBindings += bindings.get(receiptId).length;
      entry.contentOnly = true;
    } else if (!problems.length) summary.consistent++;
    for (const issue of new Set(problems)) count(summary.problems, issue);
  }
  summary.uniqueObjects = objects.size;
  summary.matchingPairs = [...objects.values()].filter(o => o.matches.every(Boolean)).length;
  for (const path of original.keys()) await inspect(path, directories.includes(path));
  await requireCold(join(primary, '.lumina-devices.sqlite'));
  if (catalog) await requireCold(catalog);
  if (details) await writeFile(details, JSON.stringify({summary, entries}) + '\n', {flag:'wx', mode:0o600, flush:true});
  if (continuityOut && completeAudit(summary)) {
    // Only bind the unchanged destination. This object cannot grant device
    // or object access and cannot be used as an ingest acknowledgement.
    const currentTargetId = hash([id,targetLabel,legacyPath,legacyInode]);
    const devicePins = [...devices].map(([device,state]) => (state === 'revoked' ? 'r' : 'a') + hash(device)).sort();
    const binding = signTransfer('target-continuity-v2', {
      version:2,serverId:id,legacyLabel,legacyTargetId:target,currentTargetId,targetLabel,
      sourceIdentity:expectedSourceIdentity,manifestDigest:hash(manifestPins),devicePins,
    });
    const serialized = JSON.stringify(binding)+'\n';
    check(Buffer.byteLength(serialized) <= 256 * 1024);
    await writeFile(continuityOut,serialized,{flag:'wx',mode:0o600,flush:true});
    summary.continuityCreated = true;
  }
  return summary;
}

function completeAudit(s) {
  return s.consistent + s.contentOnly === s.manifests && !Object.keys(s.problems).length &&
    !s.pending && !s.exportMarkers && s.countMatches !== false;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const keys = ['primary','backup','inbox','legacy-path','legacy-inode','legacy-label','expected','catalog','watcher',
      'details','project-root','continuity-out','expected-source-identity','expected-target-label'];
    const {values} = parseArgs({options:{...Object.fromEntries(keys.map(k => [k, {type:'string'}])),
      'allow-pre-request-id':{type:'boolean'}}});
    const summary = await auditLegacyReceipts({...values, legacyPath:values['legacy-path'],
      projectRoot:values['project-root'], continuityOut:values['continuity-out'], allowPreRequestId:values['allow-pre-request-id'],
      expectedSourceIdentity:values['expected-source-identity'], expectedTargetLabel:values['expected-target-label'],
      legacyInode:Number(values['legacy-inode']), legacyLabel:values['legacy-label'],
      expected:values.expected === undefined ? undefined : Number(values.expected),
      watcher:values.watcher === undefined ? undefined : Number(values.watcher)});
    console.log(JSON.stringify(summary));
    if (!completeAudit(summary)) process.exitCode = 1;
  } catch {
    // Never include private paths, identifiers, database errors or manifest contents.
    console.error('Cannot audit offline copies. Check inputs, cold snapshots and private output directory.\n' + usage);
    process.exitCode = 2;
  }
}
