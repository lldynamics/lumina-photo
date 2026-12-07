import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/exifTool.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { ScanManager } from '../src/media/scanner.js';
import { hashSecretAsync } from '../src/services/cryptoAuth.js';

test('external moves do not reindex protected files outside their privacy boundary', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-scan-privacy-'));
  const library = path.join(root, 'library');
  fs.mkdirSync(path.join(library, 'vault'), { recursive: true });
  const original = path.join(library, 'vault', 'photo.jpg');
  await sharp({ create: { width: 10, height: 10, channels: 3, background: '#335577' } }).jpeg().toFile(original);
  const bytes = fs.readFileSync(original);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath); initSchema(db);
  const scanner = new ScanManager(db, cfg);
  try {
    const now = new Date().toISOString();
    const lib = Number(db.prepare('INSERT INTO libraries (name, root_path, root_identity, created_at) VALUES (?, ?, ?, ?)')
      .run('test', library, rootIdentity(library), now).lastInsertRowid);
    await scanner.queueLibraryScan(lib);
    const id = Number(db.prepare('SELECT id FROM media WHERE rel_path = ?').get('vault/photo.jpg')?.id);
    assert.ok(id > 0);
    db.prepare('INSERT INTO folder_privacy VALUES (?, ?, 0, ?, ?, ?)').run(lib, 'vault', await hashSecretAsync('password'), now, now);
    fs.renameSync(path.join(library, 'vault'), path.join(library, 'renamed'));
    await scanner.queueLibraryScan(lib);
    assert.match(scanner.getState().message ?? '', /受保护文件夹/);
    assert.equal(db.prepare('SELECT rel_path FROM media WHERE id = ?').get(id)?.rel_path, 'vault/photo.jpg');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n, 1);
    assert.deepEqual(fs.readFileSync(path.join(library, 'renamed', 'photo.jpg')), bytes);

    fs.renameSync(path.join(library, 'renamed'), path.join(library, 'vault'));
    fs.mkdirSync(path.join(library, 'public'));
    fs.renameSync(original, path.join(library, 'public', 'photo.jpg'));
    await scanner.queueLibraryScan(lib);
    assert.match(scanner.getState().message ?? '', /受保护照片/);
    assert.equal(db.prepare('SELECT rel_path FROM media WHERE id = ?').get(id)?.rel_path, 'vault/photo.jpg');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n, 1);
    fs.renameSync(path.join(library, 'public', 'photo.jpg'), original);
    await scanner.queueLibraryScan(lib);
    assert.equal(db.prepare('SELECT rel_path FROM media WHERE id = ?').get(id)?.rel_path, 'vault/photo.jpg');
    assert.deepEqual(fs.readFileSync(original), bytes);
  } finally {
    await scanner.stopAll(); await exiftool.end(); db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('legacy parent libraries exclude reserved previews during startup, full scans and watcher updates', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-legacy-cache-'));
  const cfg = createConfig({ dataDir: path.join(root, 'application-data'), port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const lib = Number(db.prepare('INSERT INTO libraries(name,root_path,root_identity,created_at) VALUES(?,?,?,?)')
    .run('legacy', root, rootIdentity(root), 'now').lastInsertRowid);
  const thumbnail = path.join(cfg.thumbsSmDir, 'private-preview.webp');
  const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#345678' } }).webp().toBuffer();
  fs.writeFileSync(thumbnail, bytes);
  fs.writeFileSync(path.join(root, 'ordinary.webp'), bytes);
  const rel = path.relative(root, thumbnail).split(path.sep).join('/');
  const seed = db.prepare(`INSERT INTO media(library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
    file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES(?,?,?,'private-preview.webp','webp','photo','image/webp',10,1,'now',1,'2026-01','2026-01-01','now','now')`);
  seed.run(lib, rel, path.posix.dirname(rel));
  // An unplugged sibling library must not prevent startup or lose its catalog.
  const offline = path.join(root, '..', path.basename(root) + '-unplugged', 'photos');
  db.prepare('INSERT INTO libraries(name,root_path,created_at) VALUES(?,?,?)').run('offline', offline, 'now');
  const scanner = new ScanManager(db, cfg);
  await scanner.initializeStoragePolicy();
  t.after(async () => { await scanner.stopAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const rows = () => db.prepare('SELECT rel_path FROM media ORDER BY id').all().map(r => String(r.rel_path));
  assert.deepEqual(rows(), []);
  assert.throws(() => seed.run(lib, rel, path.posix.dirname(rel)), /应用数据/);
  await scanner.queueLibraryScan(lib);
  await scanner.queueLibraryScan(lib, { changedPaths: [thumbnail] });
  assert.deepEqual(rows(), ['ordinary.webp']);
  assert.deepEqual(fs.readFileSync(thumbnail), bytes);
});
