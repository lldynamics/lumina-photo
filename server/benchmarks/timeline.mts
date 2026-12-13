import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { seedCatalog, size } from './catalog.mjs';
import { getTimelineBuckets, getTimelineSkeleton } from '../src/db/timelineQueries.js';
import { encodeTimelineSkeletonBinary } from '../src/timelineBinary.js';

const root = mkdtempSync(path.join(tmpdir(), 'lumina-timeline-'));
const db = openDatabase(path.join(root, 'bench.db'));

function measure(name: string, run: () => void) {
  run();
  const samples = Array.from({ length: 21 }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  console.log(JSON.stringify({ name, samples: samples.length,
    p50Ms: Number(samples[10].toFixed(2)), p95Ms: Number(samples[19].toFixed(2)) }));
}

try {
  initSchema(db);
  await seedCatalog(db, root);
  measure('monthly buckets', () => {
    const result = getTimelineBuckets(db);
    assert.equal(result.totalCount, size);
    assert.equal(result.buckets.length, 120);
  });
  for (const [group, search, expected] of [
    ['month', '', size], ['day', '', size], ['month', '没有', 0],
    ['month', '京都', 10], ['month', '旅', size - 10], ['month', '旅行', size - 10],
  ] as const) {
    measure('encode ' + (search || group), () => {
      const result = getTimelineSkeleton(db, search ? { search } : {}, size, group);
      assert.equal(result.header.totalCount, expected);
      assert.equal(result.header.mode, 'full');
      encodeTimelineSkeletonBinary(result.header, result.ids, result.ratios);
    });
  }
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
