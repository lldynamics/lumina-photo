// Exercise the actual browser queue and the temporary gallery in the same process.
// Only the transport is replaced. The FormData encoder and multipart parser are real.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const local = createRequire(new URL('../server/package.json', import.meta.url));
const sharp = local('sharp');
const unregister = local('tsx/esm/api').register();

test('same metadata, conflict, partial retry, full-content dedup and history across web and gallery', async t => {
  t.after(() => unregister());
  const { api } = await import('../web/src/lib/api.ts');
  const { runUploadQueue } = await import('../web/src/lib/uploadEngine.ts');
  const { filterAndDedupeFiles } = await import('../web/src/lib/mediaFormats.ts');
  const { createConfig, ensureDataDirs } = await import('../server/src/config.ts');
  const { openDatabase } = await import('../server/src/db/connection.ts');
  const { initSchema } = await import('../server/src/db/schema.ts');
  const { ScanManager } = await import('../server/src/media/scanner.ts');
  const { LanDiscoveryService } = await import('../server/src/services/lanDiscovery.ts');
  const { buildApp } = await import('../server/tests/fixtures/ownerApp.ts');
  const { exiftool } = await import('../server/src/media/metadata.ts');
  const root = await mkdtemp(join(tmpdir(), 'lumina-web-roundtrip-'));
  const library = join(root, 'library');
  let app, scanner, lan, db;
  t.after(async () => {
    await app?.close();
    await scanner?.stopAll();
    lan?.stop();
    db?.close();
    await exiftool.end();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(library);
  const cfg = createConfig({ dataDir: join(root, 'data'), port: 0 });
  ensureDataDirs(cfg);
  db = openDatabase(cfg.dbPath);
  initSchema(db);
  scanner = new ScanManager(db, cfg);
  lan = new LanDiscoveryService();
  app = await buildApp(cfg, db, scanner, lan);
  const post = async (url, payload, headers = {}) => {
    const res = await app.inject({ method: 'POST', url, payload, headers });
    assert.ok(res.statusCode < 300, res.body);
    return res.json();
  };
  const { library: { id: libraryId } } = await post('/api/libraries', { rootPath: library, name: 'test' });
  const requests = [];
  t.mock.method(api, 'checkImportDuplicates', async payload => post('/api/import/check-duplicates', payload));
  t.mock.method(api, 'uploadImportWithProgress', async form => {
    requests.push(form.getAll('files').map(f => f.name));
    const req = new Response(form);
    return post('/api/import/upload', Buffer.from(await req.arrayBuffer()), { 'content-type': req.headers.get('content-type') });
  });
  async function image(name, background) {
    const jpeg = await sharp({ create: { width: 80, height: 60, channels: 3, background } }).jpeg().toBuffer();
    const bytes = Buffer.alloc(1024);
    assert.ok(jpeg.length < bytes.length);
    jpeg.copy(bytes);
    return new File([bytes], name, { type: 'image/jpeg', lastModified: 1700000000000 });
  }
  const first = await image('same.jpg', 'crimson');
  const second = await image('same.jpg', 'navy');
  const third = await image('other.jpg', 'teal');
  const selection = await filterAndDedupeFiles([], [first, second, first]);
  assert.equal(selection.files.length, 2);
  assert.equal(selection.files[0], first);
  assert.equal(selection.files[1], second);
  assert.equal(selection.skippedDuplicatesInSelection, 1);
  const send = async (files, holdNameConflicts = false) => {
    const result = await runUploadQueue({
      libraryId, files, targetFolderPath: '', structureMode: 'flat', skipDuplicates: true,
      holdNameConflicts, signal: new AbortController().signal, onProgress() {},
    });
    assert.equal(result.fatalError, null);
    assert.equal(result.aborted, false);
    return result;
  };
  assert.equal((await send([first])).result.importedCount, 1);
  const partial = await send([second, third], true);
  assert.deepEqual(partial.succeededFiles, [third]);
  assert.deepEqual(partial.failedItems.flatMap(item => item.files), [second]);
  assert.equal((await send(partial.failedItems.flatMap(item => item.files))).result.importedCount, 1);
  const duplicate = await send([first, second, third]);
  assert.equal(duplicate.precheckSkippedCount, 3);
  assert.deepEqual(requests, [['same.jpg'], ['same.jpg', 'other.jpg'], ['same.jpg']]);
  const pair = [await image('pair.jpg', 'gold'), await image('pair.jpg', 'violet')];
  const together = await send(pair);
  assert.equal(together.result.importedCount, 2);
  assert.deepEqual(requests.at(-1), ['pair.jpg', 'pair.jpg']);
  const hash = data => createHash('sha256').update(data).digest('hex');
  const disk = (await readdir(library)).filter(name => name.endsWith('.jpg'));
  const actual = await Promise.all(disk.map(async name => hash(await readFile(join(library, name)))));
  const expected = await Promise.all([first, second, third, ...pair].map(async file => hash(Buffer.from(await file.arrayBuffer()))));
  assert.deepEqual(actual.sort(), expected.sort());
  const history = await app.inject({ method: 'GET', url: '/api/import/history?source=web' });
  assert.equal(history.statusCode, 200);
  assert.deepEqual(history.json().entries.map(row => row.status), ['success', 'success', 'partial', 'success']);
});
