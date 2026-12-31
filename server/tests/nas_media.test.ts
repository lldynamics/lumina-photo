import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as realDelay } from 'node:timers/promises';
import Fastify from 'fastify';
import { registerBackupRoutes } from '../src/routes/backup.js';
import sharp from 'sharp';
import {
  createConfig,
  ensureDataDirs,
  isWithinQuietHours,
  msUntilQuietHoursStart,
  parseAiQuietHours,
} from '../src/config.js';
import { AiManager } from '../src/ai/aiManager.js';
import { computeQuickHash, fileIdentity } from '../src/media/hash.js';
import { toNumber } from '../src/db/connection.js';
import { AUTO_BACKUP_PREFIX, pruneAutoBackupArchives, runScheduledAutoBackup } from '../src/services/backupService.js';
import { decodeToSharpSource, generateSmallThumbAndHash, renderJpegExportBuffer, renderPrivacyStrippedPhotoBuffer } from '../src/media/imagePipeline.js';
import { exiftool } from '../src/media/metadata.js';
import { renderTransformedPhotoCopyBuffer } from '../src/media/photoEditor.js';
import { buildVideoTranscodeArgs, parseVideoTranscodeQuality } from '../src/media/videoPipeline.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { isLikelyDockerBridgeAddress, LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp as buildOwnerApp } from './fixtures/ownerApp.js';
import { buildApp as buildRawApp } from '../src/app.js';

// The HEIC is a solid colour. The DNG is an uncompressed Bayer gradient with no embedded JPEG.
after(() => exiftool.end());
for (const [ext, width, height] of [['heic', 96, 64], ['dng', 128, 96]] as const) {
  const tool = ext === 'heic' ? 'heif-convert' : 'dcraw_emu';
  const supported = process.platform === 'darwin' && ext === 'heic' ||
    (process.platform === 'linux' || (process.platform === 'darwin' && ext === 'dng')) &&
      !spawnSync(tool, ['-h'], { timeout: 3000 }).error;
  test(`${ext} exports and edits at its original size before thumbnail generation`, {
    skip: supported ? false : 'Requires the platform HEIC or LibRaw decoder',
  }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-decoder-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const cfg = createConfig({ dataDir: path.join(root, 'data') });
    ensureDataDirs(cfg);
    const library = path.join(root, 'library');
    await fs.mkdir(library);
    const file = path.join(library, 'photo.' + ext);
    const input = await fs.readFile(new URL('./fixtures/synthetic.' + ext, import.meta.url));
    await fs.writeFile(file, input);

    const exported = await renderJpegExportBuffer(cfg, file, ext, 1800, 90, library, () => {});
    const meta = await sharp(exported).metadata();
    assert.deepEqual([meta.width, meta.height], [width, height]);
    const copy = await renderTransformedPhotoCopyBuffer(cfg, file, ext, { rotate: 90 },
      { libraryRoot: library, checkAccess: () => {} });
    assert.deepEqual([copy.width, copy.height], [height, width]);
    const share = await renderPrivacyStrippedPhotoBuffer(cfg, file, ext, library, () => {});
    const shareMeta = await sharp(share.buffer).metadata();
    assert.equal(shareMeta.exif, undefined);
    assert.deepEqual([shareMeta.width, shareMeta.height], [width, height]);
    assert.deepEqual(await fs.readFile(file), input);
    assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
  });
}

test('a generic Sharp HEIC failure uses the system decoder on the first thumbnail request', {
  skip: process.platform !== 'darwin' && !!spawnSync('heif-convert', ['-h'], { timeout: 3000 }).error,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-heic-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  ensureDataDirs(cfg);
  const file = path.join(root, 'photo.heic');
  await fs.copyFile(new URL('./fixtures/synthetic.heic', import.meta.url), file);
  const input = await fs.readFile(file);
  const failure = t.mock.method(sharp.prototype, 'toBuffer', async () => {
    throw new Error('Unknown error');
  }, { times: 1 });
  const result = await generateSmallThumbAndHash(cfg, 7, file, 'heic', 'photo', null);
  assert.equal(failure.mock.callCount(), 1);
  const meta = await sharp(result.thumbPath).metadata();
  assert.deepEqual([meta.width, meta.height], [96, 64]);
  assert.ok(result.thumbhash);
  assert.deepEqual(await fs.readFile(file), input);
  assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
});

test('RAW preview extraction is reserved for thumbnails even when a tiny JPEG is available', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-raw-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  ensureDataDirs(cfg);
  const input = path.join(root, 'photo.dng');
  await fs.copyFile(new URL('./fixtures/synthetic.dng', import.meta.url), input);
  const preview = await sharp({ create: { width: 16, height: 12, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const extract = t.mock.method(exiftool, 'extractPreview', async (_source: string, output: string) => {
    await fs.writeFile(output, preview);
  });
  const thumb = await decodeToSharpSource(cfg, input, 'dng', 'photo', null, 400);
  try {
    assert.deepEqual(await fs.readFile(thumb.filePath), preview);
  } finally {
    await thumb.cleanup();
  }
  assert.equal(extract.mock.callCount(), 1);
  const exportResult = await renderJpegExportBuffer(cfg, input, 'dng', 1800, 90, root, () => {})
    .catch((err: unknown) => {
      // Unsupported synthetic DNG or missing native decoder must fail explicitly.
      assert.match(String(err), /sips|RAW|LibRaw|dcraw_emu/i);
      return null;
    });
  if (exportResult) {
    const meta = await sharp(exportResult).metadata();
    assert.deepEqual([meta.width, meta.height], [128, 96]);
  }
  assert.equal(extract.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(cfg.tmpDir), []);
});

test('video transcode builder supports Linux VA-API/QSV/NVENC, macOS VideoToolbox, and bandwidth quality tiers', () => {
  assert.equal(parseVideoTranscodeQuality('720'), '720');
  assert.equal(parseVideoTranscodeQuality('1080p'), '1080');
  assert.equal(parseVideoTranscodeQuality('unknown'), 'original');

  const vaapi720 = buildVideoTranscodeArgs({
    inputFile: '/proc/self/fd/3',
    outputFile: 'pipe:1',
    mode: 'stream',
    encoder: 'vaapi',
    quality: '720',
    startSec: 12.5,
    vaapiDevice: '/dev/dri/renderD128',
  });
  assert.ok(vaapi720.includes('-vaapi_device'));
  assert.ok(vaapi720.includes('/dev/dri/renderD128'));
  assert.ok(vaapi720.includes('h264_vaapi'));
  assert.ok(vaapi720.includes('2.5M'));
  assert.ok(vaapi720.includes('-ss'));
  assert.ok(vaapi720.some((arg) => arg.includes("min(720,ih)") && arg.includes('format=nv12,hwupload')));

  const qsv1080 = buildVideoTranscodeArgs({
    inputFile: '/in.mov',
    outputFile: 'pipe:1',
    mode: 'stream',
    encoder: 'qsv',
    quality: '1080',
  });
  assert.ok(qsv1080.includes('h264_qsv'));
  assert.ok(qsv1080.includes('4.5M'));
  assert.ok(qsv1080.some((arg) => arg.includes("min(1080,ih)") && arg.includes('format=nv12')));

  const swFile = buildVideoTranscodeArgs({
    inputFile: '/in.mov',
    outputFile: '/tmp/out.mp4',
    mode: 'file',
    encoder: null,
  });
  assert.ok(swFile.includes('libx264'));
  assert.ok(swFile.includes('-map_metadata'));
  assert.ok(swFile.includes('+faststart'));
});

test('NAS config parses scan concurrency/interval bounds and serves public /api/health with admin-only /api/system/diagnostics', async (t) => {
  const prevConc = process.env.LUMINA_SCAN_CONCURRENCY;
  const prevInterval = process.env.LUMINA_SCAN_INTERVAL_MIN;
  const prevTrash = process.env.LUMINA_TRASH_DIR;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-nas-diag-'));
  const customTrash = path.join(root, 'nas-trash');
  t.after(async () => {
    if (prevConc === undefined) delete process.env.LUMINA_SCAN_CONCURRENCY;
    else process.env.LUMINA_SCAN_CONCURRENCY = prevConc;
    if (prevInterval === undefined) delete process.env.LUMINA_SCAN_INTERVAL_MIN;
    else process.env.LUMINA_SCAN_INTERVAL_MIN = prevInterval;
    if (prevTrash === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = prevTrash;
    await fs.rm(root, { recursive: true, force: true });
  });

  process.env.LUMINA_SCAN_CONCURRENCY = '1';
  process.env.LUMINA_SCAN_INTERVAL_MIN = '3'; // clamped to 5
  process.env.LUMINA_TRASH_DIR = customTrash;
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0 });
  assert.equal(cfg.scanConcurrency, 1);
  assert.equal(cfg.scanIntervalMin, 5);
  ensureDataDirs(cfg);

  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const rawApp = await buildRawApp(cfg, db, scanner, lan);
  const ownerApp = await buildOwnerApp(cfg, db, scanner, lan);
  t.after(async () => {
    await ownerApp.close();
    await rawApp.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
  });

  // Unauthenticated /api/health returns 200 without sensitive fields
  const health = await rawApp.inject({ method: 'GET', url: '/api/health' });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });

  // Unauthenticated /api/system/diagnostics must be rejected
  const unauthDiag = await rawApp.inject({ method: 'GET', url: '/api/system/diagnostics' });
  assert.equal(unauthDiag.statusCode, 401);

  // Viewer account must be forbidden from diagnostics
  const createViewer = await ownerApp.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'nasviewer', displayName: 'Viewer', role: 'viewer', passcode: 'viewer-secret-123' },
  });
  assert.equal(createViewer.statusCode, 201);
  const loginViewer = await ownerApp.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'nasviewer', passcode: 'viewer-secret-123' },
  });
  assert.equal(loginViewer.statusCode, 200);
  const viewerCookie = loginViewer.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const viewerProof = String(loginViewer.headers['x-lumina-session-proof'] ?? '');
  const viewerDiag = await rawApp.inject({
    method: 'GET',
    url: '/api/system/diagnostics',
    headers: { cookie: viewerCookie, 'x-lumina-session-proof': viewerProof },
  });
  assert.equal(viewerDiag.statusCode, 403);

  // Global admin receives diagnostics payload
  const adminDiag = await ownerApp.inject({ method: 'GET', url: '/api/system/diagnostics' });
  assert.equal(adminDiag.statusCode, 200);
  const body = adminDiag.json();
  assert.equal(body.scanConcurrency, 1);
  assert.equal(body.scanIntervalMin, 5);
  assert.equal(body.aiThrottleMs, 0);
  assert.equal(body.aiQuietHours, null);
  assert.equal(body.trashMode, 'custom-dir');
  assert.equal(body.trashDir, path.resolve(customTrash));
  assert.equal(typeof body.mediaTools.ffmpeg, 'boolean');
  assert.equal(typeof body.memoryRssMb, 'number');
});

test('AI quiet-hours helpers and AiManager throttle/deferral config work for daytime and overnight windows', async (t) => {
  assert.equal(parseAiQuietHours(''), null);
  assert.equal(parseAiQuietHours('25:00-07:00'), null);
  assert.equal(parseAiQuietHours('03:00-03:00'), null);

  const daytime = parseAiQuietHours('1:00-07:30');
  assert.deepEqual(daytime, { startMin: 60, endMin: 450, raw: '01:00-07:30' });
  assert.equal(isWithinQuietHours(daytime, new Date(2026, 0, 1, 2, 0, 0)), true);
  assert.equal(isWithinQuietHours(daytime, new Date(2026, 0, 1, 7, 30, 0)), false);
  assert.equal(isWithinQuietHours(daytime, new Date(2026, 0, 1, 14, 0, 0)), false);

  const overnight = parseAiQuietHours('23:00-06:00');
  assert.deepEqual(overnight, { startMin: 23 * 60, endMin: 6 * 60, raw: '23:00-06:00' });
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 0, 1, 23, 15, 0)), true);
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 0, 2, 3, 45, 0)), true);
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 0, 2, 12, 0, 0)), false);

  const delayMs = msUntilQuietHoursStart(overnight!, new Date(2026, 0, 1, 22, 0, 0, 0));
  assert.equal(delayMs, 3600_000);

  const prevThrottle = process.env.LUMINA_AI_THROTTLE_MS;
  const prevQuiet = process.env.LUMINA_AI_QUIET_HOURS;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-ai-quiet-'));
  t.after(async () => {
    if (prevThrottle === undefined) delete process.env.LUMINA_AI_THROTTLE_MS;
    else process.env.LUMINA_AI_THROTTLE_MS = prevThrottle;
    if (prevQuiet === undefined) delete process.env.LUMINA_AI_QUIET_HOURS;
    else process.env.LUMINA_AI_QUIET_HOURS = prevQuiet;
    await fs.rm(root, { recursive: true, force: true });
  });

  process.env.LUMINA_AI_THROTTLE_MS = '250';
  process.env.LUMINA_AI_QUIET_HOURS = '01:00-05:00';
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0 });
  assert.equal(cfg.aiThrottleMs, 250);
  assert.equal(cfg.aiQuietHours?.raw, '01:00-05:00');
  ensureDataDirs(cfg);

  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const libDir = path.join(root, 'lib');
  await fs.mkdir(libDir, { recursive: true });
  const imgBuf = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  await fs.writeFile(path.join(libDir, 'sample.jpg'), imgBuf);
  const libRow = db
    .prepare('INSERT INTO libraries (name, root_path, created_at) VALUES (?, ?, ?) RETURNING id')
    .get('QuietLib', libDir, new Date().toISOString()) as { id: number | bigint };
  const libId = toNumber(libRow.id);
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type, mime_type, file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at)
     VALUES (?, 'sample.jpg', '', 'sample.jpg', 'jpg', 'photo', 'image/jpeg', ?, ?, ?, ?, '2026-01', '2026-01-01', ?, ?)`,
  ).run(libId, imgBuf.length, Date.now(), nowIso, Date.now(), nowIso, nowIso);

  let ocrCalls = 0;
  let faceCalls = 0;
  const ai = new AiManager(db, cfg, {
    ocrEngine: {
      isLoaded: () => true,
      extractText: async () => { ocrCalls++; return ''; },
      dispose: async () => {},
    },
    faceEngine: {
      isLoaded: () => true,
      detectFaces: async () => { faceCalls++; return []; },
      dispose: async () => {},
    },
  });
  t.after(async () => {
    await ai.stopAll();
    db.close();
  });

  // Outside quiet hours (14:00): auto-index must defer and not run immediately
  const deferred = await ai.queueAutoIndexForNewMedia(new Date(2026, 0, 1, 14, 0, 0));
  assert.deepEqual(deferred, []);
  assert.equal(ocrCalls, 0);
  assert.equal(faceCalls, 0);

  // Inside quiet hours (02:00): auto-index triggers normally
  const started = await ai.queueAutoIndexForNewMedia(new Date(2026, 0, 1, 2, 0, 0));
  assert.ok(started.includes('face'));
  await ai.stopAll();
});

test('POST /api/import/check-duplicates skips verified duplicates while preventing locked/unauthorized privacy oracles', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-precheck-dup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cfg = createConfig({ allowedRoots: [root], dataDir: path.join(root, 'data'), port: 0 });
  ensureDataDirs(cfg);

  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const rawApp = await buildRawApp(cfg, db, scanner, lan);
  const ownerApp = await buildOwnerApp(cfg, db, scanner, lan);
  t.after(async () => {
    await ownerApp.close();
    await rawApp.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
  });

  const lib1Dir = path.join(root, 'lib1');
  const lib2Dir = path.join(root, 'lib2');
  await fs.mkdir(path.join(lib1Dir, 'open'), { recursive: true });
  await fs.mkdir(path.join(lib1Dir, 'secret'), { recursive: true });
  await fs.mkdir(lib2Dir, { recursive: true });

  const openFile = path.join(lib1Dir, 'open', 'a.jpg');
  const secretFile = path.join(lib1Dir, 'secret', 'b.jpg');
  const lib2File = path.join(lib2Dir, 'c.jpg');
  await fs.writeFile(openFile, await sharp({ create: { width: 40, height: 30, channels: 3, background: 'red' } }).jpeg().toBuffer());
  await fs.writeFile(secretFile, await sharp({ create: { width: 44, height: 30, channels: 3, background: 'green' } }).jpeg().toBuffer());
  await fs.writeFile(lib2File, await sharp({ create: { width: 48, height: 30, channels: 3, background: 'blue' } }).jpeg().toBuffer());

  const lib1Res = await ownerApp.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: lib1Dir, name: 'Main' } });
  assert.equal(lib1Res.statusCode, 201);
  const lib1 = { id: lib1Res.json().library.id as number };
  const lib2Res = await ownerApp.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: lib2Dir, name: 'PrivateLib' } });
  assert.equal(lib2Res.statusCode, 201);
  const lib2 = { id: lib2Res.json().library.id as number };
  await scanner.queueLibraryScan(lib1.id);
  await scanner.queueLibraryScan(lib2.id);

  // Lock lib1/secret
  const lockRes = await ownerApp.inject({
    method: 'PUT',
    url: '/api/folder-privacy/rule',
    payload: { libraryId: lib1.id, folderPath: 'secret', lockAction: 'set', newPasscode: 'lock-pass-1234' },
  });
  assert.equal(lockRes.statusCode, 200);

  const openStat = await fs.stat(openFile);
  const openQuick = await computeQuickHash(openFile, openStat.size);
  const openFull = (await fileIdentity(openFile)).hash;

  const secretStat = await fs.stat(secretFile);
  const secretQuick = await computeQuickHash(secretFile, secretStat.size);
  const secretFull = (await fileIdentity(secretFile)).hash;

  const lib2Stat = await fs.stat(lib2File);
  const lib2Quick = await computeQuickHash(lib2File, lib2Stat.size);
  const lib2Full = (await fileIdentity(lib2File)).hash;

  // Stage 1 probe: quickHash only returns needFullHashKeys for visible open file, zero leak for locked secret file
  const stage1 = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    payload: {
      libraryId: lib1.id,
      targetFolderPath: 'open',
      items: [
        { key: 'open', filename: 'a.jpg', fileSize: openStat.size, quickHash: openQuick },
        { key: 'secret', filename: 'b.jpg', fileSize: secretStat.size, quickHash: secretQuick },
      ],
    },
  });
  assert.equal(stage1.statusCode, 200);
  assert.deepEqual(stage1.json(), { duplicates: [], needFullHashKeys: ['open'] });

  // Stage 2 verification: open matches exact duplicate; secret still does NOT leak; wrong fullHash does NOT match
  const stage2 = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    payload: {
      libraryId: lib1.id,
      targetFolderPath: 'open',
      items: [
        { key: 'open', filename: 'a.jpg', fileSize: openStat.size, quickHash: openQuick, fullHash: openFull },
        { key: 'open-wrong', filename: 'a.jpg', fileSize: openStat.size, quickHash: openQuick, fullHash: '0'.repeat(64) },
        { key: 'secret', filename: 'b.jpg', fileSize: secretStat.size, quickHash: secretQuick, fullHash: secretFull },
      ],
    },
  });
  assert.equal(stage2.statusCode, 200);
  const stage2Body = stage2.json();
  assert.equal(stage2Body.duplicates.length, 1);
  assert.equal(stage2Body.duplicates[0].key, 'open');
  assert.equal(stage2Body.duplicates[0].existingPath, 'open/a.jpg');

  // Target locked folder itself must return 403 folderLocked
  const lockedTarget = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    payload: { libraryId: lib1.id, targetFolderPath: 'secret', items: [] },
  });
  assert.equal(lockedTarget.statusCode, 403);
  assert.equal(lockedTarget.json().folderLocked, true);

  // Scoped member (only lib1) cannot probe lib2 duplicates; viewer is forbidden completely
  const createMember = await ownerApp.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'm1', displayName: 'M1', role: 'member', passcode: 'member-secret-123', allowedLibraryIds: [lib1.id] },
  });
  assert.equal(createMember.statusCode, 201);
  const loginMember = await ownerApp.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'm1', passcode: 'member-secret-123' },
  });
  const mCookie = loginMember.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const mProof = String(loginMember.headers['x-lumina-session-proof'] ?? '');

  const memberProbe = await rawApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    headers: { cookie: mCookie, 'x-lumina-session-proof': mProof },
    payload: {
      libraryId: lib1.id,
      targetFolderPath: 'open',
      items: [
        { key: 'c', filename: 'c.jpg', fileSize: lib2Stat.size, quickHash: lib2Quick, fullHash: lib2Full },
      ],
    },
  });
  assert.equal(memberProbe.statusCode, 200);
  assert.deepEqual(memberProbe.json(), { duplicates: [], needFullHashKeys: [] });

  // Viewer role must be forbidden (403)
  const createViewer = await ownerApp.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'v1', displayName: 'V1', role: 'viewer', passcode: 'viewer-secret-123' },
  });
  assert.equal(createViewer.statusCode, 201);
  const loginViewer = await ownerApp.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'v1', passcode: 'viewer-secret-123' },
  });
  const vCookie = loginViewer.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const vProof = String(loginViewer.headers['x-lumina-session-proof'] ?? '');
  const viewerProbe = await rawApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    headers: { cookie: vCookie, 'x-lumina-session-proof': vProof },
    payload: { libraryId: lib1.id, targetFolderPath: 'open', items: [] },
  });
  assert.equal(viewerProbe.statusCode, 403);

  // Disk drift check: modifying openFile on disk prevents false positive skip
  await fs.writeFile(openFile, Buffer.alloc(openStat.size, 7));
  const afterDrift = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    payload: {
      libraryId: lib1.id,
      targetFolderPath: 'open',
      items: [{ key: 'open', filename: 'a.jpg', fileSize: openStat.size, quickHash: openQuick, fullHash: openFull }],
    },
  });
  assert.equal(afterDrift.statusCode, 200);
  assert.deepEqual(afterDrift.json().duplicates, []);
});

test('hourly backup uses the last archive timestamp even when startup is out of phase', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'lumina-backup-clock-'));
  const cfg = createConfig({dataDir:root,autoBackupIntervalHours:1});
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); await fs.rm(root,{recursive:true,force:true}); });
  const last = path.join(cfg.backupsDir,AUTO_BACKUP_PREFIX+'-previous.zip');
  await fs.writeFile(last,'previous');
  const stamp = Math.floor(Date.now()/1000)*1000 - 57*60000;
  await fs.utimes(last,new Date(stamp),new Date(stamp));
  const archives = async () => (await fs.readdir(cfg.backupsDir)).filter(f=>f.endsWith('.zip'));
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:stamp+57*60000});
  registerBackupRoutes(app,cfg,db);
  await app.ready();
  t.mock.timers.tick(60000);
  for (let i=0; i<100 && (await app.inject('/api/backup/progress')).json().active; i++) await realDelay(10);
  t.mock.timers.tick(119999);
  assert.equal((await archives()).length,1);
  t.mock.timers.tick(1);
  for (let i=0; i<500 && (await archives()).length < 2; i++) await realDelay(10);
  assert.equal((await archives()).length,2);
  await app.close();
  t.mock.timers.tick(3600_000);
  assert.equal((await archives()).length,2);
});

test('NAS scheduled auto-backup prunes only old auto-backups while preserving manual snapshots, and POST /api/system/clear-cache safely clears regenerable caches', async (t) => {
  const prevInterval = process.env.LUMINA_AUTO_BACKUP_INTERVAL_HOURS;
  const prevKeep = process.env.LUMINA_AUTO_BACKUP_KEEP;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-nas-maint-'));
  t.after(async () => {
    if (prevInterval === undefined) delete process.env.LUMINA_AUTO_BACKUP_INTERVAL_HOURS;
    else process.env.LUMINA_AUTO_BACKUP_INTERVAL_HOURS = prevInterval;
    if (prevKeep === undefined) delete process.env.LUMINA_AUTO_BACKUP_KEEP;
    else process.env.LUMINA_AUTO_BACKUP_KEEP = prevKeep;
    await fs.rm(root, { recursive: true, force: true });
  });

  process.env.LUMINA_AUTO_BACKUP_INTERVAL_HOURS = '24';
  process.env.LUMINA_AUTO_BACKUP_KEEP = '2';
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0 });
  assert.equal(cfg.autoBackupIntervalHours, 24);
  assert.equal(cfg.autoBackupKeep, 2);
  ensureDataDirs(cfg);

  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const rawApp = await buildRawApp(cfg, db, scanner, lan);
  const ownerApp = await buildOwnerApp(cfg, db, scanner, lan);
  t.after(async () => {
    await ownerApp.close();
    await rawApp.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
  });

  // Seed a manual backup + 3 synthetic older auto-backups to verify strict prefix retention
  const manualZip = path.join(cfg.backupsDir, 'lumina-backup-2026-01-01_00-00-00-manual.zip');
  await fs.writeFile(manualZip, 'manual');
  const oldAuto1 = path.join(cfg.backupsDir, `${AUTO_BACKUP_PREFIX}-2026-01-01_00-00-00-aaaaaa.zip`);
  const oldAuto2 = path.join(cfg.backupsDir, `${AUTO_BACKUP_PREFIX}-2026-01-02_00-00-00-bbbbbb.zip`);
  const oldAuto3 = path.join(cfg.backupsDir, `${AUTO_BACKUP_PREFIX}-2026-01-03_00-00-00-cccccc.zip`);
  await fs.writeFile(oldAuto1, 'old1');
  await fs.writeFile(oldAuto2, 'old2');
  await fs.writeFile(oldAuto3, 'old3');
  const past = new Date(Date.now() - 48 * 3600_000);
  await fs.utimes(oldAuto1, new Date(past.getTime() - 20_000), new Date(past.getTime() - 20_000));
  await fs.utimes(oldAuto2, new Date(past.getTime() - 10_000), new Date(past.getTime() - 10_000));
  await fs.utimes(oldAuto3, past, past);

  const firstRun = await runScheduledAutoBackup(cfg, db);
  assert.ok(firstRun.created?.filename.startsWith(`${AUTO_BACKUP_PREFIX}-`));
  assert.equal(firstRun.pruned.length, 2);

  // Manual backup must remain intact; only 2 newest auto-backups remain
  const remaining = await fs.readdir(cfg.backupsDir);
  assert.ok(remaining.includes('lumina-backup-2026-01-01_00-00-00-manual.zip'));
  assert.equal(remaining.filter((f) => f.startsWith(`${AUTO_BACKUP_PREFIX}-`)).length, 2);

  // Calling again immediately inside the 24h window skips creating a redundant archive
  const secondRun = await runScheduledAutoBackup(cfg, db);
  assert.equal(secondRun.created, null);

  // Direct prune helper with keep=1 leaves manual backup untouched
  const prunedAgain = await pruneAutoBackupArchives(cfg.backupsDir, 1);
  assert.equal(prunedAgain.length, 1);
  assert.ok((await fs.readdir(cfg.backupsDir)).includes('lumina-backup-2026-01-01_00-00-00-manual.zip'));

  // Seed cache files across thumbsSm (protected), thumbsLg (sharded + active tmp), videoPreviews
  const smFile = path.join(cfg.thumbsSmDir, '1.webp');
  await fs.writeFile(smFile, Buffer.alloc(128, 1));
  const lgShard = path.join(cfg.thumbsLgDir, '0a');
  await fs.mkdir(lgShard, { recursive: true });
  const lgFile = path.join(lgShard, '1.webp');
  const lgActiveTmp = path.join(lgShard, '2.webp.tmp');
  await fs.writeFile(lgFile, Buffer.alloc(1024, 2));
  await fs.writeFile(lgActiveTmp, Buffer.alloc(256, 3));
  const vpFile = path.join(cfg.videoPreviewsDir, '9.mp4');
  await fs.writeFile(vpFile, Buffer.alloc(2048, 4));

  // Unauthenticated / member / viewer cannot clear cache
  const unauthClear = await rawApp.inject({ method: 'POST', url: '/api/system/clear-cache', payload: { targets: ['thumbsLg'] } });
  assert.equal(unauthClear.statusCode, 401);

  const createMember = await ownerApp.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'cachemem', displayName: 'Mem', role: 'member', passcode: 'member-pass-999' },
  });
  assert.equal(createMember.statusCode, 201);
  const loginMember = await ownerApp.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'cachemem', passcode: 'member-pass-999' },
  });
  const mCookie = loginMember.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const mProof = String(loginMember.headers['x-lumina-session-proof'] ?? '');
  const memberClear = await rawApp.inject({
    method: 'POST',
    url: '/api/system/clear-cache',
    headers: { cookie: mCookie, 'x-lumina-session-proof': mProof },
    payload: { targets: ['thumbsLg'] },
  });
  assert.equal(memberClear.statusCode, 403);

  // Global admin clears thumbsLg + videoPreviews cleanly while keeping thumbsSm & fresh .tmp
  const diagBefore = (await ownerApp.inject({ method: 'GET', url: '/api/system/diagnostics' })).json();
  assert.equal(diagBefore.autoBackupIntervalHours, 24);
  assert.equal(diagBefore.autoBackupKeep, 2);
  assert.ok(diagBefore.cacheBytes.thumbsLg >= 1024);
  assert.ok(diagBefore.cacheBytes.videoPreviews >= 2048);

  const clearRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/system/clear-cache',
    payload: { targets: ['thumbsLg', 'videoPreviews'] },
  });
  assert.equal(clearRes.statusCode, 200);
  const clearBody = clearRes.json();
  assert.equal(clearBody.removedFiles, 2);
  assert.equal(clearBody.freedBytes, 1024 + 2048);

  const diagAfter = (await ownerApp.inject({ method: 'GET', url: '/api/system/diagnostics' })).json();
  assert.equal(diagAfter.cacheBytes.thumbsLg, diagBefore.cacheBytes.thumbsLg - 1024);
  assert.equal(diagAfter.cacheBytes.videoPreviews, diagBefore.cacheBytes.videoPreviews - 2048);

  // Small thumbnail and active .tmp file must still exist
  assert.ok(await fs.stat(smFile));
  assert.ok(await fs.stat(lgActiveTmp));
  await assert.rejects(() => fs.stat(lgFile));
  await assert.rejects(() => fs.stat(vpFile));
});

test('isLikelyDockerBridgeAddress flags container bridge interfaces and container-private CIDRs without false positives on LAN', () => {
  assert.equal(isLikelyDockerBridgeAddress('docker0', '172.17.0.1', false), true);
  assert.equal(isLikelyDockerBridgeAddress('br-abcdef123456', '172.18.0.1', false), true);
  assert.equal(isLikelyDockerBridgeAddress('veth1234', '169.254.1.2', false), true);
  assert.equal(isLikelyDockerBridgeAddress('eth0', '172.17.0.2', true), true);
  assert.equal(isLikelyDockerBridgeAddress('eth0', '10.88.0.5', true), true);
  assert.equal(isLikelyDockerBridgeAddress('eth0', '192.168.1.50', true), false);
  assert.equal(isLikelyDockerBridgeAddress('en0', '172.20.10.2', false), false); // e.g. iPhone hotspot on bare metal
});
