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

type FaceBox = { id: number; boxX: number; boxY: number; boxW: number; boxH: number };

// Faces detected after the first edit have no master coordinates yet. Undo
// crop, flips and rotation in reverse order to recover a box on the master.
function originalBox(face: FaceBox, history: PhotoTransformOptions[]): FaceBox {
  let { boxX: x, boxY: y, boxW: w, boxH: h } = face;
  for (let i = history.length - 1; i >= 0; i--) {
    const { crop, flipH, flipV, rotate } = history[i];
    if (crop) [x, y, w, h] = [crop.x + x * crop.width, crop.y + y * crop.height, w * crop.width, h * crop.height];
    if (flipH) x = 1 - x - w;
    if (flipV) y = 1 - y - h;
    if (rotate === 90) [x, y, w, h] = [y, 1 - x - w, h, w];
    if (rotate === 180) [x, y] = [1 - x - w, 1 - y - h];
    if (rotate === 270) [x, y, w, h] = [1 - y - h, x, h, w];
  }
  return { id: face.id, boxX: x, boxY: y, boxW: w, boxH: h };
}

function updateFaceGeometry(db: DatabaseSync, id: number, transform?: PhotoTransformOptions) {
  const geometry = db.prepare('SELECT transforms FROM edit_geometry WHERE media_id=?').get(id);
  const history: PhotoTransformOptions[] = geometry ? JSON.parse(String(geometry.transforms)) : [];
  const faces = db.prepare(`SELECT id, box_x AS boxX, box_y AS boxY, box_w AS boxW, box_h AS boxH
    FROM media_faces WHERE media_id=?`).all(id) as FaceBox[];
  const update = db.prepare('UPDATE media_faces SET box_x=?,box_y=?,box_w=?,box_h=? WHERE id=? AND media_id=?');
  if (transform) {
    if (geometry) {
      const remember = db.prepare(`INSERT OR IGNORE INTO edit_face_origins (media_id,face_id,box_x,box_y,box_w,box_h)
        VALUES (?,?,?,?,?,?)`);
      for (const face of faces) {
        const box = originalBox(face, history);
        remember.run(id, face.id, box.boxX, box.boxY, box.boxW, box.boxH);
      }
      db.prepare('UPDATE edit_geometry SET transforms=? WHERE media_id=?').run(JSON.stringify([...history, transform]), id);
    }
    const mapped = transformFaceBoxes(faces, transform);
    for (const face of mapped.kept) update.run(face.boxX, face.boxY, face.boxW, face.boxH, face.id, id);
    const archive = db.prepare(`UPDATE edit_face_origins SET (person_id,confidence,embedding,created_at) =
      (SELECT person_id,confidence,embedding,created_at FROM media_faces WHERE id=face_id AND media_id=edit_face_origins.media_id)
      WHERE media_id=? AND face_id=?`);
    const remove = db.prepare('DELETE FROM media_faces WHERE media_id=? AND id=?');
    for (const faceId of mapped.droppedIds) {
      archive.run(id, faceId);
      remove.run(id, faceId);
    }
    return;
  }
  // Prefer the original box over inverse mapping (a crop can clip part of it).
  // Keep the most recent assignment on every face still present in the edit.
  const originals = new Map(db.prepare(`SELECT face_id AS id,box_x AS boxX,box_y AS boxY,box_w AS boxW,box_h AS boxH
    FROM edit_face_origins WHERE media_id=?`).all(id).map(row => [Number(row.id), row as FaceBox]));
  for (const face of faces) {
    const box = originals.get(face.id) ?? originalBox(face, history);
    update.run(box.boxX, box.boxY, box.boxW, box.boxH, face.id, id);
  }
  // Negative keys represent cropped faces restored from another catalog.
  // Allocate fresh local IDs for them, keeping known local IDs intact.
  db.prepare(`INSERT INTO media_faces (id,media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at)
    SELECT CASE WHEN face_id > 0 THEN face_id END,media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at FROM edit_face_origins
    WHERE media_id=? AND embedding IS NOT NULL`).run(id);
  db.prepare('DELETE FROM edit_originals WHERE media_id=?').run(id);
}

export async function refreshEditedPhotoIndex(
  db: DatabaseSync,
  cfg: AppConfig,
  { media, absPath, edit, faceTransform }: EditedPhotoIndexUpdate,
  ai?: Pick<AiManager, 'removeMediaVectors'>,
): Promise<void> {
  const { id, ext, durationMs } = media;
  const faceIds = db.prepare('SELECT id FROM media_faces WHERE media_id = ?').all(id).map(face => toNumber(face.id));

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
    updateFaceGeometry(db, id, faceTransform);

    db.prepare('DELETE FROM media_embeddings WHERE media_id = ?').run(id);
    db.prepare(`
      UPDATE media_ai_state
      SET clip_done = 0, ocr_done = 0, ocr_text = NULL, updated_at = ?,
          face_done = CASE WHEN ? THEN 0 ELSE face_done END
      WHERE media_id = ?
    `).run(now, faceTransform ? 0 : 1, id);
    db.prepare(`
      UPDATE media
      SET width = ?, height = ?, orientation = ?, file_size = ?, mtime_ms = ?, is_hdr = NULL,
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
