import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import {
  deleteCachedThumbs,
  generateSmallThumbAndHash,
  renderJpegExportBuffer,
  renderPrivacyStrippedPhotoBuffer,
} from '../src/media/imagePipeline.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { buildVideoTranscodeArgs } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp } from './fixtures/ownerApp.js';

after(() => exiftool.end());

test('Batch B: JPEG export preserves EXIF & timestamps (B4), flat local export disambiguates same-batch collisions, and ICC is preserved (B5)', async (t) => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-batch-b-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'library');
  const exportDir = path.join(root, 'export-out');
  await fsPromises.mkdir(path.join(libDir, '2023'), { recursive: true });
  await fsPromises.mkdir(path.join(libDir, '2024'), { recursive: true });
  await fsPromises.mkdir(exportDir, { recursive: true });

  const cfg = createConfig({ dataDir, port: 0, allowedRoots: [root] });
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

  const p2023 = path.join(libDir, '2023', 'IMG_0001.jpg');
  const p2024 = path.join(libDir, '2024', 'IMG_0001.jpg');
  await sharp({ create: { width: 120, height: 80, channels: 3, background: 'red' } })
    .withMetadata({ exif: { IFD0: { Artist: 'LuminaPhotographer2023' } } })
    .withIccProfile('p3')
    .jpeg({ quality: 92 })
    .toFile(p2023);
  await sharp({ create: { width: 120, height: 80, channels: 3, background: 'blue' } })
    .withMetadata({ exif: { IFD0: { Artist: 'LuminaPhotographer2024' } } })
    .jpeg({ quality: 92 })
    .toFile(p2024);

  const historicTime = new Date('2023-07-15T10:30:00Z');
  await fsPromises.utimes(p2023, historicTime, historicTime);

  // B4: renderJpegExportBuffer keeps EXIF metadata & ICC profile; renderPrivacyStrippedPhotoBuffer strips EXIF while keeping ICC.
  const exportedBuf = await renderJpegExportBuffer(cfg, p2023, 'jpg', 2048, 86, libDir, () => {});
  const exportedMeta = await sharp(exportedBuf).metadata();
  assert.ok(exportedMeta.exif && exportedMeta.exif.length > 0, 'JPEG export must preserve EXIF metadata');
  assert.ok(exportedMeta.icc && exportedMeta.icc.length > 0, 'JPEG export must preserve ICC color profile');

  const stripped = await renderPrivacyStrippedPhotoBuffer(cfg, p2023, 'jpg', libDir, () => {});
  const strippedMeta = await sharp(stripped.buffer).metadata();
  assert.ok(!strippedMeta.exif || strippedMeta.exif.length === 0, 'privacy-stripped export must strip EXIF');
  assert.ok(strippedMeta.icc && strippedMeta.icc.length > 0, 'privacy-stripped export must preserve ICC profile');

  // B5: Small WebP thumbnail preserves Display P3 ICC profile.
  const addRes = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'LibB', rootPath: libDir } });
  const libId = addRes.json().library.id as number;
  await scanner.queueLibraryScan(libId);
  await scanner.processPendingThumbnails();
  await scanner.unwatchLibrary(libId);

  const id1 = Number((db.prepare("SELECT id FROM media WHERE rel_path='2023/IMG_0001.jpg'").get() as { id: number | bigint }).id);
  const id2 = Number((db.prepare("SELECT id FROM media WHERE rel_path='2024/IMG_0001.jpg'").get() as { id: number | bigint }).id);

  await deleteCachedThumbs(cfg, id1);
  const thumbRes = await generateSmallThumbAndHash(cfg, id1, p2023, 'jpg', 'photo', null);
  const thumbMeta = await sharp(thumbRes.thumbPath).metadata();
  assert.ok(thumbMeta.icc && thumbMeta.icc.length > 0, 'WebP thumbnail must preserve embedded wide-gamut ICC profile');

  // B4: Flat local export with skipExisting=true must export BOTH same-named files from different folders and preserve mtime on re-encoded JPEG.
  const localExport = await app.inject({
    method: 'POST',
    url: '/api/export/local',
    payload: {
      scope: 'selection',
      mediaIds: [id1, id2],
      quality: 'high',
      preserveFolders: false,
      includeLiveVideo: false,
      destPath: exportDir,
      skipExisting: true,
    },
  });
  assert.equal(localExport.statusCode, 200, localExport.body);
  const body = localExport.json();
  assert.equal(body.exportedCount, 2, `expected both colliding batch files exported: ${JSON.stringify(body)}`);
  assert.equal(body.skippedExistingCount, 0);
  const outFiles = (await fsPromises.readdir(exportDir)).sort();
  assert.deepEqual(outFiles, ['IMG_0001 (1).jpg', 'IMG_0001.jpg']);

  const exportedStats = await Promise.all(outFiles.map((f) => fsPromises.stat(path.join(exportDir, f))));
  assert.ok(
    exportedStats.some((st) => Math.abs(st.mtimeMs - historicTime.getTime()) < 5000),
    `expected one exported JPEG mtime near ${historicTime.toISOString()}, got ${exportedStats.map((s) => s.mtime.toISOString()).join(', ')}`,
  );

  // B3: Portrait short-edge scaling & stream stripMetadata flag.
  const args = buildVideoTranscodeArgs({
    inputFile: '/in.mov',
    outputFile: 'pipe:1',
    mode: 'stream',
    encoder: null,
    quality: '720',
    stripMetadata: true,
  });
  assert.ok(args.some((a) => a.includes('min(720,iw)') && a.includes('min(720,ih)')));
  assert.ok(args.includes('-map_metadata'));
});
