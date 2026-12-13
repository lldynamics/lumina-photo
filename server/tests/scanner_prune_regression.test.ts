import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

after(async () => { await exiftool.end(); });

for (const forcePrune of [false, true]) {
  test(`a scan does not ${forcePrune ? 'prune' : 'mark missing'} a photo moved after the disk scan`, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-prune-regression-'));
    const library = path.join(root, 'originals');
    const source = path.join(library, 'move.jpg');
    const stillMissing = path.join(library, 'missing.jpg');
    const target = path.join(library, 'target');
    const parked = path.join(root, 'move.jpg');
    await fs.mkdir(target, { recursive: true });
    for (const [file, color] of [[source, 'red'], [stillMissing, 'blue']]) {
      await sharp({ create: { width: 20, height: 20, channels: 3, background: color } }).jpeg().toFile(file);
    }

    const config = createConfig({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', allowedRoots: [root], adminPasscodeEnv: null });
    ensureDataDirs(config);
    const db = openDatabase(config.dbPath);
    initSchema(db);
    const scanner = new ScanManager(db, config);
    t.mock.method(scanner, 'watchLibrary', () => {});
    const app = await buildApp(config, db, scanner, new LanDiscoveryService());
    t.after(async () => {
      await app.close();
      await scanner.stopAll();
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    });

    const registration = await app.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: library } });
    assert.equal(registration.statusCode, 201, registration.body);
    const libraryId = Number(registration.json().library.id);
    await scanner.queueLibraryScan(libraryId);

    const id = Number(db.prepare('SELECT id FROM media WHERE rel_path = ?').get('move.jpg')?.id);
    assert.ok(id > 0);
    const annotated = await app.inject({ method: 'PATCH', url: `/api/media/${id}`, payload: { notes: 'keep these notes', rating: 4 } });
    assert.equal(annotated.statusCode, 200, annotated.body);

    const expectedBytes = await fs.readFile(source);
    await fs.rename(source, parked);
    await fs.rename(stillMissing, path.join(root, 'missing.jpg'));
    if (forcePrune) {
      await scanner.queueLibraryScan(libraryId);
      assert.ok(db.prepare('SELECT missing_since FROM media WHERE id = ?').get(id)?.missing_since);
    }

    // Pause the real scan after it has captured both the DB rows and disk entries.
    const walker = scanner as unknown as { walkLibrary(rootPath: string): Promise<unknown> };
    const walkLibrary = walker.walkLibrary.bind(scanner);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    t.mock.method(walker, 'walkLibrary', async (rootPath: string) => {
      const entries = await walkLibrary(rootPath);
      paused.resolve();
      await resume.promise;
      return entries;
    });
    const removed: number[] = [];
    scanner.on('mediaRemoved', (ids: number[]) => { removed.push(...ids); });
    const scan = scanner.queueLibraryScan(libraryId, { forcePrune });
    try {
      await Promise.race([paused.promise, scan.then(() => { assert.fail('Scan finished before its disk snapshot'); })]);
      await fs.rename(parked, source);
      const moved = await app.inject({ method: 'POST', url: '/api/media/move-to-folder', payload: {
        mediaIds: [id], targetLibraryId: libraryId, targetFolderPath: 'target', mode: 'move',
      } });
      assert.equal(moved.statusCode, 200, moved.body);
      assert.equal(moved.json().movedCount, 1, moved.body);
    } finally {
      resume.resolve();
      await scan;
    }

    const row = db.prepare('SELECT rel_path, notes, rating, missing_since FROM media WHERE id = ?').get(id);
    assert.ok(row);
    assert.equal(row.rel_path, 'target/move.jpg');
    assert.equal(row.notes, 'keep these notes');
    assert.equal(row.rating, 4);
    assert.equal(row.missing_since, null);
    assert.ok(!removed.includes(id));
    const downloaded = await app.inject(`/api/media/${id}/original`);
    assert.equal(downloaded.statusCode, 200, downloaded.body);
    assert.deepEqual(downloaded.rawPayload, expectedBytes);

    const missing = db.prepare('SELECT missing_since FROM media WHERE rel_path = ?').get('missing.jpg');
    if (forcePrune) assert.equal(missing, undefined);
    else assert.ok(missing?.missing_since);
  });
}

test('a deep scan shares its directory concurrency limit across all levels', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-scan-depth-'));
  const config = createConfig({ dataDir: path.join(root, 'data'), port: 0 });
  ensureDataDirs(config);
  const db = openDatabase(config.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, config);
  t.after(async () => {
    await scanner.stopAll();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const gallery = path.join(root, 'gallery');
  for (let i = 0; i < 64; i++) {
    const dir = path.join(gallery, String(i % 4), String(i % 16), String(i));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'test.jpg'), 'stat only');
  }
  let active = 0;
  let peak = 0;
  const readdir = fs.readdir.bind(fs);
  t.mock.method(fs, 'readdir', async (...args: Parameters<typeof fs.readdir>) => {
    peak = Math.max(peak, ++active);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      return await readdir(...args);
    } finally { active--; }
  });
  const walker = scanner as unknown as { walkLibrary(dir: string): Promise<{ byDir: Map<string, unknown[]> }> };
  const result = await walker.walkLibrary(gallery);
  assert.equal(result.byDir.size, 64);
  assert.equal(peak, 4);
});
