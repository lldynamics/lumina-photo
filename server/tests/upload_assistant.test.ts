import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { signTransfer } from '../../mobile/nas/transferSigning.mjs';
import { receiverTarget } from '../src/media/receiverSetup.js';
import { AiManager } from '../src/ai/aiManager.js';
import { buildApp as buildRawApp } from '../src/app.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { AutoIngestManager, isActiveTransferEntry } from '../src/media/autoIngest.js';
import { computeQuickHash, fileIdentity } from '../src/media/hash.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp as buildOwnerApp } from './fixtures/ownerApp.js';

const execFileAsync = promisify(execFile);

after(() => exiftool.end());

async function makeTinyMov(outPath: string): Promise<void> {
  await execFileAsync(FFMPEG_BIN, [
    '-y', '-f', 'lavfi', '-i', 'color=c=navy:s=160x120:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outPath,
  ]);
}

function buildMultipart(
  fields: Array<[string, string]>,
  files: Array<{ name: string; filename: string; contentType: string; content: Buffer }>,
): { boundary: string; payload: Buffer } {
  const boundary = `----LuminaTest${crypto.randomBytes(6).toString('hex')}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of fields) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  for (const f of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
      ),
    );
    chunks.push(f.content);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, payload: Buffer.concat(chunks) };
}

test('upload assistant: Live Photo pre-check dedup, preserve-folders multipart, chunk cancel & fast resume, async local import jobs', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-upload-assist-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  const localSrc = path.join(root, 'sd-card');
  await Promise.all([
    fsPromises.mkdir(path.join(libDir, 'open'), { recursive: true }),
    fsPromises.mkdir(path.join(libDir, 'locked'), { recursive: true }),
    fsPromises.mkdir(path.join(localSrc, 'DCIM', '100APPLE'), { recursive: true }),
  ]);

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const rawApp = await buildRawApp(cfg, db, scanner, lan);
  const ownerApp = await buildOwnerApp(cfg, db, scanner, lan);
  t.after(async () => {
    await ownerApp.close();
    await rawApp.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
  });

  const libRes = await ownerApp.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: libDir, name: 'Main' } });
  assert.equal(libRes.statusCode, 201);
  const libraryId = libRes.json().library.id as number;

  // 1. Seed a Live Photo pair in open/ and another in locked/
  const openPhotoBuf = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'crimson' } }).jpeg().toBuffer();
  const lockedPhotoBuf = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'green' } }).jpeg().toBuffer();
  const openPhotoPath = path.join(libDir, 'open', 'LIVE_001.jpg');
  const openMovPath = path.join(libDir, 'open', 'LIVE_001.mov');
  const lockedPhotoPath = path.join(libDir, 'locked', 'SECRET_001.jpg');
  const lockedMovPath = path.join(libDir, 'locked', 'SECRET_001.mov');
  await fsPromises.writeFile(openPhotoPath, openPhotoBuf);
  await makeTinyMov(openMovPath);
  await fsPromises.writeFile(lockedPhotoPath, lockedPhotoBuf);
  await makeTinyMov(lockedMovPath);
  await scanner.queueLibraryScan(libraryId);

  const lockRes = await ownerApp.inject({
    method: 'PUT',
    url: '/api/folder-privacy/rule',
    payload: { libraryId, folderPath: 'locked', lockAction: 'set', newPasscode: 'pass-9999' },
  });
  assert.equal(lockRes.statusCode, 200);

  const openPhotoStat = await fsPromises.stat(openPhotoPath);
  const openMovStat = await fsPromises.stat(openMovPath);
  const openPhotoQuick = await computeQuickHash(openPhotoPath, openPhotoStat.size);
  const openMovQuick = await computeQuickHash(openMovPath, openMovStat.size);
  const openPhotoFull = (await fileIdentity(openPhotoPath)).hash;
  const openMovFull = (await fileIdentity(openMovPath)).hash;

  const lockedPhotoStat = await fsPromises.stat(lockedPhotoPath);
  const lockedMovStat = await fsPromises.stat(lockedMovPath);
  const lockedPhotoQuick = await computeQuickHash(lockedPhotoPath, lockedPhotoStat.size);
  const lockedMovQuick = await computeQuickHash(lockedMovPath, lockedMovStat.size);
  const lockedPhotoFull = (await fileIdentity(lockedPhotoPath)).hash;
  const lockedMovFull = (await fileIdentity(lockedMovPath)).hash;

  // Stage 1 Live Photo pre-check: returns open Live Photo in needFullHashKeys, hides locked Live Photo
  const liveStage1 = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    payload: {
      libraryId,
      targetFolderPath: 'open',
      items: [
        {
          key: 'live-open',
          filename: 'LIVE_001.jpg',
          fileSize: openPhotoStat.size,
          quickHash: openPhotoQuick,
          liveFileSize: openMovStat.size,
          liveQuickHash: openMovQuick,
        },
        {
          key: 'live-locked',
          filename: 'SECRET_001.jpg',
          fileSize: lockedPhotoStat.size,
          quickHash: lockedPhotoQuick,
          liveFileSize: lockedMovStat.size,
          liveQuickHash: lockedMovQuick,
        },
      ],
    },
  });
  assert.equal(liveStage1.statusCode, 200);
  assert.deepEqual(liveStage1.json(), { duplicates: [], needFullHashKeys: ['live-open'] });

  // Stage 2 Live Photo pre-check: verifies exact photo+motion hash pair, rejects mismatched motion hash
  const liveStage2 = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/check-duplicates',
    payload: {
      libraryId,
      targetFolderPath: 'open',
      items: [
        {
          key: 'live-open',
          filename: 'LIVE_001.jpg',
          fileSize: openPhotoStat.size,
          quickHash: openPhotoQuick,
          fullHash: openPhotoFull,
          liveFileSize: openMovStat.size,
          liveQuickHash: openMovQuick,
          liveFullHash: openMovFull,
        },
        {
          key: 'live-open-wrong-mov',
          filename: 'LIVE_001.jpg',
          fileSize: openPhotoStat.size,
          quickHash: openPhotoQuick,
          fullHash: openPhotoFull,
          liveFileSize: openMovStat.size,
          liveQuickHash: openMovQuick,
          liveFullHash: 'f'.repeat(64),
        },
        {
          key: 'live-locked',
          filename: 'SECRET_001.jpg',
          fileSize: lockedPhotoStat.size,
          quickHash: lockedPhotoQuick,
          fullHash: lockedPhotoFull,
          liveFileSize: lockedMovStat.size,
          liveQuickHash: lockedMovQuick,
          liveFullHash: lockedMovFull,
        },
      ],
    },
  });
  assert.equal(liveStage2.statusCode, 200);
  assert.equal(liveStage2.json().duplicates.length, 1);
  assert.equal(liveStage2.json().duplicates[0].key, 'live-open');
  assert.equal(liveStage2.json().duplicates[0].existingPath, 'open/LIVE_001.jpg');

  // 2. A real root-level file remains distinct from one with an invalid directory.
  const nestedImg1 = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'orange' } }).jpeg().toBuffer();
  const nestedImg2 = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'purple' } }).jpeg().toBuffer();
  const mp = buildMultipart(
    [
      ['libraryId', String(libraryId)],
      ['targetFolderPath', 'open'],
      ['structureMode', 'preserve'],
      ['skipDuplicates', '1'],
      [
        'fileMeta',
        JSON.stringify([
          { mtimeMs: 1700000000000, relativeDir: 'Trip/Kyoto' },
          { mtimeMs: 1700000001000 },
        ]),
      ],
    ],
    [
      { name: 'files', filename: 'kyoto.jpg', contentType: 'image/jpeg', content: nestedImg1 },
      { name: 'files', filename: 'flat_safe.jpg', contentType: 'image/jpeg', content: nestedImg2 },
    ],
  );
  const uploadRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/upload',
    headers: { 'content-type': `multipart/form-data; boundary=${mp.boundary}` },
    payload: mp.payload,
  });
  assert.equal(uploadRes.statusCode, 200, uploadRes.body);
  assert.equal(uploadRes.json().importedCount, 2);
  const totalBytes = nestedImg1.length + nestedImg2.length;
  assert.equal(uploadRes.json().importedBytes, totalBytes);
  assert.equal(db.prepare("SELECT bytes FROM transfer_history WHERE source='web' ORDER BY id DESC LIMIT 1").get()?.bytes, totalBytes);
  assert.deepEqual(uploadRes.json().fileResults, [
    { index: 0, status: 'imported' }, { index: 1, status: 'imported' },
  ]);
  assert.equal(fs.existsSync(path.join(libDir, 'open', 'Trip', 'Kyoto', 'kyoto.jpg')), true);
  assert.equal(fs.existsSync(path.join(libDir, 'open', 'flat_safe.jpg')), true);
  for (const relativeDir of ['../../escape',Array(17).fill('level').join('/')]) {
    const bad = buildMultipart([
      ['libraryId',String(libraryId)],['targetFolderPath','open'],['structureMode','preserve'],
      ['fileMeta',JSON.stringify([{relativeDir}])],['skipDuplicates','0'],
    ],[{name:'files',filename:'invalid.jpg',contentType:'image/jpeg',content:nestedImg2}]);
    const rejected = await ownerApp.inject({method:'POST',url:'/api/import/upload',
      headers:{'content-type':'multipart/form-data; boundary='+bad.boundary},payload:bad.payload});
    assert.equal(rejected.statusCode,400,rejected.body);
    assert.match(rejected.json().error,/无法保留原目录/);
    assert.equal(fs.existsSync(path.join(libDir,'open','invalid.jpg')),false);
    for (const metadata of [{relativeDir},{sourceKey:relativeDir+'/invalid.mov'}]) {
      const init = await ownerApp.inject({method:'POST',url:'/api/import/chunked/init',payload:{
        libraryId, filename:'invalid.mov', fileSize:1024, structureMode:'preserve', ...metadata,
      }});
      assert.equal(init.statusCode,400,init.body);
      assert.match(init.json().error,/无法保留原目录/);
    }
  }

  const capacity = await ownerApp.inject({ method: 'POST', url: '/api/import/capacity', payload: { libraryId, targetFolderPath: 'open' } });
  assert.equal(capacity.statusCode, 200);
  assert.ok(capacity.json().freeBytes > 0);
  assert.equal(capacity.json().reserveBytes, 1024 ** 3);
  const lockedCapacity = await ownerApp.inject({ method: 'POST', url: '/api/import/capacity', payload: { libraryId, targetFolderPath: 'locked' } });
  assert.equal(lockedCapacity.statusCode, 403);

  // Preflight must see both indexed files and new files not yet scanned, without creating folders.
  const checkNames = (targetFolderPath: string, files: { filename: string; relativeDir?: string }[]) =>
    ownerApp.inject({ method: 'POST', url: '/api/import/capacity', payload: { libraryId, targetFolderPath, files } });
  assert.equal((await checkNames('open',[{filename:'invalid.jpg',relativeDir:Array(17).fill('deep').join('/')}])).statusCode,400);
  await fsPromises.writeFile(path.join(libDir, 'open', 'not-indexed.jpg'), nestedImg1);
  const preflight = await checkNames('open', [
    { filename: 'new.jpg', relativeDir: 'New/Folder' }, { filename: 'flat_safe.jpg' },
    { filename: 'kyoto.jpg', relativeDir: 'Trip/Kyoto' }, { filename: 'not-indexed.jpg' },
    { filename: 'kyoto.jpg' },
  ]);
  assert.equal(preflight.statusCode, 200, preflight.body);
  assert.deepEqual(preflight.json().conflicts, [1, 2, 3]);
  assert.equal(typeof preflight.json().caseInsensitive, 'boolean');
  assert.equal(fs.existsSync(path.join(libDir, 'open', 'New')), false);
  assert.equal((await checkNames('', [{ filename: 'photo.jpg', relativeDir: 'locked' }])).statusCode, 403);
  assert.equal((await checkNames('open', Array(101).fill({ filename: 'new.jpg' }))).statusCode, 400);

  // A single failed file must retain its multipart index even if discovery reorders files.
  const conflict = buildMultipart(
    [['libraryId', String(libraryId)], ['targetFolderPath', 'open'], ['holdNameConflicts', '1'], ['skipDuplicates', '0']],
    [
      { name: 'files', filename: 'flat_safe.jpg', contentType: 'image/jpeg', content: nestedImg1 },
      { name: 'files', filename: 'aaa.jpg', contentType: 'image/jpeg', content: nestedImg2 },
    ],
  );
  const partial = await ownerApp.inject({
    method: 'POST', url: '/api/import/upload',
    headers: { 'content-type': `multipart/form-data; boundary=${conflict.boundary}` }, payload: conflict.payload,
  });
  assert.equal(partial.statusCode, 200, partial.body);
  assert.equal(partial.json().importedCount, 1);
  assert.equal(partial.json().importedBytes, nestedImg2.length);
  assert.equal(db.prepare("SELECT bytes FROM transfer_history WHERE source='web' ORDER BY id DESC LIMIT 1").get()?.bytes, nestedImg2.length);
  assert.equal(partial.json().errorCount, 1);
  assert.equal(partial.json().fileResults[0].status, 'failed');
  assert.match(partial.json().fileResults[0].error, /同名/);
  assert.deepEqual(partial.json().fileResults[1], { index: 1, status: 'imported' });
  assert.deepEqual(await fsPromises.readFile(path.join(libDir, 'open', 'flat_safe.jpg')), nestedImg2);
  assert.deepEqual(await fsPromises.readFile(path.join(libDir, 'open', 'aaa.jpg')), nestedImg2);

  // 3. Chunked upload DELETE cancellation cleans up temp chunks immediately
  const chunkPayload = await sharp({ create: { width: 120, height: 90, channels: 3, background: 'teal' } }).png().toBuffer();
  const chunkHash = crypto.createHash('sha256').update(chunkPayload).digest('hex');
  const initRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/chunked/init',
    payload: {
      libraryId,
      targetFolderPath: 'open',
      filename: 'cancel_me.png',
      fileSize: chunkPayload.length,
      chunkSize: chunkPayload.length,
      chunkHashes: [chunkHash],
    },
  });
  assert.equal(initRes.statusCode, 200);
  const uploadId = initRes.json().uploadId as string;
  const putRes = await ownerApp.inject({
    method: 'PUT',
    url: `/api/import/chunked/${uploadId}/0`,
    headers: { 'content-type': 'application/octet-stream' },
    payload: chunkPayload,
  });
  assert.equal(putRes.statusCode, 200);
  // Fast resume detects chunk 0
  const resumeRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/chunked/init',
    payload: {
      libraryId,
      targetFolderPath: 'open',
      filename: 'cancel_me.png',
      fileSize: chunkPayload.length,
      chunkSize: chunkPayload.length,
      chunkHashes: [chunkHash],
    },
  });
  assert.equal(resumeRes.statusCode, 200);
  assert.deepEqual(resumeRes.json().uploadedChunks, [0]);

  const delRes = await ownerApp.inject({ method: 'DELETE', url: `/api/import/chunked/${uploadId}` });
  assert.equal(delRes.statusCode, 200);
  assert.equal(fs.existsSync(path.join(cfg.tmpDir, 'chunks', uploadId)), false);
  const delAgain = await ownerApp.inject({ method: 'DELETE', url: `/api/import/chunked/${uploadId}` });
  assert.equal(delAgain.statusCode, 404);

  // 4. Async local import job API (/api/import/local/start + /api/import/local/jobs/:jobId)
  const sdImg = await sharp({ create: { width: 72, height: 48, channels: 3, background: 'gold' } }).jpeg().toBuffer();
  await fsPromises.writeFile(path.join(localSrc, 'DCIM', '100APPLE', 'SD_001.jpg'), sdImg);
  const startJobRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/local/start',
    payload: {
      sourcePath: localSrc,
      targetLibraryId: libraryId,
      targetFolderPath: 'open',
      structureMode: 'preserve',
      transferMode: 'copy',
      skipDuplicates: true,
    },
  });
  assert.equal(startJobRes.statusCode, 202, startJobRes.body);
  const jobId = startJobRes.json().jobId as string;

  let finalJob = startJobRes.json();
  for (let i = 0; i < 40 && finalJob.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const poll = await ownerApp.inject({ method: 'GET', url: `/api/import/local/jobs/${jobId}` });
    assert.equal(poll.statusCode, 200);
    finalJob = poll.json();
  }
  assert.equal(finalJob.status, 'completed');
  assert.equal(finalJob.result.importedCount, 1);
  assert.equal(fs.existsSync(path.join(libDir, 'open', 'DCIM', '100APPLE', 'SD_001.jpg')), true);
});

test('auto-ingest imports settled photos immediately while deferring only newly-written young files, and persists pollIntervalSec', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-ingest-partial-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  const inboxDir = path.join(root, 'inbox');
  await Promise.all([
    fsPromises.mkdir(libDir, { recursive: true }),
    fsPromises.mkdir(inboxDir, { recursive: true }),
  ]);

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const autoIngest = new AutoIngestManager(db, cfg, scanner, {
    settleDelayMs: 100,
    minFileAgeMs: 10_000,
    awaitWriteStabilityMs: 50,
  });
  const lan = new LanDiscoveryService();
  const app = await buildOwnerApp(cfg, db, scanner, lan, undefined, autoIngest);
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
  });

  const libRes = await app.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: libDir, name: 'Main' } });
  const libraryId = libRes.json().library.id as number;

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/ingest/watchers',
    payload: {
      name: 'SMB 收件箱',
      sourcePath: inboxDir,
      targetLibraryId: libraryId,
      structureMode: 'flat',
      duplicateAction: 'keep',
      pollIntervalSec: 120,
      enabled: false,
    },
  });
  assert.equal(createRes.statusCode, 201);
  const watcherId = createRes.json().watcher.id as number;
  assert.equal(createRes.json().watcher.pollIntervalSec, 120);

  // One settled photo (mtime 60s ago) + one freshly-written photo (mtime now)
  const settledPath = path.join(inboxDir, 'OLD_SETTLED.jpg');
  const youngPath = path.join(inboxDir, 'NEW_WRITING.jpg');
  const buf1 = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const buf2 = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  await fsPromises.writeFile(settledPath, buf1);
  await fsPromises.writeFile(youngPath, buf2);
  const past = new Date(Date.now() - 60_000);
  await fsPromises.utimes(settledPath, past, past);

  // The settled file may be consumed only with an explicit completed handoff.
  const queue = path.join(inboxDir,'.lumina-transfer');
  await fsPromises.mkdir(queue);
  const receiptId = crypto.createHash('sha256').update(buf1).digest('hex');
  const requestId = crypto.randomUUID();
  const previousKey = process.env.LUMINA_TRANSFER_INBOX_KEY;
  process.env.LUMINA_TRANSFER_INBOX_KEY = crypto.randomUUID();
  t.after(() => {
    if (previousKey === undefined) delete process.env.LUMINA_TRANSFER_INBOX_KEY;
    else process.env.LUMINA_TRANSFER_INBOX_KEY = previousKey;
  });
  await fsPromises.writeFile(path.join(queue,receiptId + '-' + requestId + '.json'),JSON.stringify(signTransfer('delivery',{
    targetLabel:receiverTarget(createRes.json().watcher),metadataOnly:false,
    receiptId,requestId,deviceId:'fixture',deviceName:'Test',albumPaths:[],
    resources:[{role:'photo',sha256:receiptId,bytes:buf1.length}],exportedPaths:[path.basename(settledPath)],
  })));
  // A pre-existing retained source may still have a writer. An unrelated
  // phone receipt cannot authorize its removal, even for identical bytes.
  const previous = path.join(inboxDir,'.lumina-retained-original-previous');
  await fsPromises.mkdir(previous);
  const unrelated = path.join(previous,path.basename(settledPath));
  await fsPromises.writeFile(unrelated,buf1);
  await fsPromises.utimes(unrelated,past,past);
  // Auto-trigger run (respects minFileAgeMs = 10_000): should import settled photo and leave young photo untouched!
  const partialRes = await autoIngest.runWatcherNow(watcherId, { isAutoTrigger: true, ignoreMinAge: false });
  assert.equal(partialRes.deferred ?? false, false);
  assert.equal(partialRes.importedCount, 1);
  assert.equal(fs.existsSync(settledPath), false);
  assert.equal(fs.existsSync(youngPath), true);
  assert.deepEqual(await fsPromises.readFile(unrelated),buf1);
  assert.equal(partialRes.cleanedRetainedCount,1);

  // Running again while only youngPath remains defers cleanly
  const deferRes = await autoIngest.runWatcherNow(watcherId, { isAutoTrigger: true, ignoreMinAge: false });
  assert.equal(deferRes.deferred, true);
  assert.equal(fs.existsSync(youngPath), true);

  // Updating pollIntervalSec clamps low values to 30 and allows disabling with 0
  const clampRes = await app.inject({
    method: 'PATCH',
    url: `/api/ingest/watchers/${watcherId}`,
    payload: { pollIntervalSec: 5 },
  });
  assert.equal(clampRes.statusCode, 200);
  assert.equal(clampRes.json().watcher.pollIntervalSec, 30);

  const offRes = await app.inject({
    method: 'PATCH',
    url: `/api/ingest/watchers/${watcherId}`,
    payload: { pollIntervalSec: 0 },
  });
  assert.equal(offRes.statusCode, 200);
  assert.equal(offRes.json().watcher.pollIntervalSec, 0);
});

test('upload assistant: post-import album/tag binding, admin-only autoIndexAi trigger, and local import job cancellation', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-upload-phase2-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  const localSrc = path.join(root, 'sd-cancel');
  await Promise.all([
    fsPromises.mkdir(libDir, { recursive: true }),
    fsPromises.mkdir(localSrc, { recursive: true }),
  ]);

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  let aiTriggerCount = 0;
  const ai = new AiManager(db, cfg, {
    ocrEngine: { isLoaded: () => false, extractText: async () => '', dispose: async () => {} },
    faceEngine: { isLoaded: () => false, detectFaces: async () => [], dispose: async () => {} },
  });
  ai.queueAutoIndexForNewMedia = async () => {
    aiTriggerCount++;
    return ['face'];
  };
  const lan = new LanDiscoveryService();
  const rawApp = await buildRawApp(cfg, db, scanner, lan, ai);
  const ownerApp = await buildOwnerApp(cfg, db, scanner, lan, ai);
  t.after(async () => {
    await ownerApp.close();
    await rawApp.close();
    await scanner.stopAll();
    await ai.stopAll();
    lan.stop();
    db.close();
  });

  const libRes = await ownerApp.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: libDir, name: 'Main' } });
  const libraryId = libRes.json().library.id as number;
  const albumRes = await ownerApp.inject({ method: 'POST', url: '/api/albums', payload: { name: '日本之行' } });
  assert.equal(albumRes.statusCode, 201);
  const albumId = albumRes.json().id as number;

  // 1. Admin multipart upload with albumId + tagPaths + autoIndexAi=1
  const img1 = await sharp({ create: { width: 48, height: 48, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const mp1 = buildMultipart(
    [
      ['libraryId', String(libraryId)],
      ['targetFolderPath', ''],
      ['albumId', String(albumId)],
      ['tagPaths', JSON.stringify(['旅行/京都', '胶片'])],
      ['autoIndexAi', '1'],
    ],
    [{ name: 'files', filename: 'kyoto_auto.jpg', contentType: 'image/jpeg', content: img1 }],
  );
  const up1 = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/upload',
    headers: { 'content-type': `multipart/form-data; boundary=${mp1.boundary}` },
    payload: mp1.payload,
  });
  assert.equal(up1.statusCode, 200, up1.body);
  assert.equal(up1.json().importedCount, 1);
  assert.equal(aiTriggerCount, 1);

  const row = db.prepare('SELECT id, is_organized FROM media WHERE filename = ?').get('kyoto_auto.jpg') as { id: number | bigint; is_organized: number };
  assert.ok(row);
  assert.equal(Number(row.is_organized), 1);
  const albumLink = db.prepare('SELECT 1 FROM album_media WHERE album_id = ? AND media_id = ?').get(albumId, Number(row.id));
  assert.ok(albumLink);
  const tagRows = db.prepare(
    'SELECT t.path FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ? ORDER BY t.path',
  ).all(Number(row.id)) as Array<{ path: string }>;
  assert.deepEqual(tagRows.map((r) => r.path), ['旅行/京都', '胶片']);

  // 2. Member uploading with autoIndexAi=1 must NOT trigger global AI indexing
  const createMem = await ownerApp.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'm_ai', displayName: 'Member', role: 'member', passcode: 'mem-pass-1234', allowedLibraryIds: [libraryId] },
  });
  assert.equal(createMem.statusCode, 201);
  const loginMem = await ownerApp.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'm_ai', passcode: 'mem-pass-1234' },
  });
  const mCookie = loginMem.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const mProof = String(loginMem.headers['x-lumina-session-proof'] ?? '');
  const img2 = await sharp({ create: { width: 48, height: 48, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const mp2 = buildMultipart(
    [
      ['libraryId', String(libraryId)],
      ['targetFolderPath', ''],
      ['autoIndexAi', '1'],
    ],
    [{ name: 'files', filename: 'member_pic.jpg', contentType: 'image/jpeg', content: img2 }],
  );
  const up2 = await rawApp.inject({
    method: 'POST',
    url: '/api/import/upload',
    headers: { cookie: mCookie, 'x-lumina-session-proof': mProof, 'content-type': `multipart/form-data; boundary=${mp2.boundary}` },
    payload: mp2.payload,
  });
  assert.equal(up2.statusCode, 200, up2.body);
  assert.equal(aiTriggerCount, 1); // unchanged for non-admin member

  // 3. Local import job cancel endpoint works cleanly
  for (let i = 0; i < 8; i++) {
    const b = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: i * 25, g: 80, b: 140 } } }).jpeg().toBuffer();
    await fsPromises.writeFile(path.join(localSrc, `batch_${i}.jpg`), b);
  }
  const startRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/import/local/start',
    payload: {
      sourcePath: localSrc,
      targetLibraryId: libraryId,
      targetFolderPath: '',
      structureMode: 'flat',
      transferMode: 'copy',
      skipDuplicates: true,
    },
  });
  assert.equal(startRes.statusCode, 202);
  const jobId = startRes.json().jobId as string;
  const cancelRes = await ownerApp.inject({
    method: 'POST',
    url: `/api/import/local/jobs/${jobId}/cancel`,
  });
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(cancelRes.json().ok, true);

  let finalStatus = cancelRes.json().job.status as string;
  for (let i = 0; i < 40 && finalStatus === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const poll = await ownerApp.inject({ method: 'GET', url: `/api/import/local/jobs/${jobId}` });
    assert.equal(poll.statusCode, 200);
    finalStatus = poll.json().status;
  }
  assert.ok(finalStatus === 'cancelled' || finalStatus === 'completed');
});

test('transfer pairing endpoint generates admin-only QR/URI with watcher exportDir and auto-ingest defers .lumina-export-* temp files', async (t) => {
  assert.equal(isActiveTransferEntry('.lumina-export-9f31c2'), true);

  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-transfer-pairing-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  const inboxDir = path.join(root, 'transfer-export');
  await Promise.all([
    fsPromises.mkdir(libDir, { recursive: true }),
    fsPromises.mkdir(inboxDir, { recursive: true }),
  ]);

  const cfg = createConfig({ dataDir, allowedRoots: [root], port: 0 });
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
  const ownerApp = await buildOwnerApp(cfg, db, scanner, lan, undefined, autoIngest);
  t.after(async () => {
    await ownerApp.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
  });

  const libId = (await ownerApp.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: libDir, name: 'Main' } })).json().library.id as number;
  const watcherRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/ingest/watchers',
    payload: { name: 'iPhone 导出收件箱', sourcePath: inboxDir, targetLibraryId: libId, structureMode: 'preserve', enabled: false },
  });
  assert.equal(watcherRes.statusCode, 201);
  const watcherId = watcherRes.json().watcher.id as number;

  // In-flight .lumina-export-* temp file defers auto-ingest cleanly
  const exportTmp = path.join(inboxDir, '.lumina-export-abc123');
  await fsPromises.writeFile(exportTmp, Buffer.from('writing'));
  const deferred = await autoIngest.runWatcherNow(watcherId, { isAutoTrigger: true, ignoreMinAge: true });
  assert.equal(deferred.deferred, true);
  assert.match(deferred.deferredReason ?? '', /\.lumina-export-abc123/);
  await fsPromises.unlink(exportTmp);

  // Validation errors on pairing endpoint
  assert.equal((await ownerApp.inject({ method: 'POST', url: '/api/ingest/transfer-pairing', payload: { endpoint: 'http://insecure.local:18370' } })).statusCode, 400);
  assert.equal((await ownerApp.inject({ method: 'POST', url: '/api/ingest/transfer-pairing', payload: { endpoint: 'https://nas.local:18370?x=1' } })).statusCode, 400);
  assert.equal((await ownerApp.inject({ method: 'POST', url: '/api/ingest/transfer-pairing', payload: { endpoint: 'https://nas.local:18370', token: 'too-short' } })).statusCode, 400);
  assert.equal((await ownerApp.inject({ method: 'POST', url: '/api/ingest/transfer-pairing', payload: { endpoint: 'https://nas.local:18370', watcherId: 99999 } })).statusCode, 404);

  // Non-admin member is denied
  await ownerApp.inject({ method: 'POST', url: '/api/auth/passcode', payload: { newPasscode: 'Admin1234', requireOnLoopback: false } });
  assert.equal((await ownerApp.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'mem1', displayName: 'Member', role: 'member', passcode: 'Memb1234', allowedLibraryIds: [libId] },
  })).statusCode, 201);
  const loginMem = await ownerApp.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'mem1', passcode: 'Memb1234' } });
  const memCookie = loginMem.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  assert.equal((await ownerApp.inject({
    method: 'POST',
    url: '/api/ingest/transfer-pairing',
    headers: { cookie: memCookie },
    payload: { endpoint: 'https://nas.local:18370' },
  })).statusCode, 403);

  const original = { dir: process.env.LUMINA_DATA_DIR, endpoint: process.env.LUMINA_TRANSFER_ENDPOINT, key: process.env.LUMINA_TRANSFER_PAIRING_KEY };
  try {
    const endpoint = 'https://backup.example.com/transfer';
    const key = crypto.randomBytes(32).toString('hex');
    process.env.LUMINA_TRANSFER_ENDPOINT = endpoint + '/';
    delete process.env.LUMINA_TRANSFER_PAIRING_KEY;
    const discover = { method: 'GET', url: '/api/ingest/backup-service' } as const;
    const register = { method: 'POST', url: '/api/ingest/backup-device', payload: { endpoint, model: 'iPhone' } } as const;
    assert.equal((await ownerApp.inject(discover)).json().endpoint, null);
    process.env.LUMINA_TRANSFER_PAIRING_KEY = key;
    for (const request of [discover, register]) {
      assert.equal((await ownerApp.inject({ ...request, headers: { cookie: memCookie } })).statusCode, 403);
    }
    assert.deepEqual((await ownerApp.inject(discover)).json(), { endpoint });
    assert.equal((await ownerApp.inject({ ...register, payload: { ...register.payload, endpoint: 'https://other.test' } })).statusCode, 409);
    const paired = await ownerApp.inject(register);
    assert.equal(paired.headers['cache-control'], 'private, no-store');
    const credential = paired.json().token;
    assert.match(credential, /^lb2\.[a-f0-9]{32}\.iPhone\.\d{13}\.[a-f0-9]{64}$/);
    assert.ok(Math.abs(Date.now() - Number(credential.split('.')[3])) < 60_000);
    assert.notEqual(credential, (await ownerApp.inject(register)).json().token);
    assert.equal(credential.split('.')[4], crypto.createHmac('sha256', key).update(credential.slice(0, -65)).digest('hex'));
    assert.ok(!paired.body.includes(key));
    const tablet = await ownerApp.inject({ ...register, payload: { endpoint, model: 'iPad' } });
    assert.equal(tablet.statusCode, 200);
    assert.match(tablet.json().token, /^lb2\.[a-f0-9]{32}\.iPad\.\d{13}\.[a-f0-9]{64}$/);
    if (process.platform !== 'win32') {
      const file = path.join(dataDir, '.phone-pairing.json');
      process.env.LUMINA_DATA_DIR = dataDir;
      delete process.env.LUMINA_TRANSFER_ENDPOINT;
      delete process.env.LUMINA_TRANSFER_PAIRING_KEY;
      await fsPromises.writeFile(file, JSON.stringify({ endpoint, key }), { mode: 0o600 });
      assert.deepEqual((await ownerApp.inject(discover)).json(), { endpoint });
      assert.equal((await ownerApp.inject(register)).statusCode, 200);
      process.env.LUMINA_TRANSFER_ENDPOINT = endpoint + '/';
      assert.deepEqual((await ownerApp.inject(discover)).json(), { endpoint });
      process.env.LUMINA_TRANSFER_ENDPOINT = 'https://other.example.test';
      assert.equal((await ownerApp.inject(discover)).json().endpoint, null);
      delete process.env.LUMINA_TRANSFER_ENDPOINT;
      await fsPromises.chmod(file, 0o644);
      assert.equal((await ownerApp.inject(register)).statusCode, 409);
      await fsPromises.chmod(file, 0o600);
      await fsPromises.rename(file, file + '.saved');
      await fsPromises.symlink(file + '.saved', file);
      assert.equal((await ownerApp.inject(discover)).json().endpoint, null);
    }
  } finally {
    if (original.dir === undefined) delete process.env.LUMINA_DATA_DIR;
    else process.env.LUMINA_DATA_DIR = original.dir;
    if (original.endpoint === undefined) delete process.env.LUMINA_TRANSFER_ENDPOINT;
    else process.env.LUMINA_TRANSFER_ENDPOINT = original.endpoint;
    if (original.key === undefined) delete process.env.LUMINA_TRANSFER_PAIRING_KEY;
    else process.env.LUMINA_TRANSFER_PAIRING_KEY = original.key;
  }
  // Valid admin request generates 48-char token, lumina://transfer URI, SVG QR, no-store header, and LUMINA_TRANSFER_EXPORT_DIR snippet
  const okRes = await ownerApp.inject({
    method: 'POST',
    url: '/api/ingest/transfer-pairing',
    payload: { endpoint: 'https://nas.example.com:18370/', watcherId },
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers['cache-control'], 'private, no-store');
  const body = okRes.json();
  assert.equal(body.endpoint, 'https://nas.example.com:18370');
  assert.match(body.token, /^[a-f0-9]{48}$/);
  assert.ok(body.pairingUri.startsWith('lumina://transfer?endpoint='));
  const parsedUri = new URL(body.pairingUri);
  assert.equal(parsedUri.searchParams.get('endpoint'), 'https://nas.example.com:18370');
  assert.equal(parsedUri.searchParams.get('token'), body.token);
  assert.equal(parsedUri.searchParams.has('gallery'), false);
  assert.ok(body.qrSvg.includes('<svg'));
  assert.equal(body.exportDir, fs.realpathSync(inboxDir));
  assert.ok(body.envSnippet.includes('LUMINA_TRANSFER_EXPORT_DIR='));
  assert.ok(body.envSnippet.includes(body.exportDir));
  assert.match(body.envSnippet, /LUMINA_TRANSFER_TARGET_ID='[a-f0-9]{64}'/);
  const env = parseEnv(body.envFile);
  assert.equal(env.LUMINA_TRANSFER_EXPORT_DIR, body.exportDir);
  assert.equal(env.LUMINA_TRANSFER_TOKEN, body.token);
  assert.equal(env.LUMINA_TRANSFER_INBOX, '');
  assert.equal(env.LUMINA_TRANSFER_BACKUP, '');
  assert.equal(env.LUMINA_TRANSFER_TARGET_ID, body.envSnippet.match(/LUMINA_TRANSFER_TARGET_ID='([a-f0-9]{64})'/)?.[1]);
  assert.doesNotMatch(body.envFile, /node nas\/server|\\\n/);
  const withToken = async (token: string) => (await ownerApp.inject({
    method: 'POST', url: '/api/ingest/transfer-pairing',
    payload: { endpoint: 'https://nas.example.com:18370/', token },
  })).json();
  const quoted = "test'#" + 'x'.repeat(32);
  const custom = await withToken(quoted);
  assert.equal(parseEnv(custom.envFile).LUMINA_TRANSFER_TOKEN, quoted);
  assert.equal(parseEnv(custom.envFile).LUMINA_TRANSFER_TARGET_ID, undefined);
  const bothQuotes = quoted + '"';
  assert.equal(parseEnv((await withToken(bothQuotes)).envFile).LUMINA_TRANSFER_TOKEN, bothQuotes);
  const shellOnly = await withToken(bothQuotes + '`');
  assert.equal(shellOnly.envFile, undefined);
  assert.match(shellOnly.envSnippet, /node nas\/server/);

  const pair = (galleryOrigin: string, id?: number) => ownerApp.inject({
    method: 'POST', url: '/api/ingest/transfer-pairing',
    payload: { endpoint: 'https://nas.example.com:18370/', galleryOrigin, watcherId: id },
  });
  for (const invalid of ['http://photo.test', 'https://a@photo.test', 'https://photo.test/path',
    'https://photo.test?alert=1', 'https://photo.test#fragment', 'not a URL']) {
    assert.equal((await pair(invalid)).statusCode, 400);
  }
  const galleryOrigin = 'https://photo.test:8443';
  const unbound = (await pair(galleryOrigin)).json();
  const inboxLink = new URL(unbound.pairingUri).searchParams.get('gallery');
  assert.equal(inboxLink, galleryOrigin + '/?section=inbox');
  assert.equal(unbound.envSnippet.includes('LUMINA_TRANSFER_TARGET_ID'), false);

  const targetFolderPath = '家庭/旅行 & 春日';
  await fsPromises.mkdir(path.join(libDir, targetFolderPath), { recursive: true });
  autoIngest.updateWatcher(watcherId, { targetFolderPath });
  const bound = (await pair(galleryOrigin, watcherId)).json();
  const link = new URL(new URL(bound.pairingUri).searchParams.get('gallery')!);
  assert.equal(link.origin, galleryOrigin);
  assert.deepEqual(Object.fromEntries(link.searchParams), {
    section: 'folderAlbum', libraryId: String(libId), folderPath: targetFolderPath,
  });
  assert.equal(link.href.includes(bound.token), false);
  const extractTarget = (snippet: string) => snippet.match(/LUMINA_TRANSFER_TARGET_ID='([a-f0-9]{64})'/)?.[1];
  assert.ok(extractTarget(bound.envSnippet));
  assert.notEqual(extractTarget(body.envSnippet), extractTarget(bound.envSnippet));
  assert.equal(extractTarget((await pair(galleryOrigin, watcherId)).json().envSnippet), extractTarget(bound.envSnippet));
});
