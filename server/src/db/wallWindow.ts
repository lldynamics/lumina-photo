import type { DatabaseSync } from 'node:sqlite';
import type { MediaFilterParams } from '../types.js';
import { buildWhereClause } from './queryFilters.js';
import { getMediaItemsByIds } from './timelineQueries.js';
import { wallOrderSql, type WallOrder } from './wallOrder.js';
export type { WallOrder } from './wallOrder.js';

// The phone keeps a day index, never a list of all media IDs. An offset is
// relative to the first requested day, even for a seek deep into the library.
export function wallWindow(db: DatabaseSync, filter: MediaFilterParams, order: WallOrder,
  range?: { first: string; last: string; offset: number; limit: number }, anchor?: number) {
  const { time, day } = wallOrderSql(order, 'm.');
  if (!range) {
    const where = buildWhereClause(db, filter);
    const days = db.prepare(`SELECT ${day} AS stamp, COUNT(*) AS count, MAX(m.id) AS sample
      FROM media m ${where.sql} GROUP BY stamp ORDER BY stamp DESC`).all(...where.params);
    if (!anchor) return { days };
    const match = buildWhereClause(db, filter, ['m.id = ?'], [anchor]);
    const row = db.prepare(`SELECT ${day} AS stamp, ${time} AS ms FROM media m ${match.sql}`).get(...match.params);
    if (!row) return { days };
    const prior = buildWhereClause(db, filter, [`${day} = ?`, `(COALESCE(${time},0), m.id) > (?, ?)`],
      [row.stamp, row.ms ?? 0, anchor]);
    const rank = db.prepare(`SELECT COUNT(*) AS n FROM media m ${prior.sql}`).get(...prior.params);
    return { days, anchorDay: row.stamp, rank: rank?.n };
  }
  const { first, last, limit, offset } = range;
  const where = buildWhereClause(db, filter, [`${day} BETWEEN ? AND ?`], [last, first]);
  const rows = db.prepare(`SELECT m.id, ${day} AS stamp, ${time} AS ms FROM media m ${where.sql}
    ORDER BY stamp DESC, COALESCE(${time},0) DESC, m.id DESC LIMIT ? OFFSET ?`).all(...where.params, limit, offset);
  const values = new Map(rows.map(row => [Number(row.id), row]));
  const items = getMediaItemsByIds(db, [...values.keys()], filter, true).map(item => ({
    ...item, wallDay: values.get(item.id)?.stamp, wallTime: values.get(item.id)?.ms, wallOrder: order,
  }));
  return { items };
}
