import { parentPort, workerData } from 'node:worker_threads';

// The packaged server loads compiled JS and does not ship the dev loader.
if (workerData.source) {
  const { register } = await import('tsx/esm/api');
  register();
}
const { openCatalogReader } = await import('./connection.js');
const { readTimelineSkeleton, applyTimelineSizeBounds } = await import('./timelineQueries.js');
const { encodeTimelineSkeletonBinary } = await import('../timelineBinary.js');
const db = openCatalogReader(workerData.path);

// Each message is encoded into a separate transferable buffer before the next read.
const scratch = {};
parentPort.on('message', ({ key, where, size, maxItems, groupBy, wantMatches }) => {
  // Keep the overflow probe, aggregates and rows on one WAL snapshot.
  db.exec('BEGIN');
  try {
    if (size) applyTimelineSizeBounds(db, where, size);
    const result = readTimelineSkeleton(db, where, maxItems, groupBy, scratch);
    const bytes = encodeTimelineSkeletonBinary(result.header, result.ids, result.ratios);
    // Copy only for paged responses. The worker retains its own cached array.
    const matches = wantMatches && result.header.mode === 'fallback' ? scratch.matches : undefined;
    parentPort.postMessage({ key, bytes, matches }, [bytes.buffer]);
  } finally {
    db.exec('ROLLBACK');
  }
});
parentPort.on('close', () => db.close());
