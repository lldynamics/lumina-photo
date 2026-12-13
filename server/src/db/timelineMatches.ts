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
interface CachedMatch {
  key: string;
  data: TimelineMatchData;
}
const recent = new WeakMap<DatabaseSync, CachedMatch[]>();

export function clearTimelineMatches(db: DatabaseSync): void {
  recent.delete(db);
}

// Keep the previous search when switching terms, within the original byte
// budget. The key includes the catalog revision, never the viewer's results.
function remember(db: DatabaseSync, entry: CachedMatch) {
  const previous = recent.get(db)?.find(item => item.key !== entry.key);
  const fits = previous && previous.data.flags.byteLength + entry.data.flags.byteLength <= MAX_BYTES;
  recent.set(db, fits ? [entry, previous] : [entry]);
}

function cacheKey(db: DatabaseSync, { match, params }: WhereSpec) {
  return match && JSON.stringify([match.table, params[match.param], catalogRevision(db, ['media', 'search'])]);
}

// data_version is connection-local. Only accept the worker's candidates if
// the main connection saw the same revision before and after the read.
export function prepareMatchReceiver(db: DatabaseSync, where: WhereSpec) {
  const key = cacheKey(db, where);
  if (!key || recent.get(db)?.some(item => item.key === key)) return;
  return (data: TimelineMatchData) => {
    if (!db.isTransaction && cacheKey(db, where) === key) remember(db, { key, data });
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
  const entries = reusable ? recent.get(db) : undefined;
  if (entries?.[1]?.key === key) entries.reverse();
  let data = entries?.[0].key === key ? entries[0].data : undefined;
  if (!data) {
    data = readMatches(db, source, query);
    if (!data) return;
    if (reusable) remember(db, { key, data });
  }
  const params = where.params.slice();
  params[param] = data.flags;
  // Keep ALL other conditions, especially scope, privacy and cursor clauses.
  const sql = where.sql.replace(clause, "(m.id > 0 AND substr(?, m.id, 1) = X'01')");
  return { data, where: { sql, params } };
}

// FTS rowids are unique integers. Use the samples only to decide whether
// to check the whole range. They never determine membership.
function readMatches(db: DatabaseSync, source: string, query: string): TimelineMatchData | undefined {
  const sample = (order: 'ASC' | 'DESC') => db.prepare(`
    SELECT COUNT(*) AS n, CAST(MAX(rowid) - MIN(rowid) AS REAL) AS span
    FROM (SELECT rowid ${source} ORDER BY rowid ${order} LIMIT 2048)
  `).get(query)!;
  // Reject rare terms and scattered hits before paying for a full count.
  const head = sample('ASC');
  if (head.n !== 2048) return;
  if (Number(head.span) <= 2048 && Number(sample('DESC').span) <= 2048) {
    // Compute the sum only for one missing ID. All reads must share a
    // snapshot, including on a connection without an explicit transaction.
    const row = db.prepare(`WITH bounds AS MATERIALIZED (
        SELECT COUNT(*) AS n,
          (SELECT CAST(rowid AS REAL) ${source} ORDER BY rowid ASC LIMIT 1) AS lo,
          (SELECT CAST(rowid AS REAL) ${source} ORDER BY rowid DESC LIMIT 1) AS hi
        ${source}
      )
      SELECT *, CASE WHEN hi - lo = n THEN (SELECT TOTAL(rowid) ${source}) END AS id_sum
      FROM bounds`).get(query, query, query, query)!;
    const lo = Number(row.lo), hi = Number(row.hi);
    if (lo < 1 || hi > MAX_BYTES) return;
    const length = hi - lo + 1;
    const count = Number(row.n);
    if (length === count || length === count + 1) {
      const flags = new Uint8Array(hi).fill(1, lo - 1);
      if (length !== count) {
        // At most 2^21 positive IDs, so both sums are exact in a double.
        const missing = (lo + hi) * length / 2 - Number(row.id_sum);
        flags[missing - 1] = 0;
      }
      return { flags, count };
    }
  }

  if (!registered.has(db)) {
    db.aggregate<Uint8Array | null>('lumina_matches', {
      start: () => new Uint8Array(0),
      step(flags, id) {
        if (!flags || typeof id !== 'number' || id < 1 || id > MAX_BYTES) return null;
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
    lumina_matches(CAST(rowid AS REAL)) AS flags
    ${source}`).get(query)!;
  if (!(row.flags instanceof Uint8Array)) return;
  return { flags: row.flags, count: Number(row.n) };
}
