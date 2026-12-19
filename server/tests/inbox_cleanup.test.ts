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
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { diskSpace, DISK_RESERVE as GiB } from '../src/services/diskSpace.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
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
  const trashDir = path.join(root, 'trash');
  await Promise.all([libDir, inboxDir, trashDir].map((d) => fsPromises.mkdir(d, { recursive: true })));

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

  return { root, dataDir, libDir, inboxDir, trashDir, cfg, db, scanner, autoIngest, app, libraryId, watcherId };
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
  const { app, inboxDir, watcherId, cfg, db } = await createFixture(t);

  const imgBuf = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'orange' } }).jpeg().toBuffer();
  const sha = createHash('sha256').update(imgBuf).digest('hex');
  const receiptId = createHash('sha256').update('meta-sync-test').digest('hex');
  const queueDir = path.join(inboxDir, TRANSFER_QUEUE);
  await fsPromises.mkdir(queueDir, { recursive: true });

  const enqueue = async (albumPaths: string[]) => {
    const requestId = randomUUID();
    const name = `${receiptId}-${requestId}.json`;
    await fsPromises.writeFile(
      path.join(queueDir, name),
      JSON.stringify({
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
      }),
    );
    return name;
  };

  await fsPromises.writeFile(path.join(inboxDir, 'SYNC_1.jpg'), imgBuf);
  await enqueue(['旅行/2026']);
  const first = await app.inject({ method: 'POST', url: `/api/ingest/watchers/${watcherId}/run` });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().importedCount, 1);

  // Metadata-only iPhone update with 0 media files in inbox should NOT report '收件箱为空'
  await enqueue(['旅行/2026', '精选']);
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

test('unreadable transfer queue stops cleanup and replacing a source at the same path invalidates its plan', async t => {
  const {app, inboxDir, watcherId} = await createFixture(t);
  const url='/api/ingest/watchers/'+watcherId+'/cleanup';
  const preview = async () => (await app.inject({method:'POST',url:url+'/preview'})).json();
  const execute = (planId:string) => app.inject({method:'POST',url,payload:{confirm:true,planId}});
  await fsPromises.mkdir(path.join(inboxDir,'empty'));
  const first = await preview();
  assert.ok(first.planId);
  await fsPromises.rename(inboxDir,inboxDir+'-old');
  await fsPromises.mkdir(path.join(inboxDir,'empty'),{recursive:true});
  assert.equal((await execute(first.planId)).statusCode,409);
  assert.ok(fs.existsSync(path.join(inboxDir,'empty')));
  assert.equal((await app.inject({method:'POST',url:url+'/preview'})).statusCode,409);
  // The watcher remains bound to the original directory, even at the same path.
  await fsPromises.rename(inboxDir,inboxDir+'-replacement');
  await fsPromises.rename(inboxDir+'-old',inboxDir);
  await fsPromises.mkdir(path.join(inboxDir,TRANSFER_QUEUE));
  const second = await preview();
  assert.ok(second.planId);
  const readdir = fsPromises.readdir;
  const mock = t.mock.method(fsPromises,'readdir',async (p:string, ...args:[])=>{
    if (fs.statSync(p).ino === fs.statSync(path.join(inboxDir,TRANSFER_QUEUE)).ino) {
      throw Object.assign(new Error('I/O error'),{code:'EIO'});
    }
    return readdir(p,...args);
  });
  try {
    const response = await execute(second.planId);
    assert.equal(response.statusCode,409,response.body);
    assert.match(response.json().error,/回执/);
    assert.ok(fs.existsSync(path.join(inboxDir,'empty')));
  } finally { mock.mock.restore(); }
});
