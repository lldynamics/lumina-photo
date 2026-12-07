import type { DatabaseSync } from 'node:sqlite';

// Only columns used by filters, statistics or timeline geometry belong to the media revision.
const mediaColumns = [
  'id', 'library_id', 'folder_path', 'deleted_at', 'media_type', 'is_favorite',
  'rating', 'is_organized', 'is_screenshot', 'file_size', 'ext', 'live_photo_rel_path',
  'location_name', 'gps_lat', 'gps_lng', 'estimated_period', 'taken_at_ts',
  'month_bucket', 'day_bucket', 'width', 'height',
];

const domains = {
  media: ['media'],
  albums: ['albums', 'album_media'],
  tags: ['tags', 'media_tags'],
  people: ['media_faces'],
  privacy: ['folder_privacy'],
  smartAlbums: ['smart_albums'],
  search: [],
} as const;

export type CatalogDomain = keyof typeof domains;

export function initCatalogRevisions(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS catalog_revisions (
    domain TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;`);
  const insert = db.prepare('INSERT OR IGNORE INTO catalog_revisions (domain) VALUES (?)');
  for (const [domain, tables] of Object.entries(domains)) {
    insert.run(domain);
    for (const table of tables) {
      const columns = table === 'media' ? mediaColumns
        : table === 'media_faces' ? ['media_id', 'person_id'] : [];
      for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
        const scopedUpdate = action === 'UPDATE' && columns.length > 0;
        const event = scopedUpdate ? `UPDATE OF ${columns.join(', ')}` : action;
        const when = scopedUpdate
          ? 'WHEN ' + columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')
          : '';
        db.exec(`CREATE TRIGGER IF NOT EXISTS lumina_catalog_${table}_${action}
          AFTER ${event} ON ${table} ${when}
          BEGIN
            UPDATE catalog_revisions SET revision = revision + 1 WHERE domain = '${domain}';
          END;`);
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
