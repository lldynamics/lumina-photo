import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { ensureFaceThumb, reassignFace } from '../src/ai/peopleService.js';
import { float32ToBuffer, VectorIndex } from '../src/ai/vectorMath.js';
import { createConfig } from '../src/config.js';
import { openDatabase, withTransaction } from '../src/db/connection.js';
import { backfillShortSearchIndex, shortSearchReady, syncMediaFtsBatch } from '../src/db/mediaFts.js';
import {
  buildWhereClause,
  getBucketPage,
  getLibraries,
  getLocationsSummary,
  getStorageBreakdown,
  getTimelineBuckets,
  getTimelineSelection,
  getTimelineSkeleton,
} from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { findSimilarGroupsInLibraryAsync } from '../src/media/dedup.js';
import { FolderOperationError, setFolderAlbumCover } from '../src/media/folderAlbums.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import {
  buildPrivacySqlCondition,
  folderPrivacyKey,
  FolderPrivacyUnavailableError,
} from '../src/media/folderPrivacy.js';

const NOW = '2026-06-01T12:00:00.000Z';

function seedMediaDb(db: ReturnType<typeof openDatabase>, rootPath: string): void {
  initSchema(db);
  db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (1, ?, ?, ?)').run(
    'Main',
    rootPath,
    NOW,
  );
}

describe('Phase 1A Engine Optimizations (Zero-UDF Privacy, Short/Multi-Term FTS, MIH Dedup & Range Queries)', () => {
  it('evaluates 50+ case-insensitive privacy rules on 10k rows without lumina_privacy_fold or recursive CTEs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-p1a-priv-'));
    try {
      const db = openDatabase(path.join(tmp, 'priv.db'));
      try {
        seedMediaDb(db, tmp);
        // Ensure a mixed-case directory exists so isCaseInsensitiveDirectory detects OS behavior deterministically
        await fs.mkdir(path.join(tmp, 'Vault'), { recursive: true });

        const ins = db.prepare(`
          INSERT INTO media (
            library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
            file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
          ) VALUES (1, ?, ?, ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?)
        `);

        withTransaction(db, () => {
          for (let i = 1; i <= 10_000; i++) {
            const folder =
              i === 1
                ? 'Vault'
                : i === 2
                  ? 'Vault/Child'
                  : i === 3
                    ? 'HiddenDir/Sub'
                    : i === 4
                      ? 'Public/Keep'
                      : `Public/Dir_${i % 20}`;
            ins.run(`${folder}/img_${i}.jpg`, folder, `img_${i}.jpg`, NOW, 1_780_000_000_000 + i, NOW, NOW);
          }

          const insRule = db.prepare(
            'INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, updated_at) VALUES (1, ?, ?, ?, ?)',
          );
          insRule.run('vault', 0, 'hash-parent', NOW);
          insRule.run('vault/child', 0, 'hash-child', NOW);
          insRule.run('hiddendir', 1, null, NOW);
          for (let r = 0; r < 50; r++) {
            insRule.run(`archived_${r}`, 1, null, NOW);
          }
        });

        const unlocked = new Set([folderPrivacyKey(1, 'vault')]);
        const cond = buildPrivacySqlCondition(db, 'm', { kind: 'global', unlockedKeys: unlocked });
        assert.ok(cond.clause.length > 0);
        assert.ok(!cond.clause.includes('lumina_privacy_fold'), `Unexpected UDF in SQL: ${cond.clause}`);
        assert.ok(!cond.clause.includes('WITH RECURSIVE'), `Unexpected recursive CTE in SQL: ${cond.clause}`);

        const t0 = performance.now();
        const hiddenIds = db
          .prepare(`SELECT m.id FROM media m WHERE m.id <= 4 AND ${cond.clause} ORDER BY m.id`)
          .all(...cond.params)
          .map((r) => Number(r.id));
        const elapsedMs = performance.now() - t0;

        // If OS is case-insensitive, 'vault' rule unlocks id=1 ('Vault'), keeps id=2 ('Vault/Child') locked, hides id=3 ('HiddenDir/Sub'), shows id=4.
        // Regardless of OS case-sensitivity, id=3 is hidden and id=4 is visible, and query runs in milliseconds.
        assert.ok(!hiddenIds.includes(3));
        assert.ok(hiddenIds.includes(4));
        assert.ok(elapsedMs < 50, `Expected privacy-filtered query < 50ms, got ${elapsedMs.toFixed(2)}ms`);

        // Verify trigger updates catalog_folders on UPDATE OF folder_path
        db.prepare("UPDATE media SET folder_path = 'Archived_1/Sub', rel_path = 'Archived_1/Sub/img_4.jpg' WHERE id = 4").run();
        const condAfter = buildPrivacySqlCondition(db, 'm', { kind: 'global', unlockedKeys: unlocked });
        const rowsAfter = db
          .prepare(`SELECT m.id FROM media m WHERE m.id = 4 AND ${condAfter.clause}`)
          .all(...condAfter.params);
        assert.equal(rowsAfter.length, 0);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('indexes 1-2 char Latin/digit/Kana/Hangul/CJK tokens in media_fts_short v2 and combines multi-term FTS5 MATCH', async () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket,
          camera_model, notes, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?, ?, ?)
      `);
      withTransaction(db, () => {
        ins.run(1, 'NY_trip.jpg', 'NY_trip.jpg', NOW, 1001, 'iPhone 16 Pro', 'tokyo 2024 summer', NOW, NOW);
        ins.run(2, '4K_drone.mp4', '4K_drone.mp4', NOW, 1002, 'DJI', 'summer 2024', NOW, NOW);
        ins.run(3, 'とうきょう.jpg', 'とうきょう.jpg', NOW, 1003, '', '', NOW, NOW);
        ins.run(4, '서울여행.jpg', '서울여행.jpg', NOW, 1004, '', '', NOW, NOW);
        ins.run(5, '京都站.jpg', '京都站.jpg', NOW, 1005, '', '猫_%', NOW, NOW);
        syncMediaFtsBatch(db, [1, 2, 3, 4, 5]);
      });

      await backfillShortSearchIndex(db);
      assert.equal(shortSearchReady(db), true);

      const searchIds = (search: string) =>
        getTimelineSelection(db, { search }).buckets.flatMap((b) => b.ids);

      assert.deepEqual(searchIds('NY'), [1]);
      assert.deepEqual(searchIds('ny'), [1]);
      assert.deepEqual(searchIds('4K'), [2]);
      assert.deepEqual(searchIds('iP'), [1]);
      assert.deepEqual(searchIds('とう'), [3]);
      assert.deepEqual(searchIds('と'), [3]);
      assert.deepEqual(searchIds('서울'), [4]);
      assert.deepEqual(searchIds('서'), [4]);
      assert.deepEqual(searchIds('京都'), [5]);
      assert.deepEqual(searchIds('猫_%'), [5]);
      assert.deepEqual(searchIds('tokyo 2024 summer'), [1]);

      const multiWhere = buildWhereClause(db, { search: 'tokyo 2024 summer' });
      const matchCount = multiWhere.sql.split('media_fts MATCH ?').length - 1;
      assert.equal(matchCount, 1, `Expected combined single FTS5 MATCH, got SQL: ${multiWhere.sql}`);
    } finally {
      db.close();
    }
  });

  it('finds distant visually similar photos globally across boundaries via Multi-Index Hashing', async () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, phash, quick_hash, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 50000, 0, ?, ?, ?, ?, '2026-06', '2026-06-01', ?, ?)
      `);

      const total = 1_200;
      const anchorIdx = 1;
      const distantIdx = 900; // Beyond old 249-neighbor window
      const baseHash = 0x8000000080000000n;

      withTransaction(db, () => {
        for (let i = 1; i <= total; i++) {
          // Spread hashes cleanly so background items don't collide within test distances
          const hi = BigInt(((i * 0x9e3779b1) >>> 0)) << 32n;
          const lo = BigInt(((i * 0x85ebca6b) >>> 0));
          const phash =
            i === anchorIdx
              ? baseHash.toString(16).padStart(16, '0')
              : (hi | lo).toString(16).padStart(16, '0');
          ins.run(i, `p_${i}.jpg`, `p_${i}.jpg`, phash, `qh_${i}`, NOW, 1_780_000_000_000 + (total - i) * 1000, NOW, NOW);
        }
      });

      const updHash = db.prepare('UPDATE media SET phash = ? WHERE id = ?');
      for (const distance of [0, 1, 3, 4, 8, 9, 10, 11, 16]) {
        const lowFlip = (1n << BigInt(Math.floor(distance / 2))) - 1n;
        const highFlip = (1n << BigInt(Math.ceil(distance / 2))) - 1n;
        const mateHex = (baseHash ^ (highFlip << 32n) ^ lowFlip).toString(16).padStart(16, '0');
        updHash.run(mateHex, distantIdx);

        if (distance > 0) {
          const tooStrict = await findSimilarGroupsInLibraryAsync(db, distance - 1, 50);
          const hitStrict = tooStrict.find((g) => g.items.some((it) => it.id === anchorIdx));
          assert.equal(hitStrict, undefined, `Should not match at maxDistance=${distance - 1} for d=${distance}`);
        }

        const groups = await findSimilarGroupsInLibraryAsync(db, distance, 50);
        const match = groups.find(
          (g) => g.items.some((it) => it.id === anchorIdx) && g.items.some((it) => it.id === distantIdx),
        );
        assert.ok(match, `MIH failed to find distant pair at maxDistance=${distance}`);
        assert.equal(match.maxDistance, distance);
      }

      // Exact duplicates (same quick_hash and size <= 128KB) must still be skipped
      db.prepare('UPDATE media SET quick_hash = ? WHERE id IN (?, ?)').run('same-qh', anchorIdx, distantIdx);
      updHash.run(baseHash.toString(16).padStart(16, '0'), distantIdx);
      const dupSkipped = (await findSimilarGroupsInLibraryAsync(db, 8, 50)).find((g) =>
        g.items.some((it) => it.id === anchorIdx),
      );
      assert.equal(dupSkipped, undefined);
    } finally {
      db.close();
    }
  });

  it('uses index range seek for subfolders and pre-resolves hierarchical tag IDs', () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?)
      `);
      withTransaction(db, () => {
        ins.run(1, 'Trips/a.jpg', 'Trips', 'a.jpg', NOW, 1001, NOW, NOW);
        ins.run(2, 'Trips/Japan/b.jpg', 'Trips/Japan', 'b.jpg', NOW, 1002, NOW, NOW);
        ins.run(3, 'Trips2/c.jpg', 'Trips2', 'c.jpg', NOW, 1003, NOW, NOW);
        db.prepare('INSERT INTO tags (id, path, created_at) VALUES (1, ?, ?), (2, ?, ?), (3, ?, ?)').run(
          'travel',
          NOW,
          'travel/japan',
          NOW,
          'travel2',
          NOW,
        );
        db.prepare('INSERT INTO media_tags (tag_id, media_id) VALUES (1, 1), (2, 2), (3, 3)').run();
      });

      const folderWhere = buildWhereClause(db, {
        libraryId: 1,
        folderPath: 'Trips',
        includeSubfolders: true,
      });
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM media m ${folderWhere.sql}`)
        .all(...folderWhere.params) as Array<{ detail: string }>;
      assert.ok(
        plan.some((r) => String(r.detail).includes('idx_media_folder_period')),
        `Expected idx_media_folder_period in plan, got ${JSON.stringify(plan)}`,
      );

      assert.deepEqual(
        getTimelineSelection(db, { libraryId: 1, folderPath: 'Trips', includeSubfolders: true }).buckets[0].ids,
        [2, 1],
      );
      assert.deepEqual(getTimelineSelection(db, { tagPath: 'travel' }).buckets[0].ids, [2, 1]);
      assert.deepEqual(getTimelineSelection(db, { tagPath: 'missing-tag' }).buckets, []);
    } finally {
      db.close();
    }
  });

  it('uses driving IN subqueries for global collection filters while preserving EXISTS on ranged queries', () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?)
      `);
      withTransaction(db, () => {
        for (let i = 1; i <= 400; i++) {
          ins.run(i, `p_${i}.jpg`, `p_${i}.jpg`, NOW, 1000 + i, NOW, NOW);
        }
        db.prepare('INSERT INTO tags (id, path, created_at) VALUES (1, ?, ?), (2, ?, ?)').run(
          'travel',
          NOW,
          'travel/japan',
          NOW,
        );
        db.prepare('INSERT INTO media_tags (tag_id, media_id) VALUES (1, 1), (2, 2)').run();
        db.prepare('INSERT INTO albums (id, name, created_at, updated_at) VALUES (1, ?, ?, ?)').run(
          'Favorites',
          NOW,
          NOW,
        );
        db.prepare('INSERT INTO album_media (album_id, media_id, added_at) VALUES (1, 1, ?), (1, 3, ?)').run(NOW, NOW);
        db.prepare('INSERT INTO people (id, name, created_at, updated_at) VALUES (1, ?, ?, ?)').run(
          'Alice',
          NOW,
          NOW,
        );
        // Two faces of Alice in media 1 must still count media 1 once
        const insFace = db.prepare(
          'INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at) VALUES (?, 1, 0.1, 0.1, 0.2, 0.2, 0.9, zeroblob(4), ?)',
        );
        insFace.run(1, NOW);
        insFace.run(1, NOW);
        insFace.run(4, NOW);
      });
      db.exec('ANALYZE');

      for (const filter of [{ tagPath: 'travel' }, { albumId: 1 }, { personId: 1 }]) {
        const where = buildWhereClause(db, filter);
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN SELECT COALESCE(m.estimated_period, m.month_bucket) AS bucket, COUNT(*) FROM media m ${where.sql} GROUP BY bucket`)
          .all(...where.params)
          .map((r) => String(r.detail))
          .join(' | ');
        assert.match(plan, /LIST SUBQUERY/, `Expected LIST SUBQUERY in ${plan}`);
        assert.match(plan, /INTEGER PRIMARY KEY|rowid=\?/, `Expected rowid seek in ${plan}`);
      }

      const rangedWhere = buildWhereClause(
        db,
        { albumId: 1 },
        ['COALESCE(m.estimated_period, m.month_bucket) = ?'],
        ['2026-06'],
      );
      const rangedPlan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM media m ${rangedWhere.sql}`)
        .all(...rangedWhere.params)
        .map((r) => String(r.detail))
        .join(' | ');
      // SQLite 3.49 reports a correlated subquery. Newer builds label the index lookup itself EXISTS.
      assert.match(rangedWhere.sql, /\bEXISTS\s*\(SELECT 1 FROM album_media am WHERE am\.media_id = m\.id\b/);
      assert.match(rangedPlan, /\b(?:SEARCH am EXISTS|CORRELATED SCALAR SUBQUERY \d+)\b/);
      assert.match(rangedPlan, /SEARCH am(?: EXISTS)? USING (?:COVERING )?INDEX [^|]*\(album_id=\? AND media_id=\?\)/);
      assert.ok(!rangedPlan.includes('LIST SUBQUERY'), `Did not expect LIST SUBQUERY in ${rangedPlan}`);
      const rangedIds = db.prepare(`SELECT m.id FROM media m ${rangedWhere.sql} ORDER BY m.id`).all(...rangedWhere.params);
      assert.deepEqual(rangedIds.map(row => row.id), [1, 3]);

      const checkFilter = (filter: { tagPath?: string; albumId?: number; personId?: number }, expectedIds: number[]) => {
        const buckets = getTimelineBuckets(db, filter);
        assert.equal(buckets.totalCount, expectedIds.length);
        const skelMonth = getTimelineSkeleton(db, filter, 1000, 'month');
        assert.equal(skelMonth.header.totalCount, expectedIds.length);
        assert.deepEqual(Array.from(skelMonth.ids), expectedIds);
        const skelDay = getTimelineSkeleton(db, filter, 1000, 'day');
        assert.equal(skelDay.header.totalCount, expectedIds.length);
        assert.deepEqual(Array.from(skelDay.ids), expectedIds);
        const page = getBucketPage(db, '2026-06', filter, {
          limit: 10,
          offset: 0,
          previous: false,
          idsOnly: true,
        });
        assert.deepEqual(page.ids, expectedIds);
      };

      checkFilter({ tagPath: 'travel' }, [2, 1]);
      checkFilter({ albumId: 1 }, [3, 1]);
      checkFilter({ personId: 1 }, [4, 1]);
    } finally {
      db.close();
    }
  });

  it('computes exact getLocationsSummary totals for both <500 and >=500 GPS bins without scanning media', () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket,
          gps_lat, gps_lng, location_name, deleted_at, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?, ?, ?, ?, ?)
      `);
      withTransaction(db, () => {
        db.prepare(
          'INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, updated_at) VALUES (1, ?, 0, ?, ?)',
        ).run('Locked', 'hash', NOW);
        ins.run(1, 'a.jpg', '', 'a.jpg', NOW, 1001, 35.0, 135.0, 'Kyoto', null, NOW, NOW);
        ins.run(2, 'b.jpg', '', 'b.jpg', NOW, 1002, 35.01, 135.01, 'Kyoto', null, NOW, NOW);
        ins.run(3, 'c.jpg', '', 'c.jpg', NOW, 1003, null, null, 'Osaka', null, NOW, NOW);
        ins.run(4, 'Locked/d.jpg', 'Locked', 'd.jpg', NOW, 1004, 40.0, 140.0, 'Sapporo', null, NOW, NOW);
        ins.run(5, 'e.jpg', '', 'e.jpg', NOW, 1005, 35.6, 139.7, 'Tokyo', NOW, NOW, NOW);
      });

      const small = getLocationsSummary(db);
      assert.equal(small.totalCities, 2);
      assert.equal(small.totalWithLocation, 3);
      assert.equal(small.totalWithGps, 2);
      assert.equal(small.points.length, 1);
      assert.equal(small.points[0].count, 2);

      // Exceed the 500-bin point cap so totalWithGps uses the idx_media_gps fallback query
      withTransaction(db, () => {
        for (let i = 0; i < 505; i++) {
          const lat = Math.floor(i / 50) * 0.5 - 20;
          const lng = (i % 50) * 0.5 - 20;
          ins.run(10 + i, `g_${i}.jpg`, '', `g_${i}.jpg`, NOW, 2000 + i, lat, lng, null, null, NOW, NOW);
        }
      });

      const large = getLocationsSummary(db);
      assert.equal(large.points.length, 500);
      assert.equal(large.totalWithGps, 507);
      assert.equal(large.totalWithLocation, 3);
    } finally {
      db.close();
    }
  });

  it('computes single-scan getStorageBreakdown consistently for 0, 1, 2-16, and >16 libraries', () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem1');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, live_photo_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket,
          is_screenshot, deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '2026-06', '2026-06-01', ?, ?, ?, ?)
      `);

      withTransaction(db, () => {
        db.prepare(
          'INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, updated_at) VALUES (1, ?, 0, ?, ?)',
        ).run('Vault', 'hash', NOW);
        ins.run(1, 1, 'a.jpg', '', 'a.jpg', 'jpg', 'photo', 'image/jpeg', 1000, 200, NOW, 1001, 0, null, NOW, NOW);
        ins.run(2, 1, 'b.mp4', '', 'b.mp4', 'mp4', 'video', 'video/mp4', 5000, null, NOW, 1002, 0, null, NOW, NOW);
        ins.run(3, 1, 'c.png', '', 'c.png', 'png', 'photo', 'image/png', 800, null, NOW, 1003, 1, null, NOW, NOW);
        ins.run(4, 1, 'd.dng', '', 'd.dng', 'dng', 'photo', 'image/x-adobe-dng', 9000, null, NOW, 1004, 0, null, NOW, NOW);
        ins.run(5, 1, 'trash.jpg', '', 'trash.jpg', 'jpg', 'photo', 'image/jpeg', 3000, 500, NOW, 1005, 0, NOW, NOW, NOW);
        ins.run(6, 1, 'Vault/secret.jpg', 'Vault', 'secret.jpg', 'jpg', 'photo', 'image/jpeg', 4000, null, NOW, 1006, 0, null, NOW, NOW);
      });

      const emptyScope = getStorageBreakdown(db, { allowedLibraryIds: [] });
      assert.equal(emptyScope.totalCount, 0);
      assert.equal(emptyScope.totalBytes, 0);
      assert.deepEqual(emptyScope.byLibrary, []);

      const single = getStorageBreakdown(db, {});
      assert.equal(single.totalCount, 4);
      assert.equal(single.totalBytes, 16000);
      assert.equal(single.photoCount, 3);
      assert.equal(single.photoBytes, 10800);
      assert.equal(single.videoCount, 1);
      assert.equal(single.videoBytes, 5000);
      assert.equal(single.screenshotCount, 1);
      assert.equal(single.screenshotBytes, 800);
      assert.equal(single.rawCount, 1);
      assert.equal(single.rawBytes, 9000);
      assert.equal(single.livePhotoBytes, 200);
      assert.equal(single.trashCount, 1);
      assert.equal(single.trashBytes, 3500);
      assert.deepEqual(single.byLibrary, [{ libraryId: 1, name: 'Main', totalBytes: 16000, itemCount: 4 }]);

      // Add library 2 (largest) and library 3 (empty) -> exercises libs.length <= 16 branch
      withTransaction(db, () => {
        const insLib = db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (?, ?, ?, ?)');
        insLib.run(2, 'Lib2', '/mem2', NOW);
        insLib.run(3, 'Lib3', '/mem3', NOW);
        ins.run(7, 2, 'v.mp4', '', 'v.mp4', 'mp4', 'video', 'video/mp4', 20000, null, NOW, 1007, 0, null, NOW, NOW);
      });

      const medium = getStorageBreakdown(db, {});
      assert.equal(medium.totalCount, 5);
      assert.equal(medium.totalBytes, 36000);
      assert.equal(medium.videoCount, 2);
      assert.equal(medium.videoBytes, 25000);
      assert.deepEqual(medium.byLibrary, [
        { libraryId: 2, name: 'Lib2', totalBytes: 20000, itemCount: 1 },
        { libraryId: 1, name: 'Main', totalBytes: 16000, itemCount: 4 },
        { libraryId: 3, name: 'Lib3', totalBytes: 0, itemCount: 0 },
      ]);

      // Add libraries 4..18 -> exercises libs.length > 16 GROUP BY branch
      withTransaction(db, () => {
        const insLib = db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (?, ?, ?, ?)');
        for (let id = 4; id <= 18; id++) {
          insLib.run(id, `Lib${id}`, `/mem${id}`, NOW);
        }
        ins.run(8, 18, 'extra.jpg', '', 'extra.jpg', 'jpg', 'photo', 'image/jpeg', 500, null, NOW, 1008, 0, null, NOW, NOW);
      });

      const many = getStorageBreakdown(db, {});
      assert.equal(many.totalCount, 6);
      assert.equal(many.totalBytes, 36500);
      assert.equal(many.byLibrary.length, 18);
      assert.deepEqual(many.byLibrary.slice(0, 3), [
        { libraryId: 2, name: 'Lib2', totalBytes: 20000, itemCount: 1 },
        { libraryId: 1, name: 'Main', totalBytes: 16000, itemCount: 4 },
        { libraryId: 18, name: 'Lib18', totalBytes: 500, itemCount: 1 },
      ]);
      assert.equal(many.byLibrary[17].itemCount, 0);
      assert.equal(many.byLibrary[17].totalBytes, 0);
    } finally {
      db.close();
    }
  });

  it('skips non-hex 16-char phashes in JS and lazily verifies live_fingerprints motion_hash', async () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, phash, quick_hash, live_photo_rel_path,
          taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 50000, 0, ?, ?, ?, ?, ?, '2026-06', '2026-06-01', ?, ?)
      `);
      withTransaction(db, () => {
        ins.run(1, 'a.jpg', 'a.jpg', '8000000080000000', 'qh1', null, NOW, 2001, NOW, NOW);
        ins.run(2, 'b.jpg', 'b.jpg', '8000000080000001', 'qh2', null, NOW, 2002, NOW, NOW);
        // Two invalid non-hex 16-char phashes that would collide at distance 0 if not filtered
        ins.run(3, 'bad1.jpg', 'bad1.jpg', 'zzzzzzzzzzzzzzzz', 'qh3', null, NOW, 2003, NOW, NOW);
        ins.run(4, 'bad2.jpg', 'bad2.jpg', 'zzzzzzzzzzzzzzzz', 'qh4', null, NOW, 2004, NOW, NOW);
        // Live photo pair sharing quick_hash and phash; only identical motion_hash marks them exact duplicates
        ins.run(5, 'live1.jpg', 'live1.jpg', 'f0000000f0000000', 'same-live-qh', 'live1.mov', NOW, 2005, NOW, NOW);
        ins.run(6, 'live2.jpg', 'live2.jpg', 'f0000000f0000000', 'same-live-qh', 'live2.mov', NOW, 2006, NOW, NOW);
      });

      const groupsInitial = await findSimilarGroupsInLibraryAsync(db, 4, 50);
      assert.equal(groupsInitial.length, 2);
      const allIdsInitial = groupsInitial.flatMap((g) => g.items.map((it) => it.id)).sort((a, b) => a - b);
      assert.deepEqual(allIdsInitial, [1, 2, 5, 6]);

      db.prepare('INSERT INTO live_fingerprints (media_id, motion_hash, mtime_ms) VALUES (5, ?, 0), (6, ?, 0)').run(
        'motion-a',
        'motion-b',
      );
      assert.equal((await findSimilarGroupsInLibraryAsync(db, 4, 50)).length, 2);

      db.prepare('UPDATE live_fingerprints SET motion_hash = ? WHERE media_id = 6').run('motion-a');
      const groupsAfter = await findSimilarGroupsInLibraryAsync(db, 4, 50);
      assert.equal(groupsAfter.length, 1);
      assert.deepEqual(
        groupsAfter[0].items.map((it) => it.id).sort((a, b) => a - b),
        [1, 2],
      );
    } finally {
      db.close();
    }
  });

  it('computes single-eval LEFT JOIN getLibraries counts across empty, trashed-only, missing, and locked folders', () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem1');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, live_photo_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket,
          missing_since, deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'jpg', 'photo', 'image/jpeg', ?, ?, 0, '2026-06-01T12:00:00.000Z', 2001, '2026-06', '2026-06-01', ?, ?, ?, ?)
      `);
      withTransaction(db, () => {
        db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (2, ?, ?, ?), (3, ?, ?, ?)').run(
          'TrashedOnly',
          '/mem2',
          NOW,
          'EmptyLib',
          '/mem3',
          NOW,
        );
        db.prepare(
          'INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, updated_at) VALUES (1, ?, 0, ?, ?)',
        ).run('Vault', 'hash', NOW);

        ins.run(1, 1, 'a.jpg', '', 'a.jpg', 1000, 200, null, null, NOW, NOW);
        ins.run(2, 1, 'b.jpg', '', 'b.jpg', 500, null, NOW, null, NOW, NOW);
        ins.run(3, 1, 'trash.jpg', '', 'trash.jpg', 3000, null, null, NOW, NOW, NOW);
        ins.run(4, 1, 'Vault/secret.jpg', 'Vault', 'secret.jpg', 4000, null, null, null, NOW, NOW);
        ins.run(5, 2, 'gone.jpg', '', 'gone.jpg', 2500, null, null, NOW, NOW, NOW);
      });

      const lockedLibs = getLibraries(db);
      assert.deepEqual(
        lockedLibs.map((l) => ({
          id: l.id,
          itemCount: l.itemCount,
          missingCount: l.missingCount,
          totalBytes: l.totalBytes,
        })),
        [
          { id: 1, itemCount: 2, missingCount: 1, totalBytes: 1700 },
          { id: 2, itemCount: 0, missingCount: 0, totalBytes: 0 },
          { id: 3, itemCount: 0, missingCount: 0, totalBytes: 0 },
        ],
      );

      const unlockedLibs = getLibraries(db, new Set([folderPrivacyKey(1, 'Vault')]));
      assert.equal(unlockedLibs[0].itemCount, 3);
      assert.equal(unlockedLibs[0].missingCount, 1);
      assert.equal(unlockedLibs[0].totalBytes, 5700);
    } finally {
      db.close();
    }
  });

  it('caches AiManager.getStatus() counts per DB revision while staying fail-closed on folder privacy errors', async (t) => {
    const db = openDatabase(':memory:');
    seedMediaDb(db, '/mem-ai');
    const cfg = createConfig({ dataDir: '/mem-ai-data', host: '127.0.0.1' });
    const ai = new AiManager(db, cfg, {
      clipEngine: {
        modelId: 'stub-clip',
        isLoaded: () => false,
        dispose: async () => {},
        embedImage: async () => new Float32Array([1, 0]),
        embedText: async () => new Float32Array([1, 0]),
      },
      faceEngine: { isLoaded: () => false, dispose: async () => {}, detectFaces: async () => [] },
      ocrEngine: { isLoaded: () => false, dispose: async () => {}, extractText: async () => '' },
    });

    try {
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, is_screenshot, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?, ?)
      `);
      withTransaction(db, () => {
        ins.run(1, 'p1.jpg', 'p1.jpg', NOW, 1001, 0, NOW, NOW);
        ins.run(2, 'p2.jpg', 'p2.jpg', NOW, 1002, 1, NOW, NOW);
        db.prepare(
          'INSERT INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at) VALUES (2, 1, 1, 1, ?, ?)',
        ).run('hello receipt', NOW);
        db.prepare('INSERT INTO people (id, name, created_at, updated_at) VALUES (1, ?, ?, ?)').run('Bob', NOW, NOW);
        db.prepare(
          'INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at) VALUES (2, 1, 0.1, 0.1, 0.2, 0.2, 0.9, zeroblob(4), ?)',
        ).run(NOW);
      });

      const first = ai.getStatus();
      assert.equal(first.totalPhotos, 2);
      assert.equal(first.tasks.clip.processed, 1);
      assert.equal(first.tasks.ocr.total, 1);
      assert.equal(first.tasks.ocr.processed, 1);
      assert.equal(first.ocrWithTextCount, 1);
      assert.equal(first.peopleCount, 1);
      assert.equal(first.facesCount, 1);

      const originalPrepare = db.prepare.bind(db);
      const countSqls: string[] = [];
      const spy = t.mock.method(db, 'prepare', (sql: string) => {
        if (/media_ai_state|media_faces/i.test(sql)) countSqls.push(sql);
        return originalPrepare(sql);
      });
      try {
        const cached = ai.getStatus();
        assert.equal(countSqls.length, 0, `Expected warm getStatus cache hit, saw SQL: ${countSqls.join('; ')}`);
        assert.equal(cached.totalPhotos, 2);
        assert.equal(cached.facesCount, 1);
      } finally {
        spy.mock.restore();
      }

      const allScope = ai.updateSettings({ ocrScope: 'all' });
      assert.equal(allScope.tasks.ocr.total, 2);

      ins.run(3, 'p3.jpg', 'p3.jpg', NOW, 1003, 0, NOW, NOW);
      const afterInsert = ai.getStatus();
      assert.equal(afterInsert.totalPhotos, 3);

      const fault = t.mock.method(db, 'prepare', (sql: string) => {
        if (/FROM folder_privacy/i.test(sql)) throw new Error('privacy store offline');
        return originalPrepare(sql);
      });
      try {
        assert.throws(() => ai.getStatus(), FolderPrivacyUnavailableError);
      } finally {
        fault.mock.restore();
      }
    } finally {
      await ai.stopAll();
      db.close();
    }
  });

  it('produces identical VectorIndex results using scratch buffer normalization in loadFromDb', async () => {
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, '/mem');
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, deleted_at, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?, ?)
      `);
      const v1 = new Float32Array([3, 4, 0, 0]);
      const v2 = new Float32Array([1, 1, 1, 1]);
      withTransaction(db, () => {
        ins.run(1, 'a.jpg', 'a.jpg', NOW, 1001, null, NOW, NOW);
        ins.run(2, 'b.jpg', 'b.jpg', NOW, 1002, null, NOW, NOW);
        ins.run(3, 'bad.jpg', 'bad.jpg', NOW, 1003, null, NOW, NOW);
        ins.run(4, 'trash.jpg', 'trash.jpg', NOW, 1004, NOW, NOW, NOW);

        const insEmb = db.prepare(
          'INSERT INTO media_embeddings (media_id, model, dim, vector, updated_at) VALUES (?, ?, ?, ?, ?)',
        );
        insEmb.run(1, 'test-clip', 4, float32ToBuffer(v1), NOW);
        insEmb.run(2, 'test-clip', 4, float32ToBuffer(v2), NOW);
        insEmb.run(3, 'test-clip', 4, Buffer.alloc(8), NOW); // malformed byteLength -> skipped
        insEmb.run(4, 'test-clip', 4, float32ToBuffer(v2), NOW); // deleted media -> ignored
      });

      const idxLoaded = new VectorIndex();
      await idxLoaded.loadFromDb(db, 'test-clip', new AbortController().signal, () => {});
      const idxDirect = new VectorIndex();
      idxDirect.upsert(1, v1, 1);
      idxDirect.upsert(2, v2, 1);

      assert.equal(idxLoaded.size(), 2);
      const q = new Float32Array([0.6, 0.8, 0, 0]);
      const loadedHits = idxLoaded.search(q, 10);
      assert.deepEqual(loadedHits, idxDirect.search(q, 10));
      assert.equal(loadedHits[0].mediaId, 1);
    } finally {
      db.close();
    }
  });

  it('repairs cover_face_id using only active media on reassignFace and coalesces concurrent ensureFaceThumb', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-p11-people-'));
    const db = openDatabase(':memory:');
    try {
      seedMediaDb(db, tmp);
      const ins = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, deleted_at, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?, ?)
      `);
      const insFace = db.prepare(
        'INSERT INTO media_faces (id, media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at) VALUES (?, ?, 1, 0.1, 0.1, 0.5, 0.5, ?, zeroblob(4), ?)',
      );
      withTransaction(db, () => {
        ins.run(1, 'm1.jpg', 'm1.jpg', NOW, 1001, null, NOW, NOW);
        ins.run(2, 'm2_trashed.jpg', 'm2_trashed.jpg', NOW, 1002, NOW, NOW, NOW);
        ins.run(3, 'm3.jpg', 'm3.jpg', NOW, 1003, null, NOW, NOW);
        db.prepare('INSERT INTO people (id, name, cover_face_id, created_at, updated_at) VALUES (1, ?, 1, ?, ?)').run(
          'Alice',
          NOW,
          NOW,
        );
        insFace.run(1, 1, 0.95, NOW);
        insFace.run(2, 2, 0.99, NOW); // Higher confidence, but photo is trashed
        insFace.run(3, 3, 0.70, NOW);
      });

      const firstMove = reassignFace(db, 1, null, 'Bob');
      assert.ok(firstMove && firstMove.personId > 1);
      const personAfterFirst = db.prepare('SELECT cover_face_id FROM people WHERE id = 1').get() as {
        cover_face_id: number | null;
      };
      assert.equal(personAfterFirst.cover_face_id, 3, 'Must choose active face 3 instead of trashed face 2');

      const secondMove = reassignFace(db, 3, firstMove.personId);
      assert.equal(secondMove?.personId, firstMove.personId);
      const personOnlyTrashed = db.prepare('SELECT cover_face_id FROM people WHERE id = 1').get() as
        | { cover_face_id: number | null }
        | undefined;
      assert.ok(personOnlyTrashed, 'Person with remaining trashed face should be kept until purge');
      assert.equal(personOnlyTrashed.cover_face_id, null);

      const facesCacheDir = path.join(tmp, 'faces-cache');
      await fs.mkdir(facesCacheDir, { recursive: true });
      const imgPath = path.join(tmp, 'm1.jpg');
      await sharp({
        create: { width: 100, height: 100, channels: 3, background: { r: 200, g: 120, b: 60 } },
      })
        .jpeg()
        .toFile(imgPath);

      const inFlight = new Map<number, Promise<string | null>>();
      let resolveCalls = 0;
      const results = await Promise.all(
        [1, 2, 3, 4].map(() =>
          ensureFaceThumb(
            db,
            facesCacheDir,
            inFlight,
            async () => {
              resolveCalls++;
              await new Promise((r) => setTimeout(r, 25));
              return { filePath: imgPath, cleanup: async () => {} };
            },
            1,
          ),
        ),
      );

      const expectedOut = path.join(facesCacheDir, '1.webp');
      assert.equal(resolveCalls, 1);
      assert.equal(inFlight.size, 0);
      assert.deepEqual(results, [expectedOut, expectedOut, expectedOut, expectedOut]);
      const st = await fs.stat(expectedOut);
      assert.ok(st.isFile() && st.size > 0);
    } finally {
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('rejects cross-library folder album covers while preserving 403 scope check first', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-p12-cover-'));
    const lib1Dir = path.join(tmp, 'lib1');
    const lib2Dir = path.join(tmp, 'lib2');
    await fs.mkdir(lib1Dir, { recursive: true });
    await fs.mkdir(lib2Dir, { recursive: true });
    const db = openDatabase(':memory:');
    try {
      initSchema(db);
      withTransaction(db, () => {
        db.prepare(
          'INSERT INTO libraries (id, name, root_path, root_identity, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(1, 'Lib1', lib1Dir, rootIdentity(lib1Dir), NOW);
        db.prepare(
          'INSERT INTO libraries (id, name, root_path, root_identity, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(2, 'Lib2', lib2Dir, rootIdentity(lib2Dir), NOW);
        db.prepare(`
          INSERT INTO media (
            id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
            file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
          ) VALUES (?, ?, ?, 'Trips', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?)
        `).run(200, 2, 'Trips/p2.jpg', 'p2.jpg', NOW, 2000, NOW, NOW);
      });

      assert.throws(
        () => setFolderAlbumCover(db, 1, 'Trips', 200, [1]),
        (err: unknown) => err instanceof FolderOperationError && err.statusCode === 403,
      );

      assert.throws(
        () => setFolderAlbumCover(db, 1, 'Trips', 200, null),
        (err: unknown) => err instanceof FolderOperationError && err.statusCode === 400,
      );

      const emptyCount = db.prepare('SELECT COUNT(*) AS cnt FROM folder_covers').get() as { cnt: number };
      assert.equal(emptyCount.cnt, 0);

      db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
        ) VALUES (?, ?, ?, 'Trips', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?)
      `).run(100, 1, 'Trips/p1.jpg', 'p1.jpg', NOW, 1000, NOW, NOW);

      setFolderAlbumCover(db, 1, 'Trips', 100, null);
      const saved = db
        .prepare('SELECT cover_media_id FROM folder_covers WHERE library_id = 1 AND folder_path = ?')
        .get('Trips') as { cover_media_id: number } | undefined;
      assert.equal(saved?.cover_media_id, 100);
    } finally {
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
