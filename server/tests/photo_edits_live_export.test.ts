import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { buildApp, extractCookieHeader } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs, type AppConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { acquireActiveStagingPath, isPathActiveInTransfer } from '../src/media/fileTransfer.js';
import { isCaseInsensitiveDirectory } from '../src/media/folderPrivacy.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { extractZipEntryToFile } from '../src/routes/backup.js';
import { SlidingWindowRateLimiter } from '../src/services/cryptoAuth.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

const execFileAsync = promisify(execFile);

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Hardening, Case-Insensitive Privacy, Crop/Flip/Revert Studio & Live Photo Paired Export', () => {
  let rootDir: string;
  let lib1Dir: string;
  let lib2Dir: string;
  let fakeTrashDir: string;
  let dataDir: string;
  let cfg: AppConfig;
  let db: DatabaseSync;
  let scanner: ScanManager;
  let ai: AiManager;
  let lan: LanDiscoveryService;
  let app: FastifyInstance;

  let lib1Id = 0;
  let lib2Id = 0;
  let origTrashOverride: string | undefined;

  before(async () => {
    origTrashOverride = process.env.LUMINA_TRASH_DIR;
    rootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'lumina-audit-v5-'),
    );
    lib1Dir = path.join(rootDir, 'lib1');
    lib2Dir = path.join(rootDir, 'lib2');
    fakeTrashDir = path.join(rootDir, 'os-trash');
    dataDir = path.join(rootDir, 'data');
    await fsPromises.mkdir(lib1Dir, { recursive: true });
    await fsPromises.mkdir(lib2Dir, { recursive: true });
    await fsPromises.mkdir(fakeTrashDir, { recursive: true });
    process.env.LUMINA_TRASH_DIR = fakeTrashDir;

    await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 80, g: 140, b: 220 },
      },
    })
      .jpeg({ quality: 90 })
      .toFile(path.join(lib1Dir, 'pub_v5.jpg'));

    await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 210, g: 90, b: 80 },
      },
    })
      .jpeg({ quality: 90 })
      .toFile(path.join(lib2Dir, 'lib2_only.jpg'));

    cfg = createConfig({ dataDir, allowedRoots: [rootDir], port: 0, scanConcurrency: 2 });
    ensureDataDirs(cfg);
    db = openDatabase(cfg.dbPath);
    initSchema(db);

    scanner = new ScanManager(db, cfg);
    ai = new AiManager(db, cfg, {
      clipEngine: {
        modelId: 'mock-clip',
        isLoaded: () => true,
        embedImage: async () => new Float32Array([1, 0, 0, 0]),
        embedText: async () => new Float32Array([1, 0, 0, 0]),
        dispose: async () => {},
      },
    });
    lan = new LanDiscoveryService();
    app = await buildApp(cfg, db, scanner, lan, ai);

    lib1Id = (
      await app.inject({
        method: 'POST',
        url: '/api/libraries',
        payload: { name: '主图库', rootPath: lib1Dir },
      })
    ).json().library.id;

    lib2Id = (
      await app.inject({
        method: 'POST',
        url: '/api/libraries',
        payload: { name: '副图库', rootPath: lib2Dir },
      })
    ).json().library.id;

    for (let i = 0; i < 80; i++) {
      const info = (
        await app.inject({ method: 'GET', url: '/api/system/info' })
      ).json();
      if (info.scan.status === 'idle' && info.stats.totalMedia === 2) break;
      await new Promise((r) => setTimeout(r, 60));
    }
  });

  after(async () => {
    if (origTrashOverride === undefined) {
      delete process.env.LUMINA_TRASH_DIR;
    } else {
      process.env.LUMINA_TRASH_DIR = origTrashOverride;
    }
    await ai.stopAll();
    await scanner.stopAll();
    lan.stop();
    await app.close();
    await exiftool.end();
    db.close();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  it('enforces case-insensitive folder privacy locks and supports atomic case-only folder renames (travel -> Travel)', async () => {
    const vaultDir = path.join(lib1Dir, 'SecretCase');
    const travelDir = path.join(lib1Dir, 'travel');
    await fsPromises.mkdir(vaultDir, { recursive: true });
    await fsPromises.mkdir(travelDir, { recursive: true });

    const imgBuf = await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 3,
        background: { r: 40, g: 50, b: 60 },
      },
    })
      .jpeg()
      .toBuffer();
    await fsPromises.writeFile(path.join(vaultDir, 'vault.jpg'), imgBuf);
    await fsPromises.writeFile(path.join(travelDir, 'beach.jpg'), imgBuf);
    await scanner.queueLibraryScan(lib1Id);

    const lockRes = await app.inject({
      method: 'PUT',
      url: '/api/folder-privacy/rule',
      payload: {
        libraryId: lib1Id,
        folderPath: 'SecretCase',
        lockAction: 'set',
        newPasscode: 'case9999',
      },
    });
    assert.equal(lockRes.statusCode, 200);

    const unlock = await app.inject({
      method: 'POST', url: '/api/folder-privacy/unlock',
      payload: { libraryId: lib1Id, folderPath: 'SecretCase', passcode: 'case9999' },
    });
    assert.equal(unlock.statusCode, 200);
    const cookie = extractCookieHeader(unlock.headers, 'lumina_folder_unlocks');
    const vault = db.prepare("SELECT id FROM media WHERE filename='vault.jpg'").get()!.id;
    const beach = db.prepare("SELECT id FROM media WHERE filename='beach.jpg'").get()!.id;
    const etag = (await app.inject(`/api/media/${beach}/thumb/lg`)).headers.etag;
    assert.ok(etag);
    for (const url of [`/api/media/${vault}/original`, `/api/media/${vault}/thumb/sm`, `/api/media/${beach}/thumb/lg`,
      `/api/timeline/skeleton?libraryId=${lib1Id}&folderPath=SecretCase`]) {
      const privateResponse: LightMyRequestResponse = await app.inject({ url, headers: { cookie, 'if-none-match': String(etag) } });
      assert.equal(privateResponse.statusCode, 200, url);
      assert.equal(privateResponse.headers['cache-control'], 'private, no-store', url);
      assert.equal(privateResponse.headers.etag, undefined, url);
    }

    if (isCaseInsensitiveDirectory(lib1Dir)) {
      // Lowercase alias 'secretcase' must NOT bypass folder lock on rename, create, or import!
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: '/api/folder-albums/rename',
            payload: {
              libraryId: lib1Id,
              folderPath: 'secretcase',
              newName: 'PwnedPublic',
            },
          })
        ).statusCode,
        403,
      );
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: '/api/folder-albums/create',
            payload: {
              libraryId: lib1Id,
              parentPath: 'secretcase',
              name: 'SubBypass',
            },
          })
        ).statusCode,
        403,
      );
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: '/api/import/chunked/init',
            payload: {
              filename: 'inject.jpg',
              fileSize: 512,
              libraryId: lib1Id,
              targetFolderPath: 'SECRETCASE',
            },
          })
        ).statusCode,
        403,
      );
    }

    // Pure case-only folder rename ('travel' -> 'Travel') succeeds atomically without 409!
    const caseRename = await app.inject({
      method: 'POST',
      url: '/api/folder-albums/rename',
      payload: {
        libraryId: lib1Id,
        folderPath: 'travel',
        newName: 'Travel',
      },
    });
    assert.equal(caseRename.statusCode, 200);
    assert.equal(caseRename.json().folderPath, 'Travel');

    const beachRow = db
      .prepare("SELECT folder_path, rel_path FROM media WHERE filename = 'beach.jpg'")
      .get() as { folder_path: string; rel_path: string };
    assert.equal(beachRow.folder_path, 'Travel');
    assert.equal(beachRow.rel_path, 'Travel/beach.jpg');
    assert.equal(fs.existsSync(path.join(lib1Dir, 'Travel', 'beach.jpg')), true);
  });

  it('keeps existing reservations at capacity and releases only the matching overflow attempt', () => {
    const limiter = new SlidingWindowRateLimiter(2, 60_000, 64);
    for (let i = 0; i < 64; i++) {
      assert.ok(limiter.reserve('row-' + i));
      assert.ok(limiter.reserve('row-' + i));
    }
    const release = limiter.reserve('extra');
    assert.ok(release);
    assert.ok(limiter.reserve('extra'));
    assert.equal(limiter.reserve('extra'), null);
    limiter.reset('row-1');
    assert.equal(limiter.isRateLimited('extra'), true);
    release();
    assert.ok(limiter.reserve('extra'));
    assert.equal(limiter.reserve('extra'), null);
    assert.equal(limiter.reserve('row-0'), null);
  });

  it('blocks local import/export paths overlapping registered libraries and bounds SlidingWindowRateLimiter memory', async () => {
    const pubId = Number(
      (
        db
          .prepare("SELECT id FROM media WHERE filename = 'pub_v5.jpg'")
          .get() as { id: number | bigint }
      ).id,
    );

    // Local import source inside registered library is rejected (403)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/import/local/preview',
          payload: { sourcePath: lib1Dir },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/import/local/execute',
          payload: {
            sourcePath: path.join(lib1Dir, 'SecretCase'),
            targetLibraryId: lib2Id,
            targetFolderPath: '',
          },
        })
      ).statusCode,
      403,
    );

    // Local export destination inside registered library is rejected (403)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/export/local',
          payload: {
            scope: 'selection',
            mediaIds: [pubId],
            destPath: path.join(lib1Dir, 'ExportInsideLib'),
            quality: 'original',
            preserveFolders: false,
            includeLiveVideo: true,
          },
        })
      ).statusCode,
      403,
    );

    // Oversized username (>64 chars) rejected early with 401 before rate-key allocation
    const overUser = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        username: 'u'.repeat(120),
        passcode: '123456',
      },
    });
    assert.equal(overUser.statusCode, 401);

    // SlidingWindowRateLimiter FIFO eviction caps Map keys cleanly (min cap = 64)
    const limiter = new SlidingWindowRateLimiter(2, 60_000, 64);
    for (let i = 0; i < 80; i++) {
      limiter.recordFailure(`ip-${i}`);
      limiter.recordFailure(`ip-${i}`);
    }
    // Oldest ip-0 was evicted when exceeding maxKeys=64; newest ip-79 remains rate-limited
    assert.equal(limiter.isRateLimited('ip-0'), false);
    assert.equal(limiter.isRateLimited('ip-79'), true);
  });

  it('hides excluded subfolders/items in public folder & album shares and issues expiring share-v2 cookies', async () => {
    const visDir = path.join(lib1Dir, 'ShareRoot', 'OpenSub');
    const hidDir = path.join(lib1Dir, 'ShareRoot', 'ExcludedSub');
    await fsPromises.mkdir(visDir, { recursive: true });
    await fsPromises.mkdir(hidDir, { recursive: true });

    const buf = await sharp({
      create: {
        width: 180,
        height: 180,
        channels: 3,
        background: { r: 90, g: 190, b: 130 },
      },
    })
      .jpeg()
      .toBuffer();
    await fsPromises.writeFile(path.join(visDir, 'visible_share.jpg'), buf);
    await fsPromises.writeFile(path.join(hidDir, 'excluded_share.jpg'), buf);
    await scanner.queueLibraryScan(lib1Id);

    const visId = Number(
      (
        db
          .prepare("SELECT id FROM media WHERE filename = 'visible_share.jpg'")
          .get() as { id: number | bigint }
      ).id,
    );
    const hidId = Number(
      (
        db
          .prepare("SELECT id FROM media WHERE filename = 'excluded_share.jpg'")
          .get() as { id: number | bigint }
      ).id,
    );

    // Mark ShareRoot/ExcludedSub as globally excluded (isExcluded=true, no passcode lock)
    await app.inject({
      method: 'PUT',
      url: '/api/folder-privacy/rule',
      payload: {
        libraryId: lib1Id,
        folderPath: 'ShareRoot/ExcludedSub',
        isExcluded: true,
      },
    });

    // 1. Folder share on ShareRoot with passcode
    const folderShare = (
      await app.inject({
        method: 'POST',
        url: '/api/shares',
        payload: {
          title: '公开父目录分享',
          shareType: 'folder',
          libraryId: lib1Id,
          folderPath: 'ShareRoot',
          passcode: 'open2026',
        },
      })
    ).json().share;

    const unlockShare = await app.inject({
      method: 'POST',
      url: `/api/public/shares/${folderShare.token}/unlock`,
      payload: { passcode: 'open2026' },
    });
    assert.equal(unlockShare.statusCode, 200);
    const shareCookie = extractCookieHeader(unlockShare.headers, { prefix: 'lumina_share_' });
    const cookieVal = decodeURIComponent(shareCookie.split('=')[1] ?? '');
    const cookieParts = cookieVal.split('.');
    assert.equal(cookieParts.length, 2, 'Expected <payloadB64Url>.<hmac> v2 share cookie');
    const decodedSharePayload = JSON.parse(
      Buffer.from(cookieParts[0], 'base64url').toString('utf8'),
    ) as { t: string; fp: string; exp: number };
    assert.equal(decodedSharePayload.t, folderShare.token);
    assert.ok(decodedSharePayload.exp > Date.now(), 'Expected future expiration timestamp in share cookie');

    const pubView = (
      await app.inject({
        method: 'GET',
        url: `/api/public/shares/${folderShare.token}`,
        headers: { cookie: shareCookie },
      })
    ).json();
    const sharedIds = (pubView.items as Array<{ id: number }>).map((x) => x.id);
    assert.equal(sharedIds.includes(visId), true);
    assert.equal(sharedIds.includes(hidId), false);

    // Direct thumbnail probe for excluded item via folder share token returns 404
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: `/api/public/shares/${folderShare.token}/media/${hidId}/thumb/sm`,
          headers: { cookie: shareCookie },
        })
      ).statusCode,
      404,
    );

    // 2. Virtual album containing both visible_share.jpg and excluded_share.jpg
    const albId = (
      await app.inject({
        method: 'POST',
        url: '/api/albums',
        payload: { name: '混合精选集' },
      })
    ).json().id as number;
    await app.inject({
      method: 'POST',
      url: `/api/albums/${albId}/media`,
      payload: { mediaIds: [visId, hidId] },
    });
    const albumShare = (
      await app.inject({
        method: 'POST',
        url: '/api/shares',
        payload: {
          title: '精选集分享',
          shareType: 'album',
          albumId: albId,
        },
      })
    ).json().share;
    const pubAlbumView = (
      await app.inject({
        method: 'GET',
        url: `/api/public/shares/${albumShare.token}`,
      })
    ).json();
    const pubAlbumIds = (pubAlbumView.items as Array<{ id: number }>).map(
      (x) => x.id,
    );
    assert.deepEqual(pubAlbumIds, [visId]);
  });

  it('enforces scoped SmartAlbum libraryId binding, cross-library batch addToAlbum checks, and locked folder cover protection', async () => {
    const pubId = Number(
      (
        db
          .prepare("SELECT id FROM media WHERE filename = 'pub_v5.jpg'")
          .get() as { id: number | bigint }
      ).id,
    );
    const lib2PhotoId = Number(
      (
        db
          .prepare("SELECT id FROM media WHERE filename = 'lib2_only.jpg'")
          .get() as { id: number | bigint }
      ).id,
    );
    const secretVaultId = Number(
      (
        db
          .prepare("SELECT id FROM media WHERE filename = 'vault.jpg'")
          .get() as { id: number | bigint }
      ).id,
    );

    // Setting folder cover of unlocked folder 'Travel' to a locked media ID -> 403
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/folder-albums/cover',
          payload: {
            libraryId: lib1Id,
            folderPath: 'Travel',
            coverMediaId: secretVaultId,
          },
        })
      ).statusCode,
      403,
    );

    // Create virtual album containing lib2PhotoId
    const crossAlbumId = (
      await app.inject({
        method: 'POST',
        url: '/api/albums',
        payload: { name: '副库专属相册' },
      })
    ).json().id as number;
    await app.inject({
      method: 'POST',
      url: `/api/albums/${crossAlbumId}/media`,
      payload: { mediaIds: [lib2PhotoId] },
    });

    // Scoped member allowed only [lib1Id]
    const scopedUser = (
      await app.inject({
        method: 'POST',
        url: '/api/users',
        payload: {
          username: 'scoped_mem_v5',
          displayName: '受限成员',
          role: 'member',
          passcode: 'mem12345',
          allowedLibraryIds: [lib1Id],
        },
      })
    ).json().user;
    const memCookie = extractCookieHeader(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: 'scoped_mem_v5', passcode: 'mem12345' },
        })
      ).headers,
      'lumina_user_session',
    );

    // 1. Batch addToAlbum into cross-library album MUST be blocked (403)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/media/batch',
          headers: { cookie: memCookie },
          payload: {
            mediaIds: [pubId],
            action: 'addToAlbum',
            albumId: crossAlbumId,
          },
        })
      ).statusCode,
      403,
    );

    // 2. Scoped member creating SmartAlbum attempting libraryId: lib2Id -> 403
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/smart-albums',
          headers: { cookie: memCookie },
          payload: {
            name: '越权智能相册',
            filter: { mediaType: 'photo', libraryId: lib2Id },
          },
        })
      ).statusCode,
      403,
    );

    // 3. Scoped member creating SmartAlbum without libraryId auto-binds to lib1Id and preserves libraryId in sanitizeMediaFilterParams!
    const createSa = await app.inject({
      method: 'POST',
      url: '/api/smart-albums',
      headers: { cookie: memCookie },
      payload: {
        name: '一库照片',
        filter: { mediaType: 'photo' },
      },
    });
    assert.equal(createSa.statusCode, 200);
    const createdSa = (
      createSa.json().smartAlbums as Array<{
        id: number;
        filter: { libraryId?: number };
      }>
    ).find((s) => s.id === createSa.json().id)!;
    assert.equal(createdSa.filter.libraryId, lib1Id);

    // Cleanup user
    await app.inject({ method: 'DELETE', url: `/api/users/${scopedUser.id}` });
  });

  it('clears ancestor deleted_folders when creating new subfolders and skips active staging / locked dirs during clean-retained', async () => {
    const softDir = path.join(lib1Dir, 'SoftDeletedParent');
    await fsPromises.mkdir(softDir, { recursive: true });
    await sharp({
      create: {
        width: 160,
        height: 160,
        channels: 3,
        background: { r: 120, g: 100, b: 200 },
      },
    })
      .jpeg()
      .toFile(path.join(softDir, 'gone.jpg'));
    await scanner.queueLibraryScan(lib1Id);

    // Delete SoftDeletedParent with trash_contents
    const previewParent = await app.inject({
      method: 'POST',
      url: '/api/folder-albums/delete/preview',
      payload: { libraryId: lib1Id, folderPath: 'SoftDeletedParent' },
    });
    assert.equal(previewParent.statusCode, 200, previewParent.body);
    assert.equal(previewParent.json().count, 1);
    const delRes = await app.inject({
      method: 'POST',
      url: '/api/folder-albums/delete/checked',
      payload: {
        libraryId: lib1Id,
        folderPath: 'SoftDeletedParent',
        mode: 'trash_contents',
        planId: previewParent.json().planId,
      },
    });
    assert.equal(delRes.statusCode, 200);

    // Creating a new child folder inside SoftDeletedParent revives SoftDeletedParent cleanly!
    const createSub = await app.inject({
      method: 'POST',
      url: '/api/folder-albums/create',
      payload: {
        libraryId: lib1Id,
        parentPath: 'SoftDeletedParent',
        name: 'BrandNewChild',
      },
    });
    assert.equal(createSub.statusCode, 201);
    const libTree = createSub
      .json()
      .libraries.find((l: { libraryId: number }) => l.libraryId === lib1Id);
    const revivedParent = libTree.children.find(
      (c: { folderPath: string }) => c.folderPath === 'SoftDeletedParent',
    );
    assert.ok(revivedParent, 'SoftDeletedParent should reappear once BrandNewChild is created');
    assert.equal(revivedParent.children[0]?.folderPath, 'SoftDeletedParent/BrandNewChild');

    // Active staging path & locked folder retained dirs MUST be skipped by clean-retained!
    const activeRetDir = path.join(lib1Dir, '.lumina-retained-original-inflight');
    const lockedRetDir = path.join(lib1Dir, 'SecretCase', '.lumina-originals', 'rotation-locked');
    const idleRetDir = path.join(lib1Dir, '.lumina-retained-original-idle');
    await fsPromises.mkdir(activeRetDir, { recursive: true });
    await fsPromises.mkdir(lockedRetDir, { recursive: true });
    await fsPromises.mkdir(idleRetDir, { recursive: true });
    await fsPromises.writeFile(path.join(activeRetDir, 'busy.jpg'), 'BUSY');
    await fsPromises.writeFile(path.join(lockedRetDir, 'vault_orig.jpg'), 'LOCKED');
    // Only an independently verified online copy can make an idle directory disposable.
    await fsPromises.copyFile(path.join(lib1Dir,'pub_v5.jpg'),path.join(idleRetDir, 'done.jpg'));

    const releaseStaging = acquireActiveStagingPath(activeRetDir);
    try {
      const preview = (await app.inject('/api/timeline/storage')).json();
      const cleanRes = await app.inject({
        method: 'POST',
        url: '/api/timeline/storage/clean-retained',
        payload: {planId:preview.retainedPlanId},
      });
      assert.equal(cleanRes.statusCode, 200);
    } finally {
      releaseStaging();
    }

    assert.equal(fs.existsSync(activeRetDir), true, 'Active in-flight staging dir must NOT be deleted');
    assert.equal(fs.existsSync(lockedRetDir), true, 'Locked folder .lumina-originals must NOT be deleted while locked');
    assert.equal(fs.existsSync(idleRetDir), false, 'Idle retained dir should be moved to OS trash');
    await fsPromises.rm(activeRetDir, { recursive: true, force: true });
  });

  it('transforms photos (crop + flip + rotate) with exact pixel geometry, face box remapping, EXIF retention, and lossless revert-original', async () => {
    // Build a 400x200 4-quadrant test image:
    // Top-Left (x:0..200, y:0..100) = Red (240, 20, 20)
    // Top-Right (x:200..400, y:0..100) = Green (20, 220, 20)
    // Bottom-Left (x:0..200, y:100..200) = Blue (20, 40, 240)
    // Bottom-Right (x:200..400, y:100..200) = Yellow (240, 220, 20)
    const W = 400;
    const H = 200;
    const rawRgb = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const off = (y * W + x) * 3;
        if (y < 100 && x < 200) {
          rawRgb[off] = 240;
          rawRgb[off + 1] = 20;
          rawRgb[off + 2] = 20;
        } else if (y < 100 && x >= 200) {
          rawRgb[off] = 20;
          rawRgb[off + 1] = 220;
          rawRgb[off + 2] = 20;
        } else if (y >= 100 && x < 200) {
          rawRgb[off] = 20;
          rawRgb[off + 1] = 40;
          rawRgb[off + 2] = 240;
        } else {
          rawRgb[off] = 240;
          rawRgb[off + 1] = 220;
          rawRgb[off + 2] = 20;
        }
      }
    }

    const quadPath = path.join(lib1Dir, 'quad_studio.jpg');
    await sharp(rawRgb, { raw: { width: W, height: H, channels: 3 } })
      .withMetadata({
        exif: {
          IFD0: {
            Make: 'LuminaTestCam',
            Model: 'StudioProX',
          },
        },
      })
      .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
      .toFile(quadPath);

    const initialBytes = await fsPromises.readFile(quadPath);
    const initialSha256 = sha256Buffer(initialBytes);

    await scanner.queueLibraryScan(lib1Id);
    const quadId = Number(
      (
        db
          .prepare("SELECT id FROM media WHERE filename = 'quad_studio.jpg'")
          .get() as { id: number | bigint }
      ).id,
    );

    // Seed named person 'Alice' + 2 face boxes:
    // Face A in Top-Left Red quadrant (0.1, 0.1, 0.2, 0.2)
    // Face B in Bottom-Right Yellow quadrant (0.7, 0.6, 0.2, 0.2)
    const now = new Date().toISOString();
    const aliceId = Number(
      db
        .prepare(
          'INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)',
        )
        .run('Alice', now, now).lastInsertRowid,
    );
    const faceAId = Number(
      db
        .prepare(
          'INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at) VALUES (?, ?, 0.1, 0.1, 0.2, 0.2, 0.98, ?, ?)',
        )
        .run(quadId, aliceId, Buffer.alloc(128 * 4), now).lastInsertRowid,
    );
    db.prepare(
      'INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at) VALUES (?, ?, 0.7, 0.6, 0.2, 0.2, 0.95, ?, ?)',
    ).run(quadId, aliceId, Buffer.alloc(128 * 4), now);
    db.prepare('UPDATE people SET cover_face_id = ? WHERE id = ?').run(
      faceAId,
      aliceId,
    );

    const seedDerivedData = () => {
      db.prepare(`
        INSERT OR REPLACE INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at)
        VALUES (?, 1, 1, 1, 'old text', ?)
      `).run(quadId, now);
      db.prepare('INSERT OR REPLACE INTO media_embeddings VALUES (?, ?, ?, ?, ?)')
        .run(quadId, 'fixture', 1, Buffer.alloc(4), now);
    };
    const assertDerivedDataReset = (faceDone: number) => {
      const state = db.prepare(`
        SELECT clip_done, face_done, ocr_done, ocr_text FROM media_ai_state WHERE media_id = ?
      `).get(quadId);
      assert.deepEqual({ ...state }, { clip_done: 0, face_done: faceDone, ocr_done: 0, ocr_text: null });
      assert.equal(db.prepare('SELECT 1 FROM media_embeddings WHERE media_id = ?').get(quadId), undefined);
    };
    seedDerivedData();

    assert.equal((await app.inject(`/api/media/${quadId}`)).json().checkedPhotoEdits, true);
    // Apply transform: rotate 90° CW -> Red quadrant moves to Top-Right [0.5..1, 0..0.5];
    // then flipH: true -> Red quadrant mirrors to Top-Left [0..0.5, 0..0.5];
    // then crop Top-Left [0..0.5, 0..0.5] of post-rotated 200x400 -> 100x200 pure RED!
    const edit1 = await app.inject({
      method: 'POST',
      url: `/api/media/${quadId}/transform`,
      payload: {
        rotate: 90,
        flipH: true,
        crop: { x: 0, y: 0, width: 0.5, height: 0.5 },
        saveMode: 'replace',
      },
    });
    assert.equal(edit1.statusCode, 200);
    const editedMedia1 = edit1.json().media;
    assert.match(editedMedia1.sourceVersion, /^[a-f0-9]{64}$/);
    assert.match(editedMedia1.contentKey, /^[a-f0-9]{64}$/);
    for (const [action, payload] of [
      ['transform', { flipV: true, saveMode: 'replace' }],
      ['transform', { flipV: true, saveMode: 'copy' }],
      ['revert-original', {}],
    ] as const) {
      const stale = await app.inject({
        method: 'POST', url: `/api/media/${quadId}/${action}`,
        payload: { ...payload, expectedSourceVersion: '0'.repeat(64) },
      });
      assert.equal(stale.statusCode, 409, action);
    }
    assert.equal(editedMedia1.width, 100);
    assert.equal(editedMedia1.height, 200);
    assert.equal(editedMedia1.hasOriginalBackup, true);
    assertDerivedDataReset(1);

    // Verify center pixel of edited quad_studio.jpg is RED and EXIF Make survived!
    const editedSample = await sharp(quadPath)
      .extract({ left: 50, top: 100, width: 1, height: 1 })
      .raw()
      .toBuffer();
    assert.ok(
      editedSample[0] > 200 && editedSample[1] < 60 && editedSample[2] < 60,
      `Expected pure red pixel, got RGB(${editedSample[0]}, ${editedSample[1]}, ${editedSample[2]})`,
    );
    const editedMeta = await sharp(quadPath).metadata();
    assert.ok(editedMeta.exif && editedMeta.exif.length > 0, 'EXIF metadata must be preserved');

    // Verify Face A was geometrically remapped and kept for Alice, while Face B outside crop was dropped!
    assert.equal(editedMedia1.faces.length, 1);
    assert.equal(editedMedia1.faces[0].id, faceAId);
    assert.equal(editedMedia1.faces[0].personName, 'Alice');
    // Trace Face A (0.1, 0.1, 0.2, 0.2):
    // rotate 90 -> x=1-(0.1+0.2)=0.7, y=0.1, w=0.2, h=0.2
    // flipH -> x=1-(0.7+0.2)=0.1, y=0.1, w=0.2, h=0.2
    // crop (0,0,0.5,0.5) -> x=0.2, y=0.2, w=0.4, h=0.4
    assert.ok(Math.abs(editedMedia1.faces[0].boxX - 0.2) < 0.02);
    assert.ok(Math.abs(editedMedia1.faces[0].boxY - 0.2) < 0.02);
    assert.ok(Math.abs(editedMedia1.faces[0].boxW - 0.4) < 0.02);
    assert.ok(Math.abs(editedMedia1.faces[0].boxH - 0.4) < 0.02);

    // Perform a second edit (flipV) to verify earliest original master backup is NEVER overwritten!
    const edit2 = await app.inject({
      method: 'POST',
      url: `/api/media/${quadId}/transform`,
      payload: {
        expectedSourceVersion: editedMedia1.sourceVersion,
        flipV: true,
        saveMode: 'replace',
      },
    });
    assert.equal(edit2.statusCode, 200);
    assert.equal(edit2.json().media.hasOriginalBackup, true);
    assert.notEqual(edit2.json().media.sourceVersion, editedMedia1.sourceVersion);

    // Revert to original -> restores exact initial 400x200 file byte-for-byte!
    seedDerivedData();
    const revertRes = await app.inject({
      method: 'POST',
      url: `/api/media/${quadId}/revert-original`,
      payload: { expectedSourceVersion: edit2.json().media.sourceVersion },
    });
    assert.equal(revertRes.statusCode, 200);
    const revertedMedia = revertRes.json().media;
    assert.match(revertedMedia.sourceVersion, /^[a-f0-9]{64}$/);
    assert.notEqual(revertedMedia.sourceVersion, edit2.json().media.sourceVersion);
    assert.equal(revertedMedia.width, 400);
    assert.equal(revertedMedia.height, 200);
    assert.equal(revertedMedia.hasOriginalBackup, false);
    assert.equal(revertedMedia.faces.length, 2);
    assert.deepEqual(revertedMedia.faces.map((face: { personName: string; boxX: number; boxY: number; boxW: number; boxH: number }) =>
      [face.personName, face.boxX, face.boxY, face.boxW, face.boxH]).sort(), [
      ['Alice', 0.1, 0.1, 0.2, 0.2], ['Alice', 0.7, 0.6, 0.2, 0.2],
    ]);
    assertDerivedDataReset(0);

    const restoredBytes = await fsPromises.readFile(quadPath);
    assert.equal(
      sha256Buffer(restoredBytes),
      initialSha256,
      'Revert-original must restore the exact byte-for-byte original master photo',
    );
  });

  it('supports Live Photo paired .zip bundle export, save-as-copy editing, ?download=1/?transcode=1 live video, and RFC 9110 oversized Range clamping', async t => {
    const liveDir = path.join(lib1Dir, 'LiveAlbum');
    await fsPromises.mkdir(liveDir, { recursive: true });

    const stillPath = path.join(liveDir, 'IMG_8888.JPG');
    const movPath = path.join(liveDir, 'IMG_8888.MOV');
    await sharp({
      create: {
        width: 300,
        height: 200,
        channels: 3,
        background: { r: 50, g: 160, b: 230 },
      },
    })
      .jpeg({ quality: 92 })
      .toFile(stillPath);

    // Generate a tiny real 0.5s QuickTime .mov via configured FFMPEG_BIN
    await execFileAsync(FFMPEG_BIN, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x120:d=0.5:r=10',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      movPath,
    ]);
    const movStat = await fsPromises.stat(movPath);
    assert.ok(movStat.size > 0);

    await scanner.queueLibraryScan(lib1Id);
    const liveRow = db
      .prepare("SELECT id, live_photo_rel_path FROM media WHERE filename = 'IMG_8888.JPG'")
      .get() as { id: number | bigint; live_photo_rel_path: string | null };
    const liveId = Number(liveRow.id);
    assert.equal(liveRow.live_photo_rel_path, 'LiveAlbum/IMG_8888.MOV');

    // 1. In-place replace on Live Photo returns 409; saveMode: 'copy' succeeds and creates IMG_8888_edited.jpg!
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/media/${liveId}/transform`,
          payload: { rotate: 90, saveMode: 'replace' },
        })
      ).statusCode,
      409,
    );

    const suppress = scanner.withWatchSuppressed.bind(scanner);
    const guard = t.mock.method(scanner, 'withWatchSuppressed', async (ids: number[], fn: () => Promise<unknown>) => {
      assert.equal(isPathActiveInTransfer(liveDir), true);
      db.prepare("INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(?,'LiveAlbum','test','now')").run(lib1Id);
      try { return await suppress(ids, fn); }
      finally { db.prepare("DELETE FROM folder_privacy WHERE library_id=? AND folder_path='LiveAlbum'").run(lib1Id); }
    }, { times: 1 });
    const lockedCopy = await app.inject({
      method: 'POST', url: `/api/media/${liveId}/transform`,
      payload: { flipH: true, saveMode: 'copy' },
    });
    assert.equal(guard.mock.callCount(), 1);
    assert.equal(lockedCopy.statusCode, 403);
    assert.equal(isPathActiveInTransfer(liveDir), false);
    assert.equal(fs.existsSync(path.join(liveDir, 'IMG_8888_edited.jpg')), false);

    const copyEdit = await app.inject({
      method: 'POST',
      url: `/api/media/${liveId}/transform`,
      payload: {
        crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        flipH: true,
        saveMode: 'copy',
      },
    });
    assert.equal(copyEdit.statusCode, 200);
    assert.equal(copyEdit.json().saveMode, 'copy');
    assert.equal(copyEdit.json().media.filename, 'IMG_8888_edited.jpg');
    assert.equal(copyEdit.json().media.width, 150);
    assert.equal(copyEdit.json().media.height, 100);
    // Original Live Photo pair remains intact!
    const stillDetail = (
      await app.inject({ method: 'GET', url: `/api/media/${liveId}` })
    ).json();
    assert.equal(stillDetail.hasLivePhoto, true);

    // 2. Authenticated Live Photo .zip bundle contains both IMG_8888.JPG and IMG_8888.MOV
    const bundleRes = await app.inject({
      method: 'GET',
      url: `/api/media/${liveId}/live-bundle`,
    });
    assert.equal(bundleRes.statusCode, 200);
    assert.ok(String(bundleRes.headers['content-type']).includes('application/zip'));
    assert.ok(
      String(bundleRes.headers['content-disposition']).includes('IMG_8888_LivePhoto.zip'),
    );

    const bundleZipPath = path.join(rootDir, 'live_bundle_auth.zip');
    const extractedStill = path.join(rootDir, 'extracted_still.jpg');
    const extractedMov = path.join(rootDir, 'extracted_motion.mov');
    await fsPromises.writeFile(bundleZipPath, bundleRes.rawPayload);
    await extractZipEntryToFile(bundleZipPath, 'IMG_8888.JPG', extractedStill);
    await extractZipEntryToFile(bundleZipPath, 'IMG_8888.MOV', extractedMov);
    assert.equal((await fsPromises.stat(extractedStill)).size > 0, true);
    assert.equal((await fsPromises.stat(extractedMov)).size, movStat.size);

    // 3. Direct Live Photo video download (?download=1) and oversized Range probe (bytes=0-1048575 -> 206!)
    const dlMovRes = await app.inject({
      method: 'GET',
      url: `/api/media/${liveId}/live-video?download=1`,
    });
    assert.equal(dlMovRes.statusCode, 200);
    assert.ok(
      String(dlMovRes.headers['content-disposition']).includes('attachment'),
    );

    const rangeProbe = await app.inject({
      method: 'GET',
      url: `/api/media/${liveId}/live-video`,
      headers: { range: 'bytes=0-1048575' },
    });
    assert.equal(rangeProbe.statusCode, 206);
    assert.equal(
      rangeProbe.headers['content-range'],
      `bytes 0-${movStat.size - 1}/${movStat.size}`,
    );

    // Empty suffix range 'bytes=-' must be rejected with 416 per RFC 9110
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: `/api/media/${liveId}/live-video`,
          headers: { range: 'bytes=-' },
        })
      ).statusCode,
      416,
    );

    // 4. Public share Live Photo bundle download & live-video transcode fallback
    const liveShare = (
      await app.inject({
        method: 'POST',
        url: '/api/shares',
        payload: {
          title: '实况照片分享',
          shareType: 'selection',
          mediaIds: [liveId],
          allowDownload: true,
          stripExif: false,
        },
      })
    ).json().share;

    const pubBundle = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${liveShare.token}/media/${liveId}/live-bundle`,
    });
    assert.equal(pubBundle.statusCode, 200);
    const pubZipPath = path.join(rootDir, 'live_bundle_pub.zip');
    const pubExtractedMov = path.join(rootDir, 'pub_motion.mov');
    await fsPromises.writeFile(pubZipPath, pubBundle.rawPayload);
    await extractZipEntryToFile(pubZipPath, 'IMG_8888.MOV', pubExtractedMov);
    assert.equal((await fsPromises.stat(pubExtractedMov)).size, movStat.size);

    const pubTranscode = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${liveShare.token}/media/${liveId}/live-video?transcode=1`,
    });
    assert.equal(pubTranscode.statusCode, 200);
    assert.equal(pubTranscode.headers['content-type'], 'video/mp4');
    assert.ok(pubTranscode.rawPayload.length > 0);
  });
});
