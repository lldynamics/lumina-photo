import { toNumber, withTransaction } from '../../db/connection.js';
import {
  insertMediaRecord,
  reconcilePeopleIntegrity,
  syncMediaFtsBatch,
} from '../../db/queries.js';
import { clearDeletedFoldersForActiveWrite } from '../folderAlbums.js';
import { fileMtimeMs } from '../hash.js';
import type { extractMediaMetadata } from '../metadata.js';
import type { ExistingMediaSummary, PendingUpsert, ScanSession } from './types.js';

interface VerifiedAsset {
  item: PendingUpsert;
  quickHash: string | null;
  meta: Awaited<ReturnType<typeof extractMediaMetadata>>;
  revision: string;
}

// Compile once per scan. The returned function may not yield: the caller just
// verified each file and must commit the same revisions before other JS runs.
export function prepareBatchCommit(
  scan: ScanSession,
  existingRowsById: Map<number, ExistingMediaSummary>,
) {
  const { db, libraryId, stillMounted } = scan;
  // Preserve user-corrected manual dates (`time_source = 'manual'`) on mtime updates!
  const updateStmt = db.prepare(`
    UPDATE media SET
      folder_path = ?, filename = ?, ext = ?, media_type = ?, mime_type = ?,
      file_size = ?, mtime_ms = ?, quick_hash = ?, full_hash = NULL, missing_since = NULL,
      taken_at = CASE WHEN time_source = 'manual' THEN taken_at ELSE ? END,
      taken_at_ts = CASE WHEN time_source = 'manual' THEN taken_at_ts ELSE ? END,
      month_bucket = CASE WHEN time_source = 'manual' THEN month_bucket ELSE ? END,
      day_bucket = CASE WHEN time_source = 'manual' THEN day_bucket ELSE ? END,
      time_source = CASE WHEN time_source = 'manual' THEN 'manual' ELSE ? END,
      width = ?, height = ?,
      orientation = ?, duration_ms = ?, thumb_ready = 0, thumbhash = NULL, phash = NULL,
      live_photo_rel_path = ?, live_photo_size = ?, camera_make = ?, camera_model = ?,
      lens_model = ?, focal_length = ?, aperture = ?, shutter_speed = ?, iso = ?,
      video_codec = ?, audio_codec = ?, gps_lat = ?, gps_lng = ?,
      location_name = CASE WHEN manual_location THEN location_name ELSE COALESCE(?, location_name) END,
      is_screenshot = ?, is_hdr = ?, updated_at = ?, indexed_file_key = ?, indexed_file_revision = ?, legacy_date_check = 0
    WHERE id = ? AND library_id = ? AND rel_path = ? AND updated_at = ? AND deleted_at IS NULL
  `);
  const pathTaken = db.prepare('SELECT 1 FROM media WHERE library_id = ? AND rel_path = ?');
  return function commitBatch(verifiedExtracted: VerifiedAsset[]) {
    const nowIso = new Date().toISOString();
    const updatedExistingIds: number[] = [];
    const insertedIds: number[] = [];
    const activeFolders = new Set<string>();
    const staleFaceIdsByMedia = new Map<number, number[]>();

    if (!stillMounted()) return;
    withTransaction(db, () => {
      const selFaceIdsStmt = db.prepare('SELECT id FROM media_faces WHERE media_id = ?');
      const delFacesStmt = db.prepare('DELETE FROM media_faces WHERE media_id = ?');
      const delEmbedStmt = db.prepare('DELETE FROM media_embeddings WHERE media_id = ?');
      const resetAiStmt = db.prepare(
        `
        UPDATE media_ai_state
        SET clip_done = 0, face_done = 0, ocr_done = 0, ocr_text = NULL, updated_at = ?
        WHERE media_id = ?
        `,
      );

      for (const { item, quickHash, meta, revision } of verifiedExtracted) {
        const f = item.file;
        const mtimeMs = Math.round(fileMtimeMs(f.stat));
        if (item.existingId === null) {
          // BEGIN IMMEDIATE serializes this check with the insert. A newer
          // import wins its path without rolling back unrelated siblings.
          if (pathTaken.get(libraryId, f.relPath)) continue;
          insertedIds.push(
            insertMediaRecord(db, {
              ...meta,
              libraryId,
              relPath: f.relPath,
              folderPath: f.folderPath,
              filename: f.filename,
              ext: f.classified.ext,
              mediaType: f.classified.mediaType,
              mimeType: f.classified.mimeType,
              fileSize: Number(f.stat.size),
              mtimeMs,
              quickHash,
              livePhotoRelPath: f.livePhotoRelPath,
              livePhotoSize: f.livePhotoSize,
              isScreenshot: f.classified.isScreenshot ? 1 : 0,
              indexedFileKey: `${f.stat.dev}:${f.stat.ino}`,
              indexedFileRevision: revision,
              createdAt: nowIso,
              updatedAt: nowIso,
            }),
          );
          if (f.folderPath) activeFolders.add(f.folderPath);
          scan.progress.newFiles++;
        } else {
          const previous = existingRowsById.get(item.existingId);
          if (!previous) continue;
          const changed = updateStmt.run(
            f.folderPath,
            f.filename,
            f.classified.ext,
            f.classified.mediaType,
            f.classified.mimeType,
            Number(f.stat.size),
            mtimeMs,
            quickHash,
            meta.takenAt,
            meta.takenAtTs,
            meta.monthBucket,
            meta.dayBucket,
            meta.timeSource,
            meta.width,
            meta.height,
            meta.orientation,
            meta.durationMs,
            f.livePhotoRelPath,
            f.livePhotoSize,
            meta.cameraMake,
            meta.cameraModel,
            meta.lensModel,
            meta.focalLength,
            meta.aperture,
            meta.shutterSpeed,
            meta.iso,
            meta.videoCodec,
            meta.audioCodec,
            meta.gpsLat,
            meta.gpsLng,
            meta.locationName,
            f.classified.isScreenshot ? 1 : 0,
            meta.isHDR == null ? null : Number(meta.isHDR),
            nowIso,
            `${f.stat.dev}:${f.stat.ino}`,
            revision,
            item.existingId,
            libraryId,
            f.relPath,
            previous.updatedAt,
          );
          if (!changed.changes) continue;
          const fids = selFaceIdsStmt.all(item.existingId).map((r) => toNumber(r.id));
          if (fids.length) staleFaceIdsByMedia.set(item.existingId, fids);
          delFacesStmt.run(item.existingId);
          delEmbedStmt.run(item.existingId);
          resetAiStmt.run(nowIso, item.existingId);
          if (!f.livePhotoRelPath) {
            db.prepare('DELETE FROM live_fingerprints WHERE media_id = ?').run(item.existingId);
          }
          if (f.folderPath) activeFolders.add(f.folderPath);
          updatedExistingIds.push(item.existingId);
          scan.progress.updatedFiles++;
        }
      }
      for (const folderPath of activeFolders) {
        clearDeletedFoldersForActiveWrite(db, libraryId, folderPath);
      }
      syncMediaFtsBatch(db, [...insertedIds, ...updatedExistingIds]);
      if (updatedExistingIds.length > 0) {
        reconcilePeopleIntegrity(db);
      }
    });
    return { updatedExistingIds, staleFaceIdsByMedia };
  };
}
