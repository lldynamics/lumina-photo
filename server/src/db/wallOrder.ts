import type { DatabaseSync } from 'node:sqlite';

const orders = ['capture', 'modified', 'added'] as const;
export type WallOrder = (typeof orders)[number];

// SQLite uses expression indexes only when the query matches the indexed
// expression. Keep day partition, time and tie breaker identical for every seek.
export function wallOrderSql(order: WallOrder, prefix: '' | 'm.') {
  // The old catalog can contain placeholders such as "now". They cannot be
  // indexed by unixepoch, and must not change each time a user reopens the wall.
  const created = `CASE WHEN ${prefix}created_at GLOB '[0-9][0-9][0-9][0-9]-*' THEN ${prefix}created_at END`;
  const time = order === 'capture' ? prefix + 'taken_at_ts' : order === 'modified' ? prefix + 'mtime_ms'
    : `CAST(unixepoch(${created}, 'subsec') * 1000 AS INTEGER)`;
  const day = order === 'capture' ? `COALESCE(${prefix}estimated_period, ${prefix}day_bucket)`
    : `COALESCE(date((${time}) / 1000.0, 'unixepoch'), '0000-00-00')`;
  return { day, time };
}

export function initWallIndexes(db: DatabaseSync) {
  for (const order of orders) {
    const { day, time } = wallOrderSql(order, '');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_media_wall_${order}
      ON media(deleted_at, ${day} DESC, COALESCE(${time},0) DESC, id DESC)`);
  }
}
