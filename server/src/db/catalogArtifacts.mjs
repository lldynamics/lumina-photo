/** @param {import('node:sqlite').DatabaseSync} db */
export function dropCatalogArtifacts(db) {
  const triggers = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger'
    AND (name GLOB 'lumina_catalog_*' OR name = 'lumina_remove_short_search')`).all();
  for (const { name } of triggers) {
    const quoted = String(name).replace(/"/g, '""');
    db.exec(`DROP TRIGGER "${quoted}"`);
  }
  db.exec(`
    DROP INDEX IF EXISTS idx_media_pending_geocode;
    DROP TABLE IF EXISTS catalog_revisions;
    DROP TABLE IF EXISTS catalog_source_changes;
    DROP TABLE IF EXISTS catalog_folders;
    DROP TABLE IF EXISTS media_fts_short;
    DROP TABLE IF EXISTS media_fts_short_state;
  `);
}
