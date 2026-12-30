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

if (parentPort && workerData?.healthDatabase) {
  const db = new DatabaseSync(workerData.healthDatabase, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN');
    parentPort.postMessage(aggregateHealth(db, workerData.cutoff));
  } finally { db.close(); }
}
