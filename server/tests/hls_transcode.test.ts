import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { initSchema } from '../src/db/schema.js';
import type { AppConfig } from '../src/config.js';
import type { ScanManager } from '../src/media/scanner.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { enforceSessionProof, setRequestAuth, signQueryReadUrl } from '../src/routes/auth.js';
import { signTokenHmac } from '../src/services/cryptoAuth.js';
import { setRequestUnlockedFolders } from '../src/media/folderPrivacy.js';
import { registerMediaRoutes } from '../src/routes/media.js';
import { registerShareRoutes } from '../src/routes/shares.js';
import { hlsSlots, privateVideoSlots, streamSlots } from '../src/media/encodeSlots.js';
import type { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { openCheckedReadFile } from '../src/media/osTrash.js';
import { encodeHlsWithFallback } from '../src/media/videoHls.js';
import {
  acquireReusableFileLease,
  buildHlsMasterPlaylist,
  buildHlsPlaylist,
  buildHlsSegmentArgs,
  buildVideoTranscodeArgs,
  canRemuxHlsStream,
  FFMPEG_BIN,
  HLS_SEGMENT_SECONDS,
  hlsCacheKey,
  isActiveVideoCacheFile,
  isHdrColorTransfer,
  pruneCacheDirectory,
  watchTranscodeProgress,
} from '../src/media/videoPipeline.js';

function createHlsTestApp(
  t: TestContext,
  db: DatabaseSync,
  root: string,
  network?: Pick<AppConfig, 'host' | 'port'>,
) {
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });

  app.addHook('onRequest', async (req) => {
    setRequestUnlockedFolders(req, new Set());
    setRequestAuth(req, {
      authenticated: true,
      authRequired: true,
      hasPasscode: true,
      isLoopback: false,
      requireOnLoopback: false,
      envManaged: false,
      currentUser: { role: 'admin', id: 1, username: 'admin', displayName: 'Admin', allowedLibraryIds: null },
    });
  });

  const cfg = {
    dataDir: root,
    dbPath: path.join(root, 'test.db'),
    tmpDir: path.join(root, 'tmp'),
    videoPreviewsDir: path.join(root, 'cache'),
    lgCacheMaxBytes: 512 * 1024 * 1024,
    thumbsDir: path.join(root, 'thumbs'),
    ...network,
  } as unknown as AppConfig;
  return { app, cfg };
}

test('paused transcodes recheck permission and only real progress renews their bounded grace period', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let stops = 0;
  const paused = watchTranscodeProgress(() => true, undefined, () => { stops++; });
  t.mock.timers.tick(60_000);
  assert.equal(stops, 0);
  paused.progress();
  t.mock.timers.tick(60_000);
  assert.equal(stops, 0);
  t.mock.timers.tick(60_000);
  assert.equal(stops, 1);
  const revoked = watchTranscodeProgress(() => true, () => { throw new Error('revoked'); }, () => { stops++; });
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  assert.equal(stops, 2);
  revoked.clear();
  t.mock.timers.tick(120_000);
  assert.equal(stops, 2);
});

test('HLS pruning removes only empty inactive sessions, including abandoned nested directories', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-hls-prune-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['active', 'empty/nested', 'old', 'busy']) await fs.mkdir(path.join(root, name), { recursive: true });
  await fs.writeFile(path.join(root, 'old', 'seg.ts'), 'expired');
  await fs.writeFile(path.join(root, 'busy', 'incomplete.tmp'), 'busy');
  const options = {
    dirPath: root, inFlight: new Map(), maxBytes: 1, targetFraction: 0.5, recursive: true,
    fileFilter: (name: string) => name.endsWith('.ts'),
    canRemoveDir: (dir: string) => path.basename(dir) !== 'active',
  };
  await pruneCacheDirectory(options);
  assert.deepEqual((await fs.readdir(root)).sort(), ['active', 'busy']);
  await fs.mkdir(path.join(root, 'abandoned'));
  await pruneCacheDirectory(options);
  assert.deepEqual((await fs.readdir(root)).sort(), ['active', 'busy']);
});

test('buildHlsPlaylist emits deterministic VOD playlist and rejects invalid durations', () => {
  const m3u8 = buildHlsPlaylist(10.5, 4, '720');
  assert.ok(m3u8.startsWith('#EXTM3U\n'));
  assert.ok(m3u8.includes('#EXT-X-PLAYLIST-TYPE:VOD\n'));
  assert.ok(m3u8.includes('#EXT-X-TARGETDURATION:4\n'));
  assert.ok(m3u8.includes('#EXTINF:4.000,\nseg-00000.ts?quality=720\n'));
  assert.ok(m3u8.includes('#EXTINF:4.000,\nseg-00001.ts?quality=720\n'));
  assert.ok(m3u8.includes('#EXTINF:2.500,\nseg-00002.ts?quality=720\n'));
  assert.ok(m3u8.trimEnd().endsWith('#EXT-X-ENDLIST'));
  assert.throws(() => buildHlsPlaylist(0), { statusCode: 422 });
  assert.throws(() => buildHlsPlaylist(-5), { statusCode: 422 });
  assert.throws(() => buildHlsPlaylist(400_001, 4, '720', () => assert.fail('must reject before expanding segments')), { statusCode: 422 });
  assert.throws(() => buildHlsPlaylist(5, NaN), { statusCode: 422 });
});

test('HDR HLS retries failed hardware output in software, then without tonemapping', async () => {
  const attempts: unknown[] = [];
  await encodeHlsWithFallback('videotoolbox', true, async (encoder, tonemap, retry) => {
    attempts.push([encoder, tonemap, retry]);
    if (encoder || tonemap) throw new Error('unsupported');
  });
  assert.deepEqual(attempts, [['videotoolbox', true, false], [null, true, true], [null, false, true]]);
  let calls = 0;
  await assert.rejects(encodeHlsWithFallback(null, false, async () => {
    calls++;
    throw new Error('no further fallback');
  }), /no further fallback/);
  assert.equal(calls, 1);
});

test('buildHlsSegmentArgs sets short-edge scaling, MPEG-TS offset and encoder flags', () => {
  const args = buildHlsSegmentArgs({
    inputFile: '/tmp/sample.mp4',
    outputFile: '/tmp/seg-00002.ts',
    encoder: null,
    quality: '720',
    startSec: 8,
    durationSec: 4,
  });
  assert.ok(args.includes('-ss'));
  assert.equal(args[args.indexOf('-ss') + 1], '8.000');
  assert.equal(args[args.indexOf('-t') + 1], '4.000');
  assert.equal(args[args.indexOf('-output_ts_offset') + 1], '8.000');
  assert.equal(args[args.indexOf('-f') + 1], 'mpegts');
  assert.ok(args.includes('libx264'));
  const vtArgs = buildHlsSegmentArgs({
    inputFile: '/tmp/sample.mp4',
    outputFile: '/tmp/seg-00000.ts',
    encoder: 'videotoolbox',
    quality: '1080',
    startSec: 0,
    durationSec: 4,
  });
  assert.ok(vtArgs.includes('h264_videotoolbox'));
  assert.ok(!vtArgs.includes('-ss'));
});

test('authenticated HLS playlist and on-demand MPEG-TS segment routes transcode, cache and enforce bounds', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-hls-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const libDir = path.join(root, 'library');
  const cacheDir = path.join(root, 'cache');
  const tmpDir = path.join(root, 'tmp');
  await fs.mkdir(libDir, { recursive: true });
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(tmpDir, { recursive: true });

  const videoPath = path.join(libDir, 'clip.mp4');
  execFileSync(FFMPEG_BIN, [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    videoPath,
  ]);
  const stat = await fs.stat(videoPath);

  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  initSchema(db);
  db.prepare(`INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Main',?,?,'')`).run(libDir, rootIdentity(libDir));
  db.prepare(`
    INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      duration_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES(1,1,'clip.mp4','clip.mp4','mp4','video','video/mp4',?,?,6000,'',1700000000000,'2025-01','2025-01-01','','')
  `).run(stat.size, stat.mtimeMs);

  let accessGranted = true;
  const { app, cfg } = createHlsTestApp(t, db, root);

  registerMediaRoutes(app, cfg, db, {} as ScanManager, undefined, () => accessGranted);

  // 1. Playlist returns VOD M3U8 with 2 segments (6s / 4s = 2).
  const playlistRes = await app.inject({ method: 'GET', url: '/api/media/1/hls/index.m3u8?quality=720' });
  assert.equal(playlistRes.statusCode, 200, playlistRes.body);
  assert.match(String(playlistRes.headers['content-type']), /^application\/vnd\.apple\.mpegurl/);
  assert.equal(playlistRes.headers['cache-control'], 'private, no-store');
  const expectedSegments = Math.ceil(6 / HLS_SEGMENT_SECONDS);
  assert.equal(expectedSegments, 2);
  assert.ok(playlistRes.body.includes('seg-00000.ts?quality=720'));
  assert.ok(playlistRes.body.includes('seg-00001.ts?quality=720'));

  // 2. Reject path traversal & malformed segment names.
  const badName = await app.inject({ method: 'GET', url: '/api/media/1/hls/seg-1.ts?quality=720' });
  assert.equal(badName.statusCode, 400);

  // 3. Reject out-of-range segment index.
  const outOfRange = await app.inject({ method: 'GET', url: '/api/media/1/hls/seg-00099.ts?quality=720' });
  assert.equal(outOfRange.statusCode, 404);

  // 4. Transcode segment 1 directly (arbitrary seek!) and verify valid MPEG-TS sync byte 0x47.
  const seg1 = await app.inject({ method: 'GET', url: '/api/media/1/hls/seg-00001.ts?quality=720' });
  assert.equal(seg1.statusCode, 200, seg1.body);
  assert.equal(seg1.headers['content-type'], 'video/mp2t');
  assert.ok(seg1.rawPayload.length > 188, 'segment should contain MPEG-TS packets');
  assert.equal(seg1.rawPayload[0], 0x47, 'first byte must be MPEG-TS sync byte 0x47');

  // 5. Cache hit returns identical bytes.
  const seg1Cached = await app.inject({ method: 'GET', url: '/api/media/1/hls/seg-00001.ts?quality=720' });
  assert.equal(seg1Cached.statusCode, 200);
  assert.deepEqual(seg1Cached.rawPayload, seg1.rawPayload);

  // Another share can publish its own encoding between cache lookup and open.
  const statFile = fs.stat.bind(fs);
  const replacement = Buffer.concat([seg1.rawPayload, seg1.rawPayload.subarray(0, 188)]);
  let replaced = false;
  const race = t.mock.method(fs, 'stat', async (...args: Parameters<typeof statFile>) => {
    const previous = await statFile(...args);
    const file = String(args[0]);
    if (!replaced && path.basename(file) === 'seg-00001.ts') {
      replaced = true;
      await fs.writeFile(file + '.tmp.ts', replacement);
      await fs.rename(file + '.tmp.ts', file);
    }
    return previous;
  });
  const republished = await app.inject('/api/media/1/hls/seg-00001.ts?quality=720');
  race.mock.restore();
  assert.equal(replaced, true);
  assert.equal(republished.statusCode, 200);
  assert.deepEqual(republished.rawPayload, replacement);
  assert.equal(Number(republished.headers['content-length']), republished.rawPayload.length);

  // 6. Revoked access blocks cached segment immediately.
  accessGranted = false;
  const blocked = await app.inject({ method: 'GET', url: '/api/media/1/hls/seg-00001.ts?quality=720' });
  assert.ok(blocked.statusCode === 403 || blocked.statusCode === 404 || blocked.statusCode === 500);
});

test('browser lumina_sig query proof mints per-segment signatures verified by enforceSessionProof', async (t) => {
  const secret = 'test-secret-0123456789abcdef';
  const cookieName = 'lumina_user_session';
  const cookieVal = 'session-cookie-value';
  const proofKey = signTokenHmac('browser-origin:' + cookieVal, secret);
  const playlistQuery = 'quality=720&access=2';
  const playlistTarget = `/api/media/9/hls/index.m3u8?${playlistQuery}`;
  const playlistSig = signTokenHmac('GET ' + playlistTarget, proofKey);

  const app = Fastify();
  t.after(() => app.close());

  app.addHook('onRequest', async (req) => {
    (req as unknown as { cookies: Record<string, string> }).cookies = { [cookieName]: cookieVal };
    enforceSessionProof(req, secret);
  });

  app.get('/api/media/:id/hls/index.m3u8', async (req) => {
    const cookies = (req as unknown as { cookies: Record<string, string> }).cookies;
    assert.equal(cookies[cookieName], cookieVal, 'playlist query sig must keep cookie');
    const params = new URLSearchParams({ quality: '720', access: '2' });
    const sig = signQueryReadUrl(req, '/api/media/9/hls/seg-00000.ts', params);
    assert.ok(sig && /^[a-f0-9]{64}$/.test(sig));
    params.set('lumina_sig', sig);
    return { segmentUrl: `/api/media/9/hls/seg-00000.ts?${params.toString()}` };
  });

  app.get('/api/media/:id/hls/:segment', async (req, reply) => {
    const cookies = (req as unknown as { cookies: Record<string, string> }).cookies;
    if (!cookies[cookieName]) return reply.code(401).send({ error: 'unauthorized' });
    return { ok: true };
  });

  const plRes = await app.inject({ method: 'GET', url: `${playlistTarget}&lumina_sig=${playlistSig}` });
  assert.equal(plRes.statusCode, 200);
  const { segmentUrl } = plRes.json() as { segmentUrl: string };

  // Signed segment succeeds through enforceSessionProof
  const segOk = await app.inject({ method: 'GET', url: segmentUrl });
  assert.equal(segOk.statusCode, 200);

  // Unsigned segment is rejected
  const segUnsigned = await app.inject({ method: 'GET', url: '/api/media/9/hls/seg-00000.ts?quality=720&access=2' });
  assert.equal(segUnsigned.statusCode, 401);

  // Tampered segment signature is rejected
  const segTampered = await app.inject({ method: 'GET', url: segmentUrl.replace('seg-00000.ts', 'seg-00001.ts') });
  assert.equal(segTampered.statusCode, 401);
});

test('HDR tone-mapping, ABR master playlist, remux fast-path and stripMetadata cache isolation', async (t) => {
  assert.equal(isHdrColorTransfer('arib-std-b67'), true);
  assert.equal(isHdrColorTransfer('smpte2084'), true);
  assert.equal(isHdrColorTransfer('bt709'), false);
  assert.equal(isHdrColorTransfer(null), false);

  assert.equal(canRemuxHlsStream('original', 'h264', 'aac', false), true);
  assert.equal(canRemuxHlsStream('original', 'h264', null, false), true);
  assert.equal(canRemuxHlsStream('original', 'hevc', 'aac', false), false);
  assert.equal(canRemuxHlsStream('original', 'h264', 'aac', true), false);
  assert.equal(canRemuxHlsStream('1080', 'h264', 'aac', false), false);

  const hdrStreamArgs = buildVideoTranscodeArgs({
    inputFile: '/tmp/hdr.mov',
    outputFile: 'pipe:1',
    mode: 'stream',
    encoder: null,
    quality: '1080',
    hdrTonemap: true,
  });
  const vfStream = hdrStreamArgs[hdrStreamArgs.indexOf('-vf') + 1];
  assert.ok(vfStream.includes('tonemap=tonemap=hable'), 'stream transcode should apply Hable SDR tone mapping');

  const hdrHlsArgs = buildHlsSegmentArgs({
    inputFile: '/tmp/hdr.mov',
    outputFile: '/tmp/seg-00000.ts',
    encoder: null,
    quality: '720',
    startSec: 0,
    durationSec: 4,
    hdrTonemap: true,
  });
  const vfHls = hdrHlsArgs[hdrHlsArgs.indexOf('-vf') + 1];
  assert.ok(vfHls.includes('tonemap=tonemap=hable'), 'HLS segment transcode should apply Hable SDR tone mapping');

  const remuxArgs = buildHlsSegmentArgs({
    inputFile: '/tmp/h264.mp4',
    outputFile: '/tmp/seg-00000.ts',
    encoder: null,
    quality: 'original',
    startSec: 4,
    durationSec: 4,
    remux: true,
  });
  assert.equal(remuxArgs[remuxArgs.indexOf('-c:v') + 1], 'copy');
  assert.equal(remuxArgs[remuxArgs.indexOf('-bsf:v') + 1], 'h264_mp4toannexb');
  assert.equal(remuxArgs[remuxArgs.indexOf('-c:a') + 1], 'copy');
  assert.ok(!remuxArgs.includes('-vf'));
  const stripped = buildHlsSegmentArgs({
    inputFile: '/tmp/h264.mp4', outputFile: '/tmp/seg.ts', encoder: null,
    quality: 'original', startSec: 0, durationSec: 4, remux: true, stripMetadata: true,
  });
  assert.ok(!stripped.includes('copy'), 'privacy must override any remux hint');
  assert.ok(stripped.includes('-map_metadata'));

  const master1080 = buildHlsMasterPlaylist({ width: 1920, height: 1080 });
  assert.ok(master1080.includes('#EXT-X-INDEPENDENT-SEGMENTS'));
  assert.ok(master1080.includes('RESOLUTION=1920x1080'));
  assert.ok(master1080.includes('index.m3u8?quality=1080'));
  assert.ok(master1080.includes('RESOLUTION=1280x720'));
  assert.ok(master1080.includes('index.m3u8?quality=720'));

  const master720 = buildHlsMasterPlaylist({ width: 960, height: 540 });
  assert.ok(!master720.includes('index.m3u8?quality=1080'), 'low-res sources skip upscaled 1080p variant');
  assert.ok(master720.includes('index.m3u8?quality=720'));

  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-hls-lease-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sampleFile = path.join(root, 'sample.mp4');
  await fs.writeFile(sampleFile, Buffer.alloc(65_536, 0x2a));
  const st = await fs.stat(sampleFile, { bigint: true });
  const keyFull = hlsCacheKey(sampleFile, st, '720', { stripMetadata: false });
  const keyStripped = hlsCacheKey(sampleFile, st, '720', { stripMetadata: true });
  assert.notEqual(keyFull, keyStripped, 'stripMetadata must isolate HLS cache keys');

  // Verify reusable file lease shares one temp copy across concurrent readers and protects it from cache cleanup.
  const tmpDir = path.join(root, 'tmp');
  await fs.mkdir(tmpDir, { recursive: true });
  const openedA = await openCheckedReadFile(sampleFile, root);
  const openedB = await openCheckedReadFile(sampleFile, root);
  try {
    const first = new AbortController();
    const abandoned = acquireReusableFileLease(openedA, tmpDir, first.signal, undefined, 0);
    const waiting = acquireReusableFileLease(openedB, tmpDir, new AbortController().signal, undefined, 0);
    first.abort();
    const [cancelled, active] = await Promise.allSettled([abandoned, waiting]);
    assert.equal(cancelled.status, 'rejected');
    assert.equal(active.status, 'fulfilled');
    assert.deepEqual(await fs.readFile(active.value.file), await fs.readFile(sampleFile));
    await active.value.remove();
    const leaseA = await acquireReusableFileLease(openedA, tmpDir, new AbortController().signal, undefined, 0);
    const leaseB = await acquireReusableFileLease(openedB, tmpDir, new AbortController().signal, undefined, 0);
    assert.equal(leaseA.file, leaseB.file, 'concurrent callers share a single leased file copy');
    assert.equal(isActiveVideoCacheFile(leaseA.file), true, 'active lease must be protected from cache cleanup');
    await leaseA.remove();
    assert.equal(isActiveVideoCacheFile(leaseB.file), true, 'lease remains active while second caller holds ref');
    await leaseB.remove();
    assert.equal(isActiveVideoCacheFile(leaseA.file), false, 'lease releases once all callers finish');
  } finally {
    await openedA.handle.close();
    await openedB.handle.close();
  }
});

test('HLS master playlist, concurrent queue (>3 segments) and public share HLS routes work end-to-end', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-hls-e2e-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const libDir = path.join(root, 'library');
  const cacheDir = path.join(root, 'cache');
  const tmpDir = path.join(root, 'tmp');
  await fs.mkdir(libDir, { recursive: true });
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(tmpDir, { recursive: true });

  const videoPath = path.join(libDir, 'long.mp4');
  const marker = 'LUMINA_SYNTHETIC_PRIVATE_SEI';
  execFileSync(FFMPEG_BIN, [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=18:size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=18',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-bsf:v', 'h264_metadata=sei_user_data=abcdefab-cdef-abcd-efab-cdefabcdefab+' + marker,
    '-c:a', 'aac', '-shortest',
    videoPath,
  ]);
  const stat = await fs.stat(videoPath);

  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  initSchema(db);
  db.prepare(`INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Main',?,?,'')`).run(libDir, rootIdentity(libDir));
  db.prepare(`
    INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      duration_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES(1,1,'long.mp4','long.mp4','mp4','video','video/mp4',?,?,18000,'',1700000000000,'2025-01','2025-01-01','','')
  `).run(stat.size, stat.mtimeMs);
  db.prepare(`
    INSERT INTO shares(id,token,title,share_type,allow_download,strip_exif,created_at)
    VALUES(1,'sharetok123','Clip Share','selection',1,1,'2025-01-01T00:00:00Z')
  `).run();
  db.prepare(`INSERT INTO share_media(share_id,media_id) VALUES(1,1)`).run();

  const { app, cfg } = createHlsTestApp(t, db, root, { host: '127.0.0.1', port: 0 });

  registerMediaRoutes(app, cfg, db, {} as ScanManager, undefined, () => true);
  registerShareRoutes(app, cfg, db, {} as LanDiscoveryService, () => true);

  // Master playlist endpoint
  const masterRes = await app.inject({ method: 'GET', url: '/api/media/1/hls/master.m3u8' });
  assert.equal(masterRes.statusCode, 200, masterRes.body);
  assert.ok(masterRes.body.includes('#EXT-X-STREAM-INF'));
  assert.ok(masterRes.body.includes('index.m3u8?quality=720'));

  // Queue >3 concurrent uncached segments without tripping 503
  const burst = await Promise.all(
    [0, 1, 2, 3, 4].map((idx) =>
      app.inject({ method: 'GET', url: `/api/media/1/hls/seg-${String(idx).padStart(5, '0')}.ts?quality=720` }),
    ),
  );
  for (const [idx, res] of burst.entries()) {
    assert.equal(res.statusCode, 200, `segment ${idx} should queue cleanly instead of 503: ${res.body}`);
    assert.equal(res.rawPayload[0], 0x47);
  }

  // Public share HLS master, media playlist and stripped segment
  const shareMaster = await app.inject({ method: 'GET', url: '/api/public/shares/sharetok123/media/1/hls/master.m3u8' });
  assert.equal(shareMaster.statusCode, 200, shareMaster.body);
  assert.ok(shareMaster.body.includes('#EXT-X-STREAM-INF'));

  const sharePl = await app.inject({ method: 'GET', url: '/api/public/shares/sharetok123/media/1/hls/index.m3u8?quality=720' });
  assert.equal(sharePl.statusCode, 200, sharePl.body);
  assert.ok(sharePl.body.includes('seg-00000.ts?quality=720'));

  const shareBase = '/api/public/shares/sharetok123/media/1';
  const hasMarker = async (url: string) => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200);
    return execFileSync(FFMPEG_BIN, [
      '-v', 'error', '-i', 'pipe:0', '-map', '0:v', '-c:v', 'copy', '-f', 'h264', 'pipe:1',
    ], { input: response.rawPayload, maxBuffer: 8 * 1024 ** 2 }).includes(marker);
  };
  const original = '/hls/seg-00000.ts?quality=original';
  assert.ok(await hasMarker('/api/media/1' + original), 'unrestricted source must exercise the copy path');
  assert.equal(await hasMarker(shareBase + original), false);
  db.exec('UPDATE shares SET strip_exif=0, allow_download=0 WHERE id=1');
  assert.equal(await hasMarker(shareBase + '/hls/seg-00000.ts'), false);
  db.exec('UPDATE shares SET strip_exif=1, allow_download=1 WHERE id=1');
  const stream = streamSlots.tryAcquire(2);
  assert.ok(stream);
  try {
    assert.equal((await app.inject(`${shareBase}/video?transcode=1`)).statusCode, 429);
    const gallery = streamSlots.tryAcquire();
    assert.ok(gallery);
    gallery();
  } finally { stream(); }
  const converting = privateVideoSlots.tryAcquire(1);
  assert.ok(converting);
  try {
    assert.equal((await app.inject(`${shareBase}/video`)).statusCode, 503);
  } finally { converting(); }

  const segment = `${shareBase}/hls/seg-00000.ts?quality=720`;
  const held = hlsSlots.tryAcquire(1);
  assert.ok(held);
  const cancel = new AbortController();
  const pending = Promise.allSettled([hlsSlots.acquire(cancel.signal, 1), hlsSlots.acquire(cancel.signal, 1)]);
  try {
    assert.equal((await app.inject(segment)).statusCode, 429);
  } finally {
    cancel.abort();
    await pending;
    held();
  }
  // The rejected job must not leave a rejected promise cached for this segment.
  const shareSeg = await app.inject({ method: 'GET', url: segment });
  assert.equal(shareSeg.statusCode, 200, shareSeg.body);
  assert.equal(shareSeg.rawPayload[0], 0x47);
});
