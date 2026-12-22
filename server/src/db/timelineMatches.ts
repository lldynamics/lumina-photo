import type { DatabaseSync } from 'node:sqlite';
import { timed } from '../services/performanceMonitor.js';
import { SKELETON_MAX_ITEMS } from '../timelineBinary.js';
import { catalogRevision } from './catalogRevisions.js';
import { indexedSearchSource, type WhereSpec } from './queryFilters.js';

// A single byte per candidate ID gives SQLite an O(1) BLOB lookup in timeline
// order. Bound the high-water mark even for sparse, imported row IDs.
const MAX_BYTES = 2 * 1024 * 1024;
export type TimelineMatchData =
  | { count: number; flags: Uint8Array }
  | { count: number; lo: number; hi: number; missing?: number };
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
  const bytes = (data: TimelineMatchData) => 'flags' in data ? data.flags.byteLength : 0;
  const fits = previous && bytes(previous.data) + bytes(entry.data) <= MAX_BYTES;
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
  if (!where.match) return;
  const { table, param } = where.match;
  const query = where.params[param];
  if (typeof query !== 'string') return;
  const source = indexedSearchSource[table];
  const clause = `m.id IN (SELECT rowid ${source})`;
  if (!where.sql.includes(clause)) return;
  // A broad search can cost more to materialize as an IN list than to
  // stream the timeline itself. The worker can prove a compact range inside
  // its read snapshot even when the entire catalog fits the full response.
  const allowBitmap = !!db.prepare('SELECT 1 FROM media WHERE id > ? LIMIT 1').get(SKELETON_MAX_ITEMS);
  const snapshot = db.isTransaction && db.prepare('PRAGMA query_only').get()?.query_only === 1;
  if (!allowBitmap && !snapshot) return;

  // Do not reuse or publish uncommitted matches from a write transaction.
  const reusable = !db.isTransaction || snapshot;
  const key = cacheKey(db, where)!;
  const entries = reusable ? recent.get(db) : undefined;
  if (entries?.[1]?.key === key) entries.reverse();
  let data = entries?.[0].key === key ? entries[0].data : undefined;
  if (!data) {
    // Keep the endpoint probes and every range on one snapshot. Never end
    // the caller's transaction (including the skeleton worker's WAL read).
    const ownSnapshot = !db.isTransaction;
    if (ownSnapshot) db.exec('BEGIN');
    try {
      data = timed('matchBuild', () => readMatches(db, source, query, allowBitmap));
    } finally {
      if (ownSnapshot) db.exec('ROLLBACK');
    }
    if (!data) return;
    if (reusable) remember(db, { key, data });
  }
  const params = where.params.slice();
  // Keep all other bindings in order, especially scope, privacy and cursor clauses.
  let predicate: string;
  if ('flags' in data) {
    params[param] = data.flags;
    predicate = "(m.id > 0 AND substr(?, m.id, 1) = X'01')";
  } else {
    params.splice(param, 1, data.lo, data.hi);
    predicate = 'm.id BETWEEN ? AND ?';
    if (data.missing !== undefined) {
      params.splice(param + 2, 0, data.missing);
      predicate += ' AND m.id <> ?';
    }
  }
  const sql = where.sql.replace(clause, predicate);
  return { data, where: { sql, params } };
}

// Ordered samples give exact outer bounds. Only use the dense fast path
// after proving the exact number of hits, including gaps between samples.
function readMatches(db: DatabaseSync, source: string, query: string, allowBitmap: boolean): TimelineMatchData | undefined {
  const sample = (order: 'ASC' | 'DESC') => db.prepare(`
    SELECT COUNT(*) AS n, CAST(MIN(rowid) AS REAL) AS lo, CAST(MAX(rowid) AS REAL) AS hi
    FROM (SELECT rowid ${source} ORDER BY rowid ${order} LIMIT 2048)
  `).get(query)!;
  const head = sample('ASC');
  if (head.n !== 2048) return;
  if (!allowBitmap && Number(head.hi) - Number(head.lo) > 2048) return;
  const tail = sample('DESC');
  const lo = Number(head.lo), hi = Number(tail.hi);
  if (lo < 1 || hi > MAX_BYTES) return;

  if (Number(head.hi) - lo <= 2048 && hi - Number(tail.lo) <= 2048) {
    const length = hi - lo + 1;
    // There can be at most length distinct FTS rowids in this interval.
    // Skip to the final two positions to distinguish zero, one or more gaps.
    const last = db.prepare(`SELECT 1 ${source} LIMIT 2 OFFSET ?`).all(query, length - 2);
    if (last.length === 2) return { lo, hi, count: length };
    if (last.length === 1) {
      // At most 2^21 positive IDs, so both sums are exact in a double.
      const sum = db.prepare(`SELECT TOTAL(rowid) AS n ${source}`).get(query)!.n;
      const missing = (lo + hi) * length / 2 - Number(sum);
      return { lo, hi, missing, count: length - 1 };
    }
  }

  // A sparse result in a smaller catalog is cheaper to leave on FTS.
  if (!allowBitmap) return;

  // Batch the SQLite/JS boundary instead of calling a JS aggregate for every
  // hit. Unique positive rowids use at most 7 digits and one separator, so
  // each string is bounded by 512 KiB. BigInt binds integer bounds to FTS5.
  const flags = new Uint8Array(hi);
  const batch = 65_536;
  const matches = db.prepare(`SELECT group_concat(rowid) AS ids ${source} AND rowid BETWEEN ? AND ?`);
  let count = 0;
  for (let start = lo; start <= hi; start += batch) {
    const ids = matches.get(query, BigInt(start), BigInt(Math.min(hi, start + batch - 1)))!.ids;
    if (typeof ids !== 'string') continue;
    // Parse directly into the bitmap without allocating an array of strings.
    let id = 0;
    for (let i = 0; i < ids.length; i++) {
      const ch = ids.charCodeAt(i);
      if (ch === 44) {
        flags[id - 1] = 1;
        count++;
        id = 0;
      } else {
        id = id * 10 + ch - 48;
      }
    }
    flags[id - 1] = 1;
    count++;
  }
  return { flags, count };
}
