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
