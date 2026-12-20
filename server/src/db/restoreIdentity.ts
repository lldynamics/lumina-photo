import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from './connection.js';
import { COMPLETE_QUICK_HASH_MAX_BYTES, computeQuickHash, fileIdentity, fileMtimeMs, fileRevision, fileRevisionIgnoringDev } from '../media/hash.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';

type Row = Record<string, unknown>;
const rootKey = (root: string) => {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
};

const backupHashes = new Map<string, { stamp: string; quickHash: string; hash: string }>();
const MAX_BACKUP_HASHES = 200_000;

export function snapshotPrimaryHash(row: Row, signal?: AbortSignal): Promise<string | null> {
  return readIndexedHash(row, false, signal);
}

/** Moving a file out and back changes ctime. Accept this for user actions
 * only when the indexed quick hash covers every byte and the inode and
 * modification time still match. Backup snapshots remain revision-strict. */
export function indexedSourceHash(row: Row): Promise<string | null> {
  return readIndexedHash(row, true);
}

async function readIndexedHash(row: Row, allowRename: boolean, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  if (row.full_hash) return String(row.full_hash);
  if (!row.quick_hash) return null;

  try {
    const root = String(row.root_path);
    if (!rootAvailable(root, row.root_identity)) return null;
    const file = resolveSafeMediaPath(root, String(row.rel_path));
    const current = await fs.promises.stat(file, { bigint: true });
    const size = Number(current.size);
    if (!current.isFile() || size !== row.file_size || Math.round(fileMtimeMs(current)) !== row.mtime_ms) {
      return null;
    }
    const stamp = fileRevision(current);
    if (row.indexed_file_revision) {
      // Device numbers can change across remounts of a verified root.
      const revision = String(row.indexed_file_revision);
      const indexed = fileRevisionIgnoringDev(revision);
      const observed = fileRevisionIgnoringDev(stamp);
      if (!/^\d+\//.test(revision) || !indexed || !observed) return null;
      if (indexed !== observed && !(allowRename && size <= COMPLETE_QUICK_HASH_MAX_BYTES &&
          indexed.replace(/\/\d+$/, '') === observed.replace(/\/\d+$/, ''))) return null;
    } else if (size > COMPLETE_QUICK_HASH_MAX_BYTES) {
      // Older rows only provide their original indexing time as revision evidence.
      const indexedAt = Date.parse(String(row.created_at));
      if (!Number.isFinite(indexedAt) || current.ctimeMs > BigInt(indexedAt)) return null;
    }
    const key = String(row.root_identity) + '\0' + file;
    // On coarse filesystems a recent write can share the same ctime as the cached revision.
    const cacheable = Date.now() - Number(current.ctimeMs) > 2000 &&
      current.mtimeNs % 1_000_000n !== 0n && current.nlink === 1n;
    const entry = cacheable ? backupHashes.get(key) : undefined;
    if (entry?.stamp === stamp && entry.quickHash === row.quick_hash) {
      backupHashes.delete(key);
      backupHashes.set(key, entry);
      return rootAvailable(root, row.root_identity) ? entry.hash : null;
    }

    backupHashes.delete(key);
    const quickHash = await computeQuickHash(file, size);
    if (quickHash !== row.quick_hash) return null;
    const identity = await fileIdentity(file, false, signal);
    if (fileRevision(identity.stat) !== stamp || !rootAvailable(root, row.root_identity)) return null;
    if (cacheable) {
      backupHashes.set(key, { stamp, quickHash, hash: identity.hash });
      if (backupHashes.size > MAX_BACKUP_HASHES) backupHashes.delete(backupHashes.keys().next().value!);
    }
    return identity.hash;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

const fingerprintKey = (primary: string, motion: string | null): string => JSON.stringify([primary, motion]);

function archivedFingerprint(row: Row): string | null {
  const hasFingerprint = row.fingerprint_id != null;
  // Some earlier archives recorded conflicting disk fingerprints after indexing.
  const primary = row.full_hash || (hasFingerprint ? row.primary_hash : null);
  if (typeof primary !== 'string' || !primary) return null;
  if (!row.live_photo_rel_path) return fingerprintKey(primary, null);
  const motion = row.indexed_motion_hash || row.motion_hash;
  return hasFingerprint && typeof motion === 'string' && motion ? fingerprintKey(primary, motion) : null;
}

async function cachedDiskFileHash(
  root: string,
  rootIdentity: unknown,
  relPath: string,
  opts: {
    fullHash?: string | null;
    revision?: string | null;
    quickHash?: string | null;
    signal?: AbortSignal;
  } = {},
): Promise<string | null> {
  opts.signal?.throwIfAborted();
  if (!rootAvailable(root, rootIdentity)) return null;
  const file = resolveSafeMediaPath(root, relPath);
  const current = await fs.promises.stat(file, { bigint: true });
  if (!current.isFile()) return null;
  const stamp = fileRevision(current);
  const key = String(rootIdentity) + '\0' + file;
  const cacheable =
    Date.now() - Number(current.ctimeMs) > 2000 &&
    current.mtimeNs % 1_000_000n !== 0n &&
    current.nlink === 1n;

  if (cacheable) {
    if (opts.fullHash && opts.revision && opts.revision === stamp) {
      return rootAvailable(root, rootIdentity) ? opts.fullHash : null;
    }
    const entry = backupHashes.get(key);
    if (entry?.stamp === stamp && (!opts.quickHash || !entry.quickHash || entry.quickHash === opts.quickHash)) {
      backupHashes.delete(key);
      backupHashes.set(key, entry);
      return rootAvailable(root, rootIdentity) ? entry.hash : null;
    }
  }

  backupHashes.delete(key);
  const identity = await fileIdentity(file, false, opts.signal);
  if (fileRevision(identity.stat) !== stamp || !rootAvailable(root, rootIdentity)) return null;
  if (cacheable) {
    // This path read only the full file. A catalog quick hash is not proof
    // of what was on disk and cannot qualify a later snapshot cache hit.
    backupHashes.set(key, { stamp, quickHash: '', hash: identity.hash });
    if (backupHashes.size > MAX_BACKUP_HASHES) backupHashes.delete(backupHashes.keys().next().value!);
  }
  return identity.hash;
}

async function fingerprint(row: Row, signal?: AbortSignal): Promise<string | null> {
  try {
    const root = String(row.root_path);
    const primary = await cachedDiskFileHash(root, row.root_identity, String(row.rel_path), {
      fullHash: typeof row.full_hash === 'string' && row.full_hash ? row.full_hash : null,
      revision: typeof row.indexed_file_revision === 'string' && row.indexed_file_revision ? row.indexed_file_revision : null,
      quickHash: typeof row.quick_hash === 'string' && row.quick_hash ? row.quick_hash : null,
      signal,
    });
    if (!primary) return null;
    const motion = row.live_photo_rel_path
      ? await cachedDiskFileHash(root, row.root_identity, String(row.live_photo_rel_path), { signal })
      : null;
    if (row.live_photo_rel_path && !motion) return null;
    if (!rootAvailable(root, row.root_identity)) return null;
    return fingerprintKey(primary, motion);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

async function legacyQuickMatch(old: Row, row: Row): Promise<boolean> {
  // A legacy archive without a complete digest can only match a small still at its original path.
  if (old.fingerprint_id != null || old.live_photo_rel_path || old.full_hash || !old.quick_hash ||
      toNumber(row.file_size) > COMPLETE_QUICK_HASH_MAX_BYTES || (row.quick_hash && row.quick_hash !== old.quick_hash)) return false;
  const root = String(row.root_path);
  if (!rootAvailable(root, row.root_identity)) return false;
  try {
    const file = resolveSafeMediaPath(root, String(row.rel_path));
    const stat = await fs.promises.stat(file);
    return stat.size === row.file_size && old.quick_hash === await computeQuickHash(file, stat.size);
  } catch { return false; }
}

// Keep fingerprints in the snapshot. An unavailable curated original is explicitly recorded as unverifiable.
export async function snapshotFingerprints(snapshot: DatabaseSync, options: {
  signal?: AbortSignal; onProgress?: (done: number, total: number) => void;
} = {}) {
  const total = toNumber(snapshot.prepare('SELECT COUNT(*) AS n FROM backup_fingerprints').get()?.n);
  const page = snapshot.prepare(`SELECT m.id,m.rel_path,m.live_photo_rel_path,m.full_hash,m.quick_hash,m.file_size,m.mtime_ms,
    m.created_at,m.indexed_file_revision,lf.motion_hash,l.root_path,l.root_identity FROM backup_fingerprints b
    JOIN media m ON m.id=b.media_id JOIN libraries l ON l.id=m.library_id
    LEFT JOIN live_fingerprints lf ON lf.media_id=m.id WHERE b.media_id>? ORDER BY b.media_id LIMIT 128`);
  const put = snapshot.prepare('UPDATE backup_fingerprints SET primary_hash=?, motion_hash=? WHERE media_id=?');
  let done = 0;
  let identified = 0;
  let after = 0;
  options.onProgress?.(0, total);
  while (done < total) {
    await new Promise<void>(resolve => setImmediate(resolve));
    options.signal?.throwIfAborted();
    const rows = page.all(after);
    if (!rows.length) throw new Error('备份指纹记录不完整');
    snapshot.exec('BEGIN');
    try {
      for (const row of rows) {
        const primary = await snapshotPrimaryHash(row, options.signal);
        // A motion track without its indexed digest has only its name and size as evidence.
        const motion = row.live_photo_rel_path && row.motion_hash ? String(row.motion_hash) : null;
        after = toNumber(row.id);
        put.run(primary, motion, after);
        if (primary && (!row.live_photo_rel_path || motion)) identified++;
        done++;
      }
      snapshot.exec('COMMIT');
    } catch (error) {
      snapshot.exec('ROLLBACK');
      throw error;
    }
    options.onProgress?.(done, total);
  }
  return { identified, unverified: done - identified };
}

export function matchBackupLibraries(db: DatabaseSync, oldLibraries: readonly Row[]): Map<number, number> {
  const libraries = db.prepare('SELECT id, stable_id, root_path FROM libraries').all();
  const byIdentity = new Map<unknown, number>(libraries.filter(row => row.stable_id).map(row => [row.stable_id, toNumber(row.id)]));
  let byRoot: Map<string, number | null> | undefined;
  const libraryMap = new Map<number, number>();
  for (const lib of oldLibraries) {
    let target = byIdentity.get(lib.stable_id);
    if (target === undefined) {
      if (!byRoot) {
        byRoot = new Map();
        for (const row of libraries) {
          const root = rootKey(String(row.root_path));
          byRoot.set(root, byRoot.has(root) ? null : toNumber(row.id));
        }
      }
      target = byRoot.get(rootKey(String(lib.root_path))) ?? undefined;
    }
    if (target !== undefined) libraryMap.set(toNumber(lib.id), target);
  }
  return libraryMap;
}

interface CandidateGroup {
  rows: Row[];
  wanted: Set<string>;
  quickKeys: Set<unknown>;
  byQuick?: Map<unknown, Row[]>;
}

type CandidateScopes = Map<string, Map<unknown, CandidateGroup>>;

function candidateScope(row: Row, library?: number): string {
  return `${library ?? ''}:${Boolean(row.live_photo_rel_path)}`;
}

export async function matchBackupMedia(
  db: DatabaseSync,
  oldLibraries: readonly Row[],
  oldMedia: readonly Row[],
  plannedMotions: ReadonlyMap<number, Row> = new Map(),
  options: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; concurrency?: number } = {},
) {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  const libraryMap = matchBackupLibraries(db, oldLibraries);
  const mediaMap = new Map<number, number>();
  if (!oldMedia.length) {
    onProgress?.(0, 0);
    return { libraryMap, mediaMap, missing: 0, ambiguous: 0 };
  }
  const liveRows = db.prepare(`SELECT m.id, m.library_id, m.rel_path, m.file_size, m.quick_hash, m.full_hash,
    m.indexed_file_revision, m.live_photo_rel_path, l.root_path, l.root_identity FROM media m JOIN libraries l
    ON l.id=m.library_id WHERE m.deleted_at IS NULL`).all();
  const live: Row[] = plannedMotions.size === 0 ? liveRows : liveRows.flatMap(row => {
    const motion = plannedMotions.get(toNumber(row.id));
    return motion ? [{ ...row, live_photo_rel_path: null }, motion] : [row];
  });
  const pathKey = (lib: number, rel: unknown) => JSON.stringify([lib, rel]);
  const mappedLibraries = new Set(libraryMap.values());
  const byPath = new Map<string, Row>();
  for (const row of live) {
    const library = toNumber(row.library_id);
    if (mappedLibraries.has(library)) byPath.set(pathKey(library, row.rel_path), row);
  }
  const libraryFor = (row: Row) => libraryMap.get(toNumber(row.library_id)) || undefined;
  const verified = new Map<Row, Promise<string | null>>();
  function verify(row: Row): Promise<string | null> {
    let pending = verified.get(row);
    if (!pending) {
      pending = fingerprint(row, signal).catch((error) => {
        verified.delete(row);
        throw error;
      });
      verified.set(row, pending);
    }
    return pending;
  }

  let groups: CandidateScopes | undefined;
  function buildGroups(): CandidateScopes {
    const result: CandidateScopes = new Map();
    let hasUnmappedLibrary = false;
    for (const old of oldMedia) {
      const key = archivedFingerprint(old);
      if (!key) continue;
      const library = libraryFor(old);
      if (library === undefined) hasUnmappedLibrary = true;
      const scope = candidateScope(old, library);
      let sizes = result.get(scope);
      if (!sizes) result.set(scope, sizes = new Map());
      // Use the raw size to preserve the previous exact SQLite value check.
      let group = sizes.get(old.file_size);
      if (!group) {
        group = { rows: [], wanted: new Set(), quickKeys: new Set() };
        sizes.set(old.file_size, group);
      }
      group.wanted.add(key);
      if (old.quick_hash && !old.full_hash) group.quickKeys.add(old.quick_hash);
    }
    for (const row of live) {
      result.get(candidateScope(row, toNumber(row.library_id)))?.get(row.file_size)?.rows.push(row);
      if (hasUnmappedLibrary) result.get(candidateScope(row))?.get(row.file_size)?.rows.push(row);
    }
    return result;
  }

  // Advance a partition at most once. Keep only relevant verified digests and
  // stop reading originals once two matches establish ambiguity.
  const cursors = new WeakMap<Row[], { next: number; matches: Map<string, number[]> }>();
  async function lookup(rows: Row[] | undefined, wanted: Set<string>, key: string, limit = 2): Promise<number[]> {
    if (!rows?.length) return [];
    let cursor = cursors.get(rows);
    if (!cursor) {
      cursor = { next: 0, matches: new Map() };
      cursors.set(rows, cursor);
    }
    let matches = cursor.matches.get(key);
    while ((matches?.length ?? 0) < limit && cursor.next < rows.length) {
      signal?.throwIfAborted();
      const row = rows[cursor.next++];
      const actual = await verify(row);
      if (actual === null || !wanted.has(actual)) continue;
      let ids = cursor.matches.get(actual);
      if (!ids) cursor.matches.set(actual, ids = []);
      if (ids.length < 2) ids.push(toNumber(row.id));
      if (actual === key) matches = ids;
    }
    return matches?.slice(0, limit) ?? [];
  }

  async function relocated(old: Row, library: number | undefined, key: string): Promise<number[]> {
    groups ??= buildGroups();
    const group = groups.get(candidateScope(old, library))?.get(old.file_size);
    if (!group) return [];
    if (!old.quick_hash || old.full_hash) return lookup(group.rows, group.wanted, key);
    if (!group.byQuick) {
      group.byQuick = new Map();
      for (const row of group.rows) {
        const quick = row.quick_hash || null;
        if (quick !== null && !group.quickKeys.has(quick)) continue;
        const rows = group.byQuick.get(quick) ?? [];
        rows.push(row);
        group.byQuick.set(quick, rows);
      }
    }
    const matches = await lookup(group.byQuick.get(old.quick_hash), group.wanted, key);
    if (matches.length === 2) return matches;
    return matches.concat(await lookup(group.byQuick.get(null), group.wanted, key, 2 - matches.length));
  }

  const total = oldMedia.length;
  onProgress?.(0, total);

  // Pre-verify exact-path candidates with bounded concurrency so large restores scale without blocking.
  const exactRowsToVerify: Row[] = [];
  const seenExact = new Set<Row>();
  for (const old of oldMedia) {
    const library = libraryFor(old);
    const exact = library ? byPath.get(pathKey(library, old.rel_path)) : undefined;
    if (
      exact &&
      !seenExact.has(exact) &&
      old.file_size === exact.file_size &&
      Boolean(old.live_photo_rel_path) === Boolean(exact.live_photo_rel_path) &&
      archivedFingerprint(old)
    ) {
      seenExact.add(exact);
      exactRowsToVerify.push(exact);
    }
  }
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 6));
  const work = exactRowsToVerify.length + total;
  const report = (processed: number) => onProgress?.(Math.floor(processed * total / work),total);
  if (exactRowsToVerify.length > 0) {
    let cursor = 0;
    let warmed = 0;
    const workers = Array.from({ length: Math.min(concurrency, exactRowsToVerify.length) }, async () => {
      while (cursor < exactRowsToVerify.length) {
        signal?.throwIfAborted();
        const row = exactRowsToVerify[cursor++];
        await verify(row);
        warmed++;
        if (warmed % 16 === 0) report(warmed);
      }
    });
    await Promise.all(workers);
  }

  const proposals = new Map<number, number[]>();
  let missing = 0, ambiguous = 0, done = 0;
  for (const old of oldMedia) {
    signal?.throwIfAborted();
    if (done > 0 && done % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    const library = libraryFor(old);
    const exact = library ? byPath.get(pathKey(library, old.rel_path)) : undefined;
    const key = archivedFingerprint(old);
    const exactMatches = exact && old.file_size === exact.file_size &&
      Boolean(old.live_photo_rel_path) === Boolean(exact.live_photo_rel_path) &&
      (key ? await verify(exact) === key : await legacyQuickMatch(old, exact));
    const candidates = exact && exactMatches ? [toNumber(exact.id)] : key ? await relocated(old, library, key) : [];
    done++;
    if (done % 32 === 0 && done < total) report(exactRowsToVerify.length + done);
    if (!candidates.length) { missing++; continue; }
    if (candidates.length > 1) { ambiguous++; continue; }
    const target = candidates[0];
    const group = proposals.get(target) ?? [];
    group.push(toNumber(old.id));
    proposals.set(target, group);
  }
  for (const [target, group] of proposals) {
    if (group.length === 1) mediaMap.set(group[0], target);
    else ambiguous += group.length;
  }
  if (total) onProgress?.(total,total);
  return { libraryMap, mediaMap, missing, ambiguous };
}
