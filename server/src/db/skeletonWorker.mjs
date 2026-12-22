import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';

// The packaged server loads compiled JS and does not ship the dev loader.
if (workerData.source) {
  const { register } = await import('tsx/esm/api');
  register();
}
const { openCatalogReader } = await import('./connection.js');
const { readTimelineSkeleton, applyTimelineSizeBounds } = await import('./timelineQueries.js');
const { timelineMatches } = await import('./timelineMatches.js');
const { encodeTimelineSkeletonBinary } = await import('../timelineBinary.js');
const { timed, drainTimings, mergeTimings, profiling } = await import('../services/performanceMonitor.js');
const db = openCatalogReader(workerData.path);

// Distinct size ranges may reduce to the same predicate. This connection is
// read-only, so every committed write comes from another connection and
// changes data_version. Check it inside the same snapshot as the size probe.
const summaries = new Map();
// One binary response covers the common case of adjusting a size filter
// without changing any rows. Never retain an unbounded day header.
const MAX_FULL_BYTES = 2 * 1024 * 1024;
let lastFull;
let version;
function responseKey(where, maxItems, groupBy) {
  const current = db.prepare('PRAGMA data_version').get().data_version;
  if (current !== version) {
    summaries.clear();
    lastFull = undefined;
    version = current;
  }
  // Include all resolved scope and privacy bindings, preserving their types.
  return createHash('sha256').update(serialize([where, maxItems, groupBy])).digest('hex');
}

const scratch = {};
function read({ key, where, size, maxItems, groupBy, wantMatches, queuedAt }) {
  if (profiling && queuedAt !== undefined) {
    const ms = performance.now() - queuedAt;
    mergeTimings({ workerQueue: { count: 1, ms, maxMs: ms, cpuMs: null } });
  }
  // Keep the overflow probe, aggregates and rows on one WAL snapshot.
  db.exec('BEGIN');
  try {
    if (size) timed('sizeProbe', () => applyTimelineSizeBounds(db, where, size));
    const id = (size || where.match) && responseKey(where, maxItems, groupBy);
    const summary = id && summaries.get(id);
    let bytes, matches;
    // A transfer detaches its buffer. Keep the retained copy independent.
    if (id && lastFull?.id === id) {
      bytes = timed('fullHit', () => lastFull.bytes.slice());
    } else if (summary) {
      bytes = timed('summaryHit', () => summary.slice());
      if (wantMatches) matches = timelineMatches(db, where)?.data;
    } else {
      const result = timed('workerRead', () => readTimelineSkeleton(db, where, maxItems, groupBy, scratch));
      bytes = timed('workerEncode', () => encodeTimelineSkeletonBinary(result.header, result.ids, result.ratios));
      if (result.header.mode === 'fallback') {
        if (wantMatches) matches = scratch.matches;
        if (id && bytes.byteLength <= 64 * 1024) {
          if (summaries.size >= 8) summaries.delete(summaries.keys().next().value);
          summaries.set(id, bytes.slice());
        }
      } else if (id && bytes.byteLength <= MAX_FULL_BYTES) {
        lastFull = { id, bytes: bytes.slice() };
      }
    }
    const timings = profiling ? drainTimings() : undefined;
    parentPort.postMessage({ key, bytes, matches, timings, sentAt: profiling ? performance.now() : undefined }, [bytes.buffer]);
  } finally {
    db.exec('ROLLBACK');
  }
}
parentPort.on('message', job => {
  if (job.close) {
    parentPort.close();
    return;
  }
  try {
    read(job);
  } catch (err) {
    if (profiling) drainTimings(); // failed work must not inflate the next job
    // A failed query should only fall back for this key. If rollback itself
    // failed, discard the connection instead of reusing a stale snapshot.
    if (db.isTransaction) throw err;
    parentPort.postMessage({ key: job.key, bytes: null });
  }
});
parentPort.on('close', () => db.close());
