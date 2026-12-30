import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { buildVideoTranscodeArgs, FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { decodeTimelineSkeletonBinary } from '../src/timelineBinary.js';
import { buildApp } from './fixtures/ownerApp.js';

after(() => exiftool.end());

function hasFfmpeg(): boolean {
  try {
    execFileSync(FFMPEG_BIN, ['-version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

test('viewport map clusters adapt to zoom, handle antimeridian, and isolate scoped/private media', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-d-map-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libA = path.join(root, 'lib-a');
  const libB = path.join(root, 'lib-b');
  await fsPromises.mkdir(path.join(libA, 'secret'), { recursive: true });
  await fsPromises.mkdir(path.join(libA, 'excluded'), { recursive: true });
  await fsPromises.mkdir(libB, { recursive: true });

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const ai = new AiManager(db, cfg);
  const lan = new LanDiscoveryService();
  const ownerApp = await buildApp(cfg, db, scanner, lan, ai);
  t.after(async () => {
    await ownerApp.close();
    await ai.stopAll();
    await scanner.stopAll();
    db.close();
  });

  const idA = (await ownerApp.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibA', rootPath: libA } })).json().library.id as number;
  const idB = (await ownerApp.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibB', rootPath: libB } })).json().library.id as number;

  // Set admin passcode + create a viewer scoped only to LibA
  await ownerApp.inject({ method: 'POST', url: '/api/auth/passcode', payload: { newPasscode: 'Admin1234', requireOnLoopback: false } });
  const userRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'viewer_a', displayName: 'Viewer A', role: 'viewer', passcode: 'View1234', allowedLibraryIds: [idA] },
  });
  assert.equal(userRes.statusCode, 201);
  const loginRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'viewer_a', passcode: 'View1234' },
  });
  assert.equal(loginRes.statusCode, 200);
  const viewerCookie = loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

  // Lock libA/secret and exclude libA/excluded
  assert.equal(
    (await ownerApp.inject({
      method: 'PUT',
      url: '/api/folder-privacy/rule',
      payload: { libraryId: idA, folderPath: 'secret', lockAction: 'set', newPasscode: 'Lock1234' },
    })).statusCode,
    200,
  );
  assert.equal(
    (await ownerApp.inject({
      method: 'PUT',
      url: '/api/folder-privacy/rule',
      payload: { libraryId: idA, folderPath: 'excluded', isExcluded: true },
    })).statusCode,
    200,
  );

  const ins = db.prepare(`
    INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
      file_size, mtime_ms, thumb_ready, taken_at, taken_at_ts, month_bucket, day_bucket, gps_lat, gps_lng, location_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'jpg', 'photo', 'image/jpeg', 1024, 1000, 1, '2026-06-01T12:00:00Z', ?, '2026-06', '2026-06-01', ?, ?, ?, 'now', 'now')
  `);
  // Two nearby Tokyo points (~0.15 deg apart): merge at zoom=2, separate at zoom=12
  ins.run(idA, 'tokyo1.jpg', '', 'tokyo1.jpg', 1_780_315_200_000, 35.68, 139.76, '日本 · 东京');
  ins.run(idA, 'tokyo2.jpg', '', 'tokyo2.jpg', 1_780_315_201_000, 35.83, 139.91, '日本 · 千叶');
  // Hidden / locked points in Tokyo that must NEVER appear in map clusters
  ins.run(idA, 'secret/priv.jpg', 'secret', 'priv.jpg', 1_780_315_202_000, 35.68, 139.76, '私密地点');
  ins.run(idA, 'excluded/excl.jpg', 'excluded', 'excl.jpg', 1_780_315_203_000, 35.68, 139.76, '排除地点');
  // Antimeridian pair (+175 and -175) in LibA, plus LibB point in Europe
  ins.run(idA, 'fiji_e.jpg', '', 'fiji_e.jpg', 1_780_315_204_000, -17.8, 175.0, '斐济东');
  ins.run(idA, 'fiji_w.jpg', '', 'fiji_w.jpg', 1_780_315_205_000, -17.8, -175.0, '萨摩亚西');
  ins.run(idB, 'paris.jpg', '', 'paris.jpg', 1_780_315_206_000, 48.85, 2.35, '法国 · 巴黎');

  // Invalid bounds rejected
  const bad = await ownerApp.inject({ method: 'GET', url: '/api/timeline/locations/clusters?minLat=abc&maxLat=40&minLng=130&maxLng=145' });
  assert.equal(bad.statusCode, 400);

  // Low zoom merges the two visible Tokyo points (and omits locked/excluded)
  const coarse = (await ownerApp.inject({
    method: 'GET',
    url: '/api/timeline/locations/clusters?minLat=30&maxLat=40&minLng=135&maxLng=145&zoom=2',
  })).json();
  assert.equal(coarse.totalInView, 2);
  assert.equal(coarse.points.length, 1);
  assert.equal(coarse.points[0].count, 2);

  // High zoom splits them into two separate points
  const fine = (await ownerApp.inject({
    method: 'GET',
    url: '/api/timeline/locations/clusters?minLat=30&maxLat=40&minLng=135&maxLng=145&zoom=12',
  })).json();
  assert.equal(fine.totalInView, 2);
  assert.equal(fine.points.length, 2);

  // Antimeridian query matches +175 and -175 while excluding Paris (lng=2.35) and Tokyo (lng=139)
  const anti = (await ownerApp.inject({
    method: 'GET',
    url: '/api/timeline/locations/clusters?minLat=-30&maxLat=0&minLng=170&maxLng=-170&zoom=6',
  })).json();
  assert.equal(anti.totalInView, 2);
  assert.equal(anti.points.length, 2);

  // Scoped viewer sees LibA points only, never LibB (Paris)
  const viewerWorld = (await ownerApp.inject({
    method: 'GET',
    url: '/api/timeline/locations/clusters?minLat=-85&maxLat=85&minLng=-180&maxLng=180&zoom=2',
    headers: { cookie: viewerCookie },
  })).json();
  assert.equal(viewerWorld.totalInView, 4);
  assert.equal(viewerWorld.points.some((p: { locationName: string | null }) => p.locationName === '法国 · 巴黎'), false);

  // Viewer is also explicitly denied /api/import/local/*
  const viewerLocalJob = await ownerApp.inject({
    method: 'GET',
    url: '/api/import/local/jobs/does-not-exist',
    headers: { cookie: viewerCookie },
  });
  assert.equal(viewerLocalJob.statusCode, 403);
});

test('day-bucket inversion preserves descending taken_at_ts and size filters count live_photo_size', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-d-timeline-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'lib');
  await fsPromises.mkdir(libDir, { recursive: true });

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const ai = new AiManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan, ai);
  t.after(async () => {
    await app.close();
    await ai.stopAll();
    await scanner.stopAll();
    db.close();
  });

  const libId = (await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibT', rootPath: libDir } })).json().library.id as number;
  const ins = db.prepare(`
    INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
      file_size, live_photo_rel_path, live_photo_size, mtime_ms, thumb_ready, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at)
    VALUES (?, ?, '', ?, 'jpg', 'photo', 'image/jpeg', ?, ?, ?, 1000, 1, '2026-06-15T12:00:00Z', ?, '2026-06', ?, 'now', 'now')
  `);

  // Trigger monthHasInversion in 2026-06: DESC taken_at_ts order sees day 15 (ts=3000) -> day 16 (ts=2000) -> day 15 (ts=1000)
  const day15LateId = Number(ins.run(libId, 'd15_late.jpg', 'd15_late.jpg', 600_000, null, null, 1_781_520_003_000, '2026-06-15').lastInsertRowid);
  const day16Id = Number(ins.run(libId, 'd16.jpg', 'd16.jpg', 500_000, 'd16.mov', 700_000, 1_781_520_002_000, '2026-06-16').lastInsertRowid);
  const day15EarlyId = Number(ins.run(libId, 'd15_early.jpg', 'd15_early.jpg', 400_000, null, null, 1_781_520_001_000, '2026-06-15').lastInsertRowid);

  const skelRes = await app.inject({ method: 'GET', url: '/api/timeline/skeleton?groupBy=day' });
  assert.equal(skelRes.statusCode, 200);
  const decoded = decodeTimelineSkeletonBinary(new Uint8Array(skelRes.rawPayload).buffer);
  assert.deepEqual(decoded.header.buckets.map((b) => b.bucket), ['2026-06-16', '2026-06-15']);
  // Within 2026-06-15, later timestamp must come BEFORE earlier timestamp
  assert.deepEqual(Array.from(decoded.ids), [day16Id, day15LateId, day15EarlyId]);

  // minFileSizeBytes=1_000_000 matches only the Live Photo (500k + 700k = 1.2M)
  const minRes = (await app.inject({ method: 'GET', url: '/api/timeline/buckets?minFileSizeBytes=1000000' })).json();
  assert.equal(minRes.totalCount, 1);

  // maxFileSizeBytes=1_000_000 excludes the Live Photo (1.2M) and keeps the other 2
  const maxRes = (await app.inject({ method: 'GET', url: '/api/timeline/buckets?maxFileSizeBytes=1000000' })).json();
  assert.equal(maxRes.totalCount, 2);

  // skipRetained=1 omits retained backup fields
  const storageSkip = (await app.inject({ method: 'GET', url: '/api/timeline/storage?skipRetained=1' })).json();
  assert.equal(storageSkip.totalCount, 3);
  assert.equal(storageSkip.retainedDirCount, undefined);
  assert.equal(storageSkip.retainedBytes, undefined);
});

test('folder share B-tree prefix excludes trip0 sibling and single-pass share transcode strips metadata', async (t) => {
  const streamStrip = buildVideoTranscodeArgs({
    inputFile: '/in.mp4',
    outputFile: 'pipe:1',
    mode: 'stream',
    encoder: null,
    quality: '720',
    stripMetadata: true,
  });
  assert.ok(streamStrip.includes('-map_metadata'));
  assert.ok(streamStrip.includes('-map_metadata:s'));
  assert.ok(streamStrip.includes('-map_chapters'));

  const streamKeep = buildVideoTranscodeArgs({
    inputFile: '/in.mp4',
    outputFile: 'pipe:1',
    mode: 'stream',
    encoder: null,
    quality: '720',
    stripMetadata: false,
  });
  assert.equal(streamKeep.includes('-map_metadata'), false);

  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-d-share-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'lib');
  await fsPromises.mkdir(path.join(libDir, 'trip', 'day1'), { recursive: true });
  await fsPromises.mkdir(path.join(libDir, 'trip0'), { recursive: true });

  await sharp({ create: { width: 64, height: 64, channels: 3, background: 'blue' } }).jpeg().toFile(path.join(libDir, 'trip', 'a.jpg'));
  await sharp({ create: { width: 64, height: 64, channels: 3, background: 'green' } }).jpeg().toFile(path.join(libDir, 'trip', 'day1', 'b.jpg'));
  await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } }).jpeg().toFile(path.join(libDir, 'trip0', 'leak.jpg'));

  const ffmpegReady = hasFfmpeg();
  if (ffmpegReady) {
    execFileSync(FFMPEG_BIN, [
      '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:d=0.4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-metadata', 'comment=SECRET_SHARE_META_TOKEN',
      path.join(libDir, 'trip', 'clip.mp4'),
    ], { stdio: 'ignore', timeout: 10_000 });
  }

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const ai = new AiManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan, ai);
  t.after(async () => {
    await app.close();
    await ai.stopAll();
    await scanner.stopAll();
    db.close();
  });

  const libId = (await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibS', rootPath: libDir } })).json().library.id as number;
  await scanner.queueLibraryScan(libId);
  await scanner.unwatchLibrary(libId);

  const shareRes = await app.inject({
    method: 'POST',
    url: '/api/shares',
    payload: { title: 'Trip Only', shareType: 'folder', libraryId: libId, folderPath: 'trip', stripExif: true },
  });
  assert.equal(shareRes.statusCode, 201);
  const token = shareRes.json().share.token as string;

  const publicRes = (await app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).json();
  const names = (publicRes.items as Array<{ filename: string }>).map((i) => i.filename).sort();
  assert.equal(names.includes('leak.jpg'), false, 'B-tree prefix range must not leak sibling folder trip0');
  assert.equal(names.includes('a.jpg'), true);
  assert.equal(names.includes('b.jpg'), true);

  if (ffmpegReady) {
    const clipItem = (publicRes.items as Array<{ id: number; filename: string }>).find((i) => i.filename === 'clip.mp4');
    assert.ok(clipItem);
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${token}/media/${clipItem.id}/video?transcode=1&quality=720`,
    });
    assert.equal(streamRes.statusCode, 200);
    assert.ok(streamRes.rawPayload.length > 0);
    assert.equal(streamRes.rawPayload.includes(Buffer.from('SECRET_SHARE_META_TOKEN')), false);
    const tmpEntries = await fsPromises.readdir(cfg.tmpDir).catch(() => [] as string[]);
    assert.equal(
      tmpEntries.some((name) => name.startsWith('share-video-')),
      false,
      'transcode=1 share stream must strip metadata in a single pass without pre-converting a share-video temp file',
    );
  }
});

test('backup onClose hook aborts in-flight manual job even when autoBackupIntervalHours is 0', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-d-backup-close-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'lib');
  await fsPromises.mkdir(libDir, { recursive: true });

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0, autoBackupIntervalHours: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const ai = new AiManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan, ai);

  const libId = (await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibB', rootPath: libDir } })).json().library.id as number;
  const ins = db.prepare(`
    INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
      file_size, mtime_ms, thumb_ready, taken_at, taken_at_ts, month_bucket, day_bucket, notes, created_at, updated_at)
    VALUES (?, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 1024, 1000, 1, '2026-06-01T00:00:00Z', ?, '2026-06', '2026-06-01', ?, 'now', 'now')
  `);
  db.exec('BEGIN');
  for (let i = 0; i < 4000; i++) {
    ins.run(libId, `p_${i}.jpg`, `p_${i}.jpg`, 1_780_000_000_000 + i, `note-${i}`);
  }
  db.exec('COMMIT');

  // Fire manual backup and immediately close the app while it is running
  const createPromise = app.inject({ method: 'POST', url: '/api/backup/create', payload: {} });
  await new Promise((r) => setTimeout(r, 1));
  await app.close();
  const res = await createPromise;
  assert.ok([200, 409].includes(res.statusCode), `expected clean completion or 409 abort, got ${res.statusCode}`);
  const files = await fsPromises.readdir(cfg.backupsDir).catch(() => [] as string[]);
  assert.equal(files.some((f) => f.endsWith('.tmp')), false, 'no orphan .tmp archive left after shutdown');

  await ai.stopAll();
  await scanner.stopAll();
  db.close();
});
