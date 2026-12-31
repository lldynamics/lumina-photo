import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { AutoIngestManager } from '../src/media/autoIngest.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { TRANSFER_QUEUE } from '../src/media/transferIngest.js';
import { signTransfer } from '../../mobile/nas/transferSigning.mjs';
import { receiverTarget } from '../src/media/receiverSetup.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { diskSpace, DISK_RESERVE as GiB } from '../src/services/diskSpace.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { recordTransfer } from '../src/transferHistory.js';
import { buildApp as buildOwnerApp } from './fixtures/ownerApp.js';

const execFileAsync = promisify(execFile);

after(() => exiftool.end());

async function makeTinyMov(destPath: string): Promise<void> {
  await execFileAsync(FFMPEG_BIN, [
    '-y', '-f', 'lavfi', '-i', 'color=c=teal:s=160x120:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', destPath,
  ]);
}

async function createFixture(t: TestContext) {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-backup-cleanup-'));
  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  const inboxDir = path.join(root, 'inbox');
  const sdDir = path.join(root, 'sd-card');
  const trashDir = path.join(root, 'trash');
  await Promise.all([libDir, inboxDir, sdDir, trashDir].map((d) => fsPromises.mkdir(d, { recursive: true })));

  const priorTrash = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = trashDir;
  t.after(() => {
    if (priorTrash === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = priorTrash;
  });

  const cfg = createConfig({ dataDir, port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const autoIngest = new AutoIngestManager(db, cfg, scanner, {
    settleDelayMs: 50,
    minFileAgeMs: 0,
    awaitWriteStabilityMs: 10,
  });
  const lan = new LanDiscoveryService();
  const app = await buildOwnerApp(cfg, db, scanner, lan, undefined, autoIngest);

  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
    await fsPromises.rm(root, { recursive: true, force: true });
  });

  const libRes = await app.inject({
    method: 'POST',
    url: '/api/libraries',
    payload: { rootPath: libDir, name: 'Main' },
  });
  assert.equal(libRes.statusCode, 201);
  const libraryId = libRes.json().library.id as number;

  const watcherRes = await app.inject({
    method: 'POST',
    url: '/api/ingest/watchers',
    payload: {
      name: 'iPhone 收件箱',
      sourcePath: inboxDir,
      targetLibraryId: libraryId,
      structureMode: 'flat',
      duplicateAction: 'keep',
      autoIndexAi: false,
      enabled: false,
    },
  });
  assert.equal(watcherRes.statusCode, 201);
  const watcherId = watcherRes.json().watcher.id as number;

  return { root, dataDir, libDir, inboxDir, sdDir, trashDir, cfg, db, scanner, autoIngest, app, libraryId, watcherId };
}

test('watcher safe cleanup previews and trashes only verified duplicates, cleans nested retained originals, prunes empty dirs, and protects unbacked/unverified files', async (t) => {
  const { app, libDir, inboxDir, trashDir, watcherId } = await createFixture(t);

  // 1. Import an initial Live Photo pair into the formal library via the watcher
  const livePhotoBuf = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 20, g: 130, b: 220 } } }).jpeg().toBuffer();
  await fsPromises.writeFile(path.join(inboxDir, 'IMG_1001.jpg'), livePhotoBuf);
  await makeTinyMov(path.join(inboxDir, 'IMG_1001.mov'));
  const liveMovBuf = await fsPromises.readFile(path.join(inboxDir, 'IMG_1001.mov'));

  const firstRun = await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/run` });
  assert.equal(firstRun.statusCode, 200);
  assert.equal(firstRun.json().importedCount, 1);

  // 2. Populate inbox with:
  //    - verified duplicate Live Photo pair (kept because duplicateAction = 'keep')
  //    - unbacked new photo (must be preserved)
  //    - non-media sidecar text file (must be preserved)
  //    - nested retained original whose copy IS in library (must be cleaned)
  //    - unverified retained original with NO library copy (must be preserved)
  //    - nested empty directory (must be pruned)
  const dupSub = path.join(inboxDir, 'dup-sub');
  await fsPromises.mkdir(dupSub, { recursive: true });
  await fsPromises.writeFile(path.join(dupSub, 'IMG_1001.jpg'), livePhotoBuf);
  await fsPromises.writeFile(path.join(dupSub, 'IMG_1001.mov'), liveMovBuf);

  // Trigger a watcher run first so ingest_kept_duplicates records the kept duplicate
  const dupRun = await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/run` });
  assert.equal(dupRun.statusCode, 200);
  assert.equal(dupRun.json().duplicateCount, 1);
  assert.equal(dupRun.json().watcher.keptDuplicateCount, 1);

  const unbackedBuf = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 210, g: 50, b: 60 } } }).jpeg().toBuffer();
  const unbackedPath = path.join(inboxDir, 'NEW_9001.jpg');
  await fsPromises.writeFile(unbackedPath, unbackedBuf);

  const notePath = path.join(inboxDir, 'readme.txt');
  await fsPromises.writeFile(notePath, 'keep me');

  const nestedRetained = path.join(inboxDir, '.lumina-retained-original-outer', '.lumina-retained-original-inner');
  await fsPromises.mkdir(nestedRetained, { recursive: true });
  await fsPromises.writeFile(path.join(nestedRetained, 'IMG_1001.jpg'), livePhotoBuf);

  const orphanRetainedDir = path.join(inboxDir, '.lumina-retained-original-orphan');
  await fsPromises.mkdir(orphanRetainedDir, { recursive: true });
  const orphanRetainedFile = path.join(orphanRetainedDir, 'ORPHAN.jpg');
  await fsPromises.writeFile(orphanRetainedFile, unbackedBuf);

  const emptySub = path.join(inboxDir, 'empty-parent', 'empty-child');
  await fsPromises.mkdir(emptySub, { recursive: true });

  // 3. Preview cleanup
  const previewRes = await app.inject({
    method: 'POST',
    url: `/api/ingest/watchers/${watcherId}/cleanup/preview`,
  });
  assert.equal(previewRes.statusCode, 200, previewRes.body);
  assert.equal(previewRes.headers['cache-control'], 'private, no-store');
  const preview = previewRes.json();
  assert.equal(preview.blockedByActiveTransfer, false);
  assert.equal(preview.verifiedDuplicateCount, 1);
  assert.equal(preview.verifiedDuplicates.length, 1);
  assert.equal(preview.verifiedDuplicates[0].isLivePhoto, true);
  assert.equal(preview.unbackedMediaCount, 1);
  assert.equal(preview.verifiedRetainedCount, 1);
  assert.equal(preview.unverifiedRetainedCount, 1);
  assert.equal(preview.emptyDirCount, 2);
  assert.equal(preview.otherFileCount, 1);

  // 4. Reject cleanup without confirm: true or with all options false
  assert.equal(
    (await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/cleanup`, payload: {} })).statusCode,
    400,
  );
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/cleanup`,
      payload: { confirm: true, cleanDuplicates: false, cleanRetained: false, pruneEmptyDirs: false },
    })).statusCode,
    400,
  );

  // 5. Execute safe cleanup
  const cleanRes = await app.inject({
    method: 'POST',
    url: `/api/ingest/watchers/${watcherId}/cleanup`,
    payload: { planId: preview.planId, confirm: true, cleanDuplicates: true, cleanRetained: true, pruneEmptyDirs: true },
  });
  assert.equal(cleanRes.statusCode, 200, cleanRes.body);
  const cleaned = cleanRes.json();
  assert.equal(cleaned.trashedDuplicateCount, 1);
  assert.equal(cleaned.cleanedRetainedCount, 1);
  assert.equal(cleaned.unverifiedRetainedCount, 1);
  assert.equal(cleaned.removedEmptyDirCount, 2, 'only previewed empty directories may be pruned');
  assert.ok(fs.existsSync(path.join(inboxDir, 'dup-sub')), 'newly empty directories require another preview');
  assert.equal(cleaned.errorCount, 0, JSON.stringify(cleaned.errors));
  assert.equal(cleaned.watcher.keptDuplicateCount, 0);

  // Verified Live Photo pair moved to OS Trash
  const trashedNames = await fsPromises.readdir(trashDir);
  assert.ok(trashedNames.includes('IMG_1001.jpg'));
  assert.ok(trashedNames.includes('IMG_1001.mov'));

  // Preserved files remain untouched
  assert.deepEqual(await fsPromises.readFile(unbackedPath), unbackedBuf);
  assert.equal(await fsPromises.readFile(notePath, 'utf8'), 'keep me');
  assert.deepEqual(await fsPromises.readFile(orphanRetainedFile), unbackedBuf);
  // Formal library original intact
  assert.deepEqual(await fsPromises.readFile(path.join(libDir, 'IMG_1001.jpg')), livePhotoBuf);
  // Nested verified retained dir and empty dirs removed
  assert.equal(fs.existsSync(path.join(inboxDir, '.lumina-retained-original-outer')), false);
  assert.equal(fs.existsSync(path.join(inboxDir, 'empty-parent')), false);
  const next = (await app.inject({method:'POST', url:`/api/ingest/watchers/${watcherId}/cleanup/preview`})).json();
  assert.equal(next.emptyDirCount, 1);
  const prune = await app.inject({method:'POST', url:`/api/ingest/watchers/${watcherId}/cleanup`,
    payload:{confirm:true, planId:next.planId, cleanDuplicates:false, cleanRetained:false, pruneEmptyDirs:true}});
  assert.equal(prune.json().removedEmptyDirCount, 1);
  assert.equal(fs.existsSync(dupSub), false);
});

test('cleanup blocks on active transfer temp files or pending .lumina-transfer requests and double-checks library copies before trashing', async (t) => {
  const { app, libDir, inboxDir, trashDir, watcherId } = await createFixture(t);

  const buf = await sharp({ create: { width: 48, height: 36, channels: 3, background: 'purple' } }).jpeg().toBuffer();
  await fsPromises.writeFile(path.join(inboxDir, 'A.jpg'), buf);
  assert.equal((await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/run` })).json().importedCount, 1);

  // Place duplicate back in inbox
  const dupPath = path.join(inboxDir, 'A_dup.jpg');
  await fsPromises.writeFile(dupPath, buf);

  // Active temp file blocks cleanup
  const before0 = (await app.inject({method:'POST',url:`/api/ingest/watchers/${watcherId}/cleanup/preview`})).json().planId;
  assert.ok(before0);
  const deep = path.join(inboxDir, ...Array(12).fill('deep'));
  await fsPromises.mkdir(deep, { recursive: true });
  const tempFile = path.join(deep, '.lumina-export-123456');
  await fsPromises.writeFile(tempFile, 'writing');
  const blockedPreview = (await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/cleanup/preview` })).json();
  assert.equal(blockedPreview.blockedByActiveTransfer, true);
  assert.equal(
    (await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/cleanup`, payload: { confirm: true, planId: before0 } })).statusCode,
    409,
  );
  assert.equal(fs.existsSync(dupPath), true);
  await fsPromises.unlink(tempFile);

  // Pending .lumina-transfer handoff request blocks cleanup
  const before1 = (await app.inject({method:'POST',url:`/api/ingest/watchers/${watcherId}/cleanup/preview`})).json().planId;
  assert.ok(before1);
  const queueDir = path.join(inboxDir, TRANSFER_QUEUE);
  await fsPromises.mkdir(queueDir, { recursive: true });
  const reqFile = path.join(queueDir, `${'a'.repeat(64)}-${randomUUID()}.json`);
  await fsPromises.writeFile(reqFile, '{}');
  const queuePreview = (await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/cleanup/preview` })).json();
  assert.equal(queuePreview.blockedByActiveTransfer, true);
  assert.equal(queuePreview.pendingTransferRequests, 1);
  assert.equal(
    (await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/cleanup`, payload: { confirm: true, planId: before1 } })).statusCode,
    409,
  );
  await fsPromises.unlink(reqFile);

  const planId = (await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/cleanup/preview` })).json().planId;
  assert.ok(planId);
  // Tamper with the formal library copy: cleanup must refuse to trash dupPath
  await fsPromises.writeFile(path.join(libDir, 'A.jpg'), 'corrupted-bytes');
  const cleanAfterTamper = await app.inject({
    method: 'POST',
    url: `/api/ingest/watchers/${watcherId}/cleanup`,
    payload: { planId, confirm: true, cleanDuplicates: true, cleanRetained: false, pruneEmptyDirs: false },
  });
  assert.equal(cleanAfterTamper.statusCode, 200);
  assert.equal(cleanAfterTamper.json().trashedDuplicateCount, 0);
  assert.deepEqual(await fsPromises.readFile(dupPath), buf);
  assert.deepEqual(await fsPromises.readdir(trashDir), []);
});

test('zero-media runWatcherNow cleans leftover retained originals, metadata-only iPhone handoff reports sync status, and cancel works under low space', async (t) => {
  const { app, inboxDir, watcherId, cfg, db, autoIngest } = await createFixture(t);
  const previousKey = process.env.LUMINA_TRANSFER_INBOX_KEY;
  process.env.LUMINA_TRANSFER_INBOX_KEY = randomUUID();
  t.after(() => {
    if (previousKey === undefined) delete process.env.LUMINA_TRANSFER_INBOX_KEY;
    else process.env.LUMINA_TRANSFER_INBOX_KEY = previousKey;
  });

  const imgBuf = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'orange' } }).jpeg().toBuffer();
  const sha = createHash('sha256').update(imgBuf).digest('hex');
  const receiptId = createHash('sha256').update('meta-sync-test').digest('hex');
  const queueDir = path.join(inboxDir, TRANSFER_QUEUE);
  await fsPromises.mkdir(queueDir, { recursive: true });

  const enqueue = async (albumPaths: string[], metadataOnly = false) => {
    const requestId = randomUUID();
    const name = `${receiptId}-${requestId}.json`;
    await fsPromises.writeFile(
      path.join(queueDir, name),
      JSON.stringify(signTransfer('delivery',{
        targetLabel:receiverTarget(autoIngest.getWatcher(watcherId)!),
        metadataOnly,
        receiptId,
        requestId,
        deviceId: 'iphone-1',
        deviceName: 'My iPhone',
        albumPaths,
        favorite: true,
        backupVerified: true,
        syntheticOnly: false,
        resources: [{ role: 'photo', sha256: sha, bytes: imgBuf.length }],
        exportedPaths: ['SYNC_1.jpg'],
      })),
    );
    return name;
  };

  await fsPromises.writeFile(path.join(inboxDir, 'SYNC_1.jpg'), imgBuf);
  await enqueue(['旅行/2026']);
  const first = await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/run` });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().importedCount, 1);

  // Metadata-only iPhone update with 0 media files in inbox should NOT report '收件箱为空'
  await enqueue(['旅行/2026', '精选'],true);
  const metaOnly = await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/run` });
  assert.equal(metaOnly.statusCode, 200);
  assert.equal(metaOnly.json().importedCount, 0);
  assert.match(metaOnly.json().watcher.lastStatus ?? '', /同步/);

  // Orphaned retained original with 0 regular media files in inbox is still cleaned by runWatcherNow
  const leftoverDir = path.join(inboxDir, '.lumina-retained-original-leftover');
  await fsPromises.mkdir(leftoverDir, { recursive: true });
  await fsPromises.writeFile(path.join(leftoverDir, 'SYNC_1.jpg'), imgBuf);
  const cleanLeftover = await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/run` });
  assert.equal(cleanLeftover.statusCode, 200);
  assert.equal(cleanLeftover.json().cleanedRetainedCount, 1);
  assert.equal(fs.existsSync(leftoverDir), false);
  assert.match(cleanLeftover.json().watcher.lastStatus ?? '', /清理留底/);

  // Cancel endpoint works even when disk space is blocked (LOW_SPACE_EXCEPTIONS)
  const space = diskSpace(cfg);
  t.mock.method(fsPromises, 'statfs', async (_dir: string, opts?: { bigint?: boolean }) =>
    opts?.bigint ? { bavail: 0n, bsize: 1n } : { bavail: 0, bsize: 1 },
  );
  await space.check(true);
  assert.equal(space.blocked, true);
  const cancelRes = await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/cancel` });
  assert.equal(cancelRes.statusCode, 200);
  assert.deepEqual(cancelRes.json(), { ok: true, cancelled: false });

  // Restore disk headroom for clean teardown
  t.mock.restoreAll();
  t.mock.method(fsPromises, 'statfs', async (_dir: string, opts?: { bigint?: boolean }) =>
    opts?.bigint ? { bavail: BigInt(4 * GiB), bsize: 1n } : { bavail: 4 * GiB, bsize: 1 },
  );
  await space.check(true);
  assert.ok(db.prepare("SELECT backup_verified FROM transfer_history WHERE source='iphone'").get()?.backup_verified === 1);
});

test('local/SD card safe cleanup after copy import verifies backups, enforces guards, and supports move duplicateAction=trash', async (t) => {
  const { app, libDir, inboxDir, sdDir, trashDir, libraryId } = await createFixture(t);

  const backedBuf = await sharp({ create: { width: 50, height: 40, channels: 3, background: 'teal' } }).jpeg().toBuffer();
  const unbackedBuf = await sharp({ create: { width: 50, height: 40, channels: 3, background: 'gold' } }).jpeg().toBuffer();
  const sub = path.join(sdDir, 'DCIM', '100APPLE');
  await fsPromises.mkdir(sub, { recursive: true });
  await fsPromises.writeFile(path.join(sub, 'CAM_01.jpg'), backedBuf);
  await fsPromises.writeFile(path.join(sub, 'notes.txt'), 'camera note');

  // Copy import CAM_01.jpg into library
  const copyRes = await app.inject({
    method: 'POST',
    url: '/api/import/local/execute',
    payload: {
      sourcePath: sdDir,
      targetLibraryId: libraryId,
      targetFolderPath: '',
      structureMode: 'flat',
      transferMode: 'copy',
      skipDuplicates: true,
    },
  });
  assert.equal(copyRes.statusCode, 200, copyRes.body);
  assert.equal(copyRes.json().importedCount, 1);

  // Add a second unbacked photo onto the SD card
  await fsPromises.writeFile(path.join(sub, 'CAM_02.jpg'), unbackedBuf);

  // Guard checks: non-string sourcePath (400), library overlap (403), watcher overlap (409), missing confirm (400)
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/import/local/cleanup/preview', payload: { sourcePath: 123 } })).statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/import/local/cleanup/preview', payload: { sourcePath: libDir } })).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/import/local/cleanup/preview', payload: { sourcePath: inboxDir } })).statusCode,
    409,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/import/local/cleanup', payload: { sourcePath: sdDir } })).statusCode,
    400,
  );

  // Preview local SD cleanup
  const prevRes = await app.inject({
    method: 'POST',
    url: '/api/import/local/cleanup/preview',
    payload: { sourcePath: sdDir },
  });
  assert.equal(prevRes.statusCode, 200, prevRes.body);
  const prev = prevRes.json();
  assert.equal(prev.verifiedDuplicateCount, 1);
  assert.equal(prev.unbackedMediaCount, 1);
  assert.equal(prev.otherFileCount, 1);

  // Execute local SD cleanup: only CAM_01.jpg moves to trash; CAM_02.jpg and notes.txt remain
  await fsPromises.copyFile(path.join(sub, 'CAM_01.jpg'), path.join(sub, 'late.jpg'));
  const execRes = await app.inject({
    method: 'POST',
    url: '/api/import/local/cleanup',
    payload: { sourcePath: sdDir, planId: prev.planId, confirm: true, cleanDuplicates: true, cleanRetained: true, pruneEmptyDirs: true },
  });
  assert.equal(execRes.statusCode, 200, execRes.body);
  assert.equal(execRes.json().trashedDuplicateCount, 1);
  assert.ok(fs.existsSync(path.join(sub, 'late.jpg')));
  assert.equal((await app.inject({method:'POST', url:'/api/import/local/cleanup',
    payload:{sourcePath:sdDir,confirm:true,planId:prev.planId}})).statusCode,409);
  await fsPromises.unlink(path.join(sub, 'late.jpg'));
  assert.equal(fs.existsSync(path.join(sub, 'CAM_01.jpg')), false);
  assert.equal(fs.existsSync(path.join(sub, 'CAM_02.jpg')), true);
  assert.equal(fs.existsSync(path.join(sub, 'notes.txt')), true);
  assert.ok((await fsPromises.readdir(trashDir)).includes('CAM_01.jpg'));

  // Local move import with duplicateAction: 'trash'
  const dupForMove = path.join(sub, 'CAM_01_again.jpg');
  await fsPromises.writeFile(dupForMove, backedBuf);
  const moveRes = await app.inject({
    method: 'POST',
    url: '/api/import/local/execute',
    payload: {
      sourcePath: sdDir,
      targetLibraryId: libraryId,
      targetFolderPath: '',
      structureMode: 'flat',
      transferMode: 'move',
      skipDuplicates: true,
      duplicateAction: 'trash',
    },
  });
  assert.equal(moveRes.statusCode, 200, moveRes.body);
  assert.equal(moveRes.json().importedCount, 1); // CAM_02.jpg moved
  assert.equal(moveRes.json().duplicateCount, 1); // CAM_01_again.jpg duplicate
  assert.equal(moveRes.json().trashedDuplicateCount, 1);
  assert.equal(fs.existsSync(dupForMove), false);
});

test('transfer history supports status/backup filters, enriched device aggregates, and denies non-admin access to cleanup routes', async (t) => {
  const { app, db, libraryId, watcherId, sdDir } = await createFixture(t);

  recordTransfer(db, {
    source: 'iphone', deviceId: 'dev-a', deviceName: 'iPhone 16', status: 'success',
    importedCount: 3, duplicateCount: 1, errorCount: 0, bytes: 3000, receiptId: 'r1', backupVerified: true,
  });
  recordTransfer(db, {
    source: 'iphone', deviceId: 'dev-a', deviceName: 'iPhone 16', status: 'success',
    importedCount: 2, duplicateCount: 0, errorCount: 0, bytes: 2000, receiptId: 'r2', backupVerified: false,
  });
  recordTransfer(db, {
    source: 'iphone', deviceId: 'dev-a', deviceName: 'iPhone 16', status: 'failed',
    importedCount: 0, duplicateCount: 0, errorCount: 1, bytes: 0, receiptId: 'r3', backupVerified: false,
  });

  const allRes = await app.inject('/api/import/history?source=iphone');
  assert.equal(allRes.statusCode, 200);
  const allBody = allRes.json();
  assert.equal(allBody.entries.length, 3);
  assert.equal(allBody.devices.length, 1);
  assert.equal(allBody.devices[0].imported, 5);
  assert.equal(allBody.devices[0].duplicates, 1);
  assert.equal(allBody.devices[0].bytes, 5000);
  assert.equal(allBody.devices[0].verifiedCount, 1);
  assert.equal(allBody.devices[0].unverifiedCount, 1);

  assert.equal((await app.inject('/api/import/history?backup=verified')).json().entries.length, 1);
  assert.equal((await app.inject('/api/import/history?backup=unverified')).json().entries.length, 1);
  assert.equal((await app.inject('/api/import/history?status=failed')).json().entries.length, 1);
  assert.equal((await app.inject('/api/import/history?status=invalid')).statusCode, 400);
  assert.equal((await app.inject('/api/import/history?backup=invalid')).statusCode, 400);

  // Member cannot call watcher or local cleanup routes
  await app.inject({ method: 'POST', url: '/api/auth/passcode', payload: { newPasscode: 'AdminPass123', requireOnLoopback: false } });
  const createMem = await app.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'mem_clean', displayName: 'Member', role: 'member', passcode: 'MemberPass123', allowedLibraryIds: [libraryId] },
  });
  assert.equal(createMem.statusCode, 201);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'mem_clean', passcode: 'MemberPass123' } });
  const cookie = login.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

  for (const req of [
    { method: 'POST' as const, url: `/api/ingest/watchers/${watcherId}/cleanup/preview` },
    { method: 'POST' as const, url: `/api/ingest/watchers/${watcherId}/cleanup`, payload: { confirm: true } },
    { method: 'POST' as const, url: `/api/ingest/watchers/${watcherId}/cancel` },
    { method: 'POST' as const, url: '/api/import/local/cleanup/preview', payload: { sourcePath: sdDir } },
    { method: 'POST' as const, url: '/api/import/local/cleanup', payload: { sourcePath: sdDir, confirm: true } },
  ]) {
    assert.equal((await app.inject({ ...req, headers: { cookie } })).statusCode, 403, `member should be denied ${req.url}`);
  }
});

test('deleting a family owner requires an explicit transfer of the current albums', async t => {
  const { db, app, libDir, libraryId, scanner } = await createFixture(t);
  await sharp({create:{width:32,height:32,channels:3,background:'red'}}).jpeg().toFile(path.join(libDir,'home.jpg'));
  await scanner.queueLibraryScan(libraryId);
  db.exec(`INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at)
    VALUES(23,'member23','Owner','member','test','','');
    INSERT INTO family_albums(id,name,owner) VALUES(1,'Home',23);
    INSERT INTO family_admin_roles(album,role) VALUES(1,'add');
    INSERT INTO family_items SELECT 1,id FROM media;
    INSERT INTO family_events(album,media_id,actor,created_ms,kind,message) SELECT 1,id,0,1,'comment','memory' FROM media;
    INSERT INTO family_polls(album,closes_ms) VALUES(1,9999999999999);
    INSERT INTO family_votes(poll,album,media_id,actor) SELECT 1,1,id,0 FROM media`);
  assert.throws(() => db.exec('DELETE FROM users WHERE id=23'), /移交/);
  const remove = (suffix: string) => app.inject({method:'DELETE', url:'/api/users/23'+suffix});
  assert.equal((await remove('')).statusCode,409);
  assert.deepEqual((await app.inject('/api/users')).json().users[0].ownedAlbumIds,[1]);
  db.exec("INSERT INTO family_albums(id,name,owner) VALUES(2,'Trip',23)");
  assert.equal((await remove('?transferAlbums=1')).statusCode,409);
  assert.equal((await remove('?transferAlbums=1,2')).statusCode,200);
  assert.deepEqual(db.prepare('SELECT owner FROM family_albums').all().map(row => row.owner),[0,0]);
  assert.equal(db.prepare('SELECT * FROM users WHERE id=23').get(),undefined);
  assert.equal(db.prepare('SELECT * FROM family_admin_roles').get(),undefined);
  assert.equal(db.prepare('SELECT actor FROM family_votes').get()?.actor,0);
  assert.equal(db.prepare('SELECT message FROM family_events').get()?.message,'memory');
});

test('a later still can absorb only a movie without family or playback records', async t => {
  const { db, scanner, libraryId, libDir } = await createFixture(t);
  const names = ['family','progress','free'];
  await makeTinyMov(path.join(libDir,'family.mov'));
  for (const name of names.slice(1)) await fsPromises.copyFile(path.join(libDir,'family.mov'), path.join(libDir,name+'.mov'));
  await scanner.queueLibraryScan(libraryId);
  assert.equal(db.prepare("SELECT * FROM media WHERE media_type='video'").all().length,3);
  db.exec(`INSERT INTO family_albums(name,owner) VALUES('Home',0);
    INSERT INTO family_items SELECT 1,id FROM media WHERE filename='family.mov';
    INSERT INTO family_events(album,media_id,actor,created_ms,kind,message) SELECT 1,media_id,0,1,'comment','keep' FROM family_items;
    INSERT INTO mobile_state(account,kind,item,payload,changed_ms)
      SELECT 0,'progress',id,'{"seconds":1}',1 FROM media WHERE filename='progress.mov'`);
  for (const name of names) await sharp({create:{width:40,height:30,channels:3,background:'blue'}}).jpeg().toFile(path.join(libDir,name+'.jpg'));
  await scanner.queueLibraryScan(libraryId);
  assert.equal(db.prepare('SELECT message FROM family_events').get()?.message,'keep');
  assert.equal(db.prepare('SELECT kind FROM mobile_state').get()?.kind,'progress');
  assert.deepEqual(db.prepare("SELECT filename FROM media WHERE media_type='video' ORDER BY filename").all().map(r=>r.filename), ['family.mov','progress.mov']);
  assert.equal(db.prepare("SELECT live_photo_rel_path FROM media WHERE filename='free.jpg'").get()?.live_photo_rel_path,'free.mov');
});

test('full database recovery preserves collaboration and sync and never replaces existing data', async t => {
  const { db, root, dataDir } = await createFixture(t);
  db.exec(`INSERT INTO family_albums(name,owner) VALUES('Trip',0);
    INSERT INTO mobile_state(account,kind,item,payload,changed_ms) VALUES(0,'layout',0,'{}',10)`);
  const snapshot = path.join(root,'snapshot');
  const target = path.join(root,'recovered');
  const run = (...args:string[]) => execFileAsync(process.execPath,[path.resolve('..','scripts','database-snapshot.mjs'),...args]);
  await run('create',dataDir,snapshot);
  await run('verify',snapshot);
  await assert.rejects(run('create',dataDir,snapshot),/EEXIST/);
  await assert.rejects(run('restore',snapshot,dataDir),/EEXIST/);
  await run('restore',snapshot,target);
  const recovered = openDatabase(path.join(target,'lumina.db'));
  try {
    initSchema(recovered);
    assert.equal(recovered.prepare('SELECT name FROM family_albums').get()?.name,'Trip');
    assert.equal(recovered.prepare('SELECT kind FROM mobile_state').get()?.kind,'layout');
    assert.equal(recovered.prepare('SELECT COUNT(*) n FROM ingest_watchers').get()?.n,1);
  } finally { recovered.close(); }
  await fsPromises.appendFile(path.join(snapshot,'lumina.db'),'damage');
  await assert.rejects(run('verify',snapshot),/校验失败/);
});

test('cleanup completion drains the event queued while a watcher was busy', async t => {
  const {db, autoIngest, watcherId} = await createFixture(t);
  db.prepare('UPDATE ingest_watchers SET enabled=1,poll_interval_sec=0 WHERE id=?').run(watcherId);
  const plan = await autoIngest.previewWatcherCleanup(watcherId);
  const task = autoIngest.cleanupWatcherSource(watcherId, { planId:plan.planId, cleanDuplicates:true,cleanRetained:true,pruneEmptyDirs:true });
  autoIngest['scheduleWatcherRun'](watcherId);
  assert.equal(autoIngest['rerunNeeded'].has(watcherId),true);
  await task;
  assert.equal(autoIngest['rerunNeeded'].has(watcherId),false);
  assert.equal(autoIngest['debounceTimers'].has(watcherId),true);
});

test('cancelled local imports keep committed counts without creating a success in transfer history', async t => {
  const {app,sdDir,libraryId,cfg,db} = await createFixture(t);
  for (const background of ['red','blue','green','tan']) {
    await sharp({create:{width:24,height:24,channels:3,background}}).jpeg().toFile(path.join(sdDir,background+'.jpg'));
  }
  const space = diskSpace(cfg);
  const check = space.check.bind(space);
  const count = () => Number(db.prepare('SELECT count(*) n FROM media').get()!.n);
  let jobUrl = '';
  let cancelled = false;
  t.mock.method(space, 'check', async (force?:boolean) => {
    if (jobUrl && !cancelled && count() === 1) {
      cancelled = true;
      const cancel = await app.inject({method:'POST',url:jobUrl+'/cancel'});
      assert.equal(cancel.statusCode,200,cancel.body);
    }
    return check(force);
  });
  const start = await app.inject({method:'POST',url:'/api/import/local/start',payload:{
    sourcePath:sdDir,targetLibraryId:libraryId,transferMode:'copy',
  }});
  assert.equal(start.statusCode,202,start.body);
  jobUrl = '/api/import/local/jobs/' + start.json().jobId;
  let job = start.json();
  for (let i=0; i<500 && job.status === 'running'; i++) {
    await new Promise(resolve=>setTimeout(resolve,20));
    job = (await app.inject(jobUrl)).json();
  }
  assert.equal(job.status,'cancelled');
  assert.equal(job.total,4);
  assert.equal(job.importedCount,1);
  assert.equal(job.importedCount,count());
  const history = (await app.inject('/api/import/history?status=cancelled&source=local')).json();
  assert.equal(history.entries.length,1);
  assert.equal(history.entries[0].status,'cancelled');
  assert.equal(history.entries[0].imported,job.importedCount);
  assert.equal(history.entries[0].errors,0);
  assert.equal(history.devices[0].lastSuccess,null);
  assert.equal((await app.inject('/api/import/history?status=success&source=local')).json().entries.length,0);
});

test('shutdown waits for the active import to release its source and prevents a new move', async t => {
  const {app,sdDir,libraryId} = await createFixture(t);
  await fsPromises.writeFile(path.join(sdDir,'keep.jpg'),'synthetic');
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const stat = fsPromises.stat;
  t.mock.method(fsPromises,'stat',async (p:string, ...rest:[]) => {
    if (p === sdDir) { started.resolve(); await gate.promise; }
    return stat(p,...rest);
  });
  const job = await app.inject({method:'POST',url:'/api/import/local/start',payload:{
    sourcePath:sdDir,targetLibraryId:libraryId,transferMode:'move',
  }});
  assert.equal(job.statusCode,202,job.body);
  await started.promise;
  let done = false;
  const close = app.close().then(()=>{done=true;});
  await new Promise(resolve=>setTimeout(resolve,30));
  const premature = done;
  gate.resolve();
  await close;
  assert.equal(premature,false);
  assert.equal(await fsPromises.readFile(path.join(sdDir,'keep.jpg'),'utf8'),'synthetic');
});

test('data storage and ancestors of internal cache directories cannot be imported or cleaned', async t => {
  const {app,cfg,libraryId,sdDir} = await createFixture(t);
  cfg.thumbsSmDir = path.join(sdDir,'reserved');
  await fsPromises.mkdir(cfg.thumbsSmDir);
  for (const sourcePath of [cfg.tmpDir,sdDir]) {
    for (const url of ['/api/ingest/watchers','/api/import/local/preview','/api/import/local/cleanup/preview','/api/import/local/execute']) {
      const res = await app.inject({method:'POST',url,payload:{sourcePath,targetLibraryId:libraryId,enabled:false}});
      assert.equal(res.statusCode,403,url+' '+res.body);
    }
  }
});

test('synchronous imports share nested source exclusion, cancellation and shutdown with local jobs', async t => {
  const {app,libraryId,sdDir} = await createFixture(t);
  const nested = path.join(sdDir,'day');
  await fsPromises.mkdir(nested);
  const original = path.join(sdDir,'keep.jpg');
  await fsPromises.writeFile(original,'synthetic');
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const stat = fsPromises.stat;
  t.mock.method(fsPromises,'stat',async (p:string, ...rest:[]) => {
    if (p === sdDir) { started.resolve(); await gate.promise; }
    return stat(p,...rest);
  });
  const request = (op:string,sourcePath:string) => app.inject({
    method:'POST',url:'/api/import/local/'+op,payload:{sourcePath,targetLibraryId:libraryId,transferMode:'move'},
  });
  const first = request('execute',sdDir).then(r => r.statusCode);
  let closed = false;
  let shutdown: Promise<void> | undefined;
  try {
    await started.promise;
    for (const op of ['execute','start','cleanup/preview']) {
      const response = await request(op,nested);
      assert.equal(response.statusCode,409,op+' '+response.body);
    }
    shutdown = app.close().then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve,30));
    assert.equal(closed,false);
  } finally { gate.resolve(); await shutdown; }
  assert.equal(await first,503);
  assert.equal(await fsPromises.readFile(original,'utf8'),'synthetic');
});

for (const source of ['watcher', 'local']) {
  test(`${source} cleanup rejects replaced sources and unreadable transfer queues`, async t => {
    const { app, inboxDir, sdDir, watcherId } = await createFixture(t);
    const watcher = source === 'watcher';
    const dir = watcher ? inboxDir : sdDir;
    const url = watcher ? `/api/ingest/watchers/${watcherId}/cleanup` : '/api/import/local/cleanup';
    const payload = watcher ? undefined : { sourcePath: dir };
    const preview = () => app.inject({ method: 'POST', url: url + '/preview', payload });
    const execute = (planId: string) => app.inject({
      method: 'POST', url, payload: { ...payload, confirm: true, planId },
    });

    const empty = path.join(dir, 'empty');
    await fsPromises.mkdir(empty);
    const first = (await preview()).json();
    assert.ok(first.planId);
    await fsPromises.rename(dir, dir + '-old');
    await fsPromises.mkdir(empty, { recursive: true });
    assert.equal((await execute(first.planId)).statusCode, 409);
    assert.ok(fs.existsSync(empty));
    if (watcher) {
      // The watcher remains bound to the original directory, even at the same path.
      assert.equal((await preview()).statusCode, 409);
      await fsPromises.rename(dir, dir + '-replacement');
      await fsPromises.rename(dir + '-old', dir);
    }

    const queue = path.join(dir, TRANSFER_QUEUE);
    await fsPromises.mkdir(queue);
    const second = (await preview()).json();
    assert.ok(second.planId);
    const readdir = fsPromises.readdir;
    const mock = t.mock.method(fsPromises, 'readdir', async (p: string, ...args: []) => {
      if (fs.statSync(p).ino === fs.statSync(queue).ino) {
        throw Object.assign(new Error('I/O error'), { code: 'EIO' });
      }
      return readdir(p, ...args);
    });
    try {
      const response = await execute(second.planId);
      assert.equal(response.statusCode, 409, response.body);
      assert.match(response.json().error, /回执/);
      assert.ok(fs.existsSync(empty));
    } finally {
      mock.mock.restore();
    }
  });
}
