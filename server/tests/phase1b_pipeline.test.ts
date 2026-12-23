import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import {
  clusterFacesAsync,
  createFaceCentroidCache,
  serializeFaceEmbedding,
} from '../src/ai/faceEngine.js';
import { l2Normalize } from '../src/ai/vectorMath.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase, withTransaction } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { atomicFileOps } from '../src/media/atomicFile.js';
import {
  buildFolderAlbumTrees,
  computeDirectorySize,
  invalidateFolderTreeCache,
} from '../src/media/folderAlbums.js';
import {
  generateSmallThumbAndHash,
  pruneLargeThumbCache,
} from '../src/media/imagePipeline.js';
import { previewLocalImport } from '../src/media/importer.js';
import {
  normalizeCropRect,
  transformFaceBoxes,
} from '../src/media/photoEditor.js';

const NOW = '2026-06-01T12:00:00.000Z';

describe('Phase 1B High-Impact I/O, Media Pipeline & Off-Transaction AI Clustering', () => {
  it('executes rapid renameNoReplace and exchangeFiles via persistent helper and preserves errno codes', async () => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-p1b-atomic-'));
    try {
      const a = path.join(tmp, '照片_A.txt');
      const b = path.join(tmp, '照片_B.txt');
      await fsPromises.writeFile(a, 'alpha');
      await fsPromises.writeFile(b, 'beta');

      await assert.rejects(
        () => atomicFileOps.renameNoReplace(a, b),
        (err: NodeJS.ErrnoException) => err.code === 'EEXIST',
      );
      await assert.rejects(
        () => atomicFileOps.renameNoReplace(path.join(tmp, 'missing.txt'), path.join(tmp, 'dest.txt')),
        (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
      );

      for (let i = 0; i < 10; i++) {
        await atomicFileOps.exchangeFiles(a, b);
        const target = path.join(tmp, `slot_${i}.txt`);
        await atomicFileOps.renameNoReplace(a, target);
        await atomicFileOps.renameNoReplace(target, a);
      }

      // Even count of exchanges leaves original contents intact
      assert.equal(await fsPromises.readFile(a, 'utf8'), 'alpha');
      assert.equal(await fsPromises.readFile(b, 'utf8'), 'beta');
    } finally {
      await fsPromises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('keeps replacement worker renames pending when the idle worker closes', async t => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-atomic-idle-'));
    t.after(() => fsPromises.rm(tmp, { recursive: true, force: true }));
    const src = path.join(tmp, '调色.xmp');
    const parked = path.join(tmp, 'parked.xmp');
    await fsPromises.writeFile(src, 'original edits');

    t.mock.timers.enable({ apis: ['setTimeout'] });
    await atomicFileOps.renameNoReplace(src, parked);
    // Start the next rename before the old process has delivered its close event.
    t.mock.timers.tick(10_000);
    await atomicFileOps.renameNoReplace(parked, src);
    assert.equal(await fsPromises.readFile(src, 'utf8'), 'original edits');
    assert.deepEqual(await fsPromises.readdir(tmp), ['调色.xmp']);
  });

  it('previews local imports concurrently with unique-size fast path while detecting library and internal duplicates', async () => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-p1b-import-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const libDir = path.join(tmp, 'lib');
      const importDir = path.join(tmp, 'inbox');
      await fsPromises.mkdir(libDir, { recursive: true });
      await fsPromises.mkdir(importDir, { recursive: true });

      const cfg = createConfig({ dataDir, port: 0, allowedRoots: [tmp] });
      ensureDataDirs(cfg);
      const db = openDatabase(cfg.dbPath);
      try {
        initSchema(db);
        db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (1, ?, ?, ?)').run(
          'Main',
          libDir,
          NOW,
        );

        const bufUnique = await sharp({
          create: { width: 120, height: 90, channels: 3, background: { r: 220, g: 40, b: 40 } },
        })
          .jpeg({ quality: 85 })
          .toBuffer();
        const bufDup = await sharp({
          create: { width: 140, height: 100, channels: 3, background: { r: 40, g: 180, b: 60 } },
        })
          .jpeg({ quality: 88 })
          .toBuffer();

        await fsPromises.writeFile(path.join(importDir, 'unique.jpg'), bufUnique);
        await fsPromises.writeFile(path.join(importDir, 'dup_1.jpg'), bufDup);
        await fsPromises.writeFile(path.join(importDir, 'dup_2.jpg'), bufDup);

        const preview = await previewLocalImport(db, importDir, [tmp]);
        assert.equal(preview.totalFiles, 3);
        assert.equal(preview.newFilesCount, 2);
        assert.equal(preview.duplicateCount, 1);
        assert.equal(preview.duplicates[0].sourcePath, 'dup_2.jpg');
        assert.equal(preview.duplicates[0].existingPath, 'dup_1.jpg');
      } finally {
        db.close();
      }
    } finally {
      await fsPromises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('generates valid thumbhash and 16-hex dHash from single-decode RGBA pipeline', async () => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-p1b-img-'));
    try {
      const cfg = createConfig({ dataDir: path.join(tmp, 'data'), port: 0, allowedRoots: [tmp] });
      ensureDataDirs(cfg);
      const imgPath = path.join(tmp, 'gradient.jpg');
      // Asymmetric horizontal gradient so dHash is non-zero
      const raw = Buffer.alloc(64 * 64 * 3);
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          const off = (y * 64 + x) * 3;
          raw[off] = (x * 4) & 0xff;
          raw[off + 1] = (y * 4) & 0xff;
          raw[off + 2] = 120;
        }
      }
      await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
        .jpeg({ quality: 90 })
        .toFile(imgPath);

      const res = await generateSmallThumbAndHash(cfg, 1, imgPath, '.jpg', 'photo', null);
      assert.ok(res.thumbhash.length > 0);
      assert.match(res.phash ?? '', /^[0-9a-f]{16}$/);
      assert.equal(res.width, 64);
      assert.equal(res.height, 64);
    } finally {
      await fsPromises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('clusters faces off-transaction, preserves named people, and keeps centroidCache free of temp IDs', async () => {
    const db = openDatabase(':memory:');
    try {
      initSchema(db);
      db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (1, ?, ?, ?)').run(
        'Main',
        '/mem',
        NOW,
      );
      const insMedia = db.prepare(`
        INSERT INTO media (
          id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
          file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at
        ) VALUES (?, 1, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 100, 0, ?, ?, '2026-06', '2026-06-01', ?, ?)
      `);
      const insFace = db.prepare(`
        INSERT INTO media_faces (id, media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at)
        VALUES (?, ?, ?, 0.1, 0.1, 0.2, 0.2, 0.95, ?, ?)
      `);

      const embAlice = serializeFaceEmbedding(l2Normalize([1, 0, 0, 0, 0, 0, 0, 0]));
      const embBob = serializeFaceEmbedding(l2Normalize([0, 1, 0, 0, 0, 0, 0, 0]));
      const embCarol = serializeFaceEmbedding(l2Normalize([0, 0, 1, 0, 0, 0, 0, 0]));

      withTransaction(db, () => {
        insMedia.run(1, '1.jpg', '1.jpg', NOW, 1001, NOW, NOW);
        insMedia.run(2, '2.jpg', '2.jpg', NOW, 1002, NOW, NOW);
        insMedia.run(3, '3.jpg', '3.jpg', NOW, 1003, NOW, NOW);
        db.prepare('INSERT INTO people (id, name, cover_face_id, is_hidden, created_at, updated_at) VALUES (10, ?, 1, 0, ?, ?)').run(
          'Alice',
          NOW,
          NOW,
        );
        insFace.run(1, 1, 10, embAlice, NOW);
        insFace.run(2, 2, null, embAlice, NOW);
        insFace.run(3, 2, null, embBob, NOW);
        insFace.run(4, 3, null, embBob, NOW);
        insFace.run(5, 3, null, embCarol, NOW);
      });

      const cache = createFaceCentroidCache();
      const r1 = await clusterFacesAsync(db, { centroidCache: cache });
      assert.equal(r1.assignedFaces, 4);
      assert.equal(r1.newPeople, 2);
      assert.equal(cache.loaded, true);
      for (const [pid, c] of cache.centroids.entries()) {
        assert.ok(pid > 0, `Expected positive personId in centroidCache, got ${pid}`);
        assert.equal(c.personId, pid);
      }

      // Face 2 should join named Alice (person_id = 10) and sync FTS
      const f2 = db.prepare('SELECT person_id FROM media_faces WHERE id = 2').get() as { person_id: number | bigint };
      assert.equal(Number(f2.person_id), 10);
      const fts2 = db.prepare('SELECT tags_text FROM media_fts WHERE rowid = 2').get() as { tags_text: string };
      assert.ok(fts2.tags_text.includes('Alice'));

      // Faces 3 and 4 (Bob) share one new person; Face 5 (Carol) gets another
      const f3 = db.prepare('SELECT person_id FROM media_faces WHERE id = 3').get() as { person_id: number | bigint };
      const f4 = db.prepare('SELECT person_id FROM media_faces WHERE id = 4').get() as { person_id: number | bigint };
      const f5 = db.prepare('SELECT person_id FROM media_faces WHERE id = 5').get() as { person_id: number | bigint };
      assert.equal(Number(f3.person_id), Number(f4.person_id));
      assert.notEqual(Number(f3.person_id), Number(f5.person_id));

      // Reclustering unnamed keeps Alice (faces 1 & 2) intact and cleanly regroups the 3 unnamed faces
      const r2 = await clusterFacesAsync(db, { reclusterUnnamed: true, centroidCache: cache });
      assert.equal(r2.assignedFaces, 3);
      assert.equal(r2.newPeople, 2);
      const f2After = db.prepare('SELECT person_id FROM media_faces WHERE id = 2').get() as { person_id: number | bigint };
      assert.equal(Number(f2After.person_id), 10);
      for (const pid of cache.centroids.keys()) {
        assert.ok(pid > 0);
      }
    } finally {
      db.close();
    }
  });

  it('computes nested directory size concurrently while skipping symlinks and handles missing roots', async () => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-dirsize-'));
    try {
      const root = path.join(tmp, 'cache');
      const outside = path.join(tmp, 'outside-big.bin');
      await fsPromises.mkdir(path.join(root, 'a', 'b'), { recursive: true });
      await fsPromises.writeFile(path.join(root, 'one.bin'), Buffer.alloc(120));
      await fsPromises.writeFile(path.join(root, 'a', 'two.bin'), Buffer.alloc(345));
      await fsPromises.writeFile(path.join(root, 'a', 'b', 'three.bin'), Buffer.alloc(67));
      await fsPromises.writeFile(outside, Buffer.alloc(8192));
      await fsPromises.symlink(outside, path.join(root, 'a', 'link-big.bin')).catch(() => {});

      assert.equal(await computeDirectorySize(root), 120 + 345 + 67);
      assert.equal(await computeDirectorySize(path.join(tmp, 'does-not-exist')), 0);
    } finally {
      await fsPromises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('discovers nested folders concurrently and reflects invalidation immediately', async () => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-treewalk-'));
    const cfg = createConfig({ dataDir: path.join(tmp, 'data') });
    ensureDataDirs(cfg);
    const db = openDatabase(cfg.dbPath);
    try {
      initSchema(db);
      const libRoot = path.join(tmp, 'library');
      await fsPromises.mkdir(path.join(libRoot, 'Travel', 'Kyoto'), { recursive: true });
      await fsPromises.mkdir(path.join(libRoot, '.hidden-dir'), { recursive: true });
      db.prepare('INSERT INTO libraries (id, name, root_path, created_at) VALUES (1, ?, ?, ?)').run(
        'Main',
        libRoot,
        NOW,
      );

      invalidateFolderTreeCache(libRoot);
      const trees1 = await buildFolderAlbumTrees(db);
      assert.equal(trees1.length, 1);
      assert.deepEqual(
        trees1[0].children.map((n) => n.name),
        ['Travel'],
      );
      assert.deepEqual(
        trees1[0].children[0].children.map((n) => n.name),
        ['Kyoto'],
      );

      // Create another top-level folder on disk; invalidating cache must surface it immediately.
      await fsPromises.mkdir(path.join(libRoot, 'Family'), { recursive: true });
      invalidateFolderTreeCache(libRoot);
      const trees2 = await buildFolderAlbumTrees(db);
      assert.deepEqual(
        trees2[0].children.map((n) => n.name),
        ['Family', 'Travel'],
      );
    } finally {
      invalidateFolderTreeCache();
      db.close();
      await fsPromises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('prunes oldest large thumbnails concurrently while coalescing overlapping runs', async () => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-prune-lg-'));
    try {
      const cfg = createConfig({ dataDir: path.join(tmp, 'data'), lgCacheMaxBytes: 500 });
      ensureDataDirs(cfg);
      await fsPromises.mkdir(path.join(cfg.thumbsLgDir, '0'), { recursive: true });
      await fsPromises.mkdir(path.join(cfg.thumbsLgDir, '1'), { recursive: true });

      const f1 = path.join(cfg.thumbsLgDir, '0', '100.webp');
      const f2 = path.join(cfg.thumbsLgDir, '1', '101.webp');
      const f3 = path.join(cfg.thumbsLgDir, '0', '200.webp');
      await fsPromises.writeFile(f1, Buffer.alloc(220));
      await fsPromises.writeFile(f2, Buffer.alloc(220));
      await fsPromises.writeFile(f3, Buffer.alloc(220));

      const t1 = new Date(Date.now() - 30_000);
      const t2 = new Date(Date.now() - 20_000);
      const t3 = new Date(Date.now() - 10_000);
      await fsPromises.utimes(f1, t1, t1);
      await fsPromises.utimes(f2, t2, t2);
      await fsPromises.utimes(f3, t3, t3);

      // Concurrent prune invocations must coalesce cleanly without ENOENT failures
      await Promise.all([pruneLargeThumbCache(cfg), pruneLargeThumbCache(cfg)]);

      await assert.rejects(() => fsPromises.stat(f1));
      await assert.rejects(() => fsPromises.stat(f2));
      const kept = await fsPromises.stat(f3);
      assert.equal(kept.size, 220);
    } finally {
      await fsPromises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('normalizes crop rects and transforms face boxes across rotation and cropping', () => {
    assert.equal(normalizeCropRect({ x: 0, y: 0, width: 1, height: 1 }), null);
    assert.deepEqual(normalizeCropRect({ x: -0.2, y: 0.1, width: 2, height: 0.5 }), {
      x: 0,
      y: 0.1,
      width: 1,
      height: 0.5,
    });

    const { kept, droppedIds } = transformFaceBoxes(
      [
        { id: 1, boxX: 0.1, boxY: 0.2, boxW: 0.2, boxH: 0.2 },
        { id: 2, boxX: 0.8, boxY: 0.8, boxW: 0.1, boxH: 0.1 },
      ],
      {
        rotate: 90,
        crop: { x: 0.5, y: 0, width: 0.5, height: 0.5 },
      },
    );
    // Face 1 rotates to x = 1 - (0.2 + 0.2) = 0.6, y = 0.1, so it survives the right-top crop
    assert.equal(kept.length, 1);
    assert.equal(kept[0].id, 1);
    assert.deepEqual(droppedIds, [2]);
  });

  it('previews nested local imports accurately with single-lstat discovery, skipping symlinks and unsupported files', async () => {
    const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-preview-import-'));
    const cfg = createConfig({ dataDir: path.join(tmp, 'data'), allowedRoots: [tmp] });
    ensureDataDirs(cfg);
    const db = openDatabase(cfg.dbPath);
    try {
      initSchema(db);
      const srcDir = path.join(tmp, 'src');
      const nestedDir = path.join(srcDir, 'trip');
      const libDir = path.join(tmp, 'lib');
      await fsPromises.mkdir(nestedDir, { recursive: true });
      await fsPromises.mkdir(libDir, { recursive: true });

      const photo1 = path.join(srcDir, 'a.jpg');
      const photo2 = path.join(nestedDir, 'b.jpg');
      const dupPhoto = path.join(nestedDir, 'b-dup.jpg');
      const note = path.join(srcDir, 'notes.txt');
      const external = path.join(tmp, 'outside.jpg');

      await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).jpeg().toFile(photo1);
      await sharp({ create: { width: 24, height: 18, channels: 3, background: 'blue' } }).jpeg().toFile(photo2);
      await fsPromises.copyFile(photo2, dupPhoto);
      await fsPromises.writeFile(note, 'ignored text');
      await fsPromises.copyFile(photo1, external);
      await fsPromises.symlink(external, path.join(srcDir, 'link.jpg')).catch(() => {});

      const preview = await previewLocalImport(db, srcDir, cfg.allowedRoots);
      assert.equal(preview.totalFiles, 3);
      assert.equal(preview.newFilesCount, 2);
      assert.equal(preview.duplicateCount, 1);
      // notes.txt + symlinked link.jpg are counted as unsupported/skipped
      assert.ok(preview.unsupportedCount >= 1);
    } finally {
      db.close();
      await fsPromises.rm(tmp, { recursive: true, force: true });
    }
  });
});
