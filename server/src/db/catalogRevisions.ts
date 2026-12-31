import type { DatabaseSync } from 'node:sqlite';

// Only columns used by filters, statistics or timeline geometry belong to the media revision.
const mediaColumns = [
  'id', 'library_id', 'folder_path', 'deleted_at', 'media_type', 'is_favorite',
  'rating', 'is_organized', 'is_screenshot', 'file_size', 'ext', 'live_photo_rel_path',
  'location_name', 'gps_lat', 'gps_lng', 'estimated_period', 'taken_at_ts',
  'month_bucket', 'day_bucket', 'width', 'height',
  'mtime_ms', 'live_photo_size', 'created_at', 'taken_at', 'missing_since', 'camera_make', 'camera_model',
];

const domains = {
  media: ['media'],
  libraries: ['libraries', 'edit_originals'],
  albums: ['albums', 'album_media'],
  family: ['family_items', 'family_covers'],
  tags: ['tags', 'media_tags', 'tag_accounts'],
  people: ['media_faces', 'people', 'edit_face_origins'],
  faceSources: [],
  backupMerge: ['folder_covers', 'edit_geometry', 'media_ai_state', 'live_fingerprints'],
  privacy: ['folder_privacy'],
  smartAlbums: ['smart_albums'],
  search: [],
} as const;

export type CatalogDomain = keyof typeof domains;

// A web picker only loads the first few cards. Track the last replacement
// of each indexed source so the rest can be checked with one watermark,
// without sending every file digest or retaining a user's selection here.
// media.id is AUTOINCREMENT. New, unrelated files need no tracking row.
function initSourceChanges(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS catalog_source_changes (
    revision INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL UNIQUE REFERENCES media(id) ON DELETE CASCADE
  )`);
  const record = (id: string) => `INSERT INTO catalog_source_changes(media_id)
    SELECT ${id} WHERE EXISTS (SELECT 1 FROM media WHERE id=${id})
    ON CONFLICT(media_id) DO UPDATE SET revision=excluded.revision;`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_source_update
      AFTER UPDATE OF library_id, indexed_file_revision, source_epoch, live_photo_rel_path ON media
      WHEN OLD.library_id IS NOT NEW.library_id OR OLD.indexed_file_revision IS NOT NEW.indexed_file_revision
        OR OLD.source_epoch IS NOT NEW.source_epoch
        OR (NULLIF(OLD.live_photo_rel_path,'') IS NULL) != (NULLIF(NEW.live_photo_rel_path,'') IS NULL)
      BEGIN ${record('NEW.id')} END;
    -- The scanner uses INSERT OR REPLACE even for an unchanged companion.
    -- Compare before replacement so lazy hashing cannot invalidate a card.
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_motion_insert BEFORE INSERT ON live_fingerprints
      WHEN (SELECT file_revision FROM live_fingerprints WHERE media_id=NEW.media_id) IS NOT NEW.file_revision
      BEGIN ${record('NEW.media_id')} END;
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_motion_update AFTER UPDATE OF file_revision ON live_fingerprints
      WHEN OLD.file_revision IS NOT NEW.file_revision
      BEGIN ${record('NEW.media_id')} END;
    CREATE TRIGGER IF NOT EXISTS lumina_catalog_motion_delete AFTER DELETE ON live_fingerprints
      WHEN OLD.file_revision IS NOT NULL
      BEGIN ${record('OLD.media_id')} END;
  `);
}

export function selectionRevision(db: DatabaseSync): number {
  // Deleting a changed photo must never move the watermark backwards.
  return Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='catalog_source_changes'").get()?.seq ?? 0);
}

export function initCatalogRevisions(db: DatabaseSync): void {
  initSourceChanges(db);
  db.exec(`CREATE TABLE IF NOT EXISTS catalog_revisions (
    domain TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;`);
  // Inserts and hard deletes of linked faces already advance 'people'.
  // Changes to unrelated media, favorites or ratings do not affect clustering.
  db.exec(`CREATE TRIGGER IF NOT EXISTS lumina_catalog_face_sources
    AFTER UPDATE OF library_id, folder_path, deleted_at, indexed_file_revision, source_epoch ON media
    WHEN (OLD.library_id IS NOT NEW.library_id OR OLD.folder_path IS NOT NEW.folder_path
      OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.indexed_file_revision IS NOT NEW.indexed_file_revision
      OR OLD.source_epoch IS NOT NEW.source_epoch)
      AND EXISTS (SELECT 1 FROM media_faces WHERE media_id=NEW.id)
    BEGIN UPDATE catalog_revisions SET revision=revision+1 WHERE domain='faceSources'; END;`);
  const existing = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?");
  // These fields affect a restore plan without affecting the timeline.
  db.exec(`CREATE TRIGGER IF NOT EXISTS lumina_catalog_merge_metadata
    AFTER UPDATE OF notes, manual_organized, manual_location, time_source, estimate_basis, scan_date,
      live_split, legacy_date_check, indexed_file_revision, rel_path, source_epoch, full_hash, quick_hash ON media
    BEGIN UPDATE catalog_revisions SET revision=revision+1 WHERE domain='backupMerge'; END;`);
  const insert = db.prepare('INSERT OR IGNORE INTO catalog_revisions (domain) VALUES (?)');
  for (const [domain, tables] of Object.entries(domains)) {
    insert.run(domain);
    for (const table of tables) {
      // The v4 migration also installs revisions, before v5 creates account bindings.
      if (table === 'tag_accounts' && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tag_accounts'").get()) continue;
      const columns = table === 'media' ? mediaColumns
        : table === 'media_faces' ? ['media_id', 'person_id', 'embedding', 'confidence']
        : table === 'media_ai_state' ? ['ocr_text', 'ocr_done']
        : table === 'people' ? ['name', 'is_hidden'] : [];
      for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
        const scopedUpdate = action === 'UPDATE' && columns.length > 0;
        const event = scopedUpdate ? `UPDATE OF ${columns.join(', ')}` : action;
        const when = scopedUpdate
          ? 'WHEN ' + columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')
          : '';
        const name = `lumina_catalog_${table}_${action}`;
        const ddl = `CREATE TRIGGER ${name}
          AFTER ${event} ON ${table} ${when}
          BEGIN
            UPDATE catalog_revisions SET revision = revision + 1 WHERE domain = '${domain}';
          END`;
        if (existing.get(name)?.sql !== ddl) {
          db.exec(`DROP TRIGGER IF EXISTS ${name}; ${ddl};`);
        }
      }
    }
  }
}

// Virtual tables do not support triggers. All normal search-document writes use the FTS helpers.
export function bumpSearchRevision(db: DatabaseSync): void {
  db.exec("UPDATE catalog_revisions SET revision = revision + 1 WHERE domain = 'search'");
}

export function catalogRevision(db: DatabaseSync, keys: readonly CatalogDomain[]): string {
  const { data_version: external } = db.prepare('PRAGMA data_version').get()!;
  const rows = db.prepare('SELECT domain, revision FROM catalog_revisions').all();
  const revisions = new Map(rows.map(row => [row.domain, row.revision]));
  return [external, ...keys.map(key => revisions.get(key))].join(':');
}

// Resolve access before lookup and use the complete SQL scope, including bound
// values. Rolled-back revisions can be reused, so never cache a transaction.
export function catalogSummaryCache<T>(
  domains: readonly CatalogDomain[], maxScopes = 16, admit: (value: T) => boolean = () => true,
) {
  const entries = new WeakMap<DatabaseSync, { revision: string; scopes: Map<string, T> }>();
  const lookup = (db: DatabaseSync, scope: string, read: () => T): T => {
    if (db.isTransaction || scope.length > 64 * 1024) return read();
    const revision = catalogRevision(db, domains);
    let cache = entries.get(db);
    if (!cache || cache.revision !== revision) {
      cache = { revision, scopes: new Map() };
      entries.set(db, cache);
    }
    const hit = cache.scopes.get(scope);
    if (hit !== undefined) return hit;
    const value = read();
    if (!admit(value)) return value;
    if (cache.scopes.size >= maxScopes) {
      const oldest = cache.scopes.keys().next().value;
      if (oldest !== undefined) cache.scopes.delete(oldest);
    }
    cache.scopes.set(scope, value);
    return value;
  };
  return Object.assign(lookup, { clear: (db: DatabaseSync) => entries.delete(db) });
}
