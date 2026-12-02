import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from './connection.js';
import { COMPLETE_QUICK_HASH_MAX_BYTES, computeQuickHash, fileIdentity, fileMtimeMs, fileRevision } from '../media/hash.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';

type Row = Record<string, unknown>;
const rootKey = (root: string) => {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
};

const backupHashes = new Map<string, { stamp: string; quickHash: string; hash: string }>();
const MAX_BACKUP_HASHES = 200_000;

export async function snapshotPrimaryHash(row: Row, signal?: AbortSignal): Promise<string | null> {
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
      if (row.indexed_file_revision !== stamp) return null;
    } else if (size > COMPLETE_QUICK_HASH_MAX_BYTES) {
      // Older rows only provide their original indexing time as revision evidence.
      const indexedAt = Date.parse(String(row.created_at));
      if (!Number.isFinite(indexedAt) || current.ctimeMs > BigInt(indexedAt)) return null;
    }
    const key = String(row.root_identity) + '\0' + file;
    // On coarse filesystems a recent write can share the same ctime as the cached revision.
    const cacheable = Date.now() - Number(current.ctimeMs) > 2000;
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

async function fingerprint(row: Row) {
  try {
    const root = String(row.root_path);
    if (!rootAvailable(root, row.root_identity)) return null;
    const primary = (await fileIdentity(resolveSafeMediaPath(root, String(row.rel_path)))).hash;
    const motion = row.live_photo_rel_path
      ? (await fileIdentity(resolveSafeMediaPath(root, String(row.live_photo_rel_path)))).hash : null;
    if (!rootAvailable(root, row.root_identity)) return null;
    return { primary, motion };
  } catch { return null; }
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

export async function matchBackupMedia(db: DatabaseSync, oldLibraries: Row[], oldMedia: Row[],
  plannedMotions: ReadonlyMap<number, Row> = new Map(),
) {
  const libraries = db.prepare('SELECT id, stable_id, root_path FROM libraries').all();
  const libraryMap = new Map<number, number>();
  for (const lib of oldLibraries) {
    const byIdentity = libraries.find(r => lib.stable_id && r.stable_id === lib.stable_id);
    const byRoot = libraries.filter(r => rootKey(String(r.root_path)) === rootKey(String(lib.root_path)));
    const target = byIdentity ?? (byRoot.length === 1 ? byRoot[0] : null);
    if (target) libraryMap.set(toNumber(lib.id), toNumber(target.id));
  }
  if (!oldMedia.length) return { libraryMap, mediaMap: new Map<number, number>(), missing: 0, ambiguous: 0 };
  const live = db.prepare(`SELECT m.id, library_id, rel_path, file_size, mtime_ms, quick_hash, full_hash,
    live_photo_rel_path, live_photo_size, l.root_path, l.root_identity FROM media m JOIN libraries l
    ON l.id=m.library_id WHERE deleted_at IS NULL`).all().flatMap(row => {
    const motion = plannedMotions.get(toNumber(row.id));
    return motion ? [{ ...row, live_photo_rel_path: null, live_photo_size: null }, motion] : [row];
  });
  const byPath = new Map<string, Row>();
  const bySize = new Map<number, Row[]>();
  const verified = new Map<number, Awaited<ReturnType<typeof fingerprint>>>();
  const pathKey = (lib: number, rel: unknown) => JSON.stringify([lib, rel]);
  for (const row of live) {
    byPath.set(pathKey(toNumber(row.library_id), row.rel_path), row);
    const size = toNumber(row.file_size);
    const group = bySize.get(size) ?? [];
    group.push(row);
    bySize.set(size, group);
  }
  async function matches(old: Row, row: Row, exact: boolean) {
    if (old.file_size !== row.file_size || Boolean(old.live_photo_rel_path) !== Boolean(row.live_photo_rel_path)) return false;
    if (old.fingerprint_id != null) {
      // Earlier snapshots could contain a conflicting fingerprint from bytes read after indexing.
      const primary = old.full_hash || old.primary_hash;
      const motion = old.live_photo_rel_path ? old.indexed_motion_hash || old.motion_hash : null;
      if (!primary || (old.live_photo_rel_path && !motion)) return false;
      const id = toNumber(row.id);
      if (!verified.has(id)) verified.set(id, await fingerprint(row));
      const actual = verified.get(id);
      return actual?.primary === primary && actual?.motion === motion;
    }
    // Legacy snapshots cannot establish the identity of a motion track from its byte count.
    if (old.live_photo_rel_path) return false;
    if (old.full_hash) {
      const id = toNumber(row.id);
      if (!verified.has(id)) verified.set(id, await fingerprint(row));
      return verified.get(id)?.primary === old.full_hash;
    }
    if (!exact || toNumber(row.file_size) > COMPLETE_QUICK_HASH_MAX_BYTES || !old.quick_hash) return false;
    if (!rootAvailable(String(row.root_path), row.root_identity)) return false;
    if (row.quick_hash && old.quick_hash !== row.quick_hash) return false;
    try {
      const file = resolveSafeMediaPath(String(row.root_path), String(row.rel_path));
      const stat = await fs.promises.stat(file);
      if (stat.size !== row.file_size) return false;
      return old.quick_hash === await computeQuickHash(file, stat.size);
    } catch { return false; }
  }

  const proposals = new Map<number, number[]>();
  let missing = 0, ambiguous = 0;
  for (const old of oldMedia) {
    const library = libraryMap.get(toNumber(old.library_id));
    const exact = library ? byPath.get(pathKey(library, old.rel_path)) : undefined;
    const candidates: Row[] = [];
    if (exact && await matches(old, exact, true)) candidates.push(exact);
    else if (old.primary_hash || old.full_hash) {
      for (const row of bySize.get(toNumber(old.file_size)) ?? []) {
        if (row === exact || (library && toNumber(row.library_id) !== library)) continue;
        if (old.quick_hash && row.quick_hash && old.quick_hash !== row.quick_hash && !old.full_hash) continue;
        if (await matches(old, row, false)) candidates.push(row);
        if (candidates.length === 2) break;
      }
    }
    if (!candidates.length) { missing++; continue; }
    if (candidates.length > 1) { ambiguous++; continue; }
    const target = toNumber(candidates[0].id);
    const group = proposals.get(target) ?? [];
    group.push(toNumber(old.id));
    proposals.set(target, group);
  }
  const mediaMap = new Map<number, number>();
  for (const [target, group] of proposals) {
    if (group.length === 1) mediaMap.set(group[0], target);
    else ambiguous += group.length;
  }
  return { libraryMap, mediaMap, missing, ambiguous };
}
