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
import { AiManager } from '../src/ai/aiManager.js';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs, type AppConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { AutoIngestManager } from '../src/media/autoIngest.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

const execFileAsync = promisify(execFile);

async function makeTinyMov(outPath: string): Promise<void> {
  await execFileAsync(FFMPEG_BIN, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=teal:s=160x120:d=1',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
}

describe('Auto-Ingest Watch Folders & Manual Mark-Organized API', () => {
  let rootDir: string;
  let libraryDir: string;
  let inboxDir: string;
  let outsideDir: string;
  let dataDir: string;
  let trashDir: string;
  let cfg: AppConfig;
  let db: DatabaseSync;
  let scanner: ScanManager;
  let ai: AiManager;
  let autoIngest: AutoIngestManager;
  let lan: LanDiscoveryService;
  let app: FastifyInstance;
  let prevTrashEnv: string | undefined;
  let libraryId = 0;
  let aiTriggerCount = 0;
  let fakeClipCached = false;

  before(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-ingest-test-'));
    libraryDir = path.join(rootDir, 'allowed', 'library');
    inboxDir = path.join(rootDir, 'allowed', 'iphone-inbox');
    outsideDir = path.join(rootDir, 'outside');
    dataDir = path.join(rootDir, 'data');
    trashDir = path.join(rootDir, 'trash');

    await Promise.all([
      fsPromises.mkdir(libraryDir, { recursive: true }),
      fsPromises.mkdir(inboxDir, { recursive: true }),
      fsPromises.mkdir(outsideDir, { recursive: true }),
      fsPromises.mkdir(trashDir, { recursive: true }),
    ]);

    prevTrashEnv = process.env.LUMINA_TRASH_DIR;
    process.env.LUMINA_TRASH_DIR = trashDir;

    cfg = createConfig({
      port: 0,
      dataDir,
      allowedRoots: [path.join(rootDir, 'allowed')],
    });
    ensureDataDirs(cfg);
    db = openDatabase(cfg.dbPath);
    initSchema(db);
    scanner = new ScanManager(db, cfg);
    ai = new AiManager(db, cfg, {
      clipEngine: {
        modelId: 'test-clip',
        isLoaded: () => false,
        getCacheInfo: () => ({
          cacheDir: cfg.aiModelsDir,
          visionCached: fakeClipCached,
          textCached: fakeClipCached,
          cached: fakeClipCached,
          sizeBytes: fakeClipCached ? 1024 : 0,
        }),
        embedImage: async () => new Float32Array([1, 0]),
        embedText: async () => new Float32Array([1, 0]),
        dispose: async () => {},
      },
      faceEngine: {
        isLoaded: () => false,
        detectFaces: async () => [],
        dispose: async () => {},
      },
      ocrEngine: {
        isLoaded: () => false,
        extractText: async () => '',
        dispose: async () => {},
      },
    });
    const origQueue = ai.queueAutoIndexForNewMedia.bind(ai);
    ai.queueAutoIndexForNewMedia = async () => {
      aiTriggerCount++;
      return origQueue();
    };
    autoIngest = new AutoIngestManager(db, cfg, scanner, {
      ai,
      settleDelayMs: 80,
      minFileAgeMs: 0,
      awaitWriteStabilityMs: 50,
    });
    lan = new LanDiscoveryService();
    app = await buildApp(cfg, db, scanner, lan, ai, autoIngest);

    // Register library
    const addLibRes = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { rootPath: libraryDir, name: '主图库' },
    });
    assert.equal(addLibRes.statusCode, 201);
    libraryId = addLibRes.json().library.id;
  });

  after(async () => {
    await app?.close();
    await scanner?.stopAll();
    lan?.stop();
    await exiftool.end();
    db?.close();
    if (prevTrashEnv === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = prevTrashEnv;
    await fsPromises.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  it('rejects overlapping, disallowed, and locked ingest watcher targets', async () => {
    // Disallowed root
    const outsideRes = await app.inject({
      method: 'POST',
      url: '/api/ingest/watchers',
      payload: {
        sourcePath: outsideDir,
        targetLibraryId: libraryId,
      },
    });
    assert.equal(outsideRes.statusCode, 403);

    // Overlapping registered library
    const overlapLibRes = await app.inject({
      method: 'POST',
      url: '/api/ingest/watchers',
      payload: {
        sourcePath: libraryDir,
        targetLibraryId: libraryId,
      },
    });
    assert.equal(overlapLibRes.statusCode, 403);

    // Locked target folder
    const lockedSub = path.join(libraryDir, 'Secret');
    await fsPromises.mkdir(lockedSub, { recursive: true });
    const lockRes = await app.inject({
      method: 'PUT',
      url: '/api/folder-privacy/rule',
      payload: {
        libraryId,
        folderPath: 'Secret',
        lockAction: 'set',
        newPasscode: '9988',
      },
    });
    assert.equal(lockRes.statusCode, 200);

    const lockedTargetRes = await app.inject({
      method: 'POST',
      url: '/api/ingest/watchers',
      payload: {
        sourcePath: inboxDir,
        targetLibraryId: libraryId,
        targetFolderPath: 'Secret',
      },
    });
    assert.equal(lockedTargetRes.statusCode, 403);
  });

  it('ingests Live Photo pairs by month, defers temp files, prunes empty subdirs, and handles duplicate policies safely', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/ingest/watchers',
      payload: {
        name: 'iPhone 自动收件箱',
        sourcePath: inboxDir,
        targetLibraryId: libraryId,
        targetFolderPath: 'iPhone',
        structureMode: 'by_month',
        duplicateAction: 'keep',
        enabled: false,
      },
    });
    assert.equal(createRes.statusCode, 201);
    const watcherId = createRes.json().watcher.id as number;

    // Adding a duplicate overlapping watcher must fail
    const dupWatcherRes = await app.inject({
      method: 'POST',
      url: '/api/ingest/watchers',
      payload: {
        sourcePath: inboxDir,
        targetLibraryId: libraryId,
      },
    });
    assert.equal(dupWatcherRes.statusCode, 409);

    // Registering a library overlapping the watcher must fail
    const overlapNewLibRes = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { rootPath: inboxDir, name: '冲突图库' },
    });
    assert.equal(overlapNewLibRes.statusCode, 409);

    // 1. Put a photo + paired Live .MOV inside a nested PhotoSync subdir plus an active temp file
    const nestedDir = path.join(inboxDir, '2026', '05');
    await fsPromises.mkdir(nestedDir, { recursive: true });
    const photoPath = path.join(nestedDir, 'IMG_2026.jpg');
    const movPath = path.join(nestedDir, 'IMG_2026.mov');
    const tempPath = path.join(nestedDir, 'IMG_9999.jpg.photosync');

    const imgBuf = await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 20, g: 120, b: 200 },
      },
    })
      .jpeg()
      .toBuffer();
    await fsPromises.writeFile(photoPath, imgBuf);
    await makeTinyMov(movPath);
    const movBuf = await fsPromises.readFile(movPath);
    await fsPromises.writeFile(tempPath, 'transferring...');

    // Should defer while temp transfer file exists
    const deferredRes = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(deferredRes.statusCode, 200);
    assert.equal(deferredRes.json().deferred, true);
    assert.equal(fs.existsSync(photoPath), true);

    // Remove temp file and run ingest
    await fsPromises.unlink(tempPath);
    const runRes = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(runRes.statusCode, 200);
    const runBody = runRes.json();
    assert.equal(runBody.importedCount, 1);
    assert.equal(runBody.duplicateCount, 0);
    assert.equal(runBody.errorCount, 0);
    assert.equal(aiTriggerCount, 1);
    assert.equal(runBody.watcher.autoIndexAi, true);
    assert.equal(runBody.watcher.recentRuns.length, 1);
    assert.equal(runBody.watcher.recentRuns[0].importedCount, 1);
    // Source files moved & empty nested dirs pruned, root inbox preserved
    assert.equal(fs.existsSync(photoPath), false);
    assert.equal(fs.existsSync(movPath), false);
    assert.equal(fs.existsSync(path.join(inboxDir, '2026')), false);
    assert.equal(fs.existsSync(inboxDir), true);

    // Verify indexed row is paired as Live Photo and lands in Inbox (is_organized = 0)
    const row = db
      .prepare('SELECT id, folder_path, live_photo_rel_path, is_organized FROM media WHERE filename = ?')
      .get('IMG_2026.jpg') as {
      id: number | bigint;
      folder_path: string;
      live_photo_rel_path: string | null;
      is_organized: number;
    };
    assert.ok(row);
    assert.ok(row.folder_path.startsWith('iPhone/'));
    assert.ok(row.live_photo_rel_path?.endsWith('.mov'));
    assert.equal(Number(row.is_organized), 0);

    // 2. Drop an exact duplicate of the Live Photo pair with duplicateAction = 'keep'
    await fsPromises.writeFile(path.join(inboxDir, 'IMG_2026.jpg'), imgBuf);
    await fsPromises.writeFile(path.join(inboxDir, 'IMG_2026.mov'), movBuf);
    const keepDupRes = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(keepDupRes.statusCode, 200);
    assert.equal(keepDupRes.json().importedCount, 0);
    assert.equal(keepDupRes.json().duplicateCount, 1);
    assert.equal(keepDupRes.json().trashedDuplicateCount, 0);
    assert.equal(fs.existsSync(path.join(inboxDir, 'IMG_2026.jpg')), true);

    // 3. Switch watcher duplicateAction to 'trash' and re-run: duplicate pair moves to OS Trash
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/ingest/watchers/${watcherId}`,
      payload: { duplicateAction: 'trash' },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().watcher.duplicateAction, 'trash');

    const trashDupRes = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(trashDupRes.statusCode, 200);
    assert.equal(trashDupRes.json().duplicateCount, 1);
    assert.equal(trashDupRes.json().trashedDuplicateCount, 1, JSON.stringify(trashDupRes.json().errors));
    // Run history captured initial import + keep-dup + trash-dup (3 runs)
    assert.equal(trashDupRes.json().watcher.recentRuns.length, 3);
    assert.equal(trashDupRes.json().watcher.recentRuns[0].trashedDuplicateCount, 1);

    // Empty run should NOT add noisy empty run history rows
    const emptyRes = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(emptyRes.statusCode, 200);
    assert.equal(emptyRes.json().watcher.recentRuns.length, 3);

    // Verify autoIndexAi = false skips AI trigger on new import, and cached clip triggers clip task
    const toggleAiOffRes = await app.inject({
      method: 'PATCH',
      url: `/api/ingest/watchers/${watcherId}`,
      payload: { autoIndexAi: false },
    });
    assert.equal(toggleAiOffRes.statusCode, 200);
    assert.equal(toggleAiOffRes.json().watcher.autoIndexAi, false);

    const imgBuf2 = await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 3,
        background: { r: 220, g: 140, b: 30 },
      },
    })
      .jpeg()
      .toBuffer();
    await fsPromises.writeFile(path.join(inboxDir, 'IMG_2027.jpg'), imgBuf2);
    const prevTrigger = aiTriggerCount;
    const runNoAiRes = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(runNoAiRes.statusCode, 200);
    assert.equal(runNoAiRes.json().importedCount, 1);
    assert.equal(aiTriggerCount, prevTrigger);

    // Direct check: queueAutoIndexForNewMedia skips uncached clip and includes cached clip
    fakeClipCached = false;
    const triggeredUncached = await ai.queueAutoIndexForNewMedia();
    assert.equal(triggeredUncached.includes('clip'), false);

    fakeClipCached = true;
    const triggeredCached = await ai.queueAutoIndexForNewMedia();
    assert.equal(triggeredCached.includes('clip'), true);
    await ai.stopTask('all');

    const imgBuf3 = await sharp({
      create: {
        width: 180,
        height: 180,
        channels: 3,
        background: { r: 90, g: 40, b: 190 },
      },
    })
      .jpeg()
      .toBuffer();
    await fsPromises.writeFile(path.join(inboxDir, 'IMG_2028.jpg'), imgBuf3);
    await app.inject({
      method: 'PATCH',
      url: `/api/ingest/watchers/${watcherId}`,
      payload: { autoIndexAi: true },
    });
    const beforeCachedRun = aiTriggerCount;
    const runWithCachedClip = await app.inject({
      method: 'POST',
      url: `/api/ingest/watchers/${watcherId}/run`,
    });
    assert.equal(runWithCachedClip.statusCode, 200);
    assert.equal(aiTriggerCount, beforeCachedRun + 1);
    await ai.stopTask('all');
    assert.equal(fs.existsSync(path.join(inboxDir, 'IMG_2026.jpg')), false);
    assert.equal(fs.existsSync(path.join(inboxDir, 'IMG_2026.mov')), false);
    const trashedFiles = await fsPromises.readdir(trashDir);
    assert.ok(trashedFiles.includes('IMG_2026.jpg'));
    assert.ok(trashedFiles.includes('IMG_2026.mov'));

    // 4. Test markOrganized / unmarkOrganized batch & PATCH /api/media/:id
    // (3 photos were ingested: IMG_2026, IMG_2027, IMG_2028)
    const mediaId = Number(row.id);
    const markRes = await app.inject({
      method: 'POST',
      url: '/api/media/batch',
      payload: { mediaIds: [mediaId], action: 'markOrganized' },
    });
    assert.equal(markRes.statusCode, 200);
    assert.equal(markRes.json().stats.inboxCount, 2);

    const unmarkRes = await app.inject({
      method: 'POST',
      url: '/api/media/batch',
      payload: { mediaIds: [mediaId], action: 'unmarkOrganized' },
    });
    assert.equal(unmarkRes.statusCode, 200);
    assert.equal(unmarkRes.json().stats.inboxCount, 3);

    const patchOrgRes = await app.inject({
      method: 'PATCH',
      url: `/api/media/${mediaId}`,
      payload: { isOrganized: true },
    });
    assert.equal(patchOrgRes.statusCode, 200);
    assert.equal(patchOrgRes.json().isOrganized, true);

    // Clean up watcher
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/ingest/watchers/${watcherId}`,
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().watchers.length, 0);
  });

  it('forbids member and viewer roles from accessing /api/ingest/* routes', async () => {
    const setPassRes = await app.inject({
      method: 'POST',
      url: '/api/auth/passcode',
      payload: { newPasscode: 'admin-pass-123', requireOnLoopback: true },
    });
    assert.equal(setPassRes.statusCode, 200);
    const adminCookie = setPassRes.headers['set-cookie'] as string;

    const createMemberRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie },
      payload: {
        username: 'family_member',
        displayName: '家人',
        role: 'member',
        passcode: 'member-1234',
      },
    });
    assert.equal(createMemberRes.statusCode, 201);

    const memberLoginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'family_member', passcode: 'member-1234' },
    });
    assert.equal(memberLoginRes.statusCode, 200);
    const memberCookie = memberLoginRes.headers['set-cookie'] as string;

    const listAsMember = await app.inject({
      method: 'GET',
      url: '/api/ingest/watchers',
      headers: { cookie: memberCookie },
    });
    assert.equal(listAsMember.statusCode, 403);

    const createAsMember = await app.inject({
      method: 'POST',
      url: '/api/ingest/watchers',
      headers: { cookie: memberCookie },
      payload: { sourcePath: inboxDir, targetLibraryId: libraryId },
    });
    assert.equal(createAsMember.statusCode, 403);
  });
});
