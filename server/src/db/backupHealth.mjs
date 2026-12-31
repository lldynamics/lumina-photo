import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

export function aggregateHealth(db, cutoff) {
  const originals = db.prepare(
    'SELECT COUNT(*) AS "indexed", COALESCE(SUM(file_size+COALESCE(live_photo_size,0)),0) bytes, ' +
    'COUNT(missing_since) missing FROM media WHERE deleted_at IS NULL',
  ).get();
  const receipts = db.prepare(
    "SELECT COUNT(*) FILTER(WHERE status='success' AND backup_verified=1) verified, " +
    "COUNT(*) FILTER(WHERE status='success' AND COALESCE(backup_verified,0)=0) pending, " +
    "COUNT(*) FILTER(WHERE status IN ('failed','partial')) failures, " +
    "MAX(recorded_at) FILTER(WHERE status='success' AND backup_verified=1) lastVerifiedAt " +
    "FROM transfer_history WHERE source='iphone' AND recorded_at>=?",
  ).get(cutoff);
  return { originals, receipts };
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function aggregateBackupCounts(db) {
  return db
    .prepare(
      `
      SELECT
        (SELECT COUNT(*) FROM media WHERE deleted_at IS NULL) AS total_media,
        (SELECT COUNT(*) FROM media WHERE deleted_at IS NULL AND is_favorite = 1) AS favorites,
        (SELECT COUNT(*) FROM media WHERE deleted_at IS NULL AND rating > 0) AS rated,
        (SELECT COUNT(*) FROM albums) AS albums,
        (SELECT COUNT(*) FROM smart_albums) AS smart_albums,
        (SELECT COUNT(*) FROM tags) AS tags,
        (SELECT COUNT(DISTINCT p.id) FROM people p
         JOIN media_faces mf ON mf.person_id = p.id
         JOIN media m ON m.id = mf.media_id WHERE m.deleted_at IS NULL) AS people,
        (SELECT COUNT(*) FROM media_ai_state WHERE ocr_text IS NOT NULL AND TRIM(ocr_text) != '') AS ocr_text_cnt
      `,
    )
    .get();
}

if (parentPort && workerData?.healthDatabase) {
  const db = new DatabaseSync(workerData.healthDatabase, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN');
    parentPort.postMessage(workerData.summary ? aggregateBackupCounts(db) : aggregateHealth(db, workerData.cutoff));
  } finally { db.close(); }
}
