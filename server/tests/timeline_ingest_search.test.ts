import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { cosineSimilarity, l2Normalize, VectorIndex } from '../src/ai/vectorMath.js';
import { backupPlan, buildApp, findCookieHeader } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs, type AppConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { getBucketPage } from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { AutoIngestManager } from '../src/media/autoIngest.js';
import { isCaseInsensitiveDirectory } from '../src/media/folderPrivacy.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { extractZipEntryToFile } from '../src/routes/backup.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { decodeThumbBatchBinary } from '../src/timelineBinary.js';

function rawToArrayBuffer(raw: Buffer): ArrayBuffer {
  return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
}

async function createJpeg(
  filePath: string,
  color: { r: number; g: number; b: number },
  width = 320,
  height = 240,
): Promise<void> {
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
  await sharp({
    create: { width, height, channels: 3, background: color },
  })
    .jpeg({ quality: 86 })
    .toFile(filePath);
}

describe('Security, Day-Mode, Chunked Upload, Auto-Ingest & Vector Search Regressions', () => {
  let rootDir: string;
  let libDir: string;
  let inboxDir: string;
  let dataDir: string;
  let cfg: AppConfig;
  let db: DatabaseSync;
  let scanner: ScanManager;
  let autoIngest: AutoIngestManager;
  let lan: LanDiscoveryService;
  let app: FastifyInstance;
  let libId = 0;
  let photoAId = 0;
  let photoBId = 0;
  let lockedPhotoId = 0;

  before(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-audit-v6-'));
    libDir = path.join(rootDir, 'Photos');
    inboxDir = path.join(rootDir, 'Inbox');
    dataDir = path.join(rootDir, 'data');

    await createJpeg(path.join(libDir, 'day_one.jpg'), { r: 210, g: 70, b: 60 }, 400, 300);
    await createJpeg(path.join(libDir, 'day_two.jpg'), { r: 60, g: 130, b: 220 }, 300, 400);
    await createJpeg(path.join(libDir, 'Vault', 'secret.jpg'), { r: 90, g: 180, b: 90 }, 320, 320);
    await fsPromises.mkdir(path.join(libDir, 'ImportTarget'), { recursive: true });
    await fsPromises.mkdir(inboxDir, { recursive: true });

    // Give deterministic distinct days for day-mode timeline tests
    const t1 = new Date('2025-07-10T10:00:00.000Z');
    const t2 = new Date('2025-07-11T10:00:00.000Z');
    await fsPromises.utimes(path.join(libDir, 'day_one.jpg'), t1, t1);
    await fsPromises.utimes(path.join(libDir, 'day_two.jpg'), t2, t2);

    cfg = createConfig({
      dataDir,
      port: 0,
      scanConcurrency: 2,
      allowedRoots: [rootDir],
    });
    ensureDataDirs(cfg);
    db = openDatabase(cfg.dbPath);
    initSchema(db);
    scanner = new ScanManager(db, cfg);
    autoIngest = new AutoIngestManager(db, cfg, scanner, {
      settleDelayMs: 60,
      minFileAgeMs: 0,
      awaitWriteStabilityMs: 20,
    });
    lan = new LanDiscoveryService();
    app = await buildApp(cfg, db, scanner, lan, undefined, autoIngest);

    const addLib = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: '主图库', rootPath: libDir },
    });
    assert.equal(addLib.statusCode, 201);
    libId = addLib.json().library.id;

    for (let i = 0; i < 80; i++) {
      const info = (await app.inject({ method: 'GET', url: '/api/system/info' })).json();
      if (info.scan.status === 'idle' && info.stats.totalMedia === 3) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const rowFor = (name: string) =>
      Number((db.prepare('SELECT id FROM media WHERE filename = ?').get(name) as { id: number | bigint }).id);
    photoAId = rowFor('day_one.jpg');
    photoBId = rowFor('day_two.jpg');
    lockedPhotoId = rowFor('secret.jpg');

    // Pin exact day_bucket / month_bucket / taken_at_ts so timezone cannot drift day tests
    db.prepare(
      "UPDATE media SET taken_at = '2025-07-10T10:00:00.000Z', taken_at_ts = ?, month_bucket = '2025-07', day_bucket = '2025-07-10' WHERE id = ?",
    ).run(Date.parse('2025-07-10T10:00:00.000Z'), photoAId);
    db.prepare(
      "UPDATE media SET taken_at = '2025-07-11T10:00:00.000Z', taken_at_ts = ?, month_bucket = '2025-07', day_bucket = '2025-07-11' WHERE id = ?",
    ).run(Date.parse('2025-07-11T10:00:00.000Z'), photoBId);
  });

  after(async () => {
    await app.close();
    await autoIngest.stopAll();
    await scanner.stopAll();
    await exiftool.end();
    db.close();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  it('prevents named admin from receiving root cookie on passcode change and revokes prior explicit sessions on account switch', async () => {
    // Enable passcode + loopback requirement
    const setRoot = await app.inject({
      method: 'POST',
      url: '/api/auth/passcode',
      payload: { newPasscode: 'root-pass-1234', requireOnLoopback: true },
    });
    assert.equal(setRoot.statusCode, 200);
    const rootCookie = findCookieHeader(setRoot.headers, 'lumina_admin_session');
    assert.ok(rootCookie, 'root admin should receive root session cookie');

    try {
      // Create a named global admin and a normal viewer
      const createNamedAdmin = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { cookie: rootCookie },
        payload: {
          username: 'alice_admin',
          displayName: 'Alice Admin',
          role: 'admin',
          passcode: 'alice-pass-1234',
          allowedLibraryIds: null,
        },
      });
      assert.equal(createNamedAdmin.statusCode, 201);
      const aliceId = createNamedAdmin.json().user.id as number;

      const createViewer = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { cookie: rootCookie },
        payload: {
          username: 'bob_viewer',
          displayName: 'Bob Viewer',
          role: 'viewer',
          passcode: 'bob-pass-1234',
          allowedLibraryIds: [libId],
        },
      });
      assert.equal(createViewer.statusCode, 201);

      // Log in as named admin Alice
      const aliceLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'alice_admin', passcode: 'alice-pass-1234' },
      });
      assert.equal(aliceLogin.statusCode, 200);
      const aliceCookie = findCookieHeader(aliceLogin.headers, 'lumina_user_session');
      assert.ok(aliceCookie);

      // Alice changes root passcode — MUST NOT receive lumina_admin_session root cookie
      const changeRoot = await app.inject({
        method: 'POST',
        url: '/api/auth/passcode',
        headers: { cookie: aliceCookie },
        payload: { currentPasscode: 'root-pass-1234', newPasscode: 'root-pass-5678', requireOnLoopback: true },
      });
      assert.equal(changeRoot.statusCode, 200);
      assert.equal(
        findCookieHeader(changeRoot.headers, 'lumina_admin_session'),
        null,
        'named admin must not be issued a lingering root admin cookie',
      );

      // Lock Vault folder and unlock it as Alice
      const lockRes = await app.inject({
        method: 'PUT',
        url: '/api/folder-privacy/rule',
        headers: { cookie: aliceCookie },
        payload: {
          libraryId: libId,
          folderPath: 'Vault',
          isExcluded: false,
          lockAction: 'set',
          newPasscode: 'vault-pass-99',
        },
      });
      assert.equal(lockRes.statusCode, 200);

      const unlockRes = await app.inject({
        method: 'POST',
        url: '/api/folder-privacy/unlock',
        headers: { cookie: aliceCookie },
        payload: { libraryId: libId, folderPath: 'Vault', passcode: 'vault-pass-99' },
      });
      assert.equal(unlockRes.statusCode, 200);
      const aliceUnlockCookie = findCookieHeader(unlockRes.headers, 'lumina_folder_unlocks');
      assert.ok(aliceUnlockCookie);

      // Switch account from Alice -> Bob in the same browser session
      const switchToBob = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { cookie: `${aliceCookie}; ${aliceUnlockCookie}` },
        payload: { username: 'bob_viewer', passcode: 'bob-pass-1234' },
      });
      assert.equal(switchToBob.statusCode, 200);

      // Alice's previous session token must now be revoked
      const aliceStatusAfterSwitch = await app.inject({
        method: 'GET',
        url: '/api/auth/status',
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceStatusAfterSwitch.json().authenticated, false);

      // Re-login as Alice: old unlock cookie must have been invalidated by generation bump
      const aliceRelogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'alice_admin', passcode: 'alice-pass-1234' },
      });
      const aliceFreshCookie = findCookieHeader(aliceRelogin.headers, 'lumina_user_session')!;
      const vaultCheckWithOldUnlock = await app.inject({
        method: 'GET',
        url: `/api/media/${lockedPhotoId}`,
        headers: { cookie: `${aliceFreshCookie}; ${aliceUnlockCookie}` },
      });
      assert.equal(vaultCheckWithOldUnlock.statusCode, 404);
      assert.deepEqual(vaultCheckWithOldUnlock.json(), { error: '未找到媒体记录' });

      // Disable Alice and confirm she is immediately blocked (no lingering root fallback)
      const freshRootLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { passcode: 'root-pass-5678' },
      });
      const freshRootCookie = findCookieHeader(freshRootLogin.headers, 'lumina_admin_session')!;
      const disableAlice = await app.inject({
        method: 'PATCH',
        url: `/api/users/${aliceId}`,
        headers: { cookie: freshRootCookie },
        payload: { isActive: false },
      });
      assert.equal(disableAlice.statusCode, 200);
      const disabledCheck = await app.inject({
        method: 'GET',
        url: '/api/libraries',
        headers: { cookie: aliceFreshCookie },
      });
      assert.equal(disabledCheck.statusCode, 401);
    } finally {
      // Always disable loopback auth requirement so subsequent tests run as loopback admin
      db.prepare("DELETE FROM app_settings WHERE key IN ('admin_passcode_hash', 'admin_require_on_loopback')").run();
    }
  });

  it('rejects overlong (>256 char) secrets, sets security headers, and enforces case-insensitive library overlap', async () => {
    const hugeSecret = 'a'.repeat(300);

    const passRes = await app.inject({
      method: 'POST',
      url: '/api/auth/passcode',
      payload: { newPasscode: hugeSecret },
    });
    assert.equal(passRes.statusCode, 400);
    assert.equal(passRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(passRes.headers['referrer-policy'], 'no-referrer');

    const userRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      payload: { username: 'toolong_u', displayName: 'Too Long', role: 'viewer', passcode: hugeSecret },
    });
    assert.equal(userRes.statusCode, 400);

    const unlockRes = await app.inject({
      method: 'POST',
      url: '/api/folder-privacy/unlock',
      payload: { libraryId: libId, folderPath: 'Vault', passcode: hugeSecret },
    });
    assert.equal(unlockRes.statusCode, 401);

    // Case-insensitive duplicate library registration must be blocked on case-insensitive FS (macOS/Windows)
    if (isCaseInsensitiveDirectory(rootDir)) {
      const dupCase = await app.inject({
        method: 'POST',
        url: '/api/libraries',
        payload: { name: '大小写重复库', rootPath: path.join(rootDir, 'photos') },
      });
      assert.equal(dupCase.statusCode, 409);
    }
  });

  it('hides itemCount/pageCount on locked shares, rejects overlong share unlock, and scrubs sensitive tables in backups', async () => {
    const shareRes = await app.inject({
      method: 'POST',
      url: '/api/shares',
      payload: {
        shareType: 'selection',
        mediaIds: [photoAId, photoBId],
        title: '带密码分享',
        passcode: 'share-secret-123',
        allowDownload: true,
      },
    });
    assert.equal(shareRes.statusCode, 201);
    const token = shareRes.json().share.token as string;

    // Before unlock: real itemCount (2) must NOT be leaked (masked to 0 / 1 page)
    const lockedMeta = await app.inject({
      method: 'GET',
      url: `/api/public/shares/${token}`,
    });
    assert.equal(lockedMeta.statusCode, 200);
    const lockedBody = lockedMeta.json();
    assert.equal(lockedBody.unlocked, false);
    assert.equal(lockedBody.itemCount, 0);
    assert.equal(lockedBody.pageCount, 1);
    assert.deepEqual(lockedBody.items, []);

    // Overlong share passcode rejected immediately with 401 without scrypt DoS
    const longShareUnlock = await app.inject({
      method: 'POST',
      url: `/api/public/shares/${token}/unlock`,
      payload: { passcode: 'x'.repeat(300) },
    });
    assert.equal(longShareUnlock.statusCode, 401);

    // Seed sensitive transient rows and verify backup ZIP scrubs them + sends no-store download header
    db.prepare(
      "INSERT OR REPLACE INTO folder_unlock_generations (subject, generation, updated_at) VALUES ('secret-session-hash', 5, ?)",
    ).run(Date.now());
    db.prepare(
      "INSERT OR REPLACE INTO trash_fingerprints (media_id, primary_hash, motion_hash, primary_stamp, motion_stamp, had_motion, detached) VALUES (?, 'abc', NULL, 's1', NULL, 0, 0)",
    ).run(photoAId);
    db.prepare(
      "INSERT OR REPLACE INTO purge_receipts (media_id, rel_path) VALUES (?, 'day_one.jpg')",
    ).run(photoAId);

    const createBackup = await app.inject({
      method: 'POST',
      url: '/api/backup/create',
      payload: {},
    });
    assert.equal(createBackup.statusCode, 200);
    const backupName = createBackup.json().backup.filename as string;

    const dlRes = await app.inject({
      method: 'GET',
      url: `/api/backup/download/${encodeURIComponent(backupName)}`,
    });
    assert.equal(dlRes.statusCode, 200);
    assert.equal(dlRes.headers['cache-control'], 'private, no-store');

    const extractedDbPath = path.join(rootDir, 'extracted-backup.db');
    await extractZipEntryToFile(
      path.join(cfg.backupsDir, backupName),
      'lumina-v5.db',
      extractedDbPath,
    );
    const bakDb = openDatabase(extractedDbPath);
    try {
      const genCnt = Number((bakDb.prepare('SELECT COUNT(*) AS c FROM folder_unlock_generations').get() as { c: number | bigint }).c);
      const tfCnt = Number((bakDb.prepare('SELECT COUNT(*) AS c FROM trash_fingerprints').get() as { c: number | bigint }).c);
      const prCnt = Number((bakDb.prepare('SELECT COUNT(*) AS c FROM purge_receipts').get() as { c: number | bigint }).c);
      assert.equal(genCnt, 0);
      assert.equal(tfCnt, 0);
      assert.equal(prCnt, 0);
    } finally {
      bakDb.close();
      await fsPromises.rm(extractedDbPath, { force: true });
    }

    // Export download also carries Cache-Control: private, no-store
    const prepExport = await app.inject({
      method: 'POST',
      url: '/api/export/prepare',
      payload: { scope: 'selection', mediaIds: [photoAId], format: 'original' },
    });
    assert.equal(prepExport.statusCode, 200);
    const jobId = prepExport.json().jobId as string;
    const expDl = await app.inject({
      method: 'GET',
      url: `/api/export/download/${jobId}`,
    });
    assert.equal(expDl.statusCode, 200);
    assert.equal(expDl.headers['cache-control'], 'private, no-store');
  });

  it('supports YYYY-MM-DD day buckets across bucket, selection & fallback queries, skeleton ETag/304, stable lg ETag, and uniform denied batch statuses', async () => {
    // Day-mode bucket endpoint
    const day1Res = await app.inject({
      method: 'GET',
      url: '/api/timeline/bucket/2025-07-10',
    });
    assert.equal(day1Res.statusCode, 200);
    assert.deepEqual(
      (day1Res.json().items as Array<{ id: number }>).map((i) => i.id),
      [photoAId],
    );

    // Day-mode selection endpoint
    const selRes = await app.inject({
      method: 'GET',
      url: '/api/timeline/selection?groupBy=day&firstBucket=2025-07-10&lastBucket=2025-07-10',
    });
    assert.equal(selRes.statusCode, 200);
    assert.deepEqual(selRes.json().buckets, [{ bucket: '2025-07-10', ids: [photoAId] }]);

    // Fallback getBucketPage with YYYY-MM-DD
    const page = getBucketPage(db, '2025-07-11', {}, {
      limit: 50,
      offset: 0,
      previous: false,
      idsOnly: false,
    });
    assert.ok('items' in page && page.items);
    assert.deepEqual(
      page.items.map((i) => i.id),
      [photoBId],
    );

    // Skeleton ETag + 304 Not Modified + invalidation on DB change
    const skel1 = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton?groupBy=day',
    });
    assert.equal(skel1.statusCode, 200);
    const etag1 = String(skel1.headers.etag ?? '');
    assert.ok(etag1.length > 0, 'skeleton must emit an ETag');

    const skel304 = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton?groupBy=day',
      headers: { 'if-none-match': etag1 },
    });
    assert.equal(skel304.statusCode, 304);

    db.prepare('UPDATE media SET rating = 5 WHERE id = ?').run(photoAId);
    const skel2 = await app.inject({
      method: 'GET',
      url: '/api/timeline/skeleton?groupBy=day',
      headers: { 'if-none-match': etag1 },
    });
    assert.equal(skel2.statusCode, 200);
    assert.notEqual(String(skel2.headers.etag ?? ''), etag1);

    // sm-batch collapses nonexistent and locked IDs uniformly to 'denied'
    const batchRes = await app.inject({
      method: 'GET',
      url: `/api/media/thumbs/sm-batch?ids=${photoAId},${lockedPhotoId},999999`,
    });
    assert.equal(batchRes.statusCode, 200);
    const decoded = decodeThumbBatchBinary(rawToArrayBuffer(batchRes.rawPayload));
    assert.equal(decoded.length, 3);
    assert.equal(decoded[0].status, 'ok');
    assert.equal(decoded[1].status, 'denied');
    assert.equal(decoded[2].status, 'denied');

    // /thumb/lg produces a stable ETag across repeated hits and returns 304
    const lg1 = await app.inject({ method: 'GET', url: `/api/media/${photoAId}/thumb/lg` });
    assert.equal(lg1.statusCode, 200);
    const lgEtag = String(lg1.headers.etag ?? '');
    assert.ok(lgEtag.length > 0);
    const lg2 = await app.inject({
      method: 'GET',
      url: `/api/media/${photoAId}/thumb/lg`,
      headers: { 'if-none-match': lgEtag },
    });
    assert.equal(lg2.statusCode, 304);
  });

  it('recovers stale orphan chunked upload dirs without 503 and supports concurrent /chunked/init', async () => {
    const chunksRoot = path.join(cfg.tmpDir, 'chunks');
    const staleOrphan = path.join(chunksRoot, 'stale-orphan-dir');
    await fsPromises.mkdir(staleOrphan, { recursive: true });
    const oldTime = new Date(Date.now() - 120_000);
    await fsPromises.utimes(staleOrphan, oldTime, oldTime);

    // Fire 5 concurrent /chunked/init calls simultaneously
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        app.inject({
          method: 'POST',
          url: '/api/import/chunked/init',
          payload: {
            filename: `concurrent_${idx}.jpg`,
            fileSize: 4096,
            chunkSize: 4096,
            totalChunks: 1,
            libraryId: libId,
          },
        }),
      ),
    );
    for (const r of responses) {
      assert.equal(r.statusCode, 200, `expected 200, got ${r.statusCode}: ${r.body}`);
    }
    assert.equal(fs.existsSync(staleOrphan), false, 'stale >60s orphan dir should be cleaned up');
  });

  it('bypasses >24h stale .tmp files in auto-ingest and updates ingest_watchers when target folder is renamed', async () => {
    const createWatcher = await app.inject({
      method: 'POST',
      url: '/api/ingest/watchers',
      payload: {
        name: '测试收件箱',
        sourcePath: inboxDir,
        targetLibraryId: libId,
        targetFolderPath: 'ImportTarget',
        structureMode: 'flat',
        duplicateAction: 'keep',
        autoIndexAi: false,
        enabled: true,
      },
    });
    assert.equal(createWatcher.statusCode, 201);
    const watcherId = createWatcher.json().watcher.id as number;

    // Rename target folder album -> watcher's target_folder_path must follow automatically
    const renameRes = await app.inject({
      method: 'POST',
      url: '/api/folder-albums/rename',
      payload: { libraryId: libId, folderPath: 'ImportTarget', newName: 'ImportRenamed' },
    });
    assert.equal(renameRes.statusCode, 200);
    const updatedRow = db
      .prepare('SELECT target_folder_path FROM ingest_watchers WHERE id = ?')
      .get(watcherId) as { target_folder_path: string };
    assert.equal(updatedRow.target_folder_path, 'ImportRenamed');

    // Place a >24h stale .tmp leftover alongside a fresh photo and trigger run
    const staleTmp = path.join(inboxDir, 'abandoned_sync.tmp');
    await fsPromises.writeFile(staleTmp, 'partial');
    const ancient = new Date(Date.now() - 26 * 3600_000);
    await fsPromises.utimes(staleTmp, ancient, ancient);

    await createJpeg(path.join(inboxDir, 'fresh_arrival.jpg'), { r: 180, g: 120, b: 40 }, 300, 200);

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(runRes.statusCode, 200);
    assert.equal(runRes.json().importedCount, 1);
    // The next case requires a quiescent catalog. Finish the previous import's
    // background writes before taking a snapshot, without retrying a failed merge.
    await autoIngest.stopAll();
    await scanner.processPendingThumbnails();
    assert.equal(
      fs.existsSync(path.join(libDir, 'ImportRenamed', 'fresh_arrival.jpg')),
      true,
    );
  });

  it('restoring case-mismatched excluded folder onto an existing locked folder never causes duplicate-rule 503 lockout', async () => {
    // Vault is currently locked in DB under 'Vault'. Create a backup whose folder_privacy marks 'vault' (lowercase) as excluded.
    const createBak = await app.inject({
      method: 'POST',
      url: '/api/backup/create',
      payload: {},
    });
    assert.equal(createBak.statusCode, 200);
    const bakName = createBak.json().backup.filename as string;

    // Modify extracted DB to have lowercase 'vault' excluded, re-zip, and restore
    const extracted = path.join(rootDir, 'case-conflict-src.db');
    await extractZipEntryToFile(
      path.join(cfg.backupsDir, bakName),
      'lumina-v5.db',
      extracted,
    );
    const tmpDb = openDatabase(extracted);
    try {
      tmpDb.prepare('DELETE FROM folder_privacy').run();
      tmpDb
        .prepare(
          'INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, lock_updated_at, updated_at) VALUES (?, ?, 1, NULL, NULL, ?)',
        )
        .run(libId, 'vault', new Date().toISOString());
    } finally {
      tmpDb.close();
    }

    const { ZipArchive } = await import('archiver');
    const { finished } = await import('node:stream/promises');
    const conflictZipPath = path.join(cfg.backupsDir, 'case-conflict-restore.zip');
    const out = fs.createWriteStream(conflictZipPath);
    const done = finished(out);
    const zip = new ZipArchive();
    zip.pipe(out);
    zip.file(extracted, { name: 'lumina-v5.db' });
    await zip.finalize();
    await done;
    await fsPromises.rm(extracted, { force: true });

    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/backup/restore',
      payload: { filename: 'case-conflict-restore.zip', confirm: true, planId: await backupPlan(app,'case-conflict-restore.zip') },
    });
    assert.equal(restoreRes.statusCode, 200, restoreRes.body);

    // Must still be able to unlock Vault without hitting 503 duplicate-rule conflict!
    const unlockAfterRestore = await app.inject({
      method: 'POST',
      url: '/api/folder-privacy/unlock',
      payload: { libraryId: libId, folderPath: 'Vault', passcode: 'vault-pass-99' },
    });
    assert.equal(unlockAfterRestore.statusCode, 200);

    if (isCaseInsensitiveDirectory(libDir)) {
      const ruleRows = db
        .prepare('SELECT folder_path, is_excluded, lock_passcode_hash FROM folder_privacy WHERE library_id = ?')
        .all(libId) as Array<{ folder_path: string; is_excluded: number; lock_passcode_hash: string | null }>;
      assert.equal(ruleRows.length, 1, 'should merge into canonical Vault row instead of inserting duplicate case variant');
      assert.equal(ruleRows[0].is_excluded, 1);
      assert.ok(ruleRows[0].lock_passcode_hash, 'existing lock must be preserved');
    }
  });

  it('rejects a dimension change without losing previously indexed photos', () => {
    const index = new VectorIndex();
    index.upsert(1, new Float32Array([1, 0]));
    assert.throws(() => index.upsert(2, new Float32Array([0, 1, 0])), RangeError);
    assert.equal(index.getVector(1)?.length, 2);
    assert.equal(index.getVector(2), null);
  });

  it('VectorIndex min-heap matches exact top-K cosine order with allowedLibraryIds and deniedMediaIds filters', () => {
    const idx = new VectorIndex();
    const query = new Float32Array([1, 0, 0, 0]);
    const scores = [0.2, 0.95, 0.6, 0.88, 0.1, 0.99, 0.75, 0.5];
    for (let i = 0; i < scores.length; i++) {
      const s = scores[i];
      const rem = Math.sqrt(Math.max(0, 1 - s * s));
      const lib = i % 2 === 0 ? 1 : 2;
      idx.upsert(100 + i, new Float32Array([s, rem, 0, 0]), lib);
    }

    // Filter: only library 2 (odd indices: 1->0.95, 3->0.88, 5->0.99, 7->0.5) and deny id 105 (0.99)
    const allowedLibs = new Set([2]);
    const deniedIds = new Set([105]);
    assert.equal(idx.countMatching(allowedLibs, deniedIds), 3);

    const hits = idx.search(query, 2, 0.5, undefined, null, {
      allowedLibraryIds: allowedLibs,
      deniedMediaIds: deniedIds,
    });
    assert.deepEqual(
      hits.map((h) => h.mediaId),
      [101, 103],
    );
    assert.ok(hits[0].score > hits[1].score);
    assert.ok(Math.abs(hits[0].score - 0.95) < 1e-5);
    assert.ok(Math.abs(hits[1].score - 0.88) < 1e-5);
  });

  it('VectorIndex Int8 scalar quantization cuts RAM ~4x while preserving >0.998 cosine fidelity on 768-dim embeddings', () => {
    const dim = 768;
    const count = 512;
    const idx = new VectorIndex();
    const originals: Float32Array[] = [];
    // Deterministic PRNG for reproducible 768-dim unit vectors
    let seed = 1337;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0xffffffff - 0.5;
    };

    for (let i = 0; i < count; i++) {
      const raw = new Float32Array(dim);
      for (let j = 0; j < dim; j++) raw[j] = nextRand();
      const unit = l2Normalize(raw);
      originals.push(unit);
      idx.upsert(i + 1, unit, 1);
    }

    const float32Bytes = count * dim * 4;
    const memBytes = idx.getMemoryBytes();
    assert.ok(
      memBytes < float32Bytes * 0.35,
      `expected Int8 index memory (${memBytes}) to be well under 35% of Float32 (${float32Bytes})`,
    );

    const reconstructed = idx.getVector(1);
    assert.ok(reconstructed);
    assert.ok(cosineSimilarity(originals[0], reconstructed) > 0.998);

    // Search with originals[0] must rank id=1 first with cosine ~1.0 and close agreement across top-5
    const hits = idx.search(originals[0], 5);
    assert.equal(hits[0].mediaId, 1);
    assert.ok(hits[0].score > 0.995);
    for (const h of hits) {
      const exact = cosineSimilarity(originals[0], originals[h.mediaId - 1]);
      assert.ok(Math.abs(h.score - exact) < 0.01, `score ${h.score} drifted from exact ${exact}`);
    }
  });

  it('compresses large JSON and /api/timeline/skeleton with br/gzip, preserves weak-ETag 304, and skips WebP sm-batch', async () => {
    // Seed a large notes field so /api/timeline/bucket response easily exceeds 1 KiB
    const longNotes = 'Lumina compression benchmark payload '.repeat(80);
    db.prepare('UPDATE media SET notes = ? WHERE id = ?').run(longNotes, photoAId);

    const brJson = await app.inject({
      method: 'GET',
      url: `/api/media/${photoAId}`,
      headers: { 'accept-encoding': 'br, gzip' },
    });
    assert.equal(brJson.statusCode, 200);
    assert.equal(brJson.headers['content-encoding'], 'br');
    assert.match(String(brJson.headers.vary ?? ''), /accept-encoding/i);
    const decodedJson = JSON.parse(zlib.brotliDecompressSync(brJson.rawPayload).toString('utf8'));
    assert.equal(decodedJson.notes, longNotes);

    const gzJson = await app.inject({
      method: 'GET',
      url: `/api/media/${photoAId}`,
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(gzJson.statusCode, 200);
    assert.equal(gzJson.headers['content-encoding'], 'gzip');
    const decodedGz = JSON.parse(zlib.gunzipSync(gzJson.rawPayload).toString('utf8'));
    assert.equal(decodedGz.notes, longNotes);

    // Insert enough lightweight synthetic rows to make /api/timeline/skeleton > 1 KiB, then verify br + W/ ETag 304
    const ins = db.prepare(
      `INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
        file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, time_source, width, height, thumb_ready, created_at, updated_at)
       VALUES (?, ?, '', ?, '.jpg', 'photo', 'image/jpeg', 100, 1000, '2025-07-10T00:00:00.000Z', 1752105600000, '2025-07', '2025-07-10', 'mtime', 400, 300, 1, 'now', 'now')`,
    );
    const syntheticIds: number[] = [];
    for (let i = 0; i < 250; i++) {
      syntheticIds.push(Number(ins.run(libId, `synth_${i}.jpg`, `synth_${i}.jpg`).lastInsertRowid));
    }
    try {
      const skelBr = await app.inject({
        method: 'GET',
        url: '/api/timeline/skeleton',
        headers: { 'accept-encoding': 'br' },
      });
      assert.equal(skelBr.statusCode, 200);
      assert.equal(skelBr.headers['content-encoding'], 'br');
      const weakEtag = String(skelBr.headers.etag ?? '');
      assert.ok(weakEtag.startsWith('W/"skel-'), `expected weak ETag, got ${weakEtag}`);

      // Sending weak ETag back must still return 304 Not Modified
      const skel304 = await app.inject({
        method: 'GET',
        url: '/api/timeline/skeleton',
        headers: { 'accept-encoding': 'br', 'if-none-match': weakEtag },
      });
      assert.equal(skel304.statusCode, 304);
    } finally {
      db.prepare(`DELETE FROM media WHERE id IN (${syntheticIds.map(() => '?').join(',')})`).run(...syntheticIds);
    }

    // Binary WebP sm-batch must NOT be re-compressed
    const smBatch = await app.inject({
      method: 'GET',
      url: `/api/media/thumbs/sm-batch?ids=${photoAId}`,
      headers: { 'accept-encoding': 'br, gzip' },
    });
    assert.equal(smBatch.statusCode, 200);
    assert.equal(smBatch.headers['content-encoding'], undefined);
  });
});
