import fsPromises from 'node:fs/promises';
import { toNumber, withTransaction } from '../../db/connection.js';
import { reconcilePeopleIntegrity } from '../../db/queries.js';
import { fileMtimeMs, fileRevision } from '../hash.js';
import { deleteCachedThumbs } from '../imagePipeline.js';
import { type DiscoveredFile, isConfirmedAbsentAsync, mapWithConcurrency } from '../libraryWalk.js';
import type {
  ExistingMediaSummary,
  PairedDiscoveredFile,
  PendingLivePair,
  ScanSession,
} from './types.js';

export async function updateLivePairs(
  scan: ScanSession,
  changedMotions: PairedDiscoveredFile[],
  pendingPairs: PendingLivePair[],
  canAbsorbMovie: (id: number, owner: number) => boolean,
) {
  const { db, cfg, libraryId, stillMounted } = scan;
  if (!stillMounted()) return;
  if (changedMotions.length) {
    const remember =
      db.prepare(`INSERT OR REPLACE INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision)
      SELECT id,?,?,? FROM media WHERE library_id=? AND rel_path=? AND live_photo_rel_path=?
        AND deleted_at IS NULL AND indexed_file_revision=?`);
    withTransaction(db, () => {
      for (const f of changedMotions)
        remember.run(
          f.motionHash!,
          f.motionMtime!,
          f.motionRevision!,
          libraryId,
          f.relPath,
          f.livePhotoRelPath,
          fileRevision(f.stat),
        );
    });
  }
  if (pendingPairs.length) {
    const intact = async (file: DiscoveredFile) => {
      const current = await fsPromises.lstat(file.absPath, { bigint: true }).catch(() => null);
      return current?.isFile() && fileRevision(current) === fileRevision(file.stat);
    };
    const checkedPairs = await mapWithConcurrency(pendingPairs, 8, async (pair) =>
      (await intact(pair.photo)) && (await intact(pair.movie)) ? pair : null,
    );
    if (scan.stopped() || !stillMounted()) return;
    const absorbed: number[] = [];
    const find = db.prepare(`SELECT id FROM media WHERE library_id=? AND rel_path=?
      AND indexed_file_revision=? AND deleted_at IS NULL`);
    const link = db.prepare(`UPDATE media SET live_photo_rel_path=?, live_photo_size=?, updated_at=?
      WHERE id=? AND media_type='photo' AND (live_photo_rel_path IS NULL OR live_photo_rel_path=?) AND live_split=0`);
    const remember = db.prepare(
      `INSERT OR REPLACE INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(?,?,?,?)`,
    );
    const remove = db.prepare('DELETE FROM media WHERE id=?');
    const removeFts = db.prepare('DELETE FROM media_fts WHERE rowid=?');
    withTransaction(db, () => {
      for (const pair of checkedPairs) {
        if (!pair) continue;
        const { photo, movie, movieId, motionHash } = pair;
        const primary = find.get(libraryId, photo.relPath, fileRevision(photo.stat));
        const companion = find.get(libraryId, movie.relPath, fileRevision(movie.stat));
        if (
          !primary ||
          toNumber(companion?.id) !== movieId ||
          !canAbsorbMovie(movieId, toNumber(primary.id))
        )
          continue;
        const linked = link.run(
          movie.relPath,
          Number(movie.stat.size),
          new Date().toISOString(),
          primary.id,
          movie.relPath,
        );
        if (!linked.changes) continue;
        remember.run(primary.id, motionHash, fileMtimeMs(movie.stat), fileRevision(movie.stat));
        remove.run(movieId);
        removeFts.run(movieId);
        absorbed.push(movieId);
        scan.progress.updatedFiles++;
      }
    });
    if (absorbed.length) {
      await Promise.all(absorbed.map((id) => deleteCachedThumbs(cfg, id)));
      scan.mediaRemoved(absorbed);
    }
  }
  return true;
}

export async function markOrPruneMissing(
  scan: ScanSession,
  missingById: Map<number, ExistingMediaSummary>,
  seenRelPaths: Set<string>,
  canPrune: boolean,
  isSuppressed: () => boolean,
) {
  const { db, cfg, libraryId, rootPath, stillMounted } = scan;
  const prunedFaceIdsByMedia = new Map<number, number[]>();
  let missingCount = 0;
  // Folder transfers may temporarily hide the source while its catalog path is still current.
  if (missingById.size > 0 && !isSuppressed()) {
    // Check missing files asynchronously in parallel outside SQLite's write lock, then commit in bounded chunks.
    const missingRows = Array.from(missingById.values());
    const realRoot = await fsPromises.realpath(rootPath).catch(() => null);
    if (!realRoot) return;
    const confirmedMissing = (
      await mapWithConcurrency(missingRows, 16, async (row) =>
        (await isConfirmedAbsentAsync(rootPath, realRoot, row.relPath, seenRelPaths)) ? row : null,
      )
    ).filter((r): r is ExistingMediaSummary => r !== null);

    const unchanged = db.prepare(`SELECT 1 FROM media
      WHERE id = ? AND library_id = ? AND rel_path = ? AND file_size = ? AND mtime_ms = ?
        AND updated_at = ? AND deleted_at IS ? AND missing_since IS ?`);
    const mark = db.prepare(
      'UPDATE media SET missing_since = ? WHERE id = ? AND missing_since IS NULL',
    );
    const selFaceIdsStmt = db.prepare('SELECT id FROM media_faces WHERE media_id = ?');
    const delStmt = db.prepare('DELETE FROM media WHERE id = ?');
    const delFtsStmt = db.prepare('DELETE FROM media_fts WHERE rowid = ?');
    const now = new Date().toISOString();
    const MISSING_TX_CHUNK = 200;
    for (let off = 0; off < confirmedMissing.length; off += MISSING_TX_CHUNK) {
      if (isSuppressed() || !stillMounted()) break;
      const chunk = confirmedMissing.slice(off, off + MISSING_TX_CHUNK);
      withTransaction(db, () => {
        if (isSuppressed()) return;
        let chunkPruned = 0;
        for (const row of chunk) {
          // The disk walk yielded to file and curation operations. Check the exact
          // catalog revision inside the same transaction as the mark or deletion.
          if (
            !unchanged.get(
              row.id,
              libraryId,
              row.relPath,
              row.fileSize,
              row.mtimeMs,
              row.updatedAt,
              row.deletedAt,
              row.missingSince,
            )
          )
            continue;

          if (!canPrune || row.missingSince === null) {
            if (row.missingSince === null) mark.run(now, row.id);
            missingCount++;
            continue;
          }

          const faceIds = selFaceIdsStmt.all(row.id).map((face) => toNumber(face.id));
          if (!delStmt.run(row.id).changes) continue;
          delFtsStmt.run(row.id);
          prunedFaceIdsByMedia.set(row.id, faceIds);
          chunkPruned++;
        }
        if (chunkPruned > 0) reconcilePeopleIntegrity(db);
      });
    }
  }
  if (missingCount > 0) {
    scan.progress.message = `有 ${missingCount} 个原文件暂不可用，已保留整理记录`;
  }
  if (prunedFaceIdsByMedia.size > 0) {
    scan.progress.removedFiles += prunedFaceIdsByMedia.size;
    await Promise.all(
      Array.from(prunedFaceIdsByMedia, ([id, faceIds]) => deleteCachedThumbs(cfg, id, faceIds)),
    );
    scan.mediaRemoved(Array.from(prunedFaceIdsByMedia.keys()));
  }
  return true;
}
