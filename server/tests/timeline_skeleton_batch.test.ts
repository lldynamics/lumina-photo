import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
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
import { fileRevision } from '../src/media/hash.js';
import { ScanManager } from '../src/media/scanner.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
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

  it('scopes the mobile day index, anchors and bounded pages for every order', async () => {
    const get = (q: string, cookie = viewerCookie) => app.inject({ method: 'GET', url: '/api/timeline/wall?' + q, headers: { cookie } });
    for (const order of ['added', 'modified', 'capture']) {
      const index = (await get(`order=${order}&anchor=${publicId}`)).json();
      assert.equal(index.days.length, 1);
      assert.equal(index.days[0].count, 1);
      assert.equal(index.days[0].sample, publicId);
      assert.equal(index.rank, 0);
      const query = `order=${order}&first=${index.anchorDay}&last=${index.anchorDay}&limit=1`;
      const page = (await get(query + '&revision=' + index.revision)).json();
      assert.deepEqual(page.items.map((p: {id: number}) => p.id), [publicId]);
      assert.equal(page.items[0].wallDay, index.anchorDay);
      assert.equal(page.items[0].wallOrder, order);
      assert.deepEqual((await get(query + '&offset=1')).json().items, []);
      assert.equal((await get(query + '&revision=old')).statusCode, 409);
    }
    assert.equal((await get('anchor=' + lockedId)).json().anchorDay, undefined);
    for (const q of ['limit=257', 'offset=-1', 'order=invalid', 'first=bad', 'anchor=0']) assert.equal((await get(q)).statusCode, 400);
  });

  it('keeps estimated periods separate and invalidates the previous wall window', async () => {
    const get = (query: string) => app.inject({
      method: 'GET', url: '/api/timeline/wall?' + query, headers: { cookie: viewerCookie },
    });
    db.exec('SAVEPOINT wall_archive');
    try {
      const before = (await get('')).json();
      const stamp = '1984~1988~winter';
      db.prepare('UPDATE media SET estimated_period=?, is_favorite=1 WHERE id=?').run(stamp, publicId);
      assert.equal((await get('revision=' + before.revision)).statusCode, 409);
      const index = (await get('favorite=1')).json();
      assert.deepEqual(index.days, [{stamp, count: 1, sample: publicId}]);
      const read = (await get(`favorite=1&first=${stamp}&last=${stamp}&revision=${index.revision}`)).json();
      assert.equal(read.items[0].id, publicId);
      assert.deepEqual(read.items[0].estimatedDate, { startYear: 1984, endYear: 1988, season: 'winter' });
      assert.equal(read.items[0].wallDay, stamp);
      const exact = before.days[0].stamp;
      assert.deepEqual((await get(`first=${exact}&last=${exact}`)).json().items, []);
    } finally {
      db.exec('ROLLBACK TO wall_archive; RELEASE wall_archive');
    }
  });

  it('hides a library only while browsing All Photos, including counts, selection and export', async () => {
    const headers = { cookie: adminCookie };
    const update = (exclusionScope: string, cookie = adminCookie) => app.inject({
      method: 'PUT', url: '/api/folder-privacy/rule', headers: { cookie },
      payload: { libraryId: lib1Id, folderPath: '', exclusionScope },
    });
    const get = (url: string, cookie = adminCookie) => app.inject({ method: 'GET', url, headers: { cookie } });
    const url = '/api/timeline/skeleton?allPhotosView=1';
    const before = await get(url);
    assert.equal((await update('allPhotos', viewerCookie)).statusCode, 403);
    try {
      const response = await update('allPhotos');
      assert.equal(response.statusCode, 200);
      const root = response.json().libraries.find((lib: { libraryId: number }) => lib.libraryId === lib1Id);
      assert.equal(root.exclusionScope, 'allPhotos');
      assert.equal(root.isExcluded, false);
      assert.equal((await update('unknown')).statusCode, 400);
      const after = await get(url);
      assert.notEqual(after.headers.etag, before.headers.etag);
      const skeleton = decodeTimelineSkeletonBinary(rawToArrayBuffer(after.rawPayload));
      assert.deepEqual([...skeleton.ids], [lib2IdMedia]);
      assert.equal((await get('/api/timeline/buckets?allPhotosView=1', viewerCookie)).json().totalCount, 0);
      assert.deepEqual((await get('/api/timeline/wall', viewerCookie)).json().days, []);
      assert.equal((await get('/api/timeline/buckets?search=landscape', viewerCookie)).json().totalCount, 1);
      assert.equal((await get('/api/timeline/buckets?allPhotosView=1&search=landscape')).json().totalCount, 1);
      assert.equal((await get('/api/timeline/buckets')).json().totalCount, 2);
      const stats = (await get('/api/system/info')).json().stats;
      assert.equal(stats.allPhotosCount, 1);
      assert.equal(stats.totalMedia, 2);
      assert.deepEqual((await get('/api/timeline/selection?allPhotosView=1')).json().buckets[0].ids, [lib2IdMedia]);
      const prepared = await app.inject({
        method: 'POST', url: '/api/export/prepare', headers, payload: { scope: 'filter', filter: { allPhotosView: true } },
      });
      assert.equal(prepared.json().count, 1);
      assert.equal((await update('global')).statusCode, 200);
      assert.equal((await get('/api/timeline/buckets?search=landscape')).json().totalCount, 0);
    } finally {
      assert.equal((await update('none')).statusCode, 200);
    }
    assert.equal((await get('/api/timeline/buckets?allPhotosView=1')).json().totalCount, 2);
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

  it('recovers a verified replacement with an identical filesystem stamp without inheriting earlier edits', async () => {
    const file = path.join(lib1Dir, 'stamp-collision.tiff');
    const time = new Date('2025-03-01T00:00:00Z');
    const pixels = Buffer.alloc(320 * 320 * 3, 80);
    const encode = () => sharp(pixels, { raw: { width: 320, height: 320, channels: 3 } })
      .tiff({ compression: 'none', predictor: 'none' }).toBuffer();
    const original = await encode();
    pixels.fill(230, 101000, 175000);
    const replacement = await encode();
    assert.equal(original.length, replacement.length);
    const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    assert.notEqual(digest(original), digest(replacement));
    await fsPromises.writeFile(file, replacement);
    await fsPromises.utimes(file, time, time);
    const stamp = fileRevision(await fsPromises.stat(file, { bigint: true }));
    // A one-second file clock can report the same stamp after an in-place write.
    // Recreate this catalog state deterministically, including on fine-grained volumes.
    const id = Number(db.prepare(`INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type,
      mime_type, file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at, indexed_file_revision)
      SELECT library_id, 'stamp-collision.tiff', '', 'stamp-collision.tiff', 'tiff', 'photo', 'image/tiff', ?, ?,
        taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at, ? FROM media WHERE id=?`)
      .run(original.length, time.getTime(), stamp, publicId).lastInsertRowid);
    const read = async (mode: string) => {
      const res = await app.inject({ headers: { cookie: adminCookie }, url: '/api/timeline/items?ids=' + id + '&contentKey=' + mode });
      assert.equal(res.statusCode, 200);
      return res.json().items[0];
    };
    const sync = async () => (await app.inject({ headers: { cookie: adminCookie }, url: '/api/mobile/sync?after=0' })).json();
    const record = { kind: 'adjust', item: id, revision: 0, mtime: time.getTime(), bytes: original.length,
      payload: JSON.stringify({ turn: 0, exposure: 1.5, x: 0.5, y: 0.5, crop: 1, ratio: '原比例', filter: '原色' }) };
    try {
      const first = await read('1');
      assert.ok(first.sourceVersion);
      const change = { ...record, sourceVersion: first.sourceVersion };
      const post = () => app.inject({ method: 'POST', url: '/api/mobile/sync', headers: { cookie: adminCookie }, payload: { changes: [change] } });
      assert.equal((await post()).statusCode, 200);
      db.prepare('UPDATE media SET full_hash=? WHERE id=?').run(digest(original), id);
      const cached = await read('1');
      assert.equal(cached.contentKey, digest(original));
      assert.equal(cached.sourceVersion, first.sourceVersion);
      assert.ok((await sync()).changes.some((c: { item: number }) => c.item === id));
      assert.equal((await read('verify')).contentKey, undefined);
      await scanner.queueLibraryScan(lib1Id, { changedPaths: [file] });
      const current = await read('verify');
      assert.equal(current.contentKey, digest(replacement));
      assert.ok(current.sourceVersion);
      assert.notEqual(current.sourceVersion, first.sourceVersion);
      assert.equal((await read('1')).contentKey, current.contentKey);
      assert.equal((await sync()).changes.some((c: { item: number }) => c.item === id), false);
      assert.equal((await post()).statusCode, 409);
      const trash = (expected: unknown) => app.inject({ method: 'POST', url: '/api/media/batch',
        headers: { cookie: adminCookie }, payload: { action: 'trashChecked', mediaIds: [id], expected: [expected] } });
      assert.equal((await trash(cached)).statusCode, 409);
      assert.equal((await read('1')).id, id);
      assert.equal((await trash(current)).statusCode, 200);
      assert.deepEqual(await fsPromises.readFile(file), replacement);
    } finally {
      await scanner.processPendingThumbnails();
      db.prepare('DELETE FROM media WHERE id=?').run(id);
      await fsPromises.rm(file, { force: true });
    }
  });

  it('rechecks the Live companion when its bytes no longer match an unchanged scan stamp', async () => {
    const still = path.join(lib1Dir, 'stamp-live.jpg');
    const motion = path.join(lib1Dir, 'stamp-live.mov');
    try {
      await sharp({ create: { width: 160, height: 120, channels: 3, background: '#314352' } }).jpeg().toFile(still);
      await promisify(execFile)(FFMPEG_BIN, [
        '-y', '-f', 'lavfi', '-i', 'color=c=purple:s=160x120:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', motion,
      ]);
      const scan = () => scanner.queueLibraryScan(lib1Id, { changedPaths: [still, motion] });
      await scan();
      const id = Number(db.prepare("SELECT id FROM media WHERE library_id=? AND rel_path='stamp-live.jpg'").get(lib1Id)?.id);
      assert.ok(id);
      const get = async (mode: string) => {
        const result = await app.inject({ headers: { cookie: adminCookie }, url: '/api/timeline/items?ids=' + id + '&contentKey=' + mode });
        assert.equal(result.statusCode, 200);
        return result.json().items[0];
      };
      const original = await get('verify');
      assert.ok(original.hasLivePhoto);
      const hash = createHash('sha256').update(await fsPromises.readFile(motion)).digest('hex');
      assert.equal(original.contentKey.split(':')[1], hash);
      // Simulate an obsolete cached digest while retaining the original stat fields.
      db.prepare('UPDATE live_fingerprints SET motion_hash=? WHERE media_id=?').run('0'.repeat(64), id);
      const cached = await get('1');
      assert.equal(cached.contentKey.split(':')[1], '0'.repeat(64));
      const pending = await get('verify');
      assert.equal(pending.contentKey, undefined);
      assert.equal(pending.sourceVersion, undefined);
      await scan();
      const refreshed = await get('verify');
      assert.equal(refreshed.contentKey, original.contentKey);
      assert.ok(refreshed.sourceVersion);
      assert.notEqual(refreshed.sourceVersion, cached.sourceVersion);
      assert.equal((await get('1')).contentKey, refreshed.contentKey);
    } finally {
      await scanner.processPendingThumbnails();
      db.prepare("DELETE FROM media WHERE library_id=? AND rel_path IN ('stamp-live.jpg','stamp-live.mov')").run(lib1Id);
      await fsPromises.rm(still, { force: true });
      await fsPromises.rm(motion, { force: true });
    }
  });

  it('binds checked trash and restore to the confirmed version and rechecks bytes including the Live track', async () => {
    const file = path.join(lib1Dir, 'checked-still.jpg');
    await fsPromises.copyFile(path.join(lib1Dir, 'landscape.jpg'), file);
    const revision = fileRevision(await fsPromises.stat(file, { bigint: true }));
    const checkedId = Number(db.prepare(`INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type,
      mime_type, file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at, indexed_file_revision)
      SELECT library_id, 'checked-still.jpg', folder_path, 'checked-still.jpg', ext, media_type, mime_type, file_size, ?,
        taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at, ? FROM media WHERE id=?`)
      .run(Math.round((await fsPromises.stat(file)).mtimeMs), revision, publicId).lastInsertRowid);
    const motionFile = path.join(lib1Dir, 'checked-motion.mov');
    const before = await fsPromises.readFile(file);
    const stat = await fsPromises.stat(file);
    const read = async (mode = '1', trash = false) => {
      const res = await app.inject({ headers: { cookie: adminCookie }, url: `/api/timeline/items?ids=${checkedId}&contentKey=${mode}${trash ? '&trashed=1' : ''}` });
      assert.equal(res.statusCode, 200);
      return res.json().items[0];
    };
    const send = (action: string, expected?: unknown[], mediaIds = [checkedId]) =>
      app.inject({ method: 'POST', url: '/api/media/batch', headers: { cookie: adminCookie }, payload: { action, mediaIds, expected } });
    try {
      db.prepare('UPDATE media SET full_hash=NULL WHERE id=?').run(checkedId);
      const initial = await read();
      assert.equal(initial.contentKey, undefined);
      assert.match(initial.sourceVersion, /^[a-f0-9]{64}$/);
      const checked = await read('verify');
      assert.equal(checked.sourceVersion, initial.sourceVersion);
      assert.equal(checked.contentKey, createHash('sha256').update(before).digest('hex'));
      assert.equal((await send('trashChecked')).statusCode, 400);
      assert.equal((await send('trashChecked', [initial])).statusCode, 400);
      assert.equal((await send('trashChecked', [checked], [checkedId, checkedId])).statusCode, 400);
      for (const change of [{ contentKey: 'a'.repeat(64) }, { sourceVersion: 'b'.repeat(64) },
        { libraryId: lib2Id }, { filename: 'other.jpg' }, { mtimeMs: 1 }, { fileSize: 1 }]) {
        assert.equal((await send('trashChecked', [{ ...checked, ...change }])).statusCode, 409);
      }
      // Simulate a replacement that a cached digest and a size/mtime check would miss.
      const replacement = Buffer.from(before);
      replacement[10] ^= 1;
      await fsPromises.writeFile(file, replacement);
      await fsPromises.utimes(file, stat.atime, stat.mtime);
      assert.equal((await send('trashChecked', [checked])).statusCode, 409);
      assert.equal((await read()).id, checkedId);
      // Finish the replacement scan before restoring A for the independent Live test.
      // The file may be written twice within a single filesystem clock tick.
      await scanner.queueLibraryScan(lib1Id, { changedPaths: [file] });
      await scanner.processPendingThumbnails();
      const replacementRow = await read('verify');
      assert.equal(replacementRow.contentKey, createHash('sha256').update(replacement).digest('hex'));
      assert.notEqual(replacementRow.sourceVersion, checked.sourceVersion);
      await fsPromises.writeFile(file, before);
      await fsPromises.utimes(file, stat.atime, stat.mtime);
      assert.equal((await read('verify')).contentKey, undefined);
      await scanner.queueLibraryScan(lib1Id, { changedPaths: [file] });
      await scanner.processPendingThumbnails();
      assert.equal((await read('verify')).contentKey, checked.contentKey);
      const motion = Buffer.from('synthetic motion');
      await fsPromises.writeFile(motionFile, motion);
      db.prepare("UPDATE media SET live_photo_rel_path='checked-motion.mov', live_photo_size=? WHERE id=?").run(motion.length, checkedId);
      db.prepare('INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms) VALUES (?,?,0)')
        .run(checkedId, createHash('sha256').update(motion).digest('hex'));
      const live = await read();
      assert.equal(live.contentKey, checked.contentKey + ':' + createHash('sha256').update(motion).digest('hex'));
      assert.equal((await send('trashChecked', [checked])).statusCode, 409);
      await fsPromises.writeFile(motionFile, Buffer.alloc(motion.length));
      assert.equal((await send('trashChecked', [live])).statusCode, 409);
      await fsPromises.writeFile(motionFile, motion);
      const result = await send('trashChecked', [live]);
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().affected, 1);
      const deleted = await read('1', true);
      assert.equal(deleted.contentKey, live.contentKey);
      assert.equal((await send('restoreChecked', [{ ...deleted, deletedAt: 'stale' }])).statusCode, 409);
      assert.equal((await read('1', true)).deletedAt, deleted.deletedAt);
      await fsPromises.unlink(motionFile);
      const missing = await send('restoreChecked', [deleted]);
      assert.equal(missing.statusCode, 409);
      assert.deepEqual(missing.json().restoreIssues, [{ mediaId: checkedId, reason: 'missing' }]);
      await fsPromises.writeFile(motionFile, motion);
      const restored = await send('restoreChecked', [deleted]);
      assert.equal(restored.statusCode, 200, restored.body);
      assert.deepEqual(restored.json().restoredIds, [checkedId]);
      assert.equal((await read()).contentKey, live.contentKey);
    } finally {
      db.prepare('DELETE FROM media WHERE id=?').run(checkedId);
      await fsPromises.rm(file, { force: true });
      await fsPromises.rm(motionFile, { force: true });
    }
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
      // Check the small exclusion set, the quarter-catalog boundary and empty intersections.
      for (const excluded of [0, 1, 64, 65, 525, 526]) {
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

  it('takes the snapshot after a scanner batch already in its final file check', async t => {
    const clear = () => db.prepare('UPDATE media SET is_favorite=0 WHERE id=?').run(publicId);
    clear();
    t.after(() => { clear(); Reflect.deleteProperty(scanner, 'pendingTimelineCommit'); });
    let waits = 0;
    Object.defineProperty(scanner, 'pendingTimelineCommit', {
      configurable: true,
      get() {
        waits++;
        return Promise.resolve().then(() => {
          db.prepare('UPDATE media SET is_favorite=1 WHERE id=?').run(publicId);
        });
      },
    });
    const read = t.mock.method(SkeletonReader.prototype, 'read');
    const result = await app.inject({ url: '/api/timeline/skeleton?favorite=1&minFileSizeBytes=1',
      headers: {cookie:viewerCookie} });
    assert.equal(result.statusCode, 200);
    assert.equal(waits, 1);
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual([...decodeTimelineSkeletonBinary(rawToArrayBuffer(result.rawPayload)).ids], [publicId]);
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
