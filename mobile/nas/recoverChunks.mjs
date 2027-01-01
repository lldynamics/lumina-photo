// Offline only. Supply a private copy of a session, or its single-session
// parent to avoid putting the upload ID in argv. Never target a live inbox.
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, opendir, realpath, rename, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

class InvalidCopy extends Error {}
function check(ok, reason) {
  if (!ok) throw new InvalidCopy(reason);
}
const digest = data => createHash('sha256').update(data).digest('hex');
const sessionName = /^[a-f0-9]{64}-[1-9]\d{0,10}(?:-[a-f0-9]{32})?$/;
const revision = s => [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join(':');
const sameDirectory = (a,b) => a.dev === b.dev && a.ino === b.ino;
const privateMode = s => s.uid === BigInt(process.getuid()) && !(s.mode & 0o077n);

async function directory(path) {
  const s = await lstat(path,{bigint:true});
  check(s.isDirectory() && privateMode(s) && await realpath(path) === path, 'Expected a private directory');
  return s;
}

// A direct session path must protect the same saved collection as its parent
// argument. A standalone copy may instead share a workspace with its output.
async function singleSession(path) {
  let name;
  for await (const entry of await opendir(path)) {
    if (name || !sessionName.test(entry.name)) return null;
    name = entry.name;
  }
  return name;
}

async function checkDestination(parent, session, collection) {
  const initial = await directory(parent);
  let info = initial;
  // Compare filesystem identities too, including case aliases and bind mounts.
  for (let path=parent;;) {
    check(!sameDirectory(info,session) && (!collection || !sameDirectory(info,collection)) &&
      basename(path) !== '.chunks' && !sessionName.test(basename(path)), 'Destination overlaps source');
    if (path === dirname(path)) break;
    path = dirname(path);
    info = await lstat(path,{bigint:true});
  }
  return initial;
}

async function syncDirectory(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function readStable(path, size, dev, consume, revisions) {
  const f = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await f.stat({bigint:true});
    check(s.isFile() && s.nlink === 1n && privateMode(s) && (dev === undefined || s.dev === dev) &&
      (size === null ? s.size <= 4096n : s.size === BigInt(size)) && await realpath(path) === path,
      'Invalid file, size or permissions');
    const result = await consume(f);
    check(revision(s) === revision(await lstat(path,{bigint:true})) && await realpath(path) === path,
      'File changed during verification');
    revisions?.set(path,revision(s));
    return result;
  } finally { await f.close(); }
}

function parseMeta(raw, id) {
  let m;
  try { m = JSON.parse(raw); } catch { throw new InvalidCopy('Invalid metadata'); }
  // Both supported writers persist the owner explicitly. Never promote a
  // missing device ID to the master account, even for unscoped legacy IDs.
  check(m && raw.equals(Buffer.from(JSON.stringify(m))) &&
    typeof m.owner === 'string' && (m.owner === 'master' || /^[a-f0-9]{32}$/.test(m.owner)) &&
    typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/.test(m.sha256) &&
    Number.isSafeInteger(m.createdAt) && m.createdAt > 0 &&
    Number.isSafeInteger(m.bytes) && m.bytes > 0 && m.bytes <= 16 * 1024 ** 3 &&
    Number.isSafeInteger(m.chunkSize) && m.chunkSize >= 65536 && m.chunkSize <= 16 * 1024 ** 2 &&
    m.totalChunks === Math.ceil(m.bytes / m.chunkSize) && m.totalChunks <= 4096, 'Invalid metadata');
  const legacy = m.sha256+'-'+m.bytes;
  check(id === legacy || id === legacy+'-'+digest(m.sha256+':'+m.owner).slice(0,32), 'Session identity mismatch');
  return m;
}

const partSize = (m,i) => Math.min(m.chunkSize,m.bytes-i*m.chunkSize);

async function verifyOriginal(path, meta, hashes, revisions) {
  const parts = [];
  await readStable(path,meta.bytes,undefined,async f => {
    const full = createHash('sha256');
    const buffer = Buffer.alloc(meta.chunkSize);
    for (let i=0; i<meta.totalChunks; i++) {
      const part = buffer.subarray(0,partSize(meta,i));
      for (let offset=0; offset<part.length;) {
        const {bytesRead} = await f.read(part,offset,part.length-offset);
        check(bytesRead > 0, 'Original truncated');
        offset += bytesRead;
      }
      parts.push(digest(part));
      check(!hashes.has(i) || hashes.get(i) === parts[i], 'Part does not match original');
      full.update(part);
    }
    check(full.digest('hex') === meta.sha256, 'Original digest mismatch');
  },revisions);
  return parts;
}

// For callers which also need to bind a protected copy to the exact metadata
// and the hashes of its files. The public recovery report stays anonymous.
export async function inspectChunkCopy(session, original) {
  const s = await directory(session);
  const files = new Map(), revisions = new Map();
  const read = async (name,size) => {
    const data = await readStable(join(session,name),size,s.dev,f => f.readFile(),revisions);
    files.set(name,{size:data.length,hash:digest(data)});
    return data;
  };
  const meta = parseMeta(await read('meta.json',null),basename(session));
  const names = new Set();
  for await (const entry of await opendir(session)) {
    check(names.size < 1 + 2*meta.totalChunks, 'Unexpected session files');
    names.add(entry.name);
  }
  const hashes = new Map(), full = createHash('sha256');
  let savedBytes = 0;
  for (let i=0; i<meta.totalChunks; i++) {
    const name = 'part-'+i;
    if (!names.has(name)) continue;
    const part = await read(name,partSize(meta,i));
    const hash = files.get(name).hash;
    check((await read(name+'.sha256',64)).equals(Buffer.from(hash)), 'Part digest mismatch');
    full.update(part);
    hashes.set(i,hash);
    savedBytes += part.length;
  }
  check(hashes.size > 0 && names.size === files.size && [...files.keys()].every(k => names.has(k)),
    'Unexpected, incomplete or empty session files');
  const complete = hashes.size === meta.totalChunks;
  if (complete) check(full.digest('hex') === meta.sha256, 'Assembled digest mismatch');
  const parts = original && await verifyOriginal(original,meta,hashes,revisions);
  async function unchanged() {
    // In-place changes to an earlier part don't update the directory stamp.
    for (const [path,expected] of revisions) {
      check(revision(await lstat(path,{bigint:true})) === expected,'File changed during verification');
    }
    if (original) check(await realpath(original) === original,'Original path changed');
    check(revision(s) === revision(await directory(session)), 'Session changed');
  }
  await unchanged();
  return {meta,parts,files,sessionInfo:s,unchanged,report:{savedParts:hashes.size,totalParts:meta.totalChunks,savedBytes,
    missingBytes:meta.bytes-savedBytes,complete,originalVerified:Boolean(original)}};
}

export async function recoverChunks(source, {original, destination} = {}) {
  const root = resolve(source);
  const input = await directory(root);
  let session = root;
  let collection;
  if (!sessionName.test(basename(root))) {
    const entry = await singleSession(root);
    check(entry, 'Expected a single session');
    session = join(root,entry);
    collection = input;
  } else if (destination !== undefined) {
    const dir = dirname(session);
    const info = await lstat(dir,{bigint:true});
    // A known private session can be reached through a search-only parent.
    // If siblings cannot be listed, conservatively protect the entire parent.
    const protectedParent = basename(dir) === '.chunks' || await singleSession(dir).catch(error => {
      if (error.code === 'EACCES' || error.code === 'EPERM') return basename(session);
      throw error;
    }) === basename(session);
    if (protectedParent) collection = info;
  }
  const inspected = await inspectChunkCopy(session,original && resolve(original));
  const {sessionInfo,unchanged,report} = inspected;
  async function checkCollection() {
    if (collection) check(revision(collection) === revision(await lstat(dirname(session),{bigint:true})),
      'Session collection changed');
  }
  await checkCollection();
  if (destination === undefined) return report;

  const primary = resolve(destination), parent = dirname(primary);
  const parentInfo = await checkDestination(parent,sessionInfo,collection);
  await mkdir(primary,{mode:0o700}); // Exclusive, including an existing empty directory.
  check(sameDirectory(parentInfo,await directory(parent)), 'Destination changed');
  const stage = join(primary,'.recovering'), copy = join(stage,basename(session));
  await mkdir(stage,{mode:0o700});
  await mkdir(copy,{mode:0o700});
  const primaryStamp = revision(await directory(primary)), stageStamp = revision(await directory(stage));
  const copied = await copyChunkFiles(session,copy,inspected);
  await syncDirectory(stage);
  await unchanged();
  await checkCollection();
  await copied.unchanged();
  check(await singleSession(stage) === basename(session) && revision(await directory(stage)) === stageStamp &&
    revision(await directory(primary)) === primaryStamp && sameDirectory(parentInfo,await directory(parent)),
    'Staging directory changed');
  await rename(stage,join(primary,'.chunks'));
  await syncDirectory(primary);
  await syncDirectory(parent);
  return {...report,restored:true};
}

export async function copyChunkFiles(session,copy,{files,sessionInfo,unchanged}) {
  await directory(copy);
  for (const [name,{size,hash}] of files) {
    const data = await readStable(join(session,name),size,sessionInfo.dev,f => f.readFile());
    check(digest(data) === hash, 'Source changed before copying');
    await writeFile(join(copy,name),data,{mode:0o600,flag:'wx',flush:true});
  }
  // Keep any interrupted work entirely outside .chunks. A new directory
  // gets a fresh staging lifetime without touching source mtimes or meta.json.
  const copied = await inspectChunkCopy(copy);
  check(copied.files.size === files.size && [...files].every(([name,f]) => copied.files.get(name)?.hash === f.hash),
    'Copy failed verification');
  await syncDirectory(copy);
  await unchanged();
  return copied;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [action,source,...args] = process.argv.slice(2);
    const destination = action === 'restore' ? args.shift() : undefined;
    check(source && (action === 'verify' || (action === 'restore' && destination && !destination.startsWith('--'))) &&
      (!args.length || (args.length === 2 && args[0] === '--original' && args[1])),
      'Usage: recoverChunks.mjs verify SESSION [--original FILE] | restore SESSION NEW_PRIMARY [--original FILE]');
    console.log(JSON.stringify(await recoverChunks(source,{destination,original:args[1]})));
  } catch (error) {
    // Native I/O and JSON errors can include private paths or upload IDs.
    console.error(error instanceof InvalidCopy ? error.message : 'Recovery failed. Check private paths, files and destination.');
    process.exitCode = 1;
  }
}
