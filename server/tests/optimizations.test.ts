import assert from 'node:assert/strict';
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
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

describe('Security Hardening, Zero-Data-Loss Scanner & FTS5 Search', () => {
  let rootDir: string;
  let photosDir: string;
  let outsideDir: string;
  let fuseLibDir: string;
  let dataDir: string;
  let cfg: AppConfig;
  let db: DatabaseSync;
  let scanner: ScanManager;
  let lan: LanDiscoveryService;
  let app: FastifyInstance;
  let libraryId = 0;

  before(async () => {
    rootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'lumina-opt-test-'),
    );
    photosDir = path.join(rootDir, 'photos');
    outsideDir = path.join(rootDir, 'outside-secret');
    fuseLibDir = path.join(rootDir, 'external-drive');
    dataDir = path.join(rootDir, 'data');

    await fsPromises.mkdir(path.join(photosDir, '京都旅行'), {
      recursive: true,
    });
    await fsPromises.mkdir(outsideDir, { recursive: true });
    await fsPromises.mkdir(fuseLibDir, { recursive: true });

    await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 210, g: 120, b: 90 } },
    })
      .jpeg({ quality: 90 })
      .toFile(path.join(photosDir, '京都旅行', 'burst_1.jpg'));
    await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 60, g: 140, b: 200 } },
    })
      .jpeg({ quality: 90 })
      .toFile(path.join(photosDir, 'distinct_scene.jpg'));

    cfg = createConfig({
      dataDir,
      port: 0,
      scanConcurrency: 2,
      allowedRoots: [photosDir, fuseLibDir],
    });
    ensureDataDirs(cfg);

    db = openDatabase(cfg.dbPath);
    initSchema(db);
    scanner = new ScanManager(db, cfg);
    lan = new LanDiscoveryService();
    app = await buildApp(cfg, db, scanner, lan);

    const addRes = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: '优化测试库', rootPath: photosDir },
    });
    assert.equal(addRes.statusCode, 201);
    libraryId = addRes.json().library.id as number;

    for (let i = 0; i < 60; i++) {
      const sys = (
        await app.inject({ method: 'GET', url: '/api/system/info' })
      ).json();
      if (sys.scan.status === 'idle' && sys.stats.totalMedia === 2) break;
      await new Promise((r) => setTimeout(r, 120));
    }
  });

  after(async () => {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    await exiftool.end();
    db.close();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  it('blocks untrusted cross-origin requests, enforces allowedRoots sandbox, and blocks symlink escapes', async () => {
    // 1. Untrusted Origin blocked with 403
    const csrfRes = await app.inject({
      method: 'GET',
      url: '/api/libraries',
      headers: {
        host: 'localhost:3840',
        origin: 'https://evil-attacker.example',
      },
    });
    assert.equal(csrfRes.statusCode, 403);

    // Same-origin allowed
    const sameOriginRes = await app.inject({
      method: 'GET',
      url: '/api/libraries',
      headers: {
        host: 'localhost:3840',
        origin: 'http://localhost:3840',
      },
    });
    assert.equal(sameOriginRes.statusCode, 200);

    // 2. AllowedRoots sandbox blocks browsing outside whitelisted roots
    const forbiddenBrowse = await app.inject({
      method: 'GET',
      url: `/api/system/browse-dirs?path=${encodeURIComponent(outsideDir)}`,
    });
    assert.equal(forbiddenBrowse.statusCode, 403);

    // 3. Symlink directory inside library pointing outside must be rejected
    const symlinkDir = path.join(photosDir, 'escaped_link');
    await fsPromises.symlink(outsideDir, symlinkDir, 'dir');
    const symlinkEscapeRes = await app.inject({
      method: 'POST',
      url: '/api/folder-albums/create',
      payload: {
        libraryId,
        parentPath: 'escaped_link',
        name: 'pwned',
      },
    });
    assert.equal(symlinkEscapeRes.statusCode, 403);
    await fsPromises.unlink(symlinkDir);
  });

  it('supports FTS5 search (1-2 char CJK, 3+ char trigram, synced tags) and tag conflict 409', async () => {
    const bucket = (
      await app.inject({ method: 'GET', url: '/api/timeline/buckets' })
    ).json().buckets[0].bucket as string;
    const items = (
      await app.inject({ method: 'GET', url: `/api/timeline/bucket/${bucket}` })
    ).json().items as Array<{ id: number; filename: string }>;
    const burst1 = items.find((i) => i.filename === 'burst_1.jpg')!;

    // Add hierarchical tag & notes to burst1
    await app.inject({
      method: 'POST',
      url: '/api/media/batch',
      payload: {
        mediaIds: [burst1.id],
        action: 'addTag',
        tagPath: '人文/清水寺',
      },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/media/${burst1.id}`,
      payload: { notes: '秋日红叶漫步拍摄' },
    });

    // 2-char CJK folder search ("京都")
    const s2 = (
      await app.inject({
        method: 'GET',
        url: `/api/timeline/buckets?search=${encodeURIComponent('京都')}`,
      })
    ).json();
    assert.equal(s2.totalCount, 1);

    // 3+ char trigram search on tag ("清水寺") and notes ("红叶漫步")
    const sTag = (
      await app.inject({
        method: 'GET',
        url: `/api/timeline/buckets?search=${encodeURIComponent('清水寺')}`,
      })
    ).json();
    assert.equal(sTag.totalCount, 1);

    const sNotes = (
      await app.inject({
        method: 'GET',
        url: `/api/timeline/buckets?search=${encodeURIComponent('红叶漫步')}`,
      })
    ).json();
    assert.equal(sNotes.totalCount, 1);

    // Tag rename collision returns 409 instead of 500
    const createdTag = (
      await app.inject({
        method: 'POST',
        url: '/api/tags',
        payload: { path: '风景' },
      })
    ).json();
    const conflictPatch = await app.inject({
      method: 'PATCH',
      url: `/api/tags/${createdTag.id}`,
      payload: { path: '人文/清水寺' },
    });
    assert.equal(conflictPatch.statusCode, 409);
  });

  it('preserves ratings, favorites, tags & manual takenAt when files are renamed/moved externally, and triggers unmount fuse when drive empties', async () => {
    const row = db
      .prepare("SELECT id FROM media WHERE filename = 'distinct_scene.jpg'")
      .get() as { id: number | bigint };
    const mediaId = Number(row.id);

    // Set favorite, 5-star rating, manual date
    const manualIso = '2021-10-05T08:30:00.000Z';
    await app.inject({
      method: 'PATCH',
      url: `/api/media/${mediaId}`,
      payload: {
        isFavorite: true,
        rating: 5,
        notes: '外部移动保留测试',
        takenAt: manualIso,
      },
    });

    // Move & rename file externally on disk (simulating Finder move)
    const newDir = path.join(photosDir, '外部整理目录');
    await fsPromises.mkdir(newDir, { recursive: true });
    await fsPromises.rename(
      path.join(photosDir, 'distinct_scene.jpg'),
      path.join(newDir, 'renamed_in_finder.jpg'),
    );

    await scanner.queueLibraryScan(libraryId);

    const afterMove = (
      await app.inject({ method: 'GET', url: `/api/media/${mediaId}` })
    ).json();
    assert.equal(afterMove.id, mediaId, 'Media ID must be preserved on external move');
    assert.equal(afterMove.filename, 'renamed_in_finder.jpg');
    assert.equal(afterMove.folderPath, '外部整理目录');
    assert.equal(afterMove.isFavorite, true);
    assert.equal(afterMove.rating, 5);
    assert.equal(afterMove.notes, '外部移动保留测试');
    assert.equal(afterMove.timeSource, 'manual');
    assert.equal(afterMove.takenAt, manualIso);

    // Test Mass-Disappearance Circuit Breaker (11 photos on external drive -> drive unmounted leaving empty dir)
    for (let i = 0; i < 11; i++) {
      await sharp({
        create: {
          width: 200 + i * 2,
          height: 160,
          channels: 3,
          background: { r: 20 * i, g: 100, b: 150 },
        },
      })
        .jpeg()
        .toFile(path.join(fuseLibDir, `ext_${i}.jpg`));
    }

    const addFuseLib = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: '移动硬盘', rootPath: fuseLibDir },
    });
    const fuseLibId = addFuseLib.json().library.id as number;
    await scanner.queueLibraryScan(fuseLibId);

    const countBefore = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM media WHERE library_id = ?')
        .get(fuseLibId) as { cnt: number | bigint }
    ).cnt;
    assert.equal(Number(countBefore), 11);

    // Simulate unmounted empty mountpoint directory: remove all files inside fuseLibDir
    for (const f of await fsPromises.readdir(fuseLibDir)) {
      await fsPromises.unlink(path.join(fuseLibDir, f));
    }

    await scanner.queueLibraryScan(fuseLibId);
    const countAfterFuse = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM media WHERE library_id = ?')
        .get(fuseLibId) as { cnt: number | bigint }
    ).cnt;
    assert.equal(
      Number(countAfterFuse),
      11,
      'Circuit breaker must prevent wiping indexed items when mounted drive becomes empty',
    );
  });
});
