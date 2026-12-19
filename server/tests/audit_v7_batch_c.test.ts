import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { serializeFaceEmbedding } from '../src/ai/faceEngine.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { findSimilarGroupsInLibraryAsync, verifyDuplicateGroupsInLibrary } from '../src/media/dedup.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { planPeople, restorePeopleAndFaces } from '../src/services/restorePeople.js';
import { buildApp } from './fixtures/ownerApp.js';

after(() => exiftool.end());

test('Batch C: 7-chunk MIH finds exact distance-12/13 pairs (C1), exact dedup backfills full_hash (C2), and revert-original records cleanable backups (C3)', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-c-1-'));
  const oldTrash = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = path.join(root, 'os-trash');
  t.after(async () => {
    if (oldTrash === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = oldTrash;
    await fsPromises.rm(root, { recursive: true, force: true });
  });

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  await fsPromises.mkdir(libDir, { recursive: true });

  const cfg = createConfig({ dataDir, port: 0 });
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

  // Seed duplicate files for C2 and an editable photo for C3
  const dupA = path.join(libDir, 'dup_a.jpg');
  const dupB = path.join(libDir, 'dup_b.jpg');
  const editFile = path.join(libDir, 'editable.jpg');
  const dupBuf = await sharp({ create: { width: 100, height: 80, channels: 3, background: 'red' } }).jpeg({ quality: 90 }).toBuffer();
  await fsPromises.writeFile(dupA, dupBuf);
  await fsPromises.writeFile(dupB, dupBuf);
  await sharp({ create: { width: 120, height: 90, channels: 3, background: 'green' } }).jpeg({ quality: 90 }).toFile(editFile);

  const addRes = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibC', rootPath: libDir } });
  const libId = addRes.json().library.id as number;
  await scanner.queueLibraryScan(libId);
  await scanner.processPendingThumbnails();
  await scanner.unwatchLibrary(libId);

  // C2: verifyDuplicateGroupsInLibrary finds duplicates and backfills media.full_hash
  const dupGroups = await verifyDuplicateGroupsInLibrary(db, 50, null);
  assert.equal(dupGroups.length, 1);
  assert.equal(dupGroups[0].count, 2);
  const backfilled = db
    .prepare("SELECT full_hash FROM media WHERE rel_path IN ('dup_a.jpg', 'dup_b.jpg')")
    .all() as Array<{ full_hash: string | null }>;
  assert.ok(backfilled.every((r) => typeof r.full_hash === 'string' && r.full_hash.length === 64));

  // C3: rotate -> revert-original leaves 0 unverifiedOriginals and cleanable retained dirs
  const editId = Number((db.prepare("SELECT id FROM media WHERE rel_path='editable.jpg'").get() as { id: number | bigint }).id);
  const rotRes = await app.inject({ method: 'POST', url: `/api/media/${editId}/rotate`, payload: { angle: 90 } });
  assert.equal(rotRes.statusCode, 200);
  const revRes = await app.inject({ method: 'POST', url: `/api/media/${editId}/revert-original`, payload: {} });
  assert.equal(revRes.statusCode, 200);

  const storageRes = (await app.inject({ method: 'GET', url: '/api/timeline/storage' })).json();
  assert.equal(storageRes.unverifiedOriginals.length, 0, `revert-original must not leave unverifiedOriginals: ${JSON.stringify(storageRes.unverifiedOriginals)}`);
  assert.ok(storageRes.retainedDirCount >= 2, `expected rotation+revert retained dirs, got ${storageRes.retainedDirCount}`);

  const skipRetainedRes = (await app.inject({ method: 'GET', url: '/api/timeline/storage?skipRetained=1' })).json();
  assert.equal(skipRetainedRes.retainedDirCount, undefined);

  const cleanRes = (await app.inject({ method: 'POST', url: '/api/timeline/storage/clean-retained', payload:{planId:storageRes.retainedPlanId} })).json();
  assert.ok(cleanRes.cleanedCount >= 2);
  assert.equal(cleanRes.errors.length, 0);

  // C1: Seed >256 synthetic phash rows so 7-chunk MIH activates at maxDistance=12 and 13
  const ins = db.prepare(`
    INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
      file_size, mtime_ms, phash, quick_hash, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at)
    VALUES (?, ?, '', ?, 'jpg', 'photo', 'image/jpeg', 1000, 1000, ?, ?, '2026-01-01T00:00:00Z', ?, '2026-01', '2026-01-01', 'now', 'now')
  `);
  // Two hashes differing by exactly 13 bits spread across all 7 chunks: 0x0000000000000000 vs 0x0101010101010101 (8 bits) + 5 more bits = 13 bits
  // Specifically: bits 0,1, 10,11, 19,20, 28,29, 37,38, 46,47, 55 -> 13 bits (2 bits in 6 chunks, 1 bit in chunk 7)
  const targetA = '0000000000000000';
  const targetB = (
    (1n << 0n) | (1n << 1n) |
    (1n << 10n) | (1n << 11n) |
    (1n << 19n) | (1n << 20n) |
    (1n << 28n) | (1n << 29n) |
    (1n << 37n) | (1n << 38n) |
    (1n << 46n) | (1n << 47n) |
    (1n << 55n)
  ).toString(16).padStart(16, '0');
  ins.run(libId, 'mih_a.jpg', 'mih_a.jpg', targetA, 'qa', 1_767_225_600_000);
  ins.run(libId, 'mih_b.jpg', 'mih_b.jpg', targetB, 'qb', 1_767_225_599_000);
  // Add 300 well-separated filler hashes (near 0xffffffffffffffff) so n > 256 triggers MIH
  for (let i = 0; i < 300; i++) {
    const filler = (0xffffffffffff0000n ^ BigInt((i * 199) & 0xffff)).toString(16).padStart(16, '0');
    ins.run(libId, `filler_${i}.jpg`, `filler_${i}.jpg`, filler, `qf_${i}`, 1_767_200_000_000 - i * 1000);
  }
  const groups12 = await findSimilarGroupsInLibraryAsync(db, 12, 10, null);
  assert.equal(groups12.some((g) => g.items.some((x) => x.relPath === 'mih_a.jpg') && g.items.some((x) => x.relPath === 'mih_b.jpg')), false);
  const groups13 = await findSimilarGroupsInLibraryAsync(db, 13, 10, null);
  const hit = groups13.find((g) => g.items.some((x) => x.relPath === 'mih_a.jpg') && g.items.some((x) => x.relPath === 'mih_b.jpg'));
  assert.ok(hit, '7-chunk MIH must find exact distance-13 pair');
  assert.equal(hit.maxDistance, 13);
});

test('Batch C: restorePeopleAndFaces avoids fragmenting existing people (C4) and AI queue skips locked folders (C5)', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-c-2-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  await fsPromises.mkdir(path.join(libDir, 'public'), { recursive: true });
  await fsPromises.mkdir(path.join(libDir, 'secret'), { recursive: true });

  const cfg = createConfig({ dataDir, port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  let embeddedFiles: string[] = [];
  const fakeClip = {
    modelId: 'test-clip',
    isLoaded: () => true,
    isCached: () => true,
    embedImage: async (p: string) => {
      embeddedFiles.push(p);
      return new Float32Array([1, 0, 0, 0]);
    },
    embedText: async () => new Float32Array([1, 0, 0, 0]),
    downloadModel: async () => undefined,
    clearCache: async () => undefined,
    dispose: async () => undefined,
  };
  const ai = new AiManager(db, cfg, { clipEngine: fakeClip });
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan, ai);
  t.after(async () => {
    await app.close();
    await ai.stopAll();
    await scanner.stopAll();
    db.close();
  });

  await sharp({ create: { width: 80, height: 80, channels: 3, background: 'red' } }).jpeg().toFile(path.join(libDir, 'public', 'p1.jpg'));
  await sharp({ create: { width: 80, height: 80, channels: 3, background: 'blue' } }).jpeg().toFile(path.join(libDir, 'public', 'p2.jpg'));
  await sharp({ create: { width: 80, height: 80, channels: 3, background: 'green' } }).jpeg().toFile(path.join(libDir, 'secret', 'vault.jpg'));

  const addRes = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibPrivacy', rootPath: libDir } });
  const libId = addRes.json().library.id as number;
  await scanner.queueLibraryScan(libId);
  await scanner.processPendingThumbnails();
  await scanner.unwatchLibrary(libId);

  // C5: Lock secret/ and run CLIP task -> only public photos may be indexed!
  const lockRes = await app.inject({
    method: 'PUT',
    url: '/api/folder-privacy/rule',
    payload: { libraryId: libId, folderPath: 'secret', lockAction: 'set', newPasscode: 'vault1234' },
  });
  assert.equal(lockRes.statusCode, 200);

  await ai.startTask('clip');
  const deadline = Date.now() + 5000;
  while (ai.getStatus().tasks.clip.running && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const secretId = Number((db.prepare("SELECT id FROM media WHERE rel_path='secret/vault.jpg'").get() as { id: number | bigint }).id);
  const publicId1 = Number((db.prepare("SELECT id FROM media WHERE rel_path='public/p1.jpg'").get() as { id: number | bigint }).id);
  const publicId2 = Number((db.prepare("SELECT id FROM media WHERE rel_path='public/p2.jpg'").get() as { id: number | bigint }).id);

  assert.equal(
    db.prepare('SELECT clip_done FROM media_ai_state WHERE media_id=?').get(secretId),
    undefined,
    'locked folder media must not be indexed by background AI pipeline',
  );
  assert.equal(
    Number((db.prepare('SELECT clip_done FROM media_ai_state WHERE media_id=?').get(publicId1) as { clip_done: number }).clip_done),
    1,
  );
  assert.equal(embeddedFiles.length, 2);

  // C4: Existing live Person 12 has Face on publicId2; backup has Person 5 with unmatched Face on publicId1 FIRST, matched Face on publicId2 SECOND.
  const liveAlice = Number(
    db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES('Alice','now','now')").run().lastInsertRowid,
  );
  const emb = serializeFaceEmbedding(new Float32Array([1, 0, 0, 0]));
  db.prepare(
    "INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,?,0.2,0.2,0.2,0.2,?,'now')",
  ).run(publicId2, liveAlice, emb);

  const backupPeople = [{ id: 5, name: 'Alice', is_hidden: 0 }];
  const backupFaces = [
    // Unmatched face on publicId1 appears FIRST in table order!
    { id: 101, media_id: 1001, person_id: 5, box_x: 0.3, box_y: 0.3, box_w: 0.2, box_h: 0.2, confidence: 0.95, embedding: emb },
    // Matched face on publicId2 appears SECOND!
    { id: 102, media_id: 1002, person_id: 5, box_x: 0.2, box_y: 0.2, box_w: 0.2, box_h: 0.2, confidence: 0.95, embedding: emb },
  ];
  const mediaMap = new Map<number, number>([
    [1001, publicId1],
    [1002, publicId2],
  ]);
  const plan = planPeople(db, backupFaces, mediaMap);
  assert.equal(plan.conflicts.size, 0);
  assert.equal(plan.resolvedOldToLive.get(5), liveAlice);

  const touched = new Set<number>();
  restorePeopleAndFaces(db, backupPeople, backupFaces, mediaMap, 'now', touched, plan, false);
  const peopleCount = Number((db.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number | bigint }).n);
  assert.equal(peopleCount, 1, 'restore must reuse liveAlice instead of creating a duplicate Alice');
  const aliceFaces = Number((db.prepare('SELECT COUNT(*) AS n FROM media_faces WHERE person_id=?').get(liveAlice) as { n: number | bigint }).n);
  assert.equal(aliceFaces, 2, 'both matched and unmatched faces must belong to liveAlice');
});
