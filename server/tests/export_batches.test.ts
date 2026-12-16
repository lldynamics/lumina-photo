import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { AiManager } from '../src/ai/aiManager.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { EXPORT_SELECTION_LIMIT, localBatchDirectory, localExportDestination, selectionBatch } from '../src/exportSelection.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { ZipEntryNames } from '../src/media/zipEntries.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import type { LocalExportResult } from '../src/types.js';
import { buildApp } from './fixtures/ownerApp.js';

after(() => exiftool.end());

test('ZIP name reservations keep repeated Live Photo pairs together and retain free standalone names', () => {
  const names = new ZipEntryNames();
  assert.equal(names.reserve('Album', 'img.MOV').primary, 'Album/img.MOV');
  assert.equal(names.reserve('Album', 'img (3).jpg').primary, 'Album/img (3).jpg');
  for (let i = 1; i <= 10_000; i++) {
    const suffix = i < 3 ? i : i + 1;
    const stem = `Album/IMG (${suffix})`;
    assert.deepEqual(names.reserve('Album', 'IMG.jpg', '.mov'), { primary: stem + '.jpg', motion: stem + '.mov' });
  }
  assert.equal(names.reserve('Album', 'img.jpg').primary, 'Album/img.jpg');
  assert.equal(names.reserve('album', 'img.jpg').primary, 'album (1)/img.jpg');
  assert.equal(names.reserve('Album', 'IMG.JPG').primary, 'Album/IMG (10002).JPG');
});

test('local exports retain same-named files on opposite sides of a selection batch boundary', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-export-batches-'));
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const ai = new AiManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService(), ai);
  try {
    const library = path.join(root, 'photos');
    for (const color of ['red', 'blue']) {
      await fs.mkdir(path.join(library, color), { recursive: true });
      const image = path.join(library, color, 'image.jpg');
      await sharp({ create: { width: 16, height: 16, channels: 3, background: color } })
        .jpeg().toFile(image);
      if (process.platform === 'darwin') execFileSync('/usr/bin/xattr', ['-w', 'com.lumina.color', color, image]);
    }
    const registration = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'Photos', rootPath: library } });
    const id = registration.json().library.id;
    await scanner.queueLibraryScan(id);
    await scanner.processPendingThumbnails();
    await scanner.unwatchLibrary(id);
    const rows = db.prepare('SELECT id, rel_path FROM media ORDER BY rel_path').all();
    assert.equal(rows.length, 2);
    const ids = Array.from({ length: EXPORT_SELECTION_LIMIT - 1 }, (_, i) => i + 100);
    ids.push(...rows.map(row => Number(row.id)));
    assert.equal(localBatchDirectory(null), '');
    assert.equal(localBatchDirectory(selectionBatch([1], 0)), '');
    for (const [index, row] of rows.entries()) {
      const batch = selectionBatch(ids, index);
      const destPath = localExportDestination(root, 'out', localBatchDirectory(batch));
      // Exercise the two boundary files without creating 100,000 unrelated photos.
      const payload = {
        scope: 'selection', mediaIds: batch.ids.slice(-1), quality: 'original',
        preserveFolders: false, includeLiveVideo: false, skipExisting: true, destPath,
      };
      const result = await app.inject({ method: 'POST', url: '/api/export/local', payload });
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().exportedCount, 1, result.body);
      const retry = await app.inject({ method: 'POST', url: '/api/export/local', payload });
      assert.equal(retry.json().skippedExistingCount, 1);
      assert.deepEqual(await fs.readFile(path.join(destPath, 'image.jpg')), await fs.readFile(path.join(library, String(row.rel_path))));
    }

    // A retry of one flat batch must also skip its previously disambiguated names.
    const destPath = path.join(root, 'flat');
    const exportBoth = (skipExisting: boolean, output = destPath) => app.inject({
      method: 'POST', url: '/api/export/local',
      payload: { scope: 'selection', mediaIds: rows.map(row => Number(row.id)), quality: 'original',
        preserveFolders: false, includeLiveVideo: false, skipExisting, destPath: output },
    });
    assert.equal((await exportBoth(true)).json().exportedCount, 2);
    const names = ['image (1).jpg', 'image.jpg'];
    assert.deepEqual((await fs.readdir(destPath)).sort(), names);
    const contents = () => Promise.all(names.map(name => fs.readFile(path.join(destPath, name))));
    const originals = await contents();
    assert.deepEqual(originals[1], await fs.readFile(path.join(library, String(rows[0].rel_path))));
    let firstSource = '';
    for (const row of rows) {
      const source = path.join(library, String(row.rel_path));
      const content = await fs.readFile(source);
      const index = originals.findIndex(value => value.equals(content));
      assert.notEqual(index, -1);
      if (names[index] === 'image.jpg') firstSource = source;
      if (process.platform === 'darwin') {
        const output = path.join(destPath, names[index]);
        assert.equal(execFileSync('/usr/bin/xattr', ['-p', 'com.lumina.color', output], { encoding: 'utf8' }).trim(),
          path.basename(path.dirname(source)));
        assert.ok(Math.abs((await fs.stat(output)).mtimeMs - (await fs.stat(source)).mtimeMs) < 1);
      }
    }
    const retry = (await exportBoth(true)).json();
    assert.equal(retry.skippedExistingCount, 2);
    assert.equal(retry.exportedCount, 0);
    assert.deepEqual(retry.errors, []);
    assert.deepEqual((await fs.readdir(destPath)).sort(), names);
    assert.deepEqual(await contents(), originals);
    assert.equal((await exportBoth(false)).json().exportedCount, 2);
    assert.deepEqual((await fs.readdir(destPath)).sort(), ['image (1).jpg', 'image (2).jpg', 'image (3).jpg', 'image.jpg']);
    assert.deepEqual(await contents(), originals);

    // Failing the first source cannot claim its name for a sibling or stall the group.
    const mixed = path.join(root, 'mixed');
    const parked = path.join(root, 'parked.jpg');
    await fs.rename(firstSource, parked);
    const partial = (await exportBoth(true, mixed)).json();
    assert.equal(partial.errors.length, 1);
    assert.equal(partial.exportedCount, 1);
    assert.deepEqual(await fs.readdir(mixed), ['image (1).jpg']);
    assert.deepEqual(await fs.readFile(path.join(mixed, 'image (1).jpg')), originals[0]);
    await fs.rename(parked, firstSource);
    // A date correction between attempts must not make the successful source
    // claim the other filename and leave the repaired photo out of the export.
    const sibling = rows.find(row => path.join(library, String(row.rel_path)) !== firstSource)!;
    const edited = await app.inject({ method: 'PATCH', url: '/api/media/' + sibling.id,
      payload: { takenAt: '2099-12-31T00:00:00.000Z' } });
    assert.equal(edited.statusCode, 200, edited.body);
    const repaired = (await exportBoth(true, mixed)).json();
    assert.equal(repaired.skippedExistingCount, 1);
    assert.equal(repaired.exportedCount, 1);
    assert.deepEqual(await fs.readFile(path.join(mixed, 'image.jpg')), originals[1]);
    assert.deepEqual(await fs.readFile(path.join(mixed, 'image (1).jpg')), originals[0]);

    await t.test('date corrections do not rename colliding folder or filter exports', async () => {
      for (const scope of ['folder', 'filter']) {
        const run = async (pass: number) => {
          const output = path.join(root, scope + pass);
          const response = await app.inject({ method: 'POST', url: '/api/export/local',
            payload: { scope, libraryId: id, folderPath: '', quality: 'original', preserveFolders: false,
              destPath: output, skipExisting: true } });
          assert.equal(response.statusCode, 200, response.body);
          assert.equal(response.json().exportedCount, 2, response.body);
          return Promise.all(names.map(name => fs.readFile(path.join(output, name))));
        };
        const before = await run(1);
        const change = await app.inject({ method: 'PATCH', url: '/api/media/' + sibling.id,
          payload: { takenAt: scope === 'folder' ? '2001-01-01T00:00:00.000Z' : '2099-12-31T00:00:00.000Z' } });
        assert.equal(change.statusCode, 200, change.body);
        assert.deepEqual(await run(2), before);
      }
    });

    // Fastify's injection helper does not reproduce Node's request-stream close
    // event after reading a POST body. Exercise the same HTTP lifecycle as a browser.
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const headers = { 'x-lumina-local-owner': (await fs.readFile(path.join(cfg.dataDir, '.owner-access'), 'utf8')).trim() };
    await t.test('completing the POST body does not cancel ZIP preparation or truncate a local export', async () => {
      const payload = { scope: 'selection', mediaIds: rows.map(row => Number(row.id)), quality: 'original',
        preserveFolders: false, skipExisting: true };
      const send = (url: string, data: object) => fetch(address + url, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
        signal: AbortSignal.timeout(10_000),
      });
      const prepared = await send('/api/export/prepare', payload);
      const job = await prepared.json() as { count: number; downloadUrl: string };
      assert.equal(prepared.status, 200, JSON.stringify(job));
      assert.equal(job.count, 2);
      const downloaded = await fetch(address + job.downloadUrl, { headers, signal: AbortSignal.timeout(10_000) });
      assert.equal(downloaded.status, 200);
      const zip = Buffer.from(await downloaded.arrayBuffer());
      assert.equal(zip.subarray(0, 2).toString(), 'PK');
      for (const name of names) assert.ok(zip.includes(Buffer.from(name)));
      const local = await send('/api/export/local', { ...payload, destPath: path.join(root, 'http') });
      assert.equal(local.status, 200);
      const result = await local.json() as LocalExportResult;
      assert.equal(result.exportedCount, 2);
      assert.deepEqual(result.errors, []);
    });
    await t.test('duplicate and similar scans complete over a real HTTP connection', async () => {
      for (const route of ['duplicates', 'similar']) {
        const res = await fetch(address + '/api/timeline/' + route, { headers, signal: AbortSignal.timeout(10_000) });
        const body = await res.json() as { groups: unknown[] };
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.ok(Array.isArray(body.groups));
      }
    });
  } finally {
    await app.close();
    await ai.stopAll();
    await scanner.stopAll();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('batch paths preserve ordinary destinations, optional subfolders and host roots', () => {
  assert.equal(localExportDestination('/media/', '', ''), '/media/');
  assert.equal(localExportDestination('/', '', 'batch-1-of-2'), '/batch-1-of-2');
  for (const base of ['D:\\', '\\\\host\\share\\Photos']) {
    assert.equal(path.win32.resolve(localExportDestination(base, 'Selected', 'batch-2-of-2')),
      path.win32.join(base, 'Selected', 'batch-2-of-2'));
  }
});
