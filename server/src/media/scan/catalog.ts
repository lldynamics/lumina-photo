import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber, withTransaction } from '../../db/connection.js';
import { COMPLETE_QUICK_HASH_MAX_BYTES } from '../hash.js';
import type { ExistingMediaSummary, PendingUpsert, ScanSession } from './types.js';

export function loadScanCatalog(db: DatabaseSync, libraryId: number, scopedFiles?: string[]) {
  const existingRows = db
    .prepare(
      `
      SELECT id, rel_path, folder_path, filename, file_size, media.mtime_ms, indexed_file_key, indexed_file_revision, created_at, live_split, legacy_date_check,
             quick_hash, full_hash, live_photo_rel_path, live_photo_size, deleted_at, missing_since, updated_at,
             lf.motion_hash, lf.mtime_ms AS motion_mtime, lf.file_revision AS motion_revision,
             CASE WHEN full_hash IS NULL AND file_size > ${COMPLETE_QUICK_HASH_MAX_BYTES}
               THEN EXISTS(SELECT 1 FROM media_faces WHERE media_id=media.id) END AS needs_face_hash
      FROM media LEFT JOIN live_fingerprints lf ON lf.media_id=media.id
      WHERE library_id = ? ${scopedFiles ? 'AND rel_path IN (SELECT value FROM json_each(?))' : ''}
      `,
    )
    .iterate(
      ...(scopedFiles ? [libraryId, JSON.stringify(scopedFiles)] : [libraryId]),
    ) as Iterable<{
    id: number | bigint;
    rel_path: string;
    folder_path: string;
    filename: string;
    file_size: number | bigint;
    mtime_ms: number | bigint;
    quick_hash: string | null;
    full_hash: string | null;
    needs_face_hash: number | null;
    live_photo_rel_path: string | null;
    live_photo_size: number | bigint | null;
    deleted_at: string | null;
    missing_since: string | null;
    updated_at: string;
    motion_hash: string | null;
    motion_mtime: number | null;
    motion_revision: string | null;
    indexed_file_key: string | null;
    indexed_file_revision: string | null;
    created_at: string;
    live_split: number;
    legacy_date_check: number;
  }>;

  const existingMap = new Map<string, ExistingMediaSummary>();
  const previouslyMissing: ExistingMediaSummary[] = [];
  const needsFaceHash = new Set<number>();

  for (const r of existingRows) {
    const row: ExistingMediaSummary = {
      id: toNumber(r.id),
      relPath: r.rel_path,
      folderPath: r.folder_path,
      filename: r.filename,
      fileSize: toNumber(r.file_size),
      mtimeMs: toNumber(r.mtime_ms),
      quickHash: r.quick_hash,
      fullHash: r.full_hash,
      fileKey: r.indexed_file_key,
      fileRevision: r.indexed_file_revision,
      createdAt: r.created_at,
      liveSplit: Boolean(r.live_split),
      legacyDateCheck: Boolean(r.legacy_date_check),
      motionHash: r.motion_hash,
      motionMtime: r.motion_mtime,
      motionRevision: r.motion_revision,
      livePhotoRelPath: r.live_photo_rel_path,
      livePhotoSize: r.live_photo_size === null ? null : toNumber(r.live_photo_size),
      deletedAt: r.deleted_at,
      missingSince: r.missing_since,
      updatedAt: r.updated_at,
    };
    if (r.needs_face_hash) needsFaceHash.add(row.id);
    if (row.missingSince !== null) previouslyMissing.push(row);
    existingMap.set(row.relPath, row);
  }
  return { existingMap, previouslyMissing, needsFaceHash };
}

export type ScanCatalog = ReturnType<typeof loadScanCatalog>;

export function findMissingMedia(
  scan: ScanSession,
  { existingMap, previouslyMissing }: ScanCatalog,
  failedDirs: string[],
  seenRelPaths: Set<string>,
  pendingUpserts: PendingUpsert[],
  deferredRelPaths?: ReadonlySet<string>,
) {
  const { db, libraryId, rootPath } = scan;
  const isInsideFailedDir = (folderPath: string): boolean => {
    if (failedDirs.length === 0) return false;
    return failedDirs.some((fd) => folderPath === fd || folderPath.startsWith(`${fd}/`));
  };
  const changedIds = new Set(pendingUpserts.map((item) => item.existingId));
  if (previouslyMissing.length > 0) {
    const clear = db.prepare(`UPDATE media SET missing_since = NULL
      WHERE id = ? AND library_id = ? AND rel_path = ? AND missing_since = ?`);
    withTransaction(db, () => {
      for (const row of previouslyMissing) {
        // A deferred pair was seen on disk but has yet to prove it is intact.
        if (deferredRelPaths?.has(row.relPath)) continue;
        if (!changedIds.has(row.id) && seenRelPaths.has(row.relPath))
          clear.run(row.id, libraryId, row.relPath, row.missingSince);
      }
    });
  }

  // Identify missing rows on disk (excluding unreadable subdirectories)
  const missingById = new Map<number, ExistingMediaSummary>();
  const missingBySignature = new Map<string, ExistingMediaSummary[]>();

  const existingRowsById = new Map([...existingMap.values()].map((row) => [row.id, row]));
  if (fs.existsSync(rootPath)) {
    for (const [relPath, row] of existingMap.entries()) {
      const present = seenRelPaths.has(relPath);
      if ((present && !changedIds.has(row.id)) || isInsideFailedDir(row.folderPath)) continue;
      if (!present) missingById.set(row.id, row);
      if (row.quickHash && !row.deletedAt) {
        const sig = `${row.fileSize}:${row.quickHash}`;
        const list = missingBySignature.get(sig) ?? [];
        list.push(row);
        missingBySignature.set(sig, list);
      }
    }
  }
  return { missingById, missingBySignature, existingRowsById };
}

export type MissingMedia = ReturnType<typeof findMissingMedia>;
