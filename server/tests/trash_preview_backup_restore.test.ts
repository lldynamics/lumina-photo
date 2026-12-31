import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { clusterFacesAsync, serializeFaceEmbedding } from '../src/ai/faceEngine.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { createBackupArchive, restoreFromBackupZipFile } from '../src/services/backupService.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp } from './fixtures/ownerApp.js';
import { createTrashTestRoot } from './fixtures/trashRoot.js';

after(() => exiftool.end());

async function createLargeJpeg(filePath: string, width = 900, height = 900): Promise<void> {
  // Deterministic high-entropy noise image guaranteed > 128 KiB so COMPLETE_QUICK_HASH_MAX_BYTES is exceeded.
  const raw = Buffer.allocUnsafe(width * height * 3);
  let seed = 0x12345678;
  for (let i = 0; i < raw.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    raw[i] = (seed >>> 24) & 0xff;
  }
  await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toFile(filePath);
}

test('trashed media previews succeed, missing trashed files purge cleanly, and dev-change preserves AI/faces', async (t) => {
  const root = await createTrashTestRoot(t, 'lumina-batch-a-1-');

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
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

  const bigFile = path.join(libDir, 'big_photo.jpg');
  const missingFile = path.join(libDir, 'gone_later.jpg');
  await createLargeJpeg(bigFile);
  await sharp({ create: { width: 120, height: 80, channels: 3, background: 'blue' } }).jpeg().toFile(missingFile);

  const bigStat = await fsPromises.stat(bigFile);
  assert.ok(bigStat.size > 128 * 1024, `expected > 128 KiB fixture, got ${bigStat.size}`);

  const addRes = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibA', rootPath: libDir } });
  assert.equal(addRes.statusCode, 201);
  const libId = addRes.json().library.id as number;
  await scanner.queueLibraryScan(libId);
  await scanner.processPendingThumbnails();
  await scanner.unwatchLibrary(libId);

  const bigId = Number((db.prepare("SELECT id FROM media WHERE rel_path='big_photo.jpg'").get() as { id: number | bigint }).id);
  const goneId = Number((db.prepare("SELECT id FROM media WHERE rel_path='gone_later.jpg'").get() as { id: number | bigint }).id);

  // A2: Attach face, person, embedding, and OCR to big_photo.jpg, then simulate stat.dev change on remount.
  const personId = Number(
    db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES('Bob','now','now')").run().lastInsertRowid,
  );
  const emb = serializeFaceEmbedding(new Float32Array([1, 0, 0, 0]));
  db.prepare(
    "INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,?,0.1,0.1,0.2,0.2,?,'now')",
  ).run(bigId, personId, emb);
  db.prepare(
    "INSERT OR REPLACE INTO media_ai_state(media_id,clip_done,face_done,ocr_done,ocr_text,updated_at) VALUES(?,1,1,1,'receipt 2026','now')",
  ).run(bigId);

  const origRev = String((db.prepare('SELECT indexed_file_revision FROM media WHERE id=?').get(bigId) as { indexed_file_revision: string }).indexed_file_revision);
  const origKey = String((db.prepare('SELECT indexed_file_key FROM media WHERE id=?').get(bigId) as { indexed_file_key: string }).indexed_file_key);
  const fakeDevRev = `999999999/${origRev.slice(origRev.indexOf('/') + 1)}`;
  const fakeDevKey = `999999999:${origKey.slice(origKey.indexOf(':') + 1)}`;
  db.prepare('UPDATE media SET indexed_file_revision=?, indexed_file_key=?, full_hash=NULL WHERE id=?').run(fakeDevRev, fakeDevKey, bigId);

  await scanner.queueLibraryScan(libId);
  assert.equal(
    Number((db.prepare('SELECT COUNT(*) AS n FROM media_faces WHERE media_id=? AND person_id=?').get(bigId, personId) as { n: number | bigint }).n),
    1,
    'stat.dev change must preserve faces and named people',
  );
  assert.equal(
    (db.prepare('SELECT ocr_text FROM media_ai_state WHERE media_id=?').get(bigId) as { ocr_text: string }).ocr_text,
    'receipt 2026',
  );
  assert.equal(
    Number((db.prepare('SELECT thumb_ready FROM media WHERE id=?').get(bigId) as { thumb_ready: number | bigint }).thumb_ready),
    1,
    'stat.dev change must keep cached thumbnails ready',
  );

  // A1: Soft-trash big_photo.jpg and verify Recycle Bin previews & original download return 200 (not 403).
  const trashRes = await app.inject({ method: 'POST', url: '/api/media/batch', payload: { action: 'trash', mediaIds: [bigId, goneId] } });
  assert.equal(trashRes.statusCode, 200);

  const smRes = await app.inject({ method: 'GET', url: `/api/media/${bigId}/thumb/sm` });
  assert.equal(smRes.statusCode, 200, `trashed thumb/sm returned ${smRes.statusCode}`);
  const lgRes = await app.inject({ method: 'GET', url: `/api/media/${bigId}/thumb/lg` });
  assert.equal(lgRes.statusCode, 200, `trashed thumb/lg returned ${lgRes.statusCode}`);
  const origRes = await app.inject({ method: 'GET', url: `/api/media/${bigId}/original` });
  assert.equal(origRes.statusCode, 200, `trashed original returned ${origRes.statusCode}`);

  // A4: Simulate gone_later.jpg disappearing from disk + missing trash_fingerprints primary_hash -> must purge cleanly!
  await fsPromises.unlink(missingFile);
  db.prepare('UPDATE trash_fingerprints SET primary_hash = NULL WHERE media_id = ?').run(goneId);
  const purgeGone = await app.inject({ method: 'POST', url: '/api/media/purge', payload: { confirm: true, mediaIds: [goneId] } });
  assert.equal(purgeGone.statusCode, 200);
  assert.equal(purgeGone.json().purgedCount, 1);
  assert.equal(db.prepare('SELECT id FROM media WHERE id = ?').get(goneId), undefined);

  // Meanwhile, big_photo.jpg still exists on disk: stripping its primary_hash must STILL refuse purge to protect disk file.
  db.prepare('UPDATE trash_fingerprints SET primary_hash = NULL WHERE media_id = ?').run(bigId);
  const purgeExistingBlocked = await app.inject({ method: 'POST', url: '/api/media/purge', payload: { confirm: true, mediaIds: [bigId] } });
  assert.equal(purgeExistingBlocked.statusCode, 200);
  assert.equal(purgeExistingBlocked.json().purgedCount, 0);
  assert.ok(purgeExistingBlocked.json().errors.length > 0);
  await fsPromises.access(bigFile);
});

test('failed/aborted backup restore cleans up orphaned pre-restore zip and clusterFacesAsync isolates trashed faces', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-a-2-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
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

  await sharp({ create: { width: 80, height: 80, channels: 3, background: 'red' } }).jpeg().toFile(path.join(libDir, 'p1.jpg'));
  await sharp({ create: { width: 80, height: 80, channels: 3, background: 'green' } }).jpeg().toFile(path.join(libDir, 'p2.jpg'));
  const addRes = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibB', rootPath: libDir } });
  const libId = addRes.json().library.id as number;
  await scanner.queueLibraryScan(libId);
  await scanner.processPendingThumbnails();
  await scanner.unwatchLibrary(libId);

  // A5: Create backup, then abort restore mid-flight and verify zero pre-restore-*.zip orphans remain.
  const created = await createBackupArchive(cfg, db, 'lumina-backup');
  const zipPath = path.join(cfg.backupsDir, created.filename);
  let sessionUpdated = false;
  const first = await restoreFromBackupZipFile(cfg,db,zipPath,ai,scanner,{
    preview: true,
    onProgress: ({phase}) => {
      if (phase !== 'matching' || sessionUpdated) return;
      db.exec("INSERT INTO revoked_sessions(token_hash,expires_at) VALUES ('test-session',1)");
      sessionUpdated = true;
    },
  });
  assert.ok(sessionUpdated && first.planId);
  await assert.rejects(restoreFromBackupZipFile(cfg,db,zipPath,ai,scanner,{
    preview: true,
    onProgress: ({phase}) => {
      if (phase === 'matching') db.exec("UPDATE media SET notes='edited during preview'");
    },
  }), /图库发生变化/);
  const { planId } = await restoreFromBackupZipFile(cfg, db, zipPath, ai, scanner, { preview: true });
  assert.ok(planId);
  const controller = new AbortController();
  await assert.rejects(
    () =>
      restoreFromBackupZipFile(cfg, db, zipPath, ai, scanner, {
        preview: false,
        planId,
        signal: controller.signal,
        onProgress: (p) => {
          if (p.phase === 'matching') controller.abort(new Error('cancelled'));
        },
      }),
    /cancelled/,
  );
  assert.equal(controller.signal.aborted, true);
  const backupFiles = await fsPromises.readdir(cfg.backupsDir);
  assert.equal(
    backupFiles.filter((f) => f.startsWith('pre-restore-')).length,
    0,
    `expected no orphaned pre-restore archives, found: ${backupFiles.join(', ')}`,
  );

  // A8: Soft-deleted photo face keeps its person link during reclusterUnnamed and does not pollute active centroids.
  const p1Id = Number((db.prepare("SELECT id FROM media WHERE rel_path='p1.jpg'").get() as { id: number | bigint }).id);
  const p2Id = Number((db.prepare("SELECT id FROM media WHERE rel_path='p2.jpg'").get() as { id: number | bigint }).id);
  const unnamedPerson = Number(
    db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES(NULL,'now','now')").run().lastInsertRowid,
  );
  const vecA = serializeFaceEmbedding(new Float32Array([1, 0, 0, 0]));
  const vecB = serializeFaceEmbedding(new Float32Array([0, 1, 0, 0]));
  const trashedFaceId = Number(
    db
      .prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,?,0.1,0.1,0.2,0.2,?,'now')")
      .run(p1Id, unnamedPerson, vecA).lastInsertRowid,
  );
  const activeFaceId = Number(
    db
      .prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,?,0.1,0.1,0.2,0.2,?,'now')")
      .run(p2Id, unnamedPerson, vecB).lastInsertRowid,
  );
  db.prepare("UPDATE media SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(p1Id);

  const reclusterRes = await clusterFacesAsync(db, { reclusterUnnamed: true });
  assert.equal(reclusterRes.assignedFaces, 1);

  const trashedFaceRow = db.prepare('SELECT person_id FROM media_faces WHERE id = ?').get(trashedFaceId) as { person_id: number | bigint | null };
  const activeFaceRow = db.prepare('SELECT person_id FROM media_faces WHERE id = ?').get(activeFaceId) as { person_id: number | bigint | null };
  assert.equal(Number(trashedFaceRow.person_id), unnamedPerson, 'trashed face must keep its person_id instead of becoming orphaned');
  assert.ok(activeFaceRow.person_id !== null && Number(activeFaceRow.person_id) !== unnamedPerson, 'active face gets clustered cleanly');
});
