import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

after(async () => { await exiftool.end(); });

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-retained-masters-'));
  const previousTrash = process.env.LUMINA_TRASH_DIR;
  process.env.LUMINA_TRASH_DIR = path.join(root, 'fake-trash');
  const cfg = createConfig({
    dataDir: path.join(root, 'data'), host: '127.0.0.1', port: 0,
    allowedRoots: [root], adminPasscodeEnv: null,
  });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    db.close();
    if (previousTrash === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = previousTrash;
    await fs.rm(root, { recursive: true, force: true });
  });

  async function post(url: string, payload?: Record<string, unknown>) {
    const response = await app.inject({ method: 'POST', url, payload });
    assert.ok(response.statusCode < 300, response.body);
    return response.json();
  }

  async function register(rootPath: string): Promise<number> {
    const result = await post('/api/libraries', { rootPath });
    const id = result.library.id;
    await scanner.queueLibraryScan(id);
    await scanner.unwatchLibrary(id);
    return id;
  }

  return { root, db, app, scanner, post, register };
}

async function createPhoto(file: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const bytes = await sharp({
    create: { width: 48, height: 32, channels: 3, background: 'orange' },
  }).jpeg().toBuffer();
  await fs.writeFile(file, bytes);
  return bytes;
}

test('normal storage cleanup preserves an editable master through individual and whole-folder moves', async (t) => {
  const { root, db, app, post, register } = await fixture(t);
  const source = path.join(root, 'source');
  const destination = path.join(root, 'destination');
  const folder = path.join(source, 'family');
  const original = await createPhoto(path.join(folder, 'photo.jpg'));
  await fs.mkdir(path.join(destination, 'archive'), { recursive: true });
  const sourceId = await register(source);
  const destinationId = await register(destination);
  const row = db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?').get(sourceId, 'family/photo.jpg');
  const id = Number(row?.id);
  assert.ok(id > 0);

  const firstEdit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  const nextEdit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  const master = path.join(folder, firstEdit.originalBackup);
  const disposable = path.dirname(path.join(folder, nextEdit.originalBackup));
  const legacy = path.join(folder, '.lumina-originals', 'legacy.jpg');
  await fs.writeFile(legacy, 'Legacy file to check manually');

  const storage = await app.inject('/api/timeline/storage');
  assert.equal(storage.statusCode, 200);
  assert.equal(storage.json().retainedDirCount, 1);
  assert.equal((await post('/api/timeline/storage/clean-retained')).cleanedCount, 1);
  await assert.rejects(fs.access(disposable), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(master), original);
  assert.equal(await fs.readFile(legacy, 'utf8'), 'Legacy file to check manually');

  const moved = await post('/api/media/move-to-folder', {
    mediaIds: [id], targetLibraryId: destinationId, targetFolderPath: 'archive', mode: 'move',
  });
  assert.equal(moved.movedCount, 1);
  await post('/api/timeline/storage/clean-retained');
  assert.deepEqual(await fs.readFile(master), original);
  const emptySource = await post('/api/folder-albums/delete', {
    libraryId: sourceId, folderPath: 'family', mode: 'empty_only',
  });
  assert.equal(emptySource.removedDir, false);

  await post('/api/folder-albums/move-folder', {
    libraryId: sourceId, folderPath: 'family', targetLibraryId: destinationId, targetParentPath: '',
  });
  const relocatedMaster = path.join(destination, 'family', firstEdit.originalBackup);
  await post('/api/timeline/storage/clean-retained');
  assert.deepEqual(await fs.readFile(relocatedMaster), original);
  assert.equal((await app.inject(`/api/media/${id}`)).json().hasOriginalBackup, true);
  await post(`/api/media/${id}/revert-original`);
  assert.deepEqual(await fs.readFile(path.join(destination, 'archive', 'photo.jpg')), original);
});

test('storage cleanup protects the adjacent restore path after an external folder move', async (t) => {
  const { root, db, scanner, post, register } = await fixture(t);
  const library = path.join(root, 'library');
  const source = path.join(library, 'source');
  const destination = path.join(library, 'destination');
  const original = await createPhoto(path.join(source, 'photo.jpg'));
  const libraryId = await register(library);
  const id = Number(db.prepare('SELECT id FROM media WHERE library_id=?').get(libraryId)?.id);
  const edit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  await fs.rename(source, destination);
  await scanner.queueLibraryScan(libraryId);
  assert.equal(db.prepare('SELECT rel_path FROM media WHERE id=?').get(id)?.rel_path, 'destination/photo.jpg');
  assert.match(String(db.prepare('SELECT backup_rel_path FROM edit_originals WHERE media_id=?')
    .get(id)?.backup_rel_path), /^source\//);

  assert.equal((await post('/api/timeline/storage/clean-retained')).cleanedCount, 0);
  assert.deepEqual(await fs.readFile(path.join(destination, edit.originalBackup)), original);
  await post(`/api/media/${id}/revert-original`);
  assert.deepEqual(await fs.readFile(path.join(destination, 'photo.jpg')), original);
});

test('storage cleanup rechecks master registrations after enumerating candidate directories', async (t) => {
  const { root, db, scanner, post, register } = await fixture(t);
  const library = path.join(root, 'library');
  const original = await createPhoto(path.join(library, 'photo.jpg'));
  const libraryId = await register(library);
  const id = Number(db.prepare('SELECT id FROM media WHERE library_id=?').get(libraryId)?.id);
  const edit = await post(`/api/media/${id}/rotate`, { angle: 90 });
  const record = db.prepare('SELECT * FROM edit_originals WHERE media_id=?').get(id)!;
  db.prepare('DELETE FROM edit_originals WHERE media_id=?').run(id);

  const withoutWatch = scanner.withWatchSuppressed.bind(scanner);
  const interposed = t.mock.method(
    scanner,
    'withWatchSuppressed',
    (...args: Parameters<typeof scanner.withWatchSuppressed>) => {
      db.prepare('INSERT INTO edit_originals VALUES (?, ?, ?, ?, ?)').run(
        record.media_id, record.backup_library_id, record.backup_rel_path, record.original_sha256, record.edited_sha256,
      );
      return withoutWatch(...args);
    },
  );
  const result = await post('/api/timeline/storage/clean-retained');
  interposed.mock.restore();
  assert.equal(result.cleanedCount, 0);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(await fs.readFile(path.join(library, edit.originalBackup)), original);
  await post(`/api/media/${id}/revert-original`);
  assert.deepEqual(await fs.readFile(path.join(library, 'photo.jpg')), original);
});
