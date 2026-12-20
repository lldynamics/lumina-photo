import type { DatabaseSync } from 'node:sqlite';

const orders = ['capture', 'modified', 'added'] as const;
export type WallOrder = (typeof orders)[number];

// Valid 4-digit CE range (0001-01-01T00:00:00Z .. 9999-12-31T23:59:59.999Z)
const MIN_CE_MS = -62135596800000;
const MAX_CE_MS = 253402300799999;

// SQLite uses expression indexes only when the query matches the indexed
// expression. Keep day partition, time and tie breaker identical for every seek.
export function wallOrderSql(order: WallOrder, prefix: '' | 'm.') {
  // The old catalog can contain placeholders such as "now". They cannot be
  // indexed by unixepoch, and must not change each time a user reopens the wall.
  const created = `CASE WHEN ${prefix}created_at GLOB '[0-9][0-9][0-9][0-9]-*' THEN ${prefix}created_at END`;
  const time = order === 'capture' ? prefix + 'taken_at_ts' : order === 'modified' ? prefix + 'mtime_ms'
    : `CAST(unixepoch(${created}, 'subsec') * 1000 AS INTEGER)`;
  const day = order === 'capture' ? `COALESCE(${prefix}estimated_period, ${prefix}day_bucket)`
    : `CASE WHEN (${time}) BETWEEN ${MIN_CE_MS} AND ${MAX_CE_MS} THEN date((${time}) / 1000.0, 'unixepoch') ELSE '0000-00-00' END`;
  return { day, time };
}

export function initWallIndexes(db: DatabaseSync) {
  const existing = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?");
  const norm = (sql: string) => sql.replace(/\s+/g, ' ').trim();
  for (const order of orders) {
    const name = `idx_media_wall_${order}`;
    const { day, time } = wallOrderSql(order, '');
    const ddl = `CREATE INDEX ${name} ON media(deleted_at, ${day} DESC, COALESCE(${time},0) DESC, id DESC)`;
    const current = existing.get(name)?.sql;
    if (typeof current === 'string' && norm(current) === norm(ddl)) continue;
    if (current) db.exec(`DROP INDEX IF EXISTS ${name}`);
    db.exec(ddl);
  }
}
