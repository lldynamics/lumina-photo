import type { DatabaseSync } from 'node:sqlite';
import { SKELETON_MAX_ITEMS } from '../timelineBinary.js';
import { catalogRevision } from './catalogRevisions.js';
import { indexedSearchSource, type WhereSpec } from './queryFilters.js';

// A single byte per candidate ID gives SQLite an O(1) BLOB lookup in timeline
// order. Bound the high-water mark even for sparse, imported row IDs.
const MAX_BYTES = 2 * 1024 * 1024;
export interface TimelineMatchData {
  flags: Uint8Array;
  count: number;
}
const registered = new WeakSet<DatabaseSync>();
const last = new WeakMap<DatabaseSync, { key: string; data: TimelineMatchData }>();

function cacheKey(db: DatabaseSync, { match, params }: WhereSpec) {
  return match && JSON.stringify([match.table, params[match.param], catalogRevision(db, ['media', 'search'])]);
}

// data_version is connection-local. Only accept the worker's candidates if
// the main connection saw the same revision before and after the read.
export function prepareMatchReceiver(db: DatabaseSync, where: WhereSpec) {
  const key = cacheKey(db, where);
  if (!key || last.get(db)?.key === key) return;
  return (data: TimelineMatchData) => {
    if (!db.isTransaction && cacheKey(db, where) === key) last.set(db, { key, data });
  };
}

export function timelineMatches(db: DatabaseSync, where: WhereSpec) {
  if (!where.match || typeof db.aggregate !== 'function') return;
  const { table, param } = where.match;
  const query = where.params[param];
  if (typeof query !== 'string') return;
  const source = indexedSearchSource[table];
  const clause = `m.id IN (SELECT rowid ${source})`;
  if (!where.sql.includes(clause)) return;
  // Smaller catalogs already fit the full skeleton; keep their original query.
  if (!db.prepare('SELECT 1 FROM media WHERE id > ? LIMIT 1').get(SKELETON_MAX_ITEMS)) return;

  // Do not publish uncommitted changes or reuse a result inside a write
  // transaction. The read-only worker checks the revision in its WAL snapshot.
  const reusable = !db.isTransaction || db.prepare('PRAGMA query_only').get()?.query_only === 1;
  const key = cacheKey(db, where)!;
  const cached = reusable ? last.get(db) : undefined;
  let data = cached?.key === key ? cached.data : undefined;
  if (!data) {
    data = readMatches(db, source, query);
    if (!data) return;
    if (reusable) last.set(db, { key, data });
  }
  const params = where.params.slice();
  params[param] = data.flags;
  // Keep ALL other conditions, especially scope, privacy and cursor clauses.
  const sql = where.sql.replace(clause, "(m.id > 0 AND substr(?, m.id, 1) = X'01')");
  return { data, where: { sql, params } };
}

// FTS rowids are unique integers. A range is complete only if its length
// equals the exact match count. Never infer membership from the sample.
function readMatches(db: DatabaseSync, source: string, query: string): TimelineMatchData | undefined {
  const sample = (order: 'ASC' | 'DESC') => db.prepare(`
    SELECT COUNT(*) AS n, CAST(MAX(rowid) - MIN(rowid) AS REAL) AS span
    FROM (SELECT rowid ${source} ORDER BY rowid ${order} LIMIT 2048)
  `).get(query)!;
  // Reject rare terms and scattered hits before paying for a full count.
  const head = sample('ASC');
  if (head.n !== 2048) return;
  if (head.span === 2047 && sample('DESC').span === 2047) {
    // Read both bounds and the count from the same snapshot. FTS can seek
    // directly to either end instead of computing MIN/MAX across every hit.
    const row = db.prepare(`SELECT COUNT(*) AS n,
      (SELECT CAST(rowid AS REAL) ${source} ORDER BY rowid ASC LIMIT 1) AS lo,
      (SELECT CAST(rowid AS REAL) ${source} ORDER BY rowid DESC LIMIT 1) AS hi
      ${source}`).get(query, query, query)!;
    const lo = Number(row.lo), hi = Number(row.hi);
    if (lo < 1 || hi > MAX_BYTES) return;
    if (hi - lo + 1 === row.n) {
      return { flags: new Uint8Array(hi).fill(1, lo - 1), count: row.n };
    }
  }

  if (!registered.has(db)) {
    db.aggregate<Uint8Array | null>('lumina_matches', {
      start: () => new Uint8Array(0),
      step(flags, id) {
        if (!flags || typeof id !== 'number') return null;
        if (id > flags.length) {
          const next = new Uint8Array(Math.min(MAX_BYTES, Math.max(id, flags.length * 2, 1024)));
          next.set(flags);
          flags = next;
        }
        flags[id - 1] = 1;
        return flags;
      },
    });
    registered.add(db);
  }
  const row = db.prepare(`SELECT COUNT(*) AS n,
    lumina_matches(CASE WHEN rowid BETWEEN 1 AND ${MAX_BYTES} THEN rowid END) AS flags
    ${source}`).get(query)!;
  if (!(row.flags instanceof Uint8Array)) return;
  return { flags: row.flags, count: Number(row.n) };
}
