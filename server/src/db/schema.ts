import { debugFallback } from '../services/logger.js';
import type { DatabaseSync } from 'node:sqlite';
import { reverseGeocodeOffline } from '../media/geocoder.js';
import { bumpSearchRevision, initCatalogRevisions } from './catalogRevisions.js';
import { initWallIndexes } from './wallOrder.js';
import { registerPathFunctions, toNumber, withTransaction } from './connection.js';
import { initShortSearchIndex, insertMediaFtsSql, resetShortSearchIndex, syncMediaFtsBatch } from './mediaFts.js';

const pendingGeocode = 'gps_lat IS NOT NULL AND gps_lng IS NOT NULL AND location_name IS NULL AND manual_location = 0';
let ftsTrigramEnabled = true;
export const isFtsTrigramEnabled = () => ftsTrigramEnabled;

export const CURRENT_SCHEMA_VERSION = 5;

const tagColumnsV5 = `
  id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, color TEXT, created_at TEXT NOT NULL,
  space TEXT NOT NULL DEFAULT 'shared',
  uid TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16))))`;

export function getSchemaVersion(db: DatabaseSync): number {
  return toNumber((db.prepare('PRAGMA user_version').get() as { user_version?: number | bigint } | undefined)?.user_version);
}

function applyMigrationV2(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_user_sessions_exp ON user_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      actor_user_id INTEGER,
      actor_username TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      ip TEXT,
      detail_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(id DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, id DESC);
  `);
}

function applyMigrationV3(db: DatabaseSync): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_media_quick_hash;
    DROP INDEX IF EXISTS idx_media_full_hash;
    CREATE INDEX IF NOT EXISTS idx_media_full_hash ON media(full_hash) WHERE full_hash IS NOT NULL;
    DROP INDEX IF EXISTS idx_media_phash;
    CREATE INDEX IF NOT EXISTS idx_media_pending_phash ON media(deleted_at, media_type, thumb_ready, phash, id)
      WHERE deleted_at IS NULL AND thumb_ready = 1 AND media_type = 'photo' AND phash IS NULL;
    DROP INDEX IF EXISTS idx_media_gps;
    CREATE INDEX IF NOT EXISTS idx_media_gps ON media(deleted_at, gps_lat, gps_lng, location_name, library_id, folder_path, id)
      WHERE deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL;
    DROP INDEX IF EXISTS idx_media_location;
    CREATE INDEX IF NOT EXISTS idx_media_location ON media(deleted_at, location_name, gps_lat, gps_lng, taken_at, library_id, folder_path, id)
      WHERE deleted_at IS NULL AND location_name IS NOT NULL AND location_name != '';
    CREATE INDEX IF NOT EXISTS idx_media_rating_pos ON media(deleted_at, rating, taken_at_ts DESC, id DESC)
      WHERE deleted_at IS NULL AND rating > 0;
    CREATE INDEX IF NOT EXISTS idx_media_screenshots ON media(deleted_at, is_screenshot, taken_at_ts DESC, id DESC)
      WHERE deleted_at IS NULL AND is_screenshot = 1;
  `);
}

function protectUnlinkedTags(db: DatabaseSync) {
  // An empty shared tag is public. Before its last link disappears, retain
  // the restricted scope of the old media, even during foreign-key cascades.
  const limited = (library: string) => `EXISTS (
    SELECT 1 FROM users u WHERE u.allowed_library_ids IS NOT NULL AND u.allowed_library_ids!=''
      AND NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(u.allowed_library_ids)
        THEN u.allowed_library_ids ELSE '[]' END) WHERE typeof(key)='integer' AND value=${library})
  )`;
  const privateFolder = (root: string) => `EXISTS (
    SELECT 1 FROM folder_privacy fp WHERE fp.library_id=m.library_id
      AND (fp.is_excluded=1 OR fp.lock_passcode_hash IS NOT NULL)
      AND lumina_tag_folder_match(${root},m.folder_path,fp.folder_path)
  )`;
  const restricted = (media: string) => `EXISTS (
    SELECT 1 FROM media m JOIN libraries l ON l.id=m.library_id WHERE m.id=${media}
      AND (${limited('m.library_id')} OR ${privateFolder('l.root_path')})
  )`;
  const lastLink = (tag: string, media: string) => `NOT EXISTS (
    SELECT 1 FROM media_tags other WHERE other.tag_id=${tag} AND other.media_id!=${media}
  )`;
  for (const [name, event, changed] of [
    ['unlink', 'DELETE', '1'],
    ['reassign', 'UPDATE OF tag_id,media_id', '(OLD.tag_id!=NEW.tag_id OR OLD.media_id!=NEW.media_id)'],
  ]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS lumina_catalog_tag_${name} BEFORE ${event} ON media_tags
      WHEN ${changed} AND ${lastLink('OLD.tag_id', 'OLD.media_id')} AND ${restricted('OLD.media_id')}
      BEGIN UPDATE tags SET space='protected' WHERE id=OLD.tag_id AND space='shared'; END`);
  }
  // Unary + keeps SQLite from scanning the entire (space,path) index per
  // deletion. Drive these updates from the affected media's tag IDs.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_tag_media BEFORE DELETE ON media
      WHEN EXISTS (SELECT 1 FROM media_tags WHERE media_id=OLD.id) AND ${restricted('OLD.id')}
      BEGIN UPDATE tags SET space='protected' WHERE +space='shared' AND id IN (
        SELECT mt.tag_id FROM media_tags mt WHERE mt.media_id=OLD.id AND ${lastLink('mt.tag_id', 'OLD.id')}
      ); END;
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_tag_library BEFORE DELETE ON libraries
      WHEN ${limited('OLD.id')} OR EXISTS (SELECT 1 FROM folder_privacy WHERE library_id=OLD.id
        AND (is_excluded=1 OR lock_passcode_hash IS NOT NULL))
      BEGIN UPDATE tags SET space='protected' WHERE +space='shared' AND id IN (
        SELECT mt.tag_id FROM media m JOIN media_tags mt ON mt.media_id=m.id
        WHERE m.library_id=OLD.id AND (${limited('OLD.id')} OR ${privateFolder('OLD.root_path')})
      ) AND NOT EXISTS (
        SELECT 1 FROM media_tags mt JOIN media m ON m.id=mt.media_id
        WHERE mt.tag_id=tags.id AND m.library_id!=OLD.id
      ); END;
  `);
}

function applyMigrationV5(db: DatabaseSync): void {
  // Recheck under BEGIN IMMEDIATE. Another opener may have migrated this
  // catalog while this connection was waiting for the write lock.
  const version = getSchemaVersion(db);
  if (version === 5) return;
  if (version !== 4) throw new Error('数据库架构版本已变化，请重新启动相册服务');
  const columns = new Set(db.prepare('PRAGMA table_info(tags)').all().map(row => row.name));
  if (columns.has('space') !== columns.has('uid')) throw new Error('标签表结构不完整，已停止升级');
  if (!columns.has('space')) {
    // UNIQUE(path) is a table constraint. Copy both tables under the same
    // lock so dropping the old parent cannot cascade through the live links.
    db.exec(`
      CREATE TABLE tags_v5 (${tagColumnsV5});
      INSERT INTO tags_v5(id, path, color, created_at) SELECT id, path, color, created_at FROM tags;
      INSERT INTO sqlite_sequence(name, seq)
        SELECT 'tags_v5', seq FROM sqlite_sequence WHERE name='tags'
          AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='tags_v5');
      UPDATE sqlite_sequence SET seq=MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name='tags'),0))
        WHERE name='tags_v5';
      CREATE TABLE media_tags_v5 (
        tag_id INTEGER NOT NULL REFERENCES tags_v5(id) ON DELETE CASCADE,
        media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE, PRIMARY KEY (tag_id, media_id)
      );
      INSERT INTO media_tags_v5(tag_id,media_id) SELECT tag_id,media_id FROM media_tags;
      DROP TABLE media_tags;
      DROP TABLE tags;
      ALTER TABLE tags_v5 RENAME TO tags;
      ALTER TABLE media_tags_v5 RENAME TO media_tags;
      CREATE INDEX idx_media_tags_media ON media_tags(media_id);
    `);
    if (db.prepare('PRAGMA foreign_key_check(media_tags)').get()) throw new Error('标签关联校验失败，已停止升级');
  }
  // Paths can coincide in disjoint visibility scopes. Keep a separate
  // identity for cross-backup merges, including accounts on snapshot forks.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tags_space_path ON tags(space, path);
    CREATE INDEX IF NOT EXISTS idx_tags_path ON tags(path);
    INSERT OR IGNORE INTO app_settings(key,value,updated_at)
      VALUES('tag_catalog_uid',lower(hex(randomblob(16))),datetime('now'));
    CREATE TABLE IF NOT EXISTS tag_accounts (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      uid TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16))))
    );
    INSERT INTO tag_accounts(user_id) SELECT id FROM users WHERE id>0
      AND NOT EXISTS (SELECT 1 FROM tag_accounts WHERE user_id=users.id);
    CREATE TRIGGER IF NOT EXISTS tag_account_created AFTER INSERT ON users WHEN NEW.id>0
      BEGIN
        SELECT RAISE(ABORT, '成员编号仍关联历史个人标签') WHERE EXISTS (
          SELECT 1 FROM tags WHERE space='personal:' || NEW.id
        );
        INSERT INTO tag_accounts(user_id) VALUES(NEW.id);
      END;
  `);
  protectUnlinkedTags(db);
  initCatalogRevisions(db);
  db.exec('PRAGMA user_version = 5');
}

function upsertSetting(db: DatabaseSync, key: string, value: string, nowIso: string): void {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, nowIso);
}

function initFolderInventory(db: DatabaseSync): void {
  const installed = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='trigger'
    AND name IN ('lumina_catalog_folders_del','lumina_catalog_folders_move')`).get()?.n;
  if (installed === 2) return;
  // One rebuild when upgrading an insert-only catalog. Both live and trashed
  // media need their original path for the privacy rules to keep working.
  const prune = `DELETE FROM catalog_folders WHERE library_id=OLD.library_id AND folder_path=OLD.folder_path
    AND NOT EXISTS (SELECT 1 FROM media WHERE library_id=OLD.library_id AND folder_path=OLD.folder_path AND deleted_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM media WHERE library_id=OLD.library_id AND folder_path=OLD.folder_path AND deleted_at IS NOT NULL);`;
  db.exec(`DELETE FROM catalog_folders;
    INSERT INTO catalog_folders (library_id,folder_path) SELECT DISTINCT library_id,folder_path FROM media;
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_folders_del AFTER DELETE ON media BEGIN ${prune} END;
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_folders_move AFTER UPDATE OF library_id,folder_path ON media
      WHEN OLD.library_id IS NOT NEW.library_id OR OLD.folder_path IS NOT NEW.folder_path BEGIN ${prune} END;`);
}

export function initSchema(db: DatabaseSync): void {
  registerPathFunctions(db);
  const existingVersion = getSchemaVersion(db);
  if (existingVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `数据库架构版本 (v${existingVersion}) 高于当前程序支持的版本 (v${CURRENT_SCHEMA_VERSION})，请升级相册服务后再启动`,
    );
  }
  if (existingVersion === CURRENT_SCHEMA_VERSION) {
    // Fast path: schema is already at CURRENT_SCHEMA_VERSION. Skip full DDL/PRAGMA
    // introspection while still running lightweight indexed maintenance checks.
    backfillOfflineLocationsIfNeeded(db);
    withTransaction(db, () => migrateFtsTableIfNeeded(db));
    return;
  }

  if (existingVersion === 0 && !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) {
    // A crash must leave either a completely empty database or a usable
    // enrollment record. Recheck under the writer lock before granting setup.
    withTransaction(db, () => {
      if (getSchemaVersion(db) !== 0 || db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) {
        throw new Error('数据库正在初始化，请稍后重试');
      }
      migrateSchema(db, existingVersion, true);
    });
    return;
  }
  migrateSchema(db, existingVersion, false);
}

function migrateSchema(db: DatabaseSync, existingVersion: number, newDatabase: boolean) {
  const migrate = (step: () => void) => newDatabase ? step() : withTransaction(db, step);
  if (existingVersion < 1) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS folder_unlock_generations (subject TEXT PRIMARY KEY, generation INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS libraries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE,
      is_readonly INTEGER NOT NULL DEFAULT 0, last_scan_at TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media (
      id INTEGER PRIMARY KEY AUTOINCREMENT, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL, folder_path TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL, ext TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK(media_type IN ('photo', 'video')), mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, quick_hash TEXT, full_hash TEXT, phash TEXT,
      taken_at TEXT NOT NULL, taken_at_ts INTEGER NOT NULL, month_bucket TEXT NOT NULL, day_bucket TEXT NOT NULL,
      time_source TEXT NOT NULL DEFAULT 'mtime', width INTEGER NOT NULL DEFAULT 0, height INTEGER NOT NULL DEFAULT 0,
      orientation INTEGER NOT NULL DEFAULT 1, duration_ms INTEGER, thumbhash TEXT, thumb_ready INTEGER NOT NULL DEFAULT 0,
      live_photo_rel_path TEXT, live_photo_size INTEGER, camera_make TEXT, camera_model TEXT, lens_model TEXT,
      focal_length TEXT, aperture TEXT, shutter_speed TEXT, iso INTEGER, video_codec TEXT, audio_codec TEXT,
      gps_lat REAL, gps_lng REAL, location_name TEXT, is_screenshot INTEGER NOT NULL DEFAULT 0,
      is_favorite INTEGER NOT NULL DEFAULT 0, rating INTEGER NOT NULL DEFAULT 0, notes TEXT,
      is_organized INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(library_id, rel_path)
    );
    CREATE INDEX IF NOT EXISTS idx_media_taken ON media(deleted_at, taken_at_ts DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_media_trash_folder ON media(library_id, folder_path) WHERE deleted_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_media_inbox ON media(deleted_at, is_organized, taken_at_ts DESC);
    CREATE INDEX IF NOT EXISTS idx_media_fav ON media(deleted_at, is_favorite, taken_at_ts DESC);
    CREATE INDEX IF NOT EXISTS idx_media_quick_hash ON media(quick_hash);
    CREATE INDEX IF NOT EXISTS idx_media_full_hash ON media(full_hash);
    CREATE INDEX IF NOT EXISTS idx_media_phash ON media(deleted_at, phash);
    CREATE INDEX IF NOT EXISTS idx_media_day_bucket ON media(deleted_at, day_bucket);
    CREATE INDEX IF NOT EXISTS idx_media_gps ON media(deleted_at, gps_lat, gps_lng);
    CREATE INDEX IF NOT EXISTS idx_media_location ON media(deleted_at, location_name);
    CREATE TABLE IF NOT EXISTS smart_albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT 'sparkles',
      filter_json TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS folder_covers (
      library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE, folder_path TEXT NOT NULL,
      cover_media_id INTEGER REFERENCES media(id) ON DELETE SET NULL, updated_at TEXT NOT NULL, PRIMARY KEY (library_id, folder_path)
    );
    CREATE TABLE IF NOT EXISTS folder_privacy (
      library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE, folder_path TEXT NOT NULL,
      is_excluded INTEGER NOT NULL DEFAULT 0, lock_passcode_hash TEXT, lock_updated_at TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY (library_id, folder_path)
    );
    CREATE TABLE IF NOT EXISTS albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT,
      parent_id INTEGER REFERENCES albums(id) ON DELETE CASCADE, cover_media_id INTEGER REFERENCES media(id) ON DELETE SET NULL,
      sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_albums_parent ON albums(parent_id, sort_order, id);
    CREATE TABLE IF NOT EXISTS superseded_edits (
      library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      rel_dir TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(library_id, rel_dir)
    );
    CREATE TABLE IF NOT EXISTS edit_originals (
      media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
      backup_library_id INTEGER NOT NULL, backup_rel_path TEXT NOT NULL, original_sha256 TEXT NOT NULL, edited_sha256 TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS album_media (
      album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE, added_at TEXT NOT NULL, PRIMARY KEY (album_id, media_id)
    );
    CREATE INDEX IF NOT EXISTS idx_album_media_media ON album_media(media_id);
    CREATE TABLE IF NOT EXISTS tags (${tagColumnsV5});
    CREATE TABLE IF NOT EXISTS media_tags (
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE, PRIMARY KEY (tag_id, media_id)
    );
    CREATE INDEX IF NOT EXISTS idx_media_tags_media ON media_tags(media_id);
    CREATE TABLE IF NOT EXISTS shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      share_type TEXT NOT NULL CHECK(share_type IN ('album', 'selection', 'folder')),
      album_id INTEGER REFERENCES albums(id) ON DELETE CASCADE, library_id INTEGER REFERENCES libraries(id) ON DELETE CASCADE,
      folder_path TEXT, passcode_hash TEXT, allow_download INTEGER NOT NULL DEFAULT 1,
      strip_exif INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS share_media (
      share_id INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE, PRIMARY KEY (share_id, media_id)
    );
    CREATE TABLE IF NOT EXISTS media_ai_state (
      media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
      clip_done INTEGER NOT NULL DEFAULT 0, face_done INTEGER NOT NULL DEFAULT 0, ocr_done INTEGER NOT NULL DEFAULT 0,
      ocr_text TEXT, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_state_clip ON media_ai_state(clip_done);
    CREATE INDEX IF NOT EXISTS idx_ai_state_face ON media_ai_state(face_done);
    CREATE INDEX IF NOT EXISTS idx_ai_state_ocr ON media_ai_state(ocr_done);
    CREATE TABLE IF NOT EXISTS media_embeddings (
      media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
      model TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_embeddings_model_id ON media_embeddings(model, media_id);
    CREATE TABLE IF NOT EXISTS people (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, cover_face_id INTEGER,
      is_hidden INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_faces (
      id INTEGER PRIMARY KEY AUTOINCREMENT, media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
      box_x REAL NOT NULL, box_y REAL NOT NULL, box_w REAL NOT NULL, box_h REAL NOT NULL,
      confidence REAL NOT NULL DEFAULT 0, embedding BLOB NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_faces_media ON media_faces(media_id);
    CREATE INDEX IF NOT EXISTS idx_faces_person ON media_faces(person_id);
    CREATE TABLE IF NOT EXISTS edit_geometry (
      media_id INTEGER PRIMARY KEY REFERENCES edit_originals(media_id) ON DELETE CASCADE,
      transforms TEXT NOT NULL
    );
    -- Active faces retain their live assignments. Only faces removed by a crop
    -- need their assignment and embedding stored alongside the original box.
    CREATE TABLE IF NOT EXISTS edit_face_origins (
      media_id INTEGER NOT NULL REFERENCES edit_geometry(media_id) ON DELETE CASCADE,
      face_id INTEGER NOT NULL, box_x REAL NOT NULL, box_y REAL NOT NULL, box_w REAL NOT NULL, box_h REAL NOT NULL,
      person_id INTEGER REFERENCES people(id) ON DELETE SET NULL, confidence REAL, embedding BLOB, created_at TEXT,
      PRIMARY KEY(media_id, face_id)
    );
    CREATE INDEX IF NOT EXISTS idx_edit_faces_person ON edit_face_origins(person_id) WHERE person_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'member', 'viewer')), passcode_hash TEXT NOT NULL,
      allowed_library_ids TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);

  migrateSharesTableIfNeeded(db);
  migrate(() => {
    // Migrate old destructive account and guest-role triggers together, once.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='protect_family_owner'").get()) {
      db.exec(`DROP TRIGGER IF EXISTS family_admin_vote_removed;
        DROP TRIGGER IF EXISTS family_vote_removed;
        DROP TRIGGER IF EXISTS mobile_account_removed;`);
    }
    const hasColumn = (table: string, name: string) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name);
    const addColumn = (table: string, name: string, declaration: string) => {
      if (!hasColumn(table, name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
    };
    addColumn('shares', 'folder_identity', 'TEXT');
    addColumn('shares', 'creator_user_id', 'INTEGER REFERENCES users(id) ON DELETE CASCADE');
    for (const [col, def] of [
      ['missing_since', 'TEXT'],
      ['indexed_file_key', 'TEXT'],
      ['indexed_file_revision', 'TEXT'],
      ['source_epoch', 'TEXT'],
      ['is_hdr', 'INTEGER'],
    ] as const) addColumn('media', col, def);
    if (!hasColumn('media', 'legacy_date_check')) {
      db.exec(`ALTER TABLE media ADD COLUMN legacy_date_check INTEGER NOT NULL DEFAULT 0;
        UPDATE media SET legacy_date_check=1 WHERE media_type='photo' AND time_source IN ('mtime','filename')`);
    }
    for (const [col, def] of [
      ['estimated_period', 'TEXT'],
      ['estimate_basis', 'TEXT'],
      ['scan_date', 'TEXT'],
    ] as const) addColumn('media', col, def);

    const periodCols = new Set((db.prepare("PRAGMA index_info('idx_media_period_cover')").all() as Array<{ name: string | null }>).map((c) => c.name));
    if (!['width', 'height', 'day_bucket', 'library_id', 'folder_path'].every((c) => periodCols.has(c))) {
      db.exec(`DROP INDEX IF EXISTS idx_media_period_cover;
        CREATE INDEX idx_media_period_cover ON media
        (deleted_at, COALESCE(estimated_period, month_bucket) DESC, taken_at_ts DESC, id DESC,
         media_type, width, height, day_bucket, estimated_period, month_bucket, library_id, folder_path);`);
    }

    initWallIndexes(db);
    db.exec(`
      DROP INDEX IF EXISTS idx_media_filesize;
      DROP INDEX IF EXISTS idx_media_period_geom_cover;
      DROP INDEX IF EXISTS idx_media_period_timeline;
      DROP INDEX IF EXISTS idx_media_timeline;
      DROP INDEX IF EXISTS idx_media_folder;
      DROP INDEX IF EXISTS idx_media_thumb_ready;
      CREATE INDEX IF NOT EXISTS idx_media_library_file_key ON media(library_id, indexed_file_key) WHERE indexed_file_key IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_media_folder_period ON media(deleted_at, library_id, folder_path, taken_at_ts DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_media_pending_thumbs ON media(taken_at_ts DESC, id DESC) WHERE thumb_ready = 0 AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_media_dup_cover ON media(deleted_at, quick_hash, file_size) WHERE quick_hash IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_media_storage_bytes ON media(deleted_at, (file_size + COALESCE(live_photo_size, 0)) DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_share_media_media ON share_media(media_id);
      CREATE INDEX IF NOT EXISTS idx_folder_covers_media ON folder_covers(cover_media_id) WHERE cover_media_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_albums_cover_media ON albums(cover_media_id) WHERE cover_media_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_media_faces_person_conf ON media_faces(person_id, confidence DESC, id ASC);
      CREATE INDEX IF NOT EXISTS idx_media_month_day ON media(substr(day_bucket, 6, 5), day_bucket) WHERE deleted_at IS NULL;
    `);
    addColumn('media', 'live_split', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('media', 'manual_organized', 'INTEGER NOT NULL DEFAULT 0');
    if (!hasColumn('media', 'manual_location')) {
      db.exec('ALTER TABLE media ADD COLUMN manual_location INTEGER NOT NULL DEFAULT 0; UPDATE media SET manual_location = 1 WHERE location_name IS NOT NULL');
    }

    // A current catalog normally has no pending locations. Avoid reading the
    // entire media table at every startup, including deleted rows with GPS.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_media_pending_geocode ON media(id)
      WHERE ${pendingGeocode}`);

    for (const table of ['albums', 'smart_albums']) {
      addColumn(table, 'stable_id', 'TEXT');
      if (table === 'smart_albums') {
        db.exec(`UPDATE smart_albums SET stable_id = 'lumina-default-' || id WHERE stable_id IS NULL AND id BETWEEN 1 AND 3 AND created_at = (SELECT updated_at FROM app_settings WHERE key='smart_albums_seeded')`);
      }
      db.exec(`
        UPDATE ${table} SET stable_id = lower(hex(randomblob(16))) WHERE stable_id IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_stable ON ${table}(stable_id);
        CREATE TRIGGER IF NOT EXISTS set_${table}_stable AFTER INSERT ON ${table} WHEN NEW.stable_id IS NULL
        BEGIN UPDATE ${table} SET stable_id = lower(hex(randomblob(16))) WHERE id = NEW.id; END;
      `);
    }
    addColumn('libraries', 'stable_id', 'TEXT');
    addColumn('libraries', 'root_identity', 'TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS deleted_folders (
        library_id INTEGER NOT NULL, folder_path TEXT NOT NULL, deleted_at TEXT NOT NULL,
        PRIMARY KEY (library_id, folder_path), FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS live_fingerprints (media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, motion_hash TEXT NOT NULL, mtime_ms REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_live_fingerprints_motion_hash ON live_fingerprints(motion_hash);
      CREATE TABLE IF NOT EXISTS family_albums (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, owner INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS family_owner ON family_albums(owner);
      CREATE TABLE IF NOT EXISTS family_roles (
        album INTEGER NOT NULL REFERENCES family_albums(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('read','add')), PRIMARY KEY(album,user_id)
      );
      CREATE INDEX IF NOT EXISTS family_user ON family_roles(user_id);
      -- The built-in owner (0) has no users row. Keep cascading membership
      -- for regular accounts and expose one read view to all family routes.
      CREATE TABLE IF NOT EXISTS family_admin_roles (
        album INTEGER PRIMARY KEY REFERENCES family_albums(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('read','add'))
      );
      CREATE VIEW IF NOT EXISTS family_members AS
        SELECT album,user_id,role FROM family_roles
        UNION ALL SELECT album,0 AS user_id,role FROM family_admin_roles;
      CREATE TABLE IF NOT EXISTS family_items (
        album INTEGER NOT NULL REFERENCES family_albums(id) ON DELETE CASCADE,
        media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE, PRIMARY KEY(album,media_id)
      );
      CREATE INDEX IF NOT EXISTS family_media ON family_items(media_id);
      CREATE TABLE IF NOT EXISTS family_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, album INTEGER NOT NULL, media_id INTEGER NOT NULL,
        actor INTEGER NOT NULL, created_ms INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('add','like','comment','cover')),
        message TEXT, FOREIGN KEY(album,media_id) REFERENCES family_items(album,media_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS family_events_album ON family_events(album,id DESC);
      CREATE INDEX IF NOT EXISTS family_events_item ON family_events(album,media_id,id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS family_like ON family_events(album,media_id,actor) WHERE kind='like';
      CREATE TABLE IF NOT EXISTS family_covers (
        album INTEGER PRIMARY KEY, media_id INTEGER NOT NULL,
        FOREIGN KEY(album,media_id) REFERENCES family_items(album,media_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS family_polls (
        id INTEGER PRIMARY KEY AUTOINCREMENT, album INTEGER NOT NULL UNIQUE REFERENCES family_albums(id) ON DELETE CASCADE,
        closes_ms INTEGER NOT NULL, UNIQUE(id,album)
      );
      CREATE TABLE IF NOT EXISTS family_votes (
        poll INTEGER NOT NULL, album INTEGER NOT NULL, media_id INTEGER NOT NULL, actor INTEGER NOT NULL,
        PRIMARY KEY(poll,media_id,actor), FOREIGN KEY(poll,album) REFERENCES family_polls(id,album) ON DELETE CASCADE,
        FOREIGN KEY(album,media_id) REFERENCES family_items(album,media_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS family_votes_item ON family_votes(album,media_id);
      CREATE TABLE IF NOT EXISTS family_projects (
        album INTEGER NOT NULL REFERENCES family_albums(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('trip','movie')), version INTEGER NOT NULL,
        title TEXT NOT NULL, settings TEXT NOT NULL, PRIMARY KEY(album,kind)
      );
      CREATE TABLE IF NOT EXISTS family_pages (
        album INTEGER NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL, media_id INTEGER NOT NULL,
        PRIMARY KEY(album,kind,position), UNIQUE(album,kind,media_id),
        FOREIGN KEY(album,kind) REFERENCES family_projects(album,kind) ON DELETE CASCADE,
        FOREIGN KEY(album,media_id) REFERENCES family_items(album,media_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS family_pages_item ON family_pages(album,media_id);
      CREATE TRIGGER IF NOT EXISTS family_project_prune_empty AFTER DELETE ON family_pages
        WHEN NOT EXISTS (SELECT 1 FROM family_pages WHERE album=OLD.album AND kind=OLD.kind)
        BEGIN DELETE FROM family_projects WHERE album=OLD.album AND kind=OLD.kind; END;
      DELETE FROM family_projects WHERE NOT EXISTS (
        SELECT 1 FROM family_pages p WHERE p.album=family_projects.album AND p.kind=family_projects.kind
      );
      CREATE TRIGGER IF NOT EXISTS family_admin_vote_removed AFTER DELETE ON family_admin_roles
        WHEN NOT EXISTS (SELECT 1 FROM family_albums WHERE id=OLD.album AND owner=0)
        BEGIN DELETE FROM family_votes WHERE album=OLD.album AND actor=0; END;
      CREATE TRIGGER IF NOT EXISTS family_admin_vote_readonly AFTER UPDATE OF role ON family_admin_roles WHEN NEW.role='read'
        BEGIN DELETE FROM family_votes WHERE album=OLD.album AND actor=0; END;
      CREATE TRIGGER IF NOT EXISTS family_vote_removed AFTER DELETE ON family_roles
        WHEN NOT EXISTS (SELECT 1 FROM family_albums WHERE id=OLD.album AND owner=OLD.user_id)
        BEGIN DELETE FROM family_votes WHERE album=OLD.album AND actor=OLD.user_id; END;
      CREATE TRIGGER IF NOT EXISTS family_vote_readonly AFTER UPDATE OF role ON family_roles WHEN NEW.role='read'
        BEGIN DELETE FROM family_votes WHERE album=OLD.album AND actor=OLD.user_id; END;
      CREATE TABLE IF NOT EXISTS pick_drafts (
        account INTEGER PRIMARY KEY, revision TEXT NOT NULL, saved_ms INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS pick_draft_account_removed AFTER DELETE ON users
        BEGIN DELETE FROM pick_drafts WHERE account=OLD.id; END;
      CREATE TABLE IF NOT EXISTS mobile_state (
        revision INTEGER PRIMARY KEY AUTOINCREMENT, account INTEGER NOT NULL, kind TEXT NOT NULL,
        item INTEGER NOT NULL, payload TEXT NOT NULL, changed_ms INTEGER NOT NULL, UNIQUE(account,kind,item)
      );
      CREATE INDEX IF NOT EXISTS mobile_state_account ON mobile_state(account,revision);
      CREATE UNIQUE INDEX IF NOT EXISTS mobile_wall_position ON mobile_state(account) WHERE kind='wall';
      CREATE TRIGGER IF NOT EXISTS protect_family_owner BEFORE DELETE ON users
        WHEN EXISTS (SELECT 1 FROM family_albums WHERE owner=OLD.id)
        BEGIN SELECT RAISE(ABORT,'请先移交家庭相册'); END;
      CREATE TRIGGER IF NOT EXISTS mobile_account_removed AFTER DELETE ON users
        BEGIN
          DELETE FROM mobile_state WHERE account=OLD.id;
        END;
      CREATE TRIGGER IF NOT EXISTS mobile_item_removed AFTER DELETE ON media
        BEGIN DELETE FROM mobile_state WHERE item=OLD.id; END;
      CREATE INDEX IF NOT EXISTS mobile_state_item ON mobile_state(item);
      CREATE TRIGGER IF NOT EXISTS mobile_item_replaced AFTER UPDATE OF file_size,mtime_ms ON media
        WHEN OLD.mtime_ms IS NOT NEW.mtime_ms OR OLD.file_size IS NOT NEW.file_size
        BEGIN DELETE FROM mobile_state WHERE item=OLD.id; END;
      CREATE TABLE IF NOT EXISTS transfer_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL, source TEXT NOT NULL,
        device_id TEXT NOT NULL, device_name TEXT NOT NULL, user_id INTEGER, user_name TEXT NOT NULL,
        status TEXT NOT NULL, imported INTEGER NOT NULL, duplicates INTEGER NOT NULL,
        errors INTEGER NOT NULL, bytes INTEGER NOT NULL, receipt TEXT, backup_verified INTEGER,
        UNIQUE(source,device_id,receipt)
      );
      CREATE INDEX IF NOT EXISTS idx_transfer_user ON transfer_history(user_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_transfer_date ON transfer_history(recorded_at);
      CREATE TABLE IF NOT EXISTS import_receipts (operation TEXT NOT NULL, unit TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(operation, unit));
      CREATE INDEX IF NOT EXISTS idx_import_receipts_age ON import_receipts(created_at);
      CREATE TABLE IF NOT EXISTS folder_move_journal (
        id TEXT PRIMARY KEY, owner_pid INTEGER NOT NULL, source_id INTEGER NOT NULL, target_id INTEGER NOT NULL,
        src TEXT NOT NULL, dest TEXT NOT NULL, staging TEXT NOT NULL, target_stage TEXT NOT NULL,
        src_parent_id TEXT NOT NULL, dest_parent_id TEXT NOT NULL, stage_id TEXT NOT NULL, target_stage_id TEXT NOT NULL,
        reservation_id TEXT NOT NULL, copy_id TEXT, source_digest TEXT, copy_digest TEXT, committed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS trash_fingerprints (
        media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, primary_hash TEXT, motion_hash TEXT,
        primary_stamp TEXT, motion_stamp TEXT, had_motion INTEGER NOT NULL, detached INTEGER NOT NULL DEFAULT 0
      );
      CREATE TRIGGER IF NOT EXISTS clear_restored_trash_identity AFTER UPDATE OF deleted_at ON media
      WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL BEGIN DELETE FROM trash_fingerprints WHERE media_id=NEW.id; END;
      CREATE TABLE IF NOT EXISTS purge_receipts (media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE, rel_path TEXT NOT NULL, PRIMARY KEY(media_id, rel_path));
      CREATE TABLE IF NOT EXISTS revoked_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_revoked_sessions_exp ON revoked_sessions(expires_at);
      CREATE TRIGGER IF NOT EXISTS clear_restored_purge_receipts AFTER UPDATE OF deleted_at ON media
      WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL BEGIN DELETE FROM purge_receipts WHERE media_id=NEW.id; END;
      UPDATE libraries SET stable_id = lower(hex(randomblob(16))) WHERE stable_id IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_library_stable ON libraries(stable_id);
      CREATE TRIGGER IF NOT EXISTS set_library_stable AFTER INSERT ON libraries WHEN NEW.stable_id IS NULL
      BEGIN UPDATE libraries SET stable_id = lower(hex(randomblob(16))) WHERE id = NEW.id; END;
      CREATE INDEX IF NOT EXISTS idx_media_live_rel ON media(library_id, live_photo_rel_path) WHERE live_photo_rel_path IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_media_retained_name ON media(library_id, rel_path COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_media_retained_motion ON media(library_id, live_photo_rel_path COLLATE NOCASE) WHERE live_photo_rel_path IS NOT NULL;
      CREATE TABLE IF NOT EXISTS ingest_watchers (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, source_path TEXT NOT NULL UNIQUE,
        target_library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE, target_folder_path TEXT NOT NULL DEFAULT '',
        structure_mode TEXT NOT NULL DEFAULT 'by_month' CHECK(structure_mode IN ('flat', 'preserve', 'by_month')),
        duplicate_action TEXT NOT NULL DEFAULT 'keep' CHECK(duplicate_action IN ('keep', 'trash')),
        auto_index_ai INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT, last_status TEXT, last_error TEXT, total_imported INTEGER NOT NULL DEFAULT 0,
        total_duplicates INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transfer_ingest_bindings (
        watcher_id INTEGER NOT NULL REFERENCES ingest_watchers(id) ON DELETE CASCADE,
        receipt TEXT NOT NULL, content_key TEXT NOT NULL, duplicate INTEGER NOT NULL,
        media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
        PRIMARY KEY (watcher_id,receipt,content_key)
      );
      CREATE INDEX IF NOT EXISTS transfer_binding_media ON transfer_ingest_bindings(media_id);
      CREATE TABLE IF NOT EXISTS ingest_kept_duplicates (
        watcher_id INTEGER NOT NULL REFERENCES ingest_watchers(id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL, PRIMARY KEY(watcher_id,fingerprint)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS ingest_copied_sources (
        watcher_id INTEGER NOT NULL REFERENCES ingest_watchers(id) ON DELETE CASCADE,
        path_key TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(watcher_id,path_key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS ingest_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, watcher_id INTEGER NOT NULL REFERENCES ingest_watchers(id) ON DELETE CASCADE,
        ran_at TEXT NOT NULL, status TEXT NOT NULL, imported_count INTEGER NOT NULL DEFAULT 0, duplicate_count INTEGER NOT NULL DEFAULT 0,
        trashed_duplicate_count INTEGER NOT NULL DEFAULT 0, error_count INTEGER NOT NULL DEFAULT 0,
        imported_bytes INTEGER NOT NULL DEFAULT 0, error_message TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ingest_runs_watcher ON ingest_runs(watcher_id, id DESC);
      CREATE TABLE IF NOT EXISTS catalog_folders (
        library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE, folder_path TEXT NOT NULL, PRIMARY KEY (library_id, folder_path)
      ) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS lumina_catalog_folders_ins AFTER INSERT ON media BEGIN
        INSERT OR IGNORE INTO catalog_folders (library_id, folder_path) VALUES (NEW.library_id, NEW.folder_path);
      END;
      CREATE TRIGGER IF NOT EXISTS lumina_catalog_folders_upd AFTER UPDATE OF library_id, folder_path ON media
      WHEN OLD.library_id IS NOT NEW.library_id OR OLD.folder_path IS NOT NEW.folder_path BEGIN
        INSERT OR IGNORE INTO catalog_folders (library_id, folder_path) VALUES (NEW.library_id, NEW.folder_path);
      END;
    `);
    initFolderInventory(db);
    addColumn('live_fingerprints', 'file_revision', 'TEXT');
    // Pin existing mobile settings to the scanned file pair, not the availability of a lazy hash.
    if (!hasColumn('mobile_state', 'source_revision')) {
      db.exec(`ALTER TABLE mobile_state ADD COLUMN source_revision TEXT;
        ALTER TABLE mobile_state ADD COLUMN content_key TEXT;
        UPDATE mobile_state AS s SET (source_revision,content_key) = (
          SELECT json_array(m.indexed_file_revision || coalesce(m.source_epoch,''),m.live_photo_rel_path IS NOT NULL,lf.file_revision),
            CASE WHEN m.live_photo_rel_path IS NULL THEN m.full_hash ELSE m.full_hash || ':' || lf.motion_hash END
          FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id WHERE m.id=s.item
        ) WHERE s.item>0;`);
    }
    addColumn('ingest_watchers', 'source_identity', 'TEXT');
    // Only infer the old generated wrapper once. A new phone may itself have an album named iPhone.
    if (!hasColumn('ingest_watchers', 'legacy_album_root')) {
      db.exec(`ALTER TABLE ingest_watchers ADD COLUMN legacy_album_root INTEGER REFERENCES albums(id) ON DELETE SET NULL;
        UPDATE ingest_watchers AS w SET legacy_album_root=(
          SELECT a.id FROM albums a WHERE a.parent_id IS NULL AND a.name='iPhone'
            AND a.description=('Lumina 上传助手 · 收件箱 ' || w.id)
            AND EXISTS (SELECT 1 FROM albums child WHERE child.parent_id=a.id AND child.description=a.description)
            AND NOT EXISTS (SELECT 1 FROM albums other WHERE other.parent_id IS NULL AND other.description=a.description AND other.id<>a.id)
            AND NOT EXISTS (SELECT 1 FROM album_media m WHERE m.album_id=a.id)
        );`);
    }
    addColumn('transfer_ingest_bindings', 'request_id', 'TEXT');
    addColumn('trash_fingerprints', 'operation_id', 'TEXT');
    addColumn('ingest_watchers', 'auto_index_ai', 'INTEGER NOT NULL DEFAULT 1');
    addColumn('ingest_watchers', 'poll_interval_sec', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('ingest_watchers', 'retry_pending', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('ingest_copied_sources', 'media_id', 'INTEGER REFERENCES media(id) ON DELETE SET NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ingest_copied_media ON ingest_copied_sources(media_id)');
    addColumn('folder_unlock_generations', 'epoch', 'TEXT');
    addColumn('users', 'session_epoch', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('pick_drafts', 'item_count', 'INTEGER');
    addColumn('pick_drafts', 'seen_count', 'INTEGER');
    initShortSearchIndex(db);
    db.exec('PRAGMA user_version = 1');
  });
  } // end migration v1
  if (getSchemaVersion(db) < 2) {
    migrate(() => {
      applyMigrationV2(db);
      db.exec('PRAGMA user_version = 2');
    });
  }
  if (getSchemaVersion(db) < 3) {
    migrate(() => {
      applyMigrationV3(db);
      db.exec('PRAGMA user_version = 3');
    });
  }
  if (getSchemaVersion(db) < 4) {
    migrate(() => {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_media_reconnect ON media(library_id, (deleted_at IS NOT NULL), id)
        WHERE quick_hash IS NOT NULL AND missing_since IS NULL`);
      initCatalogRevisions(db);
      db.exec('PRAGMA user_version = 4');
    });
  }
  migrate(() => applyMigrationV5(db));
  backfillOfflineLocationsIfNeeded(db);
  migrate(() => migrateFtsTableIfNeeded(db));
  seedDefaultSmartAlbumsIfNeeded(db);
  // Only a brand new database may enter enrollment. Never infer it from an empty password.
  if (newDatabase) {
    db.exec("INSERT INTO app_settings VALUES ('admin_setup_pending', '1', datetime('now'))");
  }
}

function migrateSharesTableIfNeeded(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(shares)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'folder_path')) {
    db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
    try {
      db.exec(`
        CREATE TABLE shares_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
          share_type TEXT NOT NULL CHECK(share_type IN ('album', 'selection', 'folder')),
          album_id INTEGER REFERENCES albums(id) ON DELETE CASCADE, library_id INTEGER REFERENCES libraries(id) ON DELETE CASCADE,
          folder_path TEXT, passcode_hash TEXT, allow_download INTEGER NOT NULL DEFAULT 1,
          strip_exif INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_at TEXT NOT NULL
        );
        INSERT INTO shares_new (id, token, title, share_type, album_id, passcode_hash, allow_download, expires_at, created_at)
        SELECT id, token, title, share_type, album_id, passcode_hash, allow_download, expires_at, created_at FROM shares;
        DROP TABLE shares;
        ALTER TABLE shares_new RENAME TO shares;
        COMMIT;
      `);
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { debugFallback('schema.rollbackShares'); }
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    return;
  }
  if (!cols.some((c) => c.name === 'strip_exif')) {
    db.exec('ALTER TABLE shares ADD COLUMN strip_exif INTEGER NOT NULL DEFAULT 0;');
  }
}

const OFFLINE_GEOCODE_VERSION = '2';

function backfillOfflineLocationsIfNeeded(db: DatabaseSync): void {
  const verRow = db.prepare("SELECT value FROM app_settings WHERE key = 'offline_geocode_version'").get() as { value: string } | undefined;
  const cursorRow =
    verRow?.value === OFFLINE_GEOCODE_VERSION
      ? (db.prepare("SELECT value FROM app_settings WHERE key = 'offline_geocode_cursor'").get() as { value: string } | undefined)
      : undefined;
  const startId = cursorRow ? Math.max(0, Number(cursorRow.value) || 0) : 0;
  const missingGps = db
    .prepare(
      `SELECT id, gps_lat, gps_lng FROM media WHERE id > ? AND ${pendingGeocode} ORDER BY id ASC LIMIT 5000`,
    )
    .all(startId) as Array<{ id: number | bigint; gps_lat: number; gps_lng: number }>;

  const nowIso = new Date().toISOString();
  if (missingGps.length === 0) {
    if (verRow?.value !== OFFLINE_GEOCODE_VERSION) upsertSetting(db, 'offline_geocode_version', OFFLINE_GEOCODE_VERSION, nowIso);
    return;
  }

  const upd = db.prepare('UPDATE media SET location_name = ? WHERE id = ?');
  let maxScannedId = startId;
  const geocodedIds: number[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of missingGps) {
      const id = toNumber(r.id);
      if (id > maxScannedId) maxScannedId = id;
      const loc = reverseGeocodeOffline(Number(r.gps_lat), Number(r.gps_lng));
      if (loc) {
        upd.run(loc, id);
        geocodedIds.push(id);
      }
    }
    upsertSetting(db, 'offline_geocode_version', OFFLINE_GEOCODE_VERSION, nowIso);
    upsertSetting(db, 'offline_geocode_cursor', String(maxScannedId), nowIso);
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { debugFallback('schema.rollbackLocations'); }
    return;
  }

  const ftsVer = db.prepare("SELECT value FROM app_settings WHERE key = 'fts_version'").get() as { value: string } | undefined;
  if (ftsVer?.value === '4' && geocodedIds.length > 0) {
    try { syncMediaFtsBatch(db, geocodedIds); } catch { /* ignore if FTS table not yet created */ debugFallback('schema.syncGeocodes'); }
  }
}

function migrateFtsTableIfNeeded(db: DatabaseSync): void {
  const versionRow = db.prepare("SELECT value FROM app_settings WHERE key = 'fts_version'").get() as { value: string } | undefined;
  const trigramRow = db.prepare("SELECT value FROM app_settings WHERE key = 'fts_trigram'").get() as { value: string } | undefined;
  if (versionRow?.value === '4') {
    ftsTrigramEnabled = trigramRow?.value !== '0';
    return;
  }

  db.exec('DROP TABLE IF EXISTS media_fts;');
  const ftsCols = 'media_id UNINDEXED, filename, folder_path, camera_model, lens_model, location_name, notes, tags_text';
  let usedTrigram = true;
  try {
    db.exec(`CREATE VIRTUAL TABLE media_fts USING fts5(${ftsCols}, tokenize = 'trigram');`);
  } catch {
    usedTrigram = false;
    db.exec(`CREATE VIRTUAL TABLE media_fts USING fts5(${ftsCols});`);
  }

  ftsTrigramEnabled = usedTrigram;
  const nowIso = new Date().toISOString();
  db.exec(insertMediaFtsSql);
  resetShortSearchIndex(db);
  bumpSearchRevision(db);
  upsertSetting(db, 'fts_version', '4', nowIso);
  upsertSetting(db, 'fts_trigram', usedTrigram ? '1' : '0', nowIso);
}

function seedDefaultSmartAlbumsIfNeeded(db: DatabaseSync): void {
  if (db.prepare("SELECT value FROM app_settings WHERE key = 'smart_albums_seeded'").get()) return;
  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM smart_albums').get() as { cnt: number | bigint };
  const nowIso = new Date().toISOString();
  if (toNumber(existing.cnt) === 0) {
    const ins = db.prepare('INSERT INTO smart_albums (name, icon, filter_json, sort_order, created_at, updated_at, stable_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run('五星精选', 'star', JSON.stringify({ minRating: 5 }), 1, nowIso, nowIso, 'lumina-default-1');
    ins.run('大视频 (>100MB)', 'film', JSON.stringify({ mediaType: 'video', minFileSizeBytes: 104857600 }), 2, nowIso, nowIso, 'lumina-default-2');
    ins.run('手机截屏', 'smartphone', JSON.stringify({ screenshotsOnly: true }), 3, nowIso, nowIso, 'lumina-default-3');
  }
  upsertSetting(db, 'smart_albums_seeded', '1', nowIso);
}
