import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../src/db/connection.js';
import { syncMediaFtsBatch, backfillShortSearchIndex, shortSearchReady } from '../src/db/mediaFts.js';

export const size = 100_000;

export async function seedCatalog(db: DatabaseSync, root: string) {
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
}
