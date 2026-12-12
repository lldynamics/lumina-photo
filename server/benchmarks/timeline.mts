import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, withTransaction } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { syncMediaFtsBatch, backfillShortSearchIndex, shortSearchReady } from '../src/db/mediaFts.js';
import { getTimelineBuckets, getTimelineSkeleton } from '../src/db/timelineQueries.js';
import { encodeTimelineSkeletonBinary } from '../src/timelineBinary.js';

const size = 100_000;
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
  const iso = '2026-12-01T00:00:00Z';
  db.prepare('INSERT INTO libraries (name,root_path,created_at) VALUES (?,?,?)').run('Bench', root, iso);
  const insert = db.prepare(`INSERT INTO media (library_id, rel_path, folder_path, filename, ext,
    media_type, mime_type, file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket,
    width, height, created_at, updated_at)
    VALUES (1, ?, ?, ?, 'jpg','photo','image/jpeg',3000000,1000, ?, ?, ?, ?, ?, ?, ?, ?)`);
  withTransaction(db, () => {
    for (let i = 0; i < size; i++) {
      const stamp = Date.UTC(2016 + i % 10, Math.floor(i / 10) % 12, 1 + Math.floor(i / 120) % 28, i % 24, i % 60, i % 60);
      const date = new Date(stamp).toISOString();
      const name = (i < 10 ? '京都' : '旅行') + '_' + i + '.jpg';
      const month = date.slice(0, 7);
      insert.run(month + '/' + name, month, name, date, stamp, month, date.slice(0, 10),
        i % 3 ? 4000 : 3000, i % 3 ? 3000 : 4000, iso, iso);
    }
  });
  syncMediaFtsBatch(db, Array.from({ length: size }, (_, i) => i + 1));
  await backfillShortSearchIndex(db);
  assert(shortSearchReady(db));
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
