import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, initSchema } from '../db/schema.js';
import { createDatabaseSnapshot } from './dbSnapshotService.js';

// Called only by the service with its data directory lock held. Keep test fixtures
// and fresh installations free of spurious recovery points.
export async function initializeProtectedSchema(cfg: AppConfig, db: DatabaseSync) {
  const version = getSchemaVersion(db);
  const populated = version > 0 || Boolean(db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
  ).get());
  const saved = populated && version < CURRENT_SCHEMA_VERSION
    ? await createDatabaseSnapshot(cfg, db, { label: 'pre-upgrade-v' + version })
    : undefined;
  if (saved && (!saved.verified || saved.schemaVersion !== version || getSchemaVersion(db) !== version)) {
    throw new Error('升级前快照未通过校验，已停止数据库升级');
  }
  initSchema(db);
  return saved;
}
