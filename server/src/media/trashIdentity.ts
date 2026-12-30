import { debugFallback } from '../services/logger.js';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { statSync, type BigIntStats } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction, toNumber } from '../db/connection.js';
import type { TrashRestoreIssue } from '../types.js';
import { type DigestMismatch, computeQuickHash, fileIdentity } from './hash.js';
import { rootAvailable } from './libraryRoots.js';
import { resolveSafeMediaPath } from './osTrash.js';

function stamp(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
}

type RestoreCheckFailure = Extract<TrashRestoreIssue['reason'], 'missing' | 'changed' | 'unreadable'>;
interface VerifiedRestoreFile {
  rel: string;
  revision: string;
}

function restoreFileError(error: unknown): RestoreCheckFailure {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
}

export async function verifyTrashRestoreFile(root: string, rel: string, expected: {
  hash: string | null;
  size: number | null;
  quickHash?: string | null;
  mtimeMs?: number;
  onMismatch?: (expected: string, observed: BigIntStats) => void;
}): Promise<VerifiedRestoreFile | RestoreCheckFailure> {
  try {
    const file = resolveSafeMediaPath(root, rel);
    const before = await fs.stat(file, { bigint: true });
    if (!before.isFile()) return 'unreadable';
    const revision = stamp(before);
    if (expected.hash) {
      const actual = await fileIdentity(file);
      if (stamp(actual.stat) !== revision) return 'changed';
      if (actual.hash !== expected.hash) {
        expected.onMismatch?.(expected.hash, actual.stat);
        return 'changed';
      }
    } else if (expected.size !== null && Number(before.size) !== expected.size) {
      return 'changed';
    } else if (expected.quickHash) {
      if (await computeQuickHash(file, Number(before.size)) !== expected.quickHash) return 'changed';
    } else {
      if (expected.mtimeMs !== undefined && Math.round(Number(before.mtimeNs) / 1e6) !== expected.mtimeMs) {
        return 'changed';
      }
      await fs.access(file, fs.constants.R_OK);
    }
    return { rel, revision };
  } catch (error) {
    return restoreFileError(error);
  }
}

export function recheckTrashRestoreFile(
  root: string, file: VerifiedRestoreFile,
): RestoreCheckFailure | null {
  try {
    const current = statSync(resolveSafeMediaPath(root, file.rel), { bigint: true });
    return current.isFile() && stamp(current) === file.revision ? null : 'changed';
  } catch (error) {
    return restoreFileError(error);
  }
}

// A normal rescan can reuse a verified measurement. Destructive operations always read the bytes again.
export async function matchesTrashHash(
  db: DatabaseSync, id: number, role: 'primary' | 'motion', file: string,
  expected: string, cachedStamp: unknown, force = false,
) {
  if (!force && cachedStamp && stamp(await fs.stat(file, { bigint: true })) === cachedStamp) return true;
  const current = await fileIdentity(file);
  if (current.hash !== expected) return false;
  db.prepare(`UPDATE trash_fingerprints SET ${role}_stamp=? WHERE media_id=? AND ${role}_hash=?`)
    .run(stamp(current.stat), id, expected);
  return true;
}

interface TrashCandidate {
  id: number;
  library_id: number;
  root_path: string;
  root_identity: string | null;
  rel_path: string;
  file_size: number;
  mtime_ms: number;
  quick_hash: string | null;
  full_hash: string | null;
  live_photo_rel_path: string | null;
  live_photo_size: number | null;
  motion_hash: string | null;
}

export function changedTrashVersion(): never {
  throw Object.assign(new Error('原件或回收站记录已变化，请刷新后重新选择'), { statusCode: 409 });
}

export async function trashMedia(db: DatabaseSync, ids: number[], now: string, assertAccess?: (id: number) => void,
  verifySelection?: () => void, onMismatch?: DigestMismatch, keepers?: ReadonlySet<number>,
  onMarked?: (count: number) => void) {
  // Verify the retained copy just as strictly as the copies being discarded.
  const examined = keepers ? [...ids, ...keepers] : ids;
  const rows = db.prepare(`SELECT m.id,m.library_id,m.rel_path,m.file_size,m.mtime_ms,m.quick_hash,m.full_hash,
    m.live_photo_rel_path,m.live_photo_size,lf.motion_hash,l.root_path,l.root_identity
    FROM media m JOIN libraries l ON l.id=m.library_id LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    WHERE m.id IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL`).all(JSON.stringify(examined)) as unknown as TrashCandidate[];
  if (verifySelection && rows.length !== examined.length) changedTrashVersion();
  const snapshots: Array<{ row: TrashCandidate; primary: string | null; motion: string | null; files: VerifiedRestoreFile[] }> = [];
  for (const row of rows) {
    assertAccess?.(row.id);
    const root = row.root_path;
    let primary = row.full_hash, motion = row.motion_hash;
    const files: VerifiedRestoreFile[] = [];
    if (verifySelection) {
      // Re-read both originals even if the index has a complete key. Check the stamps
      // again inside the transaction after the last asynchronous file read.
      if (!primary || !rootAvailable(root, row.root_identity)) changedTrashVersion();
      const photo = await verifyTrashRestoreFile(root, row.rel_path, {
        hash: primary, size: row.file_size, onMismatch: (hash, stat) => onMismatch?.(row.id, 'primary', hash, stat),
      });
      if (typeof photo === 'string') changedTrashVersion();
      files.push(photo);
      if (row.live_photo_rel_path) {
        if (!motion) changedTrashVersion();
        const companion = await verifyTrashRestoreFile(root, row.live_photo_rel_path, {
          hash: motion, size: row.live_photo_size, onMismatch: (hash, stat) => onMismatch?.(row.id, 'motion', hash, stat),
        });
        if (typeof companion === 'string') changedTrashVersion();
        files.push(companion);
      }
    } else if (rootAvailable(root, row.root_identity)) {
      if (!primary) {
        try {
          const file = resolveSafeMediaPath(root, row.rel_path);
          const current = await fileIdentity(file);
          if (Number(current.stat.size) === row.file_size && Math.round(Number(current.stat.mtimeNs) / 1e6) === row.mtime_ms &&
              (!row.quick_hash || await computeQuickHash(file, row.file_size) === row.quick_hash)) primary = current.hash;
        } catch { /* Offline items may be soft-deleted, but an unverifiable file cannot be purged. */ debugFallback('trashIdentity.verifyPrimary'); }
      }
      if (row.live_photo_rel_path && !motion) {
        try {
          const current = await fileIdentity(resolveSafeMediaPath(root, row.live_photo_rel_path));
          if (Number(current.stat.size) === row.live_photo_size) motion = current.hash;
        } catch { /* The absent companion remains protected. */ debugFallback('trashIdentity.verifyCompanion'); }
      }
    }
    snapshots.push({ row, primary, motion, files });
  }
  return withTransaction(db, () => {
    verifySelection?.();
    const sameRoot = verifySelection && db.prepare('SELECT 1 FROM libraries WHERE id=? AND root_path=? AND root_identity IS ?');
    const mark = db.prepare(`UPDATE media SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL
      AND library_id=? AND rel_path=? AND file_size=? AND mtime_ms=? AND live_photo_rel_path IS ?`);
    const put = db.prepare('INSERT INTO trash_fingerprints(media_id,primary_hash,motion_hash,had_motion,operation_id) VALUES(?,?,?,?,?)');
    const operationId = randomUUID();
    const mediaIds: number[] = [];
    for (const {row, primary, motion, files} of snapshots) {
      assertAccess?.(row.id);
      if (sameRoot && (!sameRoot.get(row.library_id, row.root_path, row.root_identity) ||
          !rootAvailable(row.root_path, row.root_identity) ||
          files.some(file => recheckTrashRestoreFile(row.root_path, file)))) changedTrashVersion();
      if (keepers?.has(row.id)) {
        if (!db.prepare('SELECT 1 FROM media WHERE id=? AND library_id=? AND rel_path=? AND live_photo_rel_path IS ?')
          .get(row.id,row.library_id,row.rel_path,row.live_photo_rel_path)) changedTrashVersion();
        continue;
      }
      if (!mark.run(now,now,row.id,row.library_id,row.rel_path,row.file_size,row.mtime_ms,row.live_photo_rel_path).changes) continue;
      put.run(row.id,primary,motion,Number(row.live_photo_rel_path != null),operationId);
      mediaIds.push(row.id);
    }
    if (verifySelection && mediaIds.length !== ids.length) changedTrashVersion();
    onMarked?.(mediaIds.length);
    return {mediaIds, operationId};
  });
}

export function detachTrashedRecord(db: DatabaseSync, id: number, rel: string) {
  return withTransaction(db, () => {
    // Reserve a separate catalog key so that a replacement gets its own ID and curation.
    const parked = '.lumina-detached/' + id;
    const res = db.prepare('UPDATE media SET rel_path=?,live_photo_rel_path=NULL,missing_since=? WHERE id=? AND rel_path=? AND deleted_at IS NOT NULL')
      .run(parked,new Date().toISOString(),id,rel);
    if (res.changes) db.prepare(`INSERT INTO trash_fingerprints(media_id,had_motion,detached) VALUES(?,0,1)
      ON CONFLICT(media_id) DO UPDATE SET detached=1`).run(id);
    return toNumber(res.changes) > 0;
  });
}
