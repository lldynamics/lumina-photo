// Opt-in: from server run node --import tsx benchmarks/export-large.mts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase, withTransaction } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { EXPORT_SELECTION_LIMIT, localBatchDirectory, localExportDestination, selectionBatch } from '../src/exportSelection.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { requireFreeSpace } from '../src/services/diskSpace.js';
import { buildApp } from '../tests/fixtures/ownerApp.js';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-bulk-')));
const total = EXPORT_SELECTION_LIMIT + 1;
const ids = Array.from({length: total}, (_, i) => i + 1);
const filename = (id: number) => Math.min(id, total - 1) + '.jpg';
const folder = (id: number) => String(id % 100);
const start = Date.now();

async function each(list: number[], action: (id: number) => Promise<void>) {
  for (let i = 0; i < list.length; i += 16) await Promise.all(list.slice(i, i + 16).map(action));
}

try {
  await requireFreeSpace(root, 3 * 2 ** 30);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const library = path.join(root, 'photos');
  for (let i = 0; i < 100; i++) await fs.mkdir(path.join(library, String(i)), { recursive: true });
  const jpeg = await sharp({create: {width: 16, height: 16, channels: 3, background: 'red'}}).jpeg().toBuffer();
  // A JPEG comment gives every file an independent, reproducible byte identity.
  const image = (id: number) => {
    const marker = Buffer.from([0xff, 0xfe, 0, 6, 0, 0, 0, 0]);
    marker.writeUInt32BE(id, 4);
    return Buffer.concat([jpeg.subarray(0, 2), marker, jpeg.subarray(2)]);
  };
  assert.equal((await sharp(image(total)).metadata()).width, 16);
  const times = new Float64Array(total + 1);
  await each(ids, async id => {
    const file = path.join(library, folder(id), filename(id));
    await fs.writeFile(file, image(id), {flag: 'wx'});
    times[id] = (await fs.stat(file)).mtimeMs;
  });
  console.log('Created', total, 'JPEGs', root, Date.now() - start, 'ms');
  const db = openDatabase(cfg.dbPath);
  try {
    initSchema(db);
    const iso = new Date().toISOString();
    const identity = rootIdentity(library);
    assert.ok(identity);
    db.prepare('INSERT INTO libraries(name,root_path,root_identity,created_at) VALUES (?,?,?,?)').run('Bench', library, identity, iso);
    const add = db.prepare(`INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
      file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,width,height,created_at,updated_at)
      VALUES (?,1,?,?,?,'jpg','photo','image/jpeg',?,?,?,?,?,?,16,16,?,?)`);
    const size = image(1).length;
    withTransaction(db, () => {
      for (const id of ids) add.run(id, folder(id) + '/' + filename(id), folder(id), filename(id),
        size, times[id], iso, Date.parse(iso), iso.slice(0,7), iso.slice(0,10), iso, iso);
    });
    const scanner = new ScanManager(db, cfg);
    const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
    try {
      let checked = 0;
      for (let i = 0; i < 2; i++) {
        const batch = selectionBatch(ids, i);
        const destPath = localExportDestination(root, 'out', localBatchDirectory(batch));
        const payload = {scope: 'selection', mediaIds: batch.ids, quality: 'original', preserveFolders: false,
          includeLiveVideo: false, skipExisting: true, destPath};
        console.log('Exporting batch', i + 1, batch.ids.length);
        const response = await app.inject({method: 'POST', url: '/api/export/local', payload});
        assert.equal(response.statusCode, 200, response.body.slice(0, 400));
        const result = response.json();
        assert.equal(result.errors.length, 0, JSON.stringify(result.errors.slice(0, 3)));
        assert.equal(result.exportedCount, batch.ids.length);
        assert.equal(result.skippedExistingCount, 0);
        assert.equal(result.totalBytes, size * batch.ids.length);
        assert.equal((await fs.readdir(destPath)).length, batch.ids.length);
        await each(batch.ids, async id => {
          assert.deepEqual(await fs.readFile(path.join(destPath, filename(id))), image(id));
          checked++;
        });
        console.log('Verified batch', i + 1, result.exportedCount, result.totalBytes, 'bytes', Date.now() - start, 'ms');
      }
      assert.equal(checked, total);
    } finally {
      await app.close();
      await scanner.stopAll();
    }
  } finally {
    db.close();
  }
} finally {
  await exiftool.end();
  await fs.rm(root, {recursive: true, force: true});
  console.log('Cleaned up', Date.now() - start, 'ms');
}
