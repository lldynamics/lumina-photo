import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { workerData } from 'node:worker_threads';
import { dropCatalogArtifacts } from './catalogArtifacts.mjs';
import { tagLibraryScopes } from './backupTagScope.mjs';

const { source, snapshot, metadata, version } = workerData;
if (source) {
  const live = new DatabaseSync(source, { readOnly: true });
  try {
    live.exec('PRAGMA busy_timeout=5000');
    live.prepare('VACUUM INTO ?').run(snapshot);
  } finally {
    live.close();
  }
}

const db = new DatabaseSync(snapshot);
try {
  db.exec('PRAGMA foreign_keys=ON; BEGIN;');
  dropCatalogArtifacts(db);
  // Capture only anonymous identity and visibility evidence before removing
  // users (which cascades to tag_accounts) and folder passwords.
  if (db.prepare('PRAGMA user_version').get().user_version !== 5) throw new Error('备份数据库版本不兼容');
  {
    db.exec(`
      DROP TABLE IF EXISTS backup_tag_accounts;
      DROP TABLE IF EXISTS backup_tag_libraries;
      DROP TABLE IF EXISTS backup_tag_privacy;
      CREATE TABLE backup_tag_accounts AS SELECT user_id,uid FROM tag_accounts
        WHERE EXISTS (SELECT 1 FROM tags WHERE space='personal:' || user_id);
      CREATE TABLE backup_tag_libraries(library_id INTEGER PRIMARY KEY, stable_id TEXT, audience TEXT, restricted INTEGER);
      CREATE TABLE backup_tag_privacy AS SELECT library_id,folder_path,is_excluded,
        lock_passcode_hash IS NOT NULL AS locked FROM folder_privacy
        WHERE lock_passcode_hash IS NOT NULL OR is_excluded=1;
    `);
    const save = db.prepare('INSERT INTO backup_tag_libraries VALUES (?,?,?,?)');
    for (const [id, scope] of tagLibraryScopes(db)) save.run(id, scope.stableId, scope.audience, Number(scope.restricted));
  }
  db.exec(`
    DELETE FROM media_embeddings;
    DELETE FROM import_receipts;
    DELETE FROM transfer_history;
    DELETE FROM mobile_state;
    DELETE FROM pick_drafts;
    DELETE FROM family_albums;
    DELETE FROM folder_move_journal;
    DELETE FROM superseded_edits;
    DELETE FROM user_sessions;
    DELETE FROM audit_logs;
    DELETE FROM users;
    DELETE FROM shares;
    DELETE FROM revoked_sessions;
    DELETE FROM folder_unlock_generations;
    DELETE FROM trash_fingerprints;
    DELETE FROM purge_receipts;
    DELETE FROM ingest_runs;
    DELETE FROM ingest_watchers;
    UPDATE folder_privacy SET lock_passcode_hash = NULL, lock_updated_at = NULL;
    DELETE FROM folder_privacy WHERE is_excluded = 0;
    DELETE FROM app_settings
    WHERE key IN ('admin_passcode_hash', 'admin_require_on_loopback', 'admin_username', 'admin_setup_pending')
       OR key LIKE 'snapshot_%'
       OR key LIKE '%passcode%'
       OR key LIKE '%secret%'
       OR key LIKE '%session%';
    COMMIT;
    VACUUM;
    DROP TABLE IF EXISTS backup_fingerprints;
    CREATE TABLE backup_fingerprints(media_id INTEGER PRIMARY KEY, primary_hash TEXT, motion_hash TEXT);
    INSERT INTO backup_fingerprints(media_id) SELECT m.id FROM media m JOIN libraries l ON l.id=m.library_id
    WHERE m.deleted_at IS NULL AND
    (m.live_photo_rel_path IS NOT NULL OR m.live_split OR m.is_favorite OR m.rating OR m.notes IS NOT NULL OR
      m.time_source='manual' OR m.estimated_period IS NOT NULL OR m.scan_date IS NOT NULL OR m.manual_location OR m.location_name IS NOT NULL OR m.is_organized OR
      m.id IN (SELECT media_id FROM media_tags UNION SELECT media_id FROM album_media
        UNION SELECT cover_media_id FROM albums UNION SELECT cover_media_id FROM folder_covers
        UNION SELECT media_id FROM media_faces UNION SELECT media_id FROM media_ai_state WHERE ocr_text IS NOT NULL));
  `);
  const tables = {
    smartAlbums: 'SELECT * FROM smart_albums',
    albums: 'SELECT * FROM albums',
    tags: "SELECT * FROM tags WHERE space='shared'",
    curatedMedia: `SELECT id, library_id, rel_path, filename, file_size, mtime_ms, full_hash, quick_hash, live_photo_size, live_photo_rel_path, is_favorite, rating, notes, location_name, taken_at, estimated_period, estimate_basis, scan_date
      FROM media
      WHERE deleted_at IS NULL AND (is_favorite = 1 OR rating > 0 OR notes IS NOT NULL OR estimated_period IS NOT NULL OR scan_date IS NOT NULL)`,
  };
  const output = fs.openSync(metadata, 'wx', 0o600);
  try {
    let buffer = JSON.stringify({ exportedAt: new Date().toISOString(), version }).slice(0, -1);
    for (const [key, query] of Object.entries(tables)) {
      buffer += ',' + JSON.stringify(key) + ':[';
      let first = true;
      for (const row of db.prepare(query).iterate()) {
        buffer += (first ? '' : ',') + JSON.stringify(row);
        first = false;
        if (buffer.length >= 65536) {
          fs.writeFileSync(output, buffer);
          buffer = '';
        }
      }
      buffer += ']';
    }
    fs.writeFileSync(output, buffer + '}');
  } finally {
    fs.closeSync(output);
  }
} finally {
  db.close();
}
