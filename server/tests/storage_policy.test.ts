import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { expireCustomTrash, startTrashRetention } from '../src/media/customTrash.js';
import {
  appStorageExclusion,
  isPathWithinAllowedRoots,
  moveFilesToOsTrash,
  trashCapturedImport,
} from '../src/media/osTrash.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp } from './fixtures/ownerApp.js';

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-storage-policy-'));
  const trash = path.join(root, 'photos', 'Trash');
  const home = path.join(root, 'user');
  const pics = path.join(home, 'Pictures');
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    LUMINA_TRASH_DIR: process.env.LUMINA_TRASH_DIR,
    LUMINA_TRASH_RETENTION_DAYS: process.env.LUMINA_TRASH_RETENTION_DAYS,
  };
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    try {
      for (const close of cleanup) await close();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  await fs.mkdir(pics, { recursive: true });
  await fs.mkdir(path.join(root, 'photos'));
  await fs.mkdir(path.join(home, '.ssh'));
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.LUMINA_TRASH_DIR = trash;
  delete process.env.LUMINA_TRASH_RETENTION_DAYS;
  return { root, home, pics, trash, info: path.join(trash, '.lumina-trash-info'), cleanup };
}

test('default browsing may start at Home but registration, import and export require a visible child', async (t) => {
  const { root, home, pics, trash } = await fixture(t);
  assert.equal(isPathWithinAllowedRoots(home, [], true), true);
  assert.equal(isPathWithinAllowedRoots(home, []), false);
  assert.equal(isPathWithinAllowedRoots(pics, []), true);
  assert.equal(isPathWithinAllowedRoots(path.join(pics, 'future'), []), true);
  assert.equal(isPathWithinAllowedRoots(path.join(home, '.ssh'), []), false);
  assert.equal(isPathWithinAllowedRoots(root, []), false);
  const photos = path.join(root, 'photos');
  assert.equal(isPathWithinAllowedRoots(photos, []), false);
  assert.equal(isPathWithinAllowedRoots(photos, [photos]), true);
  assert.equal(isPathWithinAllowedRoots(trash, [photos]), false);
  const cfg = createConfig({ dataDir: path.join(root, 'data') });
  const excluded = appStorageExclusion(photos, cfg);
  assert.ok(excluded);
  assert.equal(excluded('Trash/deleted.jpg'), true);
  assert.equal(excluded('Trashcan/photo.jpg'), false);
  assert.equal(appStorageExclusion(photos, cfg, false), null);
  for (const destination of [path.join(home, '.ssh'), photos]) {
    const alias = path.join(pics, path.basename(destination) + '-alias');
    await fs.symlink(destination, alias, 'junction');
    assert.equal(isPathWithinAllowedRoots(path.join(alias, 'other'), []), false);
  }
});

test('directory APIs enforce the same defaults, permit an explicit mount, and never advertise the legacy flag', async (t) => {
  const { root, home, pics, trash, cleanup } = await fixture(t);
  const cfg = createConfig({
    dataDir: path.join(root, 'data'),
    allowedRoots: [],
    port: 0,
    adminPasscodeEnv: null,
  });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  cleanup.push(async () => {
    await app.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
  });
  const browse = (dir?: string) =>
    app.inject('/api/system/browse-dirs' + (dir ? '?path=' + encodeURIComponent(dir) : ''));
  const register = (rootPath: string) =>
    app.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath } });
  const initial = (await browse()).json();
  assert.equal(initial.currentPath, home);
  assert.equal(initial.parentPath, null);
  assert.ok(initial.entries.some((item: { path: string }) => item.path === pics));
  assert.equal((await browse(pics)).json().parentPath, home);
  assert.equal((await register(home)).statusCode, 403);
  const mount = path.dirname(trash);
  for (const blocked of [path.join(home, '.ssh'), mount, root]) {
    assert.equal((await browse(blocked)).statusCode, 403);
    assert.equal((await register(blocked)).statusCode, 403);
  }
  cfg.allowedRoots.push(mount);
  await fs.mkdir(trash);
  assert.equal((await register(trash)).statusCode, 403);
  assert.equal((await register(mount)).statusCode, 201);
  assert.equal(db.prepare('SELECT is_readonly FROM libraries').get()?.is_readonly, 0);
  db.exec('UPDATE libraries SET is_readonly=1');
  assert.equal((await app.inject('/api/libraries')).json().libraries[0].isReadonly, false);
});

test('custom trash receipts preserve original names and staging paths never replace the real inbox path', async (t) => {
  const { root, pics, trash, info } = await fixture(t);
  const first = path.join(pics, 'a.jpg');
  const second = path.join(root, 'inbox', 'a.jpg');
  const captured = path.join(root, 'staged.jpg');
  await fs.writeFile(first, 'first');
  await fs.writeFile(captured, 'second');
  const result = await moveFilesToOsTrash([first], [pics]);
  assert.deepEqual(result, { trashed: [first], errors: [] });
  await trashCapturedImport(captured, second);
  const names = await fs.readdir(info);
  assert.equal(names.length, 2);
  const receipts = await Promise.all(
    names.map(async (name) => {
      assert.match(name, /\.json$/);
      const file = path.join(info, name);
      if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o077, 0);
      return JSON.parse(await fs.readFile(file, 'utf8'));
    }),
  );
  assert.deepEqual(Object.fromEntries(receipts.map((r) => [r.storedName, r.originalPath])), {
    'a.jpg': first,
    'a (1).jpg': second,
  });
  assert.equal(await fs.readFile(path.join(trash, 'a.jpg'), 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(trash, 'a (1).jpg'), 'utf8'), 'second');
});

test('retention is opt-in and ignores older untracked files, new files, replacements, changed files, folders and links', async (t) => {
  const { pics, trash, info } = await fixture(t);
  const files = ['ok.jpg', 'changed.jpg', 'replaced.jpg', 'linked.jpg', 'folder'].map((name) =>
    path.join(pics, name),
  );
  for (const file of files.slice(0, -1)) await fs.writeFile(file, 'synthetic');
  await fs.mkdir(files.at(-1)!);
  assert.deepEqual((await moveFilesToOsTrash(files, [pics])).errors, []);
  assert.equal(startTrashRetention(), undefined);
  for (const value of ['1e1', '0x10', '-1', '1.0', '36501']) {
    process.env.LUMINA_TRASH_RETENTION_DAYS = value;
    assert.equal(startTrashRetention(), undefined);
  }
  await fs.writeFile(path.join(trash, 'old.jpg'), 'untracked');
  await fs.writeFile(path.join(trash, 'changed.jpg'), 'new contents');
  await fs.rename(path.join(trash, 'replaced.jpg'), path.join(trash, 'saved.jpg'));
  await fs.writeFile(path.join(trash, 'replaced.jpg'), 'synthetic');
  await fs.link(path.join(trash, 'linked.jpg'), path.join(pics, 'other.jpg'));
  await fs.writeFile(path.join(info, 'c'.repeat(36) + '.json'), '{not JSON');
  assert.equal(await expireCustomTrash(trash, 1), 0);
  const later = Date.now() + 3 * 86_400_000;
  for (const days of [0, 0.2, -1, NaN, 36501])
    assert.equal(await expireCustomTrash(trash, days, later), 0);
  assert.equal(await expireCustomTrash(trash, 1, later), 1);
  assert.equal(await expireCustomTrash(trash, 1, later), 0);
  assert.deepEqual((await fs.readdir(trash)).sort(), [
    '.lumina-trash-info',
    'changed.jpg',
    'folder',
    'linked.jpg',
    'old.jpg',
    'replaced.jpg',
    'saved.jpg',
  ]);
});

test('a replaced receipt directory or denied final verification cannot consume an original', async (t) => {
  const { pics, trash, info } = await fixture(t);
  const file = path.join(pics, 'keep.jpg');
  await fs.writeFile(file, 'keep');
  await fs.mkdir(trash);
  await fs.symlink(pics, info, 'junction');
  assert.equal((await moveFilesToOsTrash([file], [pics])).errors.length, 1);
  assert.deepEqual(await fs.readdir(pics), ['keep.jpg']);
  await fs.unlink(info);
  assert.equal(
    (
      await moveFilesToOsTrash([file], [pics], async () => {
        throw new Error('denied');
      })
    ).errors.length,
    1,
  );
  assert.deepEqual(await fs.readdir(info), []);
  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
});
