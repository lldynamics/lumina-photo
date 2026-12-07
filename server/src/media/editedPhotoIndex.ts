import fsPromises from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { reconcilePeopleIntegrity, syncMediaFts } from '../db/queries.js';
import { computeQuickHash, fileRevision } from './hash.js';
import {
  deleteCachedThumbs,
  generateSmallThumbAndHash,
} from './imagePipeline.js';
import {
  transformFaceBoxes,
  type PhotoTransformOptions,
} from './photoEditor.js';

interface EditedPhotoIndexUpdate {
  media: { id: number; ext: string; durationMs: number | null };
  absPath: string;
  edit: {
    width: number;
    height: number;
    orientation: number;
    fileSize: number;
    mtimeMs: number;
    fullHash: string;
  };
  faceTransform?: PhotoTransformOptions;
}

export async function refreshEditedPhotoIndex(
  db: DatabaseSync,
  cfg: AppConfig,
  { media, absPath, edit, faceTransform }: EditedPhotoIndexUpdate,
  ai?: Pick<AiManager, 'removeMediaVectors'>,
): Promise<void> {
  const { id, ext, durationMs } = media;
  const faces = db.prepare(
    'SELECT id, box_x, box_y, box_w, box_h FROM media_faces WHERE media_id = ?',
  ).all(id);
  const faceIds = faces.map(face => toNumber(face.id));
  const mappedFaces = faceTransform && transformFaceBoxes(faces.map(face => ({
    id: toNumber(face.id),
    boxX: Number(face.box_x),
    boxY: Number(face.box_y),
    boxW: Number(face.box_w),
    boxH: Number(face.box_h),
  })), faceTransform);

  await deleteCachedThumbs(cfg, id, faceIds);
  const [quickHash, thumb, bigStat] = await Promise.all([
    computeQuickHash(absPath, edit.fileSize),
    generateSmallThumbAndHash(cfg, id, absPath, ext, 'photo', durationMs).catch(() => null),
    fsPromises.lstat(absPath, { bigint: true }).catch(() => null),
  ]);
  const indexedFileKey = bigStat?.isFile() ? `${bigStat.dev}:${bigStat.ino}` : null;
  const indexedFileRevision = bigStat?.isFile() ? fileRevision(bigStat) : null;

  const now = new Date().toISOString();
  withTransaction(db, () => {
    if (mappedFaces) {
      const update = db.prepare(
        'UPDATE media_faces SET box_x = ?, box_y = ?, box_w = ?, box_h = ? WHERE id = ?',
      );
      for (const { id, boxX, boxY, boxW, boxH } of mappedFaces.kept) {
        update.run(boxX, boxY, boxW, boxH, id);
      }
      const remove = db.prepare('DELETE FROM media_faces WHERE id = ?');
      for (const id of mappedFaces.droppedIds) remove.run(id);
    } else {
      db.prepare('DELETE FROM media_faces WHERE media_id = ?').run(id);
    }

    db.prepare('DELETE FROM media_embeddings WHERE media_id = ?').run(id);
    db.prepare(`
      UPDATE media_ai_state
      SET clip_done = 0, ocr_done = 0, ocr_text = NULL, updated_at = ?,
          face_done = CASE WHEN ? THEN 0 ELSE face_done END
      WHERE media_id = ?
    `).run(now, mappedFaces ? 0 : 1, id);
    db.prepare(`
      UPDATE media
      SET width = ?, height = ?, orientation = ?, file_size = ?, mtime_ms = ?,
          quick_hash = ?, full_hash = ?, indexed_file_key = COALESCE(?, indexed_file_key),
          indexed_file_revision = COALESCE(?, indexed_file_revision),
          thumbhash = ?, phash = ?, thumb_ready = ?, updated_at = ?
      WHERE id = ?
    `).run(
      edit.width || thumb?.width || 0,
      edit.height || thumb?.height || 0,
      edit.orientation,
      edit.fileSize,
      edit.mtimeMs,
      quickHash,
      edit.fullHash,
      indexedFileKey,
      indexedFileRevision,
      thumb?.thumbhash ?? null,
      thumb?.phash ?? null,
      thumb ? 1 : 0,
      now,
      id,
    );
    syncMediaFts(db, id);
    reconcilePeopleIntegrity(db);
  });
  ai?.removeMediaVectors([id]);
}
