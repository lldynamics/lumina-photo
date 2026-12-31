import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { getBucketPage, getMediaItemsByIds } from '../src/db/timelineQueries.js';
import { exiftool, photoIsHDR } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp } from './fixtures/ownerApp.js';

test('HDR uses explicit gain map or transfer metadata, never file type or camera mode alone', () => {
  for (const tags of [
    { AuxiliaryImageType: 'urn:com:apple:photo:2020:aux:hdrgainmap' },
    { AuxiliaryImageType: ['depth', 'urn:com:apple:photo:2020:aux:hdrgainmap'] },
    { UniformResourceName: 'urn:iso:std:iso:ts:21496:-1', NumberOfImages: 2 },
    { AuxiliaryImageType: 'urn:iso:std:iso:ts:21496:-1:aux:gainmap' },
    { TransferCharacteristics: 'SMPTE ST 2084, ITU BT.2100 PQ' },
    { GainMapMax: 2.1, HDRCapacityMax: 1.5 }, { GainMapImage: '(Binary data 210 bytes)' },
    { TransferCharacteristics: 16 }, { TransferCharacteristics: 'BT.2100 HLG, ARIB STD-B67' },
  ]) assert.equal(photoIsHDR(tags), true);
  for (const tags of [
    {}, { FileType: 'HEIC', BitDepth: 10, ProfileDescription: 'Display P3' },
    { HDRSetting: 'Auto', IsHDRActive: true, HDRHeadroom: 1 },
    { TransferCharacteristics: 'BT.2020 10-bit systems' }, { AuxiliaryImageType: 'depth' },
    { HDRCapacityMax: 0, GainMapMax: 0 },
    { NumberOfImages: 2, MPImage2: 'binary' },
    { UniformResourceName: 'urn:iso:std:iso:ts:21496:-1' },
  ]) assert.equal(photoIsHDR(tags), false);
});

test('indexed HDR reaches mobile pages and old photos are checked individually against the current file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-hdr-'));
  const library = path.join(root, 'photos');
  await fs.mkdir(library);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), allowedRoots: [root], port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    await exiftool.end();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" ' +
    'hdrgm:GainMapMax="2.0" hdrgm:HDRCapacityMax="2.0"/></rdf:RDF></x:xmpmeta>';
  const make = () => sharp({ create: { width: 160, height: 120, channels: 3, background: 'blue' } });
  const file = path.join(library, 'pair.jpg');
  await make().withXmp(xmp).jpeg().toFile(file);
  await make().jpeg().toFile(path.join(library, 'plain.jpg'));
  await fs.mkdir(path.join(library, 'private'));
  await make().withXmp(xmp).jpeg().toFile(path.join(library, 'private', 'locked.jpg'));
  db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(1,'Test',?,'')").run(library);
  await scanner.queueLibraryScan(1);
  const id = Number(db.prepare("SELECT id FROM media WHERE filename='pair.jpg'").get()?.id);
  const [indexed] = getMediaItemsByIds(db, [id], {}, false, true);
  assert.equal(indexed.isHDR, true);
  assert.ok(indexed.sourceVersion);
  const page = getBucketPage(db, indexed.monthBucket, {}, { limit: 20, offset: 0, idsOnly: false, previous: false });
  assert.equal(page.items?.find(item => item.filename === 'pair.jpg')?.isHDR, true);
  assert.equal(page.items?.find(item => item.filename === 'plain.jpg')?.isHDR, false);
  assert.equal(page.items?.find(item => item.id === id)?.fileSize, (await fs.stat(file)).size);

  // Simulate an upgrade with already-indexed originals, including a private folder.
  await scanner.unwatchLibrary(1);
  db.exec('ALTER TABLE media DROP COLUMN is_hdr; PRAGMA user_version = 0');
  initSchema(db);
  db.exec("INSERT INTO folder_privacy (library_id,folder_path,lock_passcode_hash,updated_at) VALUES (1,'private','test','now')");
  const locked = db.prepare("SELECT id FROM media WHERE filename='locked.jpg'").get()!.id;
  const lockedResult = await app.inject('/api/media/' + locked + '/hdr');
  assert.equal(lockedResult.statusCode, 404);
  assert.deepEqual(lockedResult.json(), (await app.inject('/api/media/99999999/hdr')).json());
  assert.equal(db.prepare('SELECT is_hdr FROM media WHERE id=?').get(locked)?.is_hdr, null);
  db.exec("UPDATE folder_privacy SET lock_passcode_hash=NULL, is_excluded=1 WHERE folder_path='private'");
  const excluded = await app.inject('/api/media/' + locked + '/hdr');
  assert.equal(excluded.statusCode, 200);
  assert.equal(excluded.json().isHDR, true);
  for (const url of [
    '/api/media/' + locked + '/thumb/lg', '/api/media/' + locked + '/thumb/sm',
    '/api/media/' + locked + '/original', '/api/media/thumbs/sm-batch?ids=' + locked,
    '/api/timeline/skeleton?libraryId=1&folderPath=private',
  ]) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, url);
    assert.equal(response.headers['cache-control'], 'private, no-store', url);
    assert.equal(response.headers.etag, undefined, url);
  }
  assert.equal(getMediaItemsByIds(db, [id])[0].isHDR, undefined);
  const read = () => app.inject('/api/media/' + id + '/hdr');
  const result = await read();
  assert.equal(result.statusCode, 200, result.body);
  assert.match(String(result.headers['cache-control']), /private, no-store/);
  assert.equal(result.json().isHDR, true);
  assert.equal(result.json().sourceVersion, indexed.sourceVersion);
  assert.equal(getMediaItemsByIds(db, [id])[0].isHDR, true);

  db.prepare('UPDATE media SET is_hdr = NULL WHERE id = ?').run(id);
  await make().jpeg().toFile(file);
  assert.equal((await read()).statusCode, 409);
  assert.equal(getMediaItemsByIds(db, [id])[0].isHDR, undefined);
  await scanner.queueLibraryScan(1, { forcePrune: true });
  assert.equal(getMediaItemsByIds(db, [id])[0].isHDR, false);
  db.prepare("UPDATE media SET is_hdr=1, quick_hash='stale' WHERE id=?").run(id);
  await scanner.queueLibraryScan(1, { verifyIndex: true });
  assert.equal(getMediaItemsByIds(db, [id])[0].isHDR, false, 'repair must refresh derived metadata');
  db.prepare("UPDATE media SET deleted_at='2026-01-01' WHERE id=?").run(id);
  assert.equal((await read()).statusCode, 404);
});
