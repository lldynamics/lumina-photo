import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs, type AppConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import type { MediaFilterParams } from '../src/types.js';
import { getTimelineSkeleton, syncMediaFtsBatch } from '../src/db/queries.js';
import { SkeletonReader } from '../src/db/skeletonReader.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import {
  decodeThumbBatchBinary,
  decodeTimelineSkeletonBinary,
  encodeTimelineSkeletonBinary,
} from '../src/timelineBinary.js';

function rawToArrayBuffer(raw: Buffer): ArrayBuffer {
  return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
}

describe('Timeline Binary Skeleton, Batch Items, Batch Thumbnails & 100k Covering Index', () => {
  let rootDir: string;
  let lib1Dir: string;
  let lib2Dir: string;
  let dataDir: string;
  let cfg: AppConfig;
  let db: DatabaseSync;
  let scanner: ScanManager;
  let lan: LanDiscoveryService;
  let app: FastifyInstance;
  let lib1Id = 0;
  let lib2Id = 0;
  let publicId = 0;
  let lockedId = 0;
  let excludedId = 0;
  let lib2IdMedia = 0;
  let adminCookie = '';
  let viewerCookie = '';

  before(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-skel-test-'));
    lib1Dir = path.join(rootDir, 'lib1');
    lib2Dir = path.join(rootDir, 'lib2');
    dataDir = path.join(rootDir, 'data');

    await fsPromises.mkdir(path.join(lib1Dir, 'secret'), { recursive: true });
    await fsPromises.mkdir(path.join(lib1Dir, 'hidden'), { recursive: true });
    await fsPromises.mkdir(lib2Dir, { recursive: true });

    await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 80, b: 60 } },
    })
      .jpeg({ quality: 88 })
      .toFile(path.join(lib1Dir, 'landscape.jpg'));

    await sharp({
      create: { width: 450, height: 900, channels: 3, background: { r: 40, g: 120, b: 220 } },
    })
      .jpeg({ quality: 88 })
      .toFile(path.join(lib1Dir, 'secret', 'portrait_secret.jpg'));

    await sharp({
      create: { width: 600, height: 600, channels: 3, background: { r: 60, g: 180, b: 90 } },
    })
      .jpeg({ quality: 88 })
      .toFile(path.join(lib1Dir, 'hidden', 'square_excluded.jpg'));

    await sharp({
      create: { width: 1200, height: 600, channels: 3, background: { r: 160, g: 100, b: 200 } },
    })
      .jpeg({ quality: 88 })
      .toFile(path.join(lib2Dir, 'other_lib.jpg'));

    cfg = createConfig({
      dataDir,
      port: 0,
      scanConcurrency: 2,
      allowedRoots: [lib1Dir, lib2Dir],
    });
    ensureDataDirs(cfg);
    db = openDatabase(cfg.dbPath);
    initSchema(db);
    scanner = new ScanManager(db, cfg);
    lan = new LanDiscoveryService();
    app = await buildApp(cfg, db, scanner, lan);

    const add1 = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: '主图库', rootPath: lib1Dir },
    });
    assert.equal(add1.statusCode, 201);
    lib1Id = add1.json().library.id;

    const add2 = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: '独立图库2', rootPath: lib2Dir },
    });
    assert.equal(add2.statusCode, 201);
    lib2Id = add2.json().library.id;

    for (let i = 0; i < 80; i++) {
      const sys = (await app.inject({ method: 'GET', url: '/api/system/info' })).json();
      if (sys.scan.status === 'idle' && sys.stats.totalMedia === 4) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const rowFor = (name: string) =>
      Number((db.prepare('SELECT id FROM media WHERE filename = ?').get(name) as { id: number | bigint }).id);
    publicId = rowFor('landscape.jpg');
    lockedId = rowFor('portrait_secret.jpg');
    excludedId = rowFor('square_excluded.jpg');
    lib2IdMedia = rowFor('other_lib.jpg');

    // Ensure thumbnails exist on disk for all 4 items
    for (const id of [publicId, lockedId, excludedId, lib2IdMedia]) {
      const tRes = await app.inject({ method: 'GET', url: `/api/media/${id}/thumb/sm` });
      assert.equal(tRes.statusCode, 200);
    }

    // Configure admin passcode + scoped viewer user + locked & excluded folders
    const setPw = await app.inject({
      method: 'POST',
      url: '/api/auth/passcode',
      payload: { newPasscode: 'admin1234', requireOnLoopback: true },
    });
    assert.equal(setPw.statusCode, 200);

    const loginAdmin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { passcode: 'admin1234' },
    });
    assert.equal(loginAdmin.statusCode, 200);
    adminCookie = loginAdmin.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    const lockRes = await app.inject({
      method: 'PUT',
      url: '/api/folder-privacy/rule',
      headers: { cookie: adminCookie },
      payload: {
        libraryId: lib1Id,
        folderPath: 'secret',
        lockAction: 'set',
        newPasscode: 'folder1234',
      },
    });
    assert.equal(lockRes.statusCode, 200);

    const exclRes = await app.inject({
      method: 'PUT',
      url: '/api/folder-privacy/rule',
      headers: { cookie: adminCookie },
      payload: { libraryId: lib1Id, folderPath: 'hidden', isExcluded: true },
    });
    assert.equal(exclRes.statusCode, 200);

    const createViewer = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie },
      payload: {
        username: 'guestviewer',
        displayName: '只读访客',
        role: 'viewer',
        passcode: 'viewer1234',
        allowedLibraryIds: [lib1Id],
      },
    });
    assert.equal(createViewer.statusCode, 201);

    const loginViewer = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'guestviewer', passcode: 'viewer1234' },
    });
    assert.equal(loginViewer.statusCode, 200);
    viewerCookie = loginViewer.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  });

  after(async () => {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    await exiftool.end();
    db.close();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  it('serves binary timeline skeleton matching buckets, supports fallback mode, and enforces locked/excluded/viewer isolation', async () => {
    // 1. Admin global skeleton excludes locked & excluded folders, includes publicId + lib2IdMedia
    const skelRes = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton',
      headers: { cookie: adminCookie },
    });
    assert.equal(skelRes.statusCode, 200);
    assert.equal(skelRes.headers['cache-control'], 'private, no-cache');
    assert.match(String(skelRes.headers['content-type']), /application\/octet-stream/);

    const decoded = decodeTimelineSkeletonBinary(rawToArrayBuffer(skelRes.rawPayload));
    assert.equal(decoded.header.mode, 'full');
    assert.equal(decoded.header.totalCount, 2);
    const idList = Array.from(decoded.ids);
    assert.ok(idList.includes(publicId));
    assert.ok(idList.includes(lib2IdMedia));
    assert.ok(!idList.includes(lockedId), 'Locked photo must not leak in global skeleton');
    assert.ok(!idList.includes(excludedId), 'Excluded photo must not leak in global skeleton');
    assert.ok((decoded.header.buckets[0].sumAspectRatio ?? 0) > 2);

    // 2. Fallback mode when maxItems < totalCount
    const fbRes = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton?maxItems=1',
      headers: { cookie: adminCookie },
    });
    assert.equal(fbRes.statusCode, 200);
    const fbDecoded = decodeTimelineSkeletonBinary(rawToArrayBuffer(fbRes.rawPayload));
    assert.equal(fbDecoded.header.mode, 'fallback');
    assert.equal(fbDecoded.header.totalCount, 2);
    assert.equal(fbDecoded.ids.length, 0);
    assert.ok((fbDecoded.header.buckets[0].sumAspectRatio ?? 0) > 2);

    // 3. Locked folder skeleton returns locked=true header with 0 items
    const lockedSkelRes = await app.inject({
      method: 'GET',
      url: `/api/timeline/skeleton?libraryId=${lib1Id}&folderPath=secret`,
      headers: { cookie: adminCookie },
    });
    assert.equal(lockedSkelRes.statusCode, 200);
    const lockedSkel = decodeTimelineSkeletonBinary(rawToArrayBuffer(lockedSkelRes.rawPayload));
    assert.equal(lockedSkel.header.locked, true);
    assert.equal(lockedSkel.header.totalCount, 0);

    // 4. Direct excluded folder skeleton IS visible to admin
    const exclSkelRes = await app.inject({
      method: 'GET',
      url: `/api/timeline/skeleton?libraryId=${lib1Id}&folderPath=hidden`,
      headers: { cookie: adminCookie },
    });
    const exclSkel = decodeTimelineSkeletonBinary(rawToArrayBuffer(exclSkelRes.rawPayload));
    assert.deepEqual(Array.from(exclSkel.ids), [excludedId]);

    // 5. Read-only viewer scoped to lib1 sees ONLY publicId (not lib2, not locked, not excluded)
    const viewerSkelRes = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton',
      headers: { cookie: viewerCookie },
    });
    assert.equal(viewerSkelRes.statusCode, 200);
    const viewerSkel = decodeTimelineSkeletonBinary(rawToArrayBuffer(viewerSkelRes.rawPayload));
    assert.deepEqual(Array.from(viewerSkel.ids), [publicId]);
  });

  it('verifies a single visible scan on demand, without reading hidden items or changing originals', async () => {
    const read = (ids: string, key = 'verify') => app.inject({
      method: 'GET', headers: { cookie: viewerCookie }, url: `/api/timeline/items?ids=${ids}&contentKey=${key}`,
    });
    const file = path.join(lib1Dir, 'landscape.jpg');
    const before = await fsPromises.readFile(file);
    const digest = createHash('sha256').update(before).digest('hex');
    assert.equal((await read(`${publicId},${lockedId}`)).statusCode, 400);
    for (const id of [lockedId, excludedId, lib2IdMedia]) {
      assert.deepEqual((await read(String(id))).json().items, []);
    }
    db.prepare('UPDATE media SET full_hash=NULL WHERE id=?').run(publicId);
    assert.equal((await read(String(publicId), '1')).json().items[0].contentKey, undefined);
    assert.equal((await read(String(publicId))).json().items[0].contentKey, digest);
    assert.equal((await read(String(publicId), '1')).json().items[0].contentKey, digest);
    assert.deepEqual(await fsPromises.readFile(file), before);
  });

  it('exposes complete content keys only on request and only for visible timeline items', async () => {
    const ids = [publicId, lockedId, excludedId, lib2IdMedia];
    const read = async (suffix = '&contentKey=1') => {
      const res = await app.inject({ method: 'GET', headers: { cookie: viewerCookie },
        url: `/api/timeline/items?ids=${ids.join(',')}${suffix}` });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().items.map((item: { id: number }) => item.id), [publicId]);
      return res.json().items[0];
    };
    db.exec('SAVEPOINT mobile_keys');
    try {
      const still = 'a'.repeat(64), motion = 'b'.repeat(64);
      for (const id of ids) db.prepare('UPDATE media SET full_hash=? WHERE id=?').run(still, id);
      assert.equal((await read('')).contentKey, undefined);
      assert.equal((await read()).contentKey, still);
      db.prepare("UPDATE media SET live_photo_rel_path='pair.mov' WHERE id=?").run(publicId);
      assert.equal((await read()).contentKey, undefined);
      db.prepare('INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms) VALUES (?,?,0)').run(publicId, motion);
      assert.equal((await read()).contentKey, still + ':' + motion);
      db.prepare('UPDATE media SET full_hash=NULL WHERE id=?').run(publicId);
      assert.equal((await read()).contentKey, undefined);
    } finally {
      db.exec('ROLLBACK TO mobile_keys; RELEASE mobile_keys');
    }
  });

  it('does not return an indexed key as verified after a file replacement or missing motion track', async () => {
    const lookup = async (mode: '1' | 'verify') => {
      const res = await app.inject({ method: 'GET', headers: { cookie: viewerCookie },
        url: `/api/timeline/items?ids=${publicId}&contentKey=${mode}` });
      assert.equal(res.statusCode, 200);
      return res.json().items[0].contentKey;
    };
    const valid = createHash('sha256').update(await fsPromises.readFile(path.join(lib1Dir, 'landscape.jpg'))).digest('hex');
    const outdated = 'c'.repeat(64);
    db.exec('SAVEPOINT verify_cached_key');
    try {
      db.prepare('UPDATE media SET full_hash=? WHERE id=?').run(outdated, publicId);
      assert.equal(await lookup('1'), outdated);
      assert.equal(await lookup('verify'), undefined);
      db.prepare('UPDATE media SET full_hash=? WHERE id=?').run(valid, publicId);
      assert.equal(await lookup('verify'), valid);
      db.prepare("UPDATE media SET live_photo_rel_path='missing.mov' WHERE id=?").run(publicId);
      db.prepare('INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms) VALUES (?,?,0)').run(publicId, outdated);
      assert.equal(await lookup('1'), valid + ':' + outdated);
      assert.equal(await lookup('verify'), undefined);
    } finally {
      db.exec('ROLLBACK TO verify_cached_key; RELEASE verify_cached_key');
    }
  });

  it('serves GET /api/timeline/items and GET /api/media/thumbs/sm-batch with strict privacy, RBAC & pending fallback', async () => {
    // 1. Viewer requests items including unauthorized lib2 + locked + valid publicId
    const itemsRes = await app.inject({
      method: 'GET',
      url: `/api/timeline/items?ids=${lib2IdMedia},${lockedId},${publicId}`,
      headers: { cookie: viewerCookie },
    });
    assert.equal(itemsRes.statusCode, 200);
    assert.equal(itemsRes.headers['cache-control'], 'private, no-store');
    const items = itemsRes.json().items as Array<{ id: number }>;
    assert.deepEqual(
      items.map((i) => i.id),
      [publicId],
      'Unauthorized library & locked folder items must be filtered out',
    );

    // Validation bounds
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: '/api/timeline/items?ids=abc',
          headers: { cookie: viewerCookie },
        })
      ).statusCode,
      400,
    );

    // 2. Viewer requests batch thumbnails: publicId ok, lockedId denied, lib2IdMedia denied, 99999 missing
    const batchRes = await app.inject({
      method: 'GET',
      url: `/api/media/thumbs/sm-batch?ids=${publicId},${lockedId},${lib2IdMedia},99999`,
      headers: { cookie: viewerCookie },
    });
    assert.equal(batchRes.statusCode, 200);
    assert.equal(batchRes.headers['cache-control'], 'private, no-cache');
    const decodedBatch = decodeThumbBatchBinary(rawToArrayBuffer(batchRes.rawPayload));
    assert.equal(decodedBatch.length, 4);

    assert.equal(decodedBatch[0].id, publicId);
    assert.equal(decodedBatch[0].status, 'ok');
    assert.ok(decodedBatch[0].bytes && decodedBatch[0].bytes.byteLength > 100);

    // Verify exact byte parity with single /api/media/:id/thumb/sm
    const singleThumb = await app.inject({
      method: 'GET',
      url: `/api/media/${publicId}/thumb/sm`,
      headers: { cookie: viewerCookie },
    });
    assert.equal(singleThumb.statusCode, 200);
    assert.deepEqual(Buffer.from(decodedBatch[0].bytes!), singleThumb.rawPayload);

    assert.equal(decodedBatch[1].id, lockedId);
    assert.equal(decodedBatch[1].status, 'denied');
    assert.equal(decodedBatch[1].bytes, null);
    assert.equal(decodedBatch[1].mtimeMs, 0);

    assert.equal(decodedBatch[2].id, lib2IdMedia);
    assert.equal(decodedBatch[2].status, 'denied');
    assert.equal(decodedBatch[2].bytes, null);

    // Nonexistent IDs collapse to 'denied' (indistinguishable from unauthorized libraries) to prevent ID enumeration
    assert.equal(decodedBatch[3].id, 99999);
    assert.equal(decodedBatch[3].status, 'denied');
    assert.equal(decodedBatch[3].bytes, null);

    // 3. Unready thumbnail is marked pending without blocking ready items in the same batch
    db.prepare('UPDATE media SET thumb_ready = 0 WHERE id = ?').run(lib2IdMedia);
    const mixedBatch = await app.inject({
      method: 'GET',
      url: `/api/media/thumbs/sm-batch?ids=${publicId},${lib2IdMedia}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(mixedBatch.statusCode, 200);
    const mixedDecoded = decodeThumbBatchBinary(rawToArrayBuffer(mixedBatch.rawPayload));
    assert.equal(mixedDecoded[0].status, 'ok');
    assert.equal(mixedDecoded[1].status, 'pending');
    assert.equal(mixedDecoded[1].bytes, null);
    db.prepare('UPDATE media SET thumb_ready = 1 WHERE id = ?').run(lib2IdMedia);

    // 4. Rejects >48 IDs in sm-batch
    const tooMany = Array.from({ length: 49 }, (_, i) => i + 1).join(',');
    const overRes = await app.inject({
      method: 'GET',
      url: `/api/media/thumbs/sm-batch?ids=${tooMany}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(overRes.statusCode, 400);
  });

  it('streams a 100,000-row skeleton and aggregates overflow without reading item rows', async (t) => {
    const benchDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-100k-skel-'));
    const benchDb = openDatabase(path.join(benchDir, 'bench.sqlite'));
    try {
      initSchema(benchDb);
      const nowIso = new Date().toISOString();
      benchDb
        .prepare(
          'INSERT INTO libraries (name, root_path, is_readonly, created_at) VALUES (?, ?, 1, ?)',
        )
        .run('100k库', '/tmp/100k', nowIso);

      // Verify SQLite chooses covering index with zero table lookup & zero temp sort (month + day)
      const planRows = benchDb
        .prepare(
          `
          EXPLAIN QUERY PLAN
          SELECT COALESCE(m.estimated_period, m.month_bucket) AS bucket,
                 COALESCE(m.estimated_period, m.day_bucket) AS day_group,
                 m.id, m.media_type, m.taken_at_ts, m.width, m.height
          FROM media m
          WHERE m.deleted_at IS NULL
          ORDER BY bucket DESC, m.taken_at_ts DESC, m.id DESC
          `,
        )
        .all() as Array<{ detail: string }>;
      const planText = planRows.map((r) => r.detail).join(' | ');
      assert.match(planText, /COVERING INDEX idx_media_period_cover/);
      assert.doesNotMatch(planText, /USE TEMP B-TREE FOR ORDER BY/);

      // Seed 100,000 rows across 100 months
      const ins = benchDb.prepare(`
        INSERT INTO media (
          library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket,
          width, height, created_at, updated_at
        ) VALUES (1, ?, '', ?, '.jpg', 'photo', 'image/jpeg', 1000, 1000, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      benchDb.exec('BEGIN IMMEDIATE');
      const baseTs = Date.UTC(2025, 0, 1);
      for (let i = 0; i < 100_000; i++) {
        const mIdx = i % 100;
        const year = 2026 - Math.floor(mIdx / 12);
        const month = String(12 - (mIdx % 12)).padStart(2, '0');
        const bucket = `${year}-${month}`;
        const w = i % 3 === 0 ? 3000 : 4000;
        const h = i % 3 === 0 ? 4000 : 3000;
        ins.run(
          `p_${i}.jpg`,
          `p_${i}.jpg`,
          `${bucket}-01T00:00:00.000Z`,
          baseTs - i * 1000,
          bucket,
          `${bucket}-01`,
          w,
          h,
          nowIso,
          nowIso,
        );
      }
      benchDb.exec('COMMIT');

      const t0 = performance.now();
      const skel = getTimelineSkeleton(benchDb);
      const bin = encodeTimelineSkeletonBinary(skel.header, skel.ids, skel.ratios);
      const roundTripped = decodeTimelineSkeletonBinary(
        bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength) as ArrayBuffer,
      );
      const elapsedMs = performance.now() - t0;

      assert.equal(roundTripped.header.mode, 'full');
      assert.equal(roundTripped.header.totalCount, 100_000);
      assert.equal(roundTripped.header.buckets.length, 100);
      assert.equal(roundTripped.ids.length, 100_000);
      assert.equal(roundTripped.ratios.length, 100_000);
      assert.ok(bin.byteLength > 600_000 && bin.byteLength < 650_000);
      assert.ok(elapsedMs < 2000, `100k skeleton query+codec took ${elapsedMs.toFixed(1)}ms`);

      // Day-grouped skeleton stays unique/contiguous even with cross-timezone day inversions
      benchDb.exec('DELETE FROM media');
      const insDay = benchDb.prepare(`
        INSERT INTO media (
          library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket,
          estimated_period, width, height, created_at, updated_at
        ) VALUES (1, ?, '', ?, '.jpg', 'photo', 'image/jpeg', 1000, 1000, ?, ?, ?, ?, ?, 1600, 1200, ?, ?)
      `);
      // Out-of-order day_bucket vs taken_at_ts inside 2025-08 + an estimated old photo
      insDay.run('d1.jpg', 'd1.jpg', '2025-08-15T20:00:00Z', 3000, '2025-08', '2025-08-15', null, nowIso, nowIso);
      insDay.run('d2.jpg', 'd2.jpg', '2025-08-16T01:00:00Z', 2500, '2025-08', '2025-08-16', null, nowIso, nowIso);
      insDay.run('d3.jpg', 'd3.jpg', '2025-08-15T10:00:00Z', 2000, '2025-08', '2025-08-15', null, nowIso, nowIso);
      insDay.run('old.jpg', 'old.jpg', '1986-01-01T00:00:00Z', 1000, '1986-01', '1986-01-01', '1986~1986~', nowIso, nowIso);

      const daySkel = getTimelineSkeleton(benchDb, {}, 300_000, 'day');
      assert.equal(daySkel.header.groupBy, 'day');
      assert.equal(daySkel.header.totalCount, 4);
      assert.deepEqual(
        daySkel.header.buckets.map((b) => [b.bucket, b.count]),
        [
          ['2025-08-16', 1],
          ['2025-08-15', 2],
          ['1986~1986~', 1],
        ],
      );

      // Older catalogs may have day keys without a year. Preserve month sections
      // when the same legacy day appears in more than one section.
      insDay.run('legacy1.jpg', 'legacy1.jpg', nowIso, 900, '1990-08', '08-15', null, nowIso, nowIso);
      insDay.run('legacy2.jpg', 'legacy2.jpg', nowIso, 800, '1991-08', '08-15', null, nowIso, nowIso);
      insDay.run('legacy3.jpg', 'legacy3.jpg', nowIso, 700, '1989-07', '07-20', null, nowIso, nowIso);
      insDay.run('legacy4.jpg', 'legacy4.jpg', nowIso, 600, '1988-08', '08-15', null, nowIso, nowIso);
      const summaries = (['month', 'day'] as const).map(groupBy => getTimelineSkeleton(benchDb, {}, 8, groupBy));
      assert.ok(summaries.every(result => result.header.mode === 'full' && result.ids.length === 8));
      assert.deepEqual(summaries[1].header.buckets.filter(bucket => bucket.bucket === '08-15').map(bucket => bucket.count), [2, 1]);
      const prepare = benchDb.prepare.bind(benchDb);
      const aggregateOnly = t.mock.method(benchDb, 'prepare', (sql: string) => {
        assert.doesNotMatch(sql, /AS day_group/);
        return prepare(sql);
      });
      try {
        for (const full of summaries) {
          for (const maxItems of [0, 7]) {
            const fallback = getTimelineSkeleton(benchDb, {}, maxItems, full.header.groupBy);
            assert.deepEqual(fallback.header, { ...full.header, mode: 'fallback' });
            assert.equal(fallback.ids.length, 0);
            assert.equal(fallback.ratios.length, 0);
          }
        }
        const empty = getTimelineSkeleton(benchDb, { matchNone: true }, 0, 'day');
        assert.deepEqual(empty.header, { version: 1, mode: 'full', groupBy: 'day', totalCount: 0, buckets: [] });
      } finally {
        aggregateOnly.mock.restore();
      }

      benchDb.prepare("UPDATE media SET id=? WHERE rel_path='d1.jpg'").run(9_007_199_254_740_993n);
      const tooWide = getTimelineSkeleton(benchDb, {}, 8, 'day');
      assert.deepEqual(tooWide.header, { ...summaries[1].header, mode: 'fallback' });
      assert.equal(tooWide.ids.length, 0);
    } finally {
      benchDb.close();
      await fsPromises.rm(benchDir, { recursive: true, force: true });
    }
  });

  it('preserves exact size bounds, scope and binary output across repeated worker reads', async () => {
    const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-size-plan-'));
    const catalog = openDatabase(path.join(dir, 'catalog.db'));
    const reader = new SkeletonReader(catalog);
    try {
      initSchema(catalog);
      catalog.exec(`
        INSERT INTO libraries (id, name, root_path, created_at) VALUES (1,'a','/a','now'), (2,'b','/b','now');
        INSERT INTO folder_privacy (library_id, folder_path, lock_passcode_hash, updated_at)
          VALUES (1,'private','fixture','now');
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2100)
        INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
          file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,width,height,created_at,updated_at)
        SELECT 20000+n, CASE WHEN n=70 THEN 2 ELSE 1 END, n||'.jpg', CASE WHEN n=71 THEN 'private' ELSE '' END,
          '旅行'||n||'.jpg','jpg','photo','image/jpeg',n,1,'2026-01-01',n,'2026-01','2026-01-01',
          80+n%50,100,'now','now' FROM seq;
      `);
      syncMediaFtsBatch(catalog, Array.from({ length: 2100 }, (_, i) => 20001 + i));
      let sequence = 0;
      const compare = async (filter: MediaFilterParams, limit = 300_000, group: 'month' | 'day' = 'month') => {
        const expected = getTimelineSkeleton(catalog, filter, limit, group);
        const bytes = await reader.read(String(++sequence), filter, limit, group);
        assert.ok(bytes);
        assert.deepEqual(bytes, Buffer.from(encodeTimelineSkeletonBinary(expected.header, expected.ids, expected.ratios)));
        return bytes;
      };
      const large = await compare({ minFileSizeBytes: 1, maxFileSizeBytes: 2100 });
      const saved = Buffer.from(large);
      const scoped = { allowedLibraryIds: [1], search: '旅行' };
      // Exercise both sides of the 64-row exclusion threshold, inclusivity and an empty intersection.
      for (const excluded of [0, 1, 64, 65]) {
        await compare({ ...scoped, minFileSizeBytes: 1 + excluded, maxFileSizeBytes: 2100 - excluded });
      }
      await compare({ ...scoped, minFileSizeBytes: 100, maxFileSizeBytes: 100 }, 1, 'day');
      await compare({ ...scoped, minFileSizeBytes: 100, maxFileSizeBytes: 99 });
      await compare({ ...scoped, minFileSizeBytes: 2 }, 10, 'day');
      catalog.exec("UPDATE media SET deleted_at='now' WHERE file_size IN (1,2,3)");
      await compare({ trashedOnly: true, minFileSizeBytes: 2, maxFileSizeBytes: 2 });
      await compare({ minFileSizeBytes: 4 });
      assert.deepEqual(large, saved, 'later reads must not change earlier cached responses');
    } finally {
      await reader.close();
      catalog.close();
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  });

  it('coalesces large-catalog reads, isolates viewers and drops stale results during a write', async t => {
    // A sparse ID crosses the reader threshold without another 100k-row fixture.
    db.prepare(`INSERT INTO media (id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
      file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at)
      SELECT 20000, library_id, 'secret/other.jpg', folder_path, 'other.jpg', ext, media_type, mime_type,
      file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at FROM media WHERE id=?`).run(lockedId);
    t.after(() => {
      db.exec('DELETE FROM media WHERE id=20000');
      db.prepare('UPDATE media SET is_favorite=0 WHERE id=?').run(publicId);
    });
    const read = t.mock.method(SkeletonReader.prototype, 'read');
    const request = (cookie: string, query = '', etag?: string) => app.inject({
      url: '/api/timeline/skeleton' + query, headers: { cookie, ...(etag ? { 'if-none-match': etag } : {}) },
    });
    const [first, second, viewer] = await Promise.all([request(adminCookie), request(adminCookie), request(viewerCookie)]);
    const jobs = read.mock.calls.map(call => call.result);
    assert.equal(jobs.length, 3);
    assert.ok(await jobs[0], 'worker must return bytes without a synchronous fallback');
    assert.equal(jobs[0], jobs[1]);
    assert.notEqual(jobs[0], jobs[2]);
    assert.deepEqual(first.rawPayload, second.rawPayload);
    assert.deepEqual(new Set(decodeTimelineSkeletonBinary(rawToArrayBuffer(first.rawPayload)).ids), new Set([publicId, lib2IdMedia]));
    assert.deepEqual([...decodeTimelineSkeletonBinary(rawToArrayBuffer(viewer.rawPayload)).ids], [publicId]);
    assert.equal((await request(viewerCookie, '', String(viewer.headers.etag))).statusCode, 304);
    const overflow = await request(adminCookie, '?groupBy=day&maxItems=1');
    assert.equal(decodeTimelineSkeletonBinary(rawToArrayBuffer(overflow.rawPayload)).header.mode, 'fallback');

    read.mock.restore();
    const dispatch = SkeletonReader.prototype.read;
    t.mock.method(SkeletonReader.prototype, 'read', function (this: SkeletonReader, ...args: Parameters<typeof dispatch>) {
      const job = dispatch.apply(this, args);
      return job?.then(bytes => {
        db.prepare('UPDATE media SET is_favorite=1 WHERE id=?').run(publicId);
        return bytes;
      }) ?? null;
    });
    const changed = await request(viewerCookie, '?favorite=1');
    assert.deepEqual([...decodeTimelineSkeletonBinary(rawToArrayBuffer(changed.rawPayload)).ids], [publicId]);
    assert.equal((await request(viewerCookie, '?favorite=1', String(changed.headers.etag))).statusCode, 304);
  });

  it('supports GET /api/timeline/skeleton?groupBy=day and rejects invalid groupBy', async () => {
    const dayRes = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton?groupBy=day',
      headers: { cookie: adminCookie },
    });
    assert.equal(dayRes.statusCode, 200);
    const decoded = decodeTimelineSkeletonBinary(rawToArrayBuffer(dayRes.rawPayload));
    assert.equal(decoded.header.groupBy, 'day');
    assert.equal(decoded.header.totalCount, 2);
    assert.match(decoded.header.buckets[0].bucket, /^\d{4}-\d{2}-\d{2}$/);

    const badRes = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton?groupBy=decade',
      headers: { cookie: adminCookie },
    });
    assert.equal(badRes.statusCode, 400);
  });
});
