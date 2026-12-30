import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs, type AppConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { hashSecretAsync } from '../src/services/cryptoAuth.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

const execFileAsync = promisify(execFile);

async function makeTestVideo(outPath: string, durationSec: number): Promise<void> {
  await execFileAsync(FFMPEG_BIN, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=purple:s=320x240:d=${durationSec}`,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
}

describe('HTTP API, Range Video, LAN Shares & OS Trash Purge Safety', () => {
  let rootDir: string;
  let photosDir: string;
  let dataDir: string;
  let trashDir: string;
  let cfg: AppConfig;
  let db: DatabaseSync;
  let scanner: ScanManager;
  let lan: LanDiscoveryService;
  let app: FastifyInstance;
  let prevTrashEnv: string | undefined;

  let photoId1 = 0;
  let photoId2 = 0;
  let livePhotoId = 0;
  let videoId = 0;

  before(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-api-test-'));
    photosDir = path.join(rootDir, 'photos');
    dataDir = path.join(rootDir, 'data');
    trashDir = path.join(rootDir, 'trash');
    await fsPromises.mkdir(photosDir, { recursive: true });
    await fsPromises.mkdir(trashDir, { recursive: true });

    prevTrashEnv = process.env.LUMINA_TRASH_DIR;
    process.env.LUMINA_TRASH_DIR = trashDir;

    await sharp({
      create: {
        width: 800,
        height: 600,
        channels: 3,
        background: { r: 230, g: 70, b: 90 },
      },
    })
      .jpeg()
      .toFile(path.join(photosDir, 'photo1.jpg'));

    await sharp({
      create: {
        width: 600,
        height: 800,
        channels: 3,
        background: { r: 40, g: 130, b: 220 },
      },
    })
      .jpeg()
      .toFile(path.join(photosDir, 'photo2.jpg'));

    await sharp({
      create: {
        width: 640,
        height: 480,
        channels: 3,
        background: { r: 60, g: 200, b: 120 },
      },
    })
      .jpeg()
      .toFile(path.join(photosDir, 'LIVE_999.jpg'));
    await makeTestVideo(path.join(photosDir, 'LIVE_999.mov'), 1.2);
    await makeTestVideo(path.join(photosDir, 'movie.mp4'), 2);

    cfg = createConfig({ dataDir, allowedRoots: [rootDir], port: 0, scanConcurrency: 2 });
    ensureDataDirs(cfg);

    db = openDatabase(cfg.dbPath);
    initSchema(db);

    scanner = new ScanManager(db, cfg);
    lan = new LanDiscoveryService();
    app = await buildApp(cfg, db, scanner, lan);
  });

  after(async () => {
    if (prevTrashEnv === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = prevTrashEnv;

    await scanner.stopAll();
    lan.stop();
    await app.close();
    await exiftool.end();
    db.close();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  it('registers library, scans media, serves thumbnails, large preview, and HTTP 206 Range video', async () => {
    const netRes = await app.inject({ method: 'GET', url: '/api/system/network' });
    assert.equal(netRes.statusCode, 200);
    const netBody = netRes.json();
    assert.ok(netBody.localUrl.startsWith('http://127.0.0.1:'));

    const browseRes = await app.inject({
      method: 'GET',
      url: `/api/system/browse-dirs?path=${encodeURIComponent(rootDir)}`,
    });
    assert.equal(browseRes.statusCode, 200);
    assert.ok(
      browseRes.json().entries.some((e: { name: string }) => e.name === 'photos'),
    );

    const addLibRes = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: 'API Test Library', rootPath: photosDir },
    });
    assert.equal(addLibRes.statusCode, 201);
    assert.equal(addLibRes.json().library.isReadonly, false);
    const libId = addLibRes.json().library.id as number;

    // Wait for the initial scan, including ExifTool startup on hosted runners.
    const scanDeadline = Date.now() + 60_000;
    while (Date.now() < scanDeadline) {
      const sysRes = await app.inject({ method: 'GET', url: '/api/system/info' });
      const info = sysRes.json();
      if (info.scan.status === 'idle' && info.stats.totalMedia === 4) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    const bucketsRes = await app.inject({
      method: 'GET',
      url: '/api/timeline/buckets',
    });
    assert.equal(bucketsRes.statusCode, 200);
    const bucketsBody = bucketsRes.json();
    assert.equal(bucketsBody.totalCount, 4, JSON.stringify(scanner.getState()));

    const bucketKey = bucketsBody.buckets[0].bucket as string;
    const bucketRes = await app.inject({
      method: 'GET',
      url: `/api/timeline/bucket/${bucketKey}`,
    });
    assert.equal(bucketRes.statusCode, 200);
    const items = bucketRes.json().items as Array<{
      id: number;
      filename: string;
      thumbhash?: string | null;
    }>;

    photoId1 = items.find((i) => i.filename === 'photo1.jpg')!.id;
    photoId2 = items.find((i) => i.filename === 'photo2.jpg')!.id;
    livePhotoId = items.find((i) => i.filename === 'LIVE_999.jpg')!.id;
    videoId = items.find((i) => i.filename === 'movie.mp4')!.id;
    assert.ok(libId > 0 && photoId1 && photoId2 && livePhotoId && videoId);
    assert.ok(
      items.every(
        (i: { thumbhash?: string | null }) =>
          typeof i.thumbhash === 'string' && i.thumbhash.length > 0,
      ),
    );

    const smRes = await app.inject({
      method: 'GET',
      url: `/api/media/${photoId1}/thumb/sm`,
    });
    assert.equal(smRes.statusCode, 200);
    assert.equal(smRes.headers['content-type'], 'image/webp');

    const lgRes = await app.inject({
      method: 'GET',
      url: `/api/media/${photoId1}/thumb/lg`,
    });
    assert.equal(lgRes.statusCode, 200);
    assert.equal(lgRes.headers['content-type'], 'image/webp');

    const rangeRes = await app.inject({
      method: 'GET',
      url: `/api/media/${videoId}/video`,
      headers: { range: 'bytes=0-1023' },
    });
    assert.equal(rangeRes.statusCode, 206);
    assert.ok(String(rangeRes.headers['content-range']).startsWith('bytes 0-1023/'));
  });

  it('manages nested albums, tags, batch actions, and inbox counts', async () => {
    const a1 = (
      await app.inject({
        method: 'POST',
        url: '/api/albums',
        payload: { name: '旅行' },
      })
    ).json();
    const parentId = a1.id as number;

    const a2 = (
      await app.inject({
        method: 'POST',
        url: '/api/albums',
        payload: { name: '日本', parentId },
      })
    ).json();
    const childId = a2.id as number;

    // Cycle check: moving parent into its own child must fail with 400
    const cycleRes = await app.inject({
      method: 'PATCH',
      url: `/api/albums/${parentId}`,
      payload: { parentId: childId },
    });
    assert.equal(cycleRes.statusCode, 400);

    // Organize photoId1 into album and photoId2 with tag
    const batch1 = await app.inject({
      method: 'POST',
      url: '/api/media/batch',
      payload: { mediaIds: [photoId1], action: 'addToAlbum', albumId: childId },
    });
    assert.equal(batch1.statusCode, 200);
    assert.equal(batch1.json().stats.inboxCount, 3);

    const batch2 = await app.inject({
      method: 'POST',
      url: '/api/media/batch',
      payload: { mediaIds: [photoId2], action: 'addTag', tagPath: '旅行/日本' },
    });
    assert.equal(batch2.statusCode, 200);
    assert.equal(batch2.json().stats.inboxCount, 2);

    const parentAlbumBuckets = await app.inject({
      method: 'GET',
      url: `/api/timeline/buckets?albumId=${parentId}&includeSubAlbums=1`,
    });
    assert.equal(parentAlbumBuckets.json().totalCount, 1);

    const prefixTagBuckets = await app.inject({
      method: 'GET',
      url: `/api/timeline/buckets?tagPath=${encodeURIComponent('旅行')}`,
    });
    assert.equal(prefixTagBuckets.json().totalCount, 1);
  });

  it('creates a collection with the full selection atomically and leaves originals in place', async () => {
    const create = (mediaIds: unknown) => app.inject({
      method: 'POST', url: '/api/albums', payload: { name: '双人旅行', mediaIds },
    });
    const original = (await app.inject('/api/albums')).json().albums;
    for (const ids of [[], [photoId1, photoId1], [photoId1, -2], [photoId1, 'bad'], [photoId1, 99999999]]) {
      const failed = await create(ids);
      assert.ok([400, 403, 409].includes(failed.statusCode), failed.body);
      assert.deepEqual((await app.inject('/api/albums')).json().albums, original);
    }
    const valid = await create([photoId1, photoId2]);
    assert.equal(valid.statusCode, 201, valid.body);
    const { id, addedCount } = valid.json();
    assert.equal(addedCount, 2);
    assert.equal((await app.inject(`/api/timeline/buckets?albumId=${id}`)).json().totalCount, 2);
    for (const name of ['photo1.jpg', 'photo2.jpg']) assert.ok(fs.existsSync(path.join(photosDir, name)));
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/albums/${id}` })).statusCode, 200);
    assert.deepEqual((await app.inject('/api/albums')).json().albums, original);
  });

  it('verifies the selected keeper and only trashes the reviewed alternatives', async () => {
    const read = async (id: number) => (await app.inject(`/api/timeline/items?ids=${id}&contentKey=verify`)).json().items[0];
    const saved = await read(photoId1), alternative = await read(photoId2);
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/media/batch', payload });
    const review = { action: 'trashCompared', mediaIds: [photoId2], expected: [alternative] };
    assert.equal((await post(review)).statusCode, 400);
    assert.equal((await post({ ...review, keeper: alternative })).statusCode, 400);
    assert.equal((await post({ ...review, keeper: { ...saved, filename: 'changed.jpg' } })).statusCode, 409);
    const changed = { ...alternative, expectedFavorite: !alternative.isFavorite };
    assert.equal((await post({ ...review, keeper: saved, expected: [changed] })).statusCode, 409);
    assert.equal((await read(photoId2)).id, photoId2);
    const result = await post({ ...review, keeper: saved });
    assert.equal(result.statusCode, 200, result.body);
    const { mediaIds, operationId } = result.json().trashUndo;
    assert.deepEqual(mediaIds, [photoId2]);
    assert.equal((await read(photoId1)).id, photoId1);
    assert.equal((await read(photoId2)), undefined);
    const restore = await post({ action: 'undoTrash', mediaIds, operationId });
    assert.equal(restore.statusCode, 200, restore.body);
    assert.equal((await read(photoId2)).id, photoId2);
  });

  it('enforces passcode protection, strict membership, and ZIP download on LAN shares', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/shares',
      payload: {
        title: '私密分享',
        shareType: 'selection',
        mediaIds: [photoId1],
        passcode: 'new-1234',
        allowDownload: true,
      },
    });
    assert.equal(createRes.statusCode, 201);
    const token = createRes.json().share.token as string;

    // Locked before unlock
    const viewLocked = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${token}`,
    });
    assert.equal(viewLocked.statusCode, 200);
    assert.equal(viewLocked.json().unlocked, false);

    const thumbLocked = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${token}/media/${photoId1}/thumb/sm`,
    });
    assert.equal(thumbLocked.statusCode, 401);

    // Wrong passcode
    const badUnlock = await app.inject({
      method: 'POST',
      url: `/api/public/shares/${token}/unlock`,
      payload: { passcode: '9999' },
    });
    assert.equal(badUnlock.statusCode, 401);

    // Correct passcode
    const goodUnlock = await app.inject({
      method: 'POST',
      url: `/api/public/shares/${token}/unlock`,
      payload: { passcode: 'new-1234' },
    });
    assert.equal(goodUnlock.statusCode, 200);
    const setCookieHeader = goodUnlock.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookieHeader)
      ? setCookieHeader[0].split(';')[0]
      : String(setCookieHeader).split(';')[0];

    // Unlocked thumb succeeds
    const thumbOk = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${token}/media/${photoId1}/thumb/sm`,
      headers: { cookie: cookieStr },
    });
    assert.equal(thumbOk.statusCode, 200);

    // Unshared photoId2 must NOT be accessible via this share token!
    const unsharedRes = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${token}/media/${photoId2}/thumb/sm`,
      headers: { cookie: cookieStr },
    });
    assert.equal(unsharedRes.statusCode, 404);

    // ZIP download works
    const zipRes = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${token}/download-zip`,
      headers: { cookie: cookieStr },
    });
    assert.equal(zipRes.statusCode, 200);
    assert.equal(zipRes.headers['content-type'], 'application/zip');
    assert.ok(zipRes.rawPayload.length > 100);

    // Synthetic legacy rows retain their old unlock policy. New links reject short codes.
    db.prepare('UPDATE shares SET passcode_hash=? WHERE token=?').run(await hashSecretAsync('1234'), token);
    const legacy = await app.inject({ method: 'POST', url: `/api/public/shares/${token}/unlock`, payload: { passcode: '1234' } });
    assert.equal(legacy.statusCode, 200);
    for (const passcode of ['1234', ' 1234567 ', '        ', '🌙'.repeat(7), '🌙'.repeat(129)]) {
      const res = await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'selection', mediaIds: [photoId1], passcode } });
      assert.equal(res.statusCode, 400);
    }
  });

  it('requires soft-trash + double confirmation before moving original & Live Photo files to OS Trash', async () => {
    // Rejects missing confirm
    const noConfirm = await app.inject({
      method: 'POST',
      url: '/api/media/purge',
      payload: { mediaIds: [livePhotoId], confirm: false },
    });
    assert.equal(noConfirm.statusCode, 400);

    // Rejects purging non-trashed item even with confirm=true
    const notTrashed = await app.inject({
      method: 'POST',
      url: '/api/media/purge',
      payload: { mediaIds: [livePhotoId], confirm: true },
    });
    assert.equal(notTrashed.statusCode, 400);

    // Soft trash livePhotoId
    const trashRes = await app.inject({
      method: 'POST',
      url: '/api/media/batch',
      payload: { mediaIds: [livePhotoId], action: 'trash' },
    });
    assert.equal(trashRes.statusCode, 200);
    assert.equal(trashRes.json().stats.trashCount, 1);

    // Now confirm purge -> moves both LIVE_999.jpg and LIVE_999.mov to LUMINA_TRASH_DIR
    const purgeRes = await app.inject({
      method: 'POST',
      url: '/api/media/purge',
      payload: { mediaIds: [livePhotoId], confirm: true },
    });
    assert.equal(purgeRes.statusCode, 200);
    const body = purgeRes.json();
    assert.equal(body.purgedCount, 1);
    assert.ok(body.freedBytes > 0);
    assert.equal(body.errors.length, 0);

    assert.equal(fs.existsSync(path.join(photosDir, 'LIVE_999.jpg')), false);
    assert.equal(fs.existsSync(path.join(photosDir, 'LIVE_999.mov')), false);
    assert.equal(fs.existsSync(path.join(trashDir, 'LIVE_999.jpg')), true);
    assert.equal(fs.existsSync(path.join(trashDir, 'LIVE_999.mov')), true);

    const goneDetail = await app.inject({
      method: 'GET',
      url: `/api/media/${livePhotoId}`,
    });
    assert.equal(goneDetail.statusCode, 404);
  });
});
