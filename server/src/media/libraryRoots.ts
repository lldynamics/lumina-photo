import { debugFallback } from '../services/logger.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { execFile, execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import { canonicalTargetBestEffort } from './canonicalPath.js';
import { isCaseInsensitiveDirectory } from './folderPrivacy.js';

// BSD device numbers are recycled on eject. A newly attached disk gets a new
// devfs node even when both its BSD name and the filesystem's root inode are reused.
type MacDevice = { path: string; inode: bigint; volume: string };
const macDevices = new Map<bigint, MacDevice>();
const NONBLOCK_SOFT_TTL_MS = 1500;
const NONBLOCK_HARD_TTL_MS = 10_000;
const macNonBlockDevices = new Map<
  bigint,
  { volume: string; softExpiresAt: number; hardExpiresAt: number }
>();
const macRefreshInFlight = new Set<bigint>();

function refreshMacNonBlockAsync(root: string, device: bigint): void {
  if (macRefreshInFlight.has(device)) return;
  macRefreshInFlight.add(device);
  execFile(
    '/usr/bin/stat',
    ['-f', '%Sd', root],
    { encoding: 'utf8', timeout: 2000 },
    (err, stdout) => {
      macRefreshInFlight.delete(device);
      if (err) {
        macNonBlockDevices.delete(device);
        return;
      }
      const name = String(stdout ?? '').trim();
      if (/^disk\d+(?:s\d+)*$/.test(name)) {
        // Now backed by a real block device -> drop non-block entry so next call probes devfs
        macNonBlockDevices.delete(device);
        return;
      }
      const now = Date.now();
      macNonBlockDevices.set(device, {
        volume: String(device),
        softExpiresAt: now + NONBLOCK_SOFT_TTL_MS,
        hardExpiresAt: now + NONBLOCK_HARD_TTL_MS,
      });
    },
  );
}

function cachedMacVolume(root: string, device: bigint): string | undefined {
  const cached = macDevices.get(device);
  if (cached && fs.statSync(cached.path, { bigint: true, throwIfNoEntry: false })?.ino === cached.inode) {
    return cached.volume;
  }
  const now = Date.now();
  const nonBlock = macNonBlockDevices.get(device);
  if (nonBlock) {
    if (now < nonBlock.softExpiresAt) return nonBlock.volume;
    if (now < nonBlock.hardExpiresAt) {
      refreshMacNonBlockAsync(root, device);
      return nonBlock.volume;
    }
  }
  return undefined;
}

function macVolumeTarget(device: bigint, name: string) {
  if (!/^disk\d+(?:s\d+)*$/.test(name)) {
    const now = Date.now();
    const volume = String(device);
    macNonBlockDevices.set(device, {
      volume,
      softExpiresAt: now + NONBLOCK_SOFT_TTL_MS,
      hardExpiresAt: now + NONBLOCK_HARD_TTL_MS,
    });
    return volume;
  }
  macNonBlockDevices.delete(device);
  const node = path.join('/dev', name);
  const entry = fs.statSync(node, { bigint: true });
  if (entry.rdev !== device) throw new Error('挂载设备已改变');
  return { node, inode: entry.ino };
}

function rememberMacVolume(device: bigint, { node, inode }: { node: string; inode: bigint }, info: string) {
  const entry = fs.statSync(node, { bigint: true });
  if (entry.ino !== inode || entry.rdev !== device) throw new Error('挂载设备已改变');
  // A second caller may have resolved this attachment while diskutil was running.
  const cached = macDevices.get(device);
  if (cached?.path === node && cached.inode === inode) return cached.volume;
  const uuid = /<key>VolumeUUID<\/key>\s*<string>([0-9a-f-]+)<\/string>/i.exec(info)?.[1];
  const volume = uuid ? 'uuid-' + uuid.toLowerCase() : 'mount-' + device + '-' + inode;
  macDevices.set(device, { path: node, inode, volume });
  return volume;
}

function macVolume(root: string, device: bigint): string {
  const cached = cachedMacVolume(root, device);
  if (cached) return cached;
  const name = execFileSync('/usr/bin/stat', ['-f', '%Sd', root], { encoding: 'utf8', timeout: 2000 }).trim();
  const target = macVolumeTarget(device, name);
  if (typeof target === 'string') return target;
  let info = '';
  try {
    info = execFileSync('/usr/sbin/diskutil', ['info', '-plist', target.node],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
  } catch { /* A device without a UUID can still be identified for this attachment. */ debugFallback('libraryRoots.readVolumeIdentity'); }
  return rememberMacVolume(device, target, info);
}

function macProbe(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', timeout: 2000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

// A first scan may take hundreds of milliseconds to get a volume UUID. Let
// request handlers run meanwhile, then revalidate both the directory and devfs
// node before publishing the identity. Synchronous write guards stay synchronous.
export async function scanRootIdentity(root: string): Promise<string | null> {
  if (process.platform !== 'darwin') return rootIdentity(root);
  try {
    const original = await fsPromises.stat(root, { bigint: true });
    if (!original.isDirectory()) return null;
    const { dev, ino } = original;
    const unchanged = () => {
      const current = fs.statSync(root, { bigint: true });
      return current.isDirectory() && current.dev === dev && current.ino === ino;
    };
    const cached = cachedMacVolume(root, dev);
    if (cached) return unchanged() ? cached + ':' + ino : null;
    const name = (await macProbe('/usr/bin/stat', ['-f', '%Sd', root])).trim();
    if (!unchanged()) return null;
    const target = macVolumeTarget(dev, name);
    if (typeof target === 'string') return target + ':' + ino;
    const info = await macProbe('/usr/sbin/diskutil', ['info', '-plist', target.node]).catch(() => '');
    if (!unchanged()) return null;
    return rememberMacVolume(dev, target, info) + ':' + ino;
  } catch { return null; }
}

const linuxDevices = new Map<
  bigint,
  { mount: string; volume: string; softExpiresAt: number; hardExpiresAt: number }
>();
const linuxRefreshInFlight = new Set<bigint>();
let linuxBootId: string;

function linuxStatPath(): string {
  return fs.existsSync('/usr/bin/stat') ? '/usr/bin/stat' : '/bin/stat';
}

function linuxFilesystemInfo(fd: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // execFile ignores stdio. stat must inspect the held directory on fd 3,
    // never a path which may have been remounted during the probe.
    const child = spawn(linuxStatPath(), ['-f', '-c', '%t %i', '/proc/self/fd/3'], {
      stdio: ['ignore', 'pipe', 'ignore', fd], timeout: 2000, killSignal: 'SIGKILL',
    });
    let output = '';
    child.on('error', reject);
    child.stdout!.on('error', reject);
    child.stdout!.on('data', chunk => {
      output += chunk;
      if (output.length > 256) child.kill('SIGKILL');
    });
    child.once('close', code => {
      if (code === 0 && output.length <= 256) resolve(output);
      else reject(new Error('无法确认文件系统'));
    });
  });
}

function refreshLinuxNonBlockAsync(root: string, device: bigint, expectedMount: string): void {
  if (linuxRefreshInFlight.has(device)) return;
  linuxRefreshInFlight.add(device);
  const pending = linuxDevices.get(device);
  const invalidate = () => {
    if (linuxDevices.get(device) === pending) linuxDevices.delete(device);
  };
  void (async () => {
    let handle: fsPromises.FileHandle | null = null;
    try {
      handle = await fsPromises.open(
        root,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
      );
      if ((await handle.stat({ bigint: true })).dev !== device) {
        invalidate();
        return;
      }
      const info = await fsPromises.readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
      const mountId = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
      if (!mountId || `${mountId}/` !== expectedMount) {
        invalidate();
        return;
      }
      const out = await linuxFilesystemInfo(handle.fd);
      if (!pending || pending.mount !== expectedMount || linuxDevices.get(device) !== pending) return;
      const [type, id] = out.trim().split(/\s+/);
      if (!/^[0-9a-f]+$/i.test(type) || !/^[0-9a-f]+$/i.test(id)) {
        invalidate();
        return;
      }
      linuxBootId ??= fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const volume = ['ef53', '58465342', '9123683e', '2fc12fc1'].includes(type.toLowerCase()) && !/^0+$/.test(id)
        ? `fsid-${type}-${id}` : `mount-${linuxBootId}-${mountId}-${id}`;
      const now = Date.now();
      linuxDevices.set(device, {
        mount: expectedMount,
        volume,
        softExpiresAt: now + NONBLOCK_SOFT_TTL_MS,
        hardExpiresAt: now + NONBLOCK_HARD_TTL_MS,
      });
    } catch {
      invalidate();
    } finally {
      await handle?.close().catch(() => debugFallback('libraryRoots.closeDevice'));
      linuxRefreshInFlight.delete(device);
    }
  })();
}

function linuxVolume(root: string, device: bigint) {
  // Linux can recycle both mnt_id and dev_t immediately. diskseq changes when a
  // block device changes media, including loop devices being attached to a new image.
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & ~0xfffn);
  const minor = (device & 0xffn) | ((device >> 12n) & 0xffffff00n);
  const block = `/sys/dev/block/${major}:${minor}`;
  let sequence: string | undefined;
  if (major !== 0n) {
    for (const file of [block + '/diskseq', block + '/../diskseq']) {
      try { sequence = fs.readFileSync(file, 'utf8').trim(); break; }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    }
  }
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    if (fs.fstatSync(fd, { bigint: true }).dev !== device) throw new Error('挂载设备已改变');
    const info = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const mountId = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    if (!mountId) throw new Error('无法确认挂载点');
    const mount = `${mountId}/${sequence ?? ''}`;
    const now = Date.now();
    const cached = linuxDevices.get(device);
    if (cached && cached.mount === mount) {
      if (now < cached.softExpiresAt) return cached;
      if (!sequence && now < cached.hardExpiresAt) {
        refreshLinuxNonBlockAsync(root, device, mount);
        return cached;
      }
    }
    // Query the mounted superblock itself. udev's by-uuid symlinks may still describe
    // the ejected disk immediately after a swap. Pass the open directory to stat.
    const [type, id] = execFileSync(linuxStatPath(), ['-f', '-c', '%t %i', '/proc/self/fd/3'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore', fd], timeout: 2000, killSignal: 'SIGKILL' }).trim().split(/\s+/);
    if (!/^[0-9a-f]+$/i.test(type) || !/^[0-9a-f]+$/i.test(id)) throw new Error('无法确认文件系统');
    // ext, XFS, Btrfs and OpenZFS derive f_fsid from their persistent filesystem/dataset identifiers.
    linuxBootId ??= fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const volume = ['ef53', '58465342', '9123683e', '2fc12fc1'].includes(type.toLowerCase()) && !/^0+$/.test(id)
      ? `fsid-${type}-${id}` : `mount-${linuxBootId}-${sequence ?? mountId}-${id}`;
    const entry = {
      mount,
      volume,
      softExpiresAt: sequence ? Number.POSITIVE_INFINITY : now + NONBLOCK_SOFT_TTL_MS,
      hardExpiresAt: sequence ? Number.POSITIVE_INFINITY : now + NONBLOCK_HARD_TTL_MS,
    };
    linuxDevices.set(device, entry);
    return entry;
  } finally { fs.closeSync(fd); }
}

function identifyRoot(root: string) {
  try {
    const stat = fs.statSync(root, { bigint: true });
    if (!stat.isDirectory()) return null;
    const linux = process.platform === 'linux' ? linuxVolume(root, stat.dev) : null;
    const volume = process.platform === 'darwin' ? macVolume(root, stat.dev) :
      process.platform === 'win32' && stat.dev !== 0n ? 'serial-' + stat.dev : linux?.volume ?? String(stat.dev);
    const identity = `${volume}:${stat.ino}`;
    return { identity, attachment: `${identity}/${stat.dev}/${linux?.mount ?? macDevices.get(stat.dev)?.inode ?? ''}` };
  } catch { return null; }
}

export function rootIdentity(root: string): string | null {
  return identifyRoot(root)?.identity ?? null;
}

export function rootAvailable(root: string, expected: unknown): boolean {
  const identity = rootIdentity(root);
  return identity !== null && expected === identity;
}

// A cold diskutil query can time out in only one thread. Share the original
// mapping, never a path grant. The worker must verify both the root and the
// exact same devfs attachment before using a cached volume ID.
export function macRootDevices(identity: string | null): Map<bigint, MacDevice> | undefined {
  if (process.platform !== 'darwin' || !identity) return undefined;
  const devices = new Map<bigint, MacDevice>();
  for (const [dev, entry] of macDevices) {
    if (identity.startsWith(entry.volume + ':')) devices.set(dev, entry);
  }
  return devices.size ? devices : undefined;
}

export function workerRootAvailable(root: string, expected: string | null, devices?: Map<bigint, MacDevice>): boolean {
  if (!devices) return rootAvailable(root, expected);
  try {
    const stat = fs.statSync(root, { bigint: true });
    const device = devices.get(stat.dev);
    if (!stat.isDirectory() || !device || device.volume + ':' + stat.ino !== expected) return false;
    const node = fs.statSync(device.path, { bigint: true });
    return node.rdev === stat.dev && node.ino === device.inode;
  } catch { return false; }
}

/** A remount of the same volume still needs a new filesystem watcher. */
export function rootAttachment(root: string): string | null {
  return identifyRoot(root)?.attachment ?? null;
}

// SQLite NOCASE folds ASCII only. Lazily index the remaining spellings once
// per connection. TEMP triggers follow writes and rollbacks without putting
// a JS function in the persistent schema or in exported backups.
function unicodeOwners(db: DatabaseSync, library: number, key: string) {
  const version = db.prepare('PRAGMA main.data_version').get()!.data_version;
  if (!db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name='lumina_unicode_paths'").get()) {
    const addPaths = `
      INSERT OR IGNORE INTO lumina_unicode_paths
        SELECT NEW.library_id, lumina_privacy_fold(NEW.rel_path), NEW.id
        WHERE length(NEW.rel_path) != length(CAST(NEW.rel_path AS BLOB));
      INSERT OR IGNORE INTO lumina_unicode_paths
        SELECT NEW.library_id, lumina_privacy_fold(NEW.live_photo_rel_path), NEW.id
        WHERE length(NEW.live_photo_rel_path) != length(CAST(NEW.live_photo_rel_path AS BLOB));`;
    db.exec(`
      CREATE TEMP TABLE lumina_unicode_version (revision INTEGER);
      CREATE TEMP TABLE lumina_unicode_paths (
        library_id INTEGER, folded TEXT, media_id INTEGER,
        PRIMARY KEY(library_id, folded, media_id)
      ) WITHOUT ROWID;
      CREATE INDEX temp.lumina_unicode_media ON lumina_unicode_paths(media_id);
      CREATE TEMP TRIGGER lumina_unicode_add AFTER INSERT ON main.media
        BEGIN ${addPaths} END;
      CREATE TEMP TRIGGER lumina_unicode_move
        AFTER UPDATE OF id,library_id,rel_path,live_photo_rel_path ON main.media
        BEGIN DELETE FROM lumina_unicode_paths WHERE media_id=OLD.id; ${addPaths} END;
      CREATE TEMP TRIGGER lumina_unicode_delete AFTER DELETE ON main.media
        BEGIN DELETE FROM lumina_unicode_paths WHERE media_id=OLD.id; END;
    `);
  }
  // Other connections do not install our TEMP triggers. Rebuild after an
  // external commit. Record the version last so an interrupted fill retries.
  if (db.prepare('SELECT revision FROM temp.lumina_unicode_version').get()?.revision !== version) {
    db.exec(`
      DELETE FROM temp.lumina_unicode_version;
      DELETE FROM temp.lumina_unicode_paths;
      INSERT OR IGNORE INTO temp.lumina_unicode_paths
        SELECT library_id,lumina_privacy_fold(rel_path),id FROM media
        WHERE length(rel_path) != length(CAST(rel_path AS BLOB))
        UNION ALL
        SELECT library_id,lumina_privacy_fold(live_photo_rel_path),id FROM media
        WHERE live_photo_rel_path IS NOT NULL AND length(live_photo_rel_path) != length(CAST(live_photo_rel_path AS BLOB));
    `);
    db.prepare('INSERT INTO temp.lumina_unicode_version VALUES(?)').run(version);
  }
  return db.prepare('SELECT media_id AS id FROM temp.lumina_unicode_paths WHERE library_id=? AND folded=?').all(library, key);
}

/** Indexed lookups cover the primary and motion tracks of historical nested libraries. */
export function retainedFileLookup(db: DatabaseSync, excluded: Set<number>) {
  const roots = db.prepare('SELECT id, root_path FROM libraries').all().map(row => {
    const root = canonicalTargetBestEffort(String(row.root_path));
    return { id: toNumber(row.id), path: root, ci: isCaseInsensitiveDirectory(root) };
  });
  const byPath = (collation: string) => db.prepare(
    `SELECT id FROM media WHERE library_id = ? AND rel_path = ? ${collation}
     UNION ALL SELECT id FROM media WHERE library_id = ? AND live_photo_rel_path = ? ${collation}`);
  const exact = byPath('');
  const insensitive = byPath('COLLATE NOCASE');
  const kept = (row: Record<string, unknown>) => !excluded.has(toNumber(row.id));
  return (candidate: string) => {
    const canonical = canonicalTargetBestEffort(candidate);
    return roots.some(root => {
      const rel = path.relative(root.path, canonical).split(path.sep).join('/');
      if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return false;
      const spellings = process.platform === 'darwin'
        ? new Set([rel, rel.normalize('NFC'), rel.normalize('NFD')]) : [rel];
      for (const name of spellings) {
        if ((root.ci ? insensitive : exact).all(root.id, name, root.id, name).some(kept)) return true;
      }
      if (!root.ci || !/[^\x00-\x7f]/u.test(rel)) return false;
      const nonAscii = rel.replace(/[\x00-\x7f]/g, '');
      if (nonAscii.toUpperCase() === nonAscii.toLowerCase() && rel.normalize('NFC') === rel.normalize('NFD')) return false;
      const key = privacyCaseFold(rel);
      return insensitive.all(root.id, key, root.id, key).some(kept) || unicodeOwners(db, root.id, key).some(kept);
    });
  };
}
