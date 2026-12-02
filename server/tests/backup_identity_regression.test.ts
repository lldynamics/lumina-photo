import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { test, type TestContext } from 'node:test';
import { ZipArchive } from 'archiver';
import { buildApp } from '../src/app.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { verifyDuplicateGroupsInLibrary } from '../src/media/dedup.js';
import { COMPLETE_QUICK_HASH_MAX_BYTES, computeQuickHash } from '../src/media/hash.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { ScanManager } from '../src/media/scanner.js';
import { extractZipEntryToFile } from '../src/routes/backup.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const indexedMtime = new Date('2025-10-14T00:00:00Z');

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-archive-identity-'));
  const library = path.join(root, 'library');
  await fs.mkdir(library);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), webDistDir: path.join(root, 'web-dist'),
    host: '127.0.0.1', port: 0, adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  const scanner = new ScanManager(db, cfg);
  t.after(async () => {
    await scanner.stopAll();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  initSchema(db);
  db.prepare(`INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'fixture',?,?,?)`)
    .run(library, rootIdentity(library), indexedMtime.toISOString());
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());

  const add = async (name: string, bytes: Buffer, options: { indexedSha?: boolean; motion?: Buffer } = {}) => {
    const file = path.join(library, name);
    await fs.writeFile(file, bytes);
    await fs.utimes(file, indexedMtime, indexedMtime);
    const quick = await computeQuickHash(file, bytes.length);
    const stat = await fs.stat(file);
    const indexedAt = new Date(Math.ceil(stat.ctimeMs)).toISOString();
    const motionName = options.motion ? path.basename(name, '.jpg') + '.mov' : null;
    const result = db.prepare(`INSERT INTO media(library_id,rel_path,filename,ext,media_type,mime_type,file_size,
      mtime_ms,quick_hash,full_hash,taken_at,taken_at_ts,month_bucket,day_bucket,notes,created_at,updated_at,
      live_photo_rel_path,live_photo_size) VALUES(1,?,?,'jpg','photo','image/jpeg',?,?,?,?,?,0,'2025-10','10-14',?,?,?,?,?)`)
      .run(name, name, bytes.length, indexedMtime.getTime(), quick, options.indexedSha ? digest(bytes) : null,
        indexedMtime.toISOString(), 'archived note', indexedAt, indexedAt, motionName, options.motion?.length ?? null);
    const id = Number(result.lastInsertRowid);
    const motionFile = motionName ? path.join(library, motionName) : null;
    if (motionFile && options.motion) {
      await fs.writeFile(motionFile, options.motion);
      db.prepare('INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms) VALUES(?,?,?)')
        .run(id, digest(options.motion), (await fs.stat(motionFile)).mtimeMs);
    }
    return { id, file, motionFile, quick };
  };

  const createBackup = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/backup/create', payload: {} });
    assert.equal(response.statusCode, 200, response.body);
    const filename = response.json().backup.filename as string;
    const dbPath = path.join(root, filename + '.db');
    await extractZipEntryToFile(path.join(cfg.backupsDir, filename), 'lumina.db', dbPath);
    return { filename, dbPath };
  };
  const restore = async (filename: string) => {
    const response = await app.inject({ method: 'POST', url: '/api/backup/restore', payload: { filename, confirm: true } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const close = async () => app.close();
  return { db, cfg, add, createBackup, restore, close };
}

test('a backup preserves indexed primary and motion identities despite equal-length replacements', async t => {
  const { db, cfg, add, createBackup, restore, close } = await fixture(t);
  try {
    const oldBytes = Buffer.from('photo-old');
    const newBytes = Buffer.from('photo-new');
    const oldMotion = Buffer.from('movie-old');
    const newMotion = Buffer.from('movie-new');
    const { id, file, motionFile } = await add('pair.jpg', oldBytes, { indexedSha: true, motion: oldMotion });
    assert.ok(motionFile);
    await fs.writeFile(file, newBytes);
    await fs.writeFile(motionFile, newMotion);
    const { filename, dbPath } = await createBackup();
    const backup = openDatabase(dbPath);
    try {
      const hashes = backup.prepare('SELECT primary_hash,motion_hash FROM backup_fingerprints WHERE media_id=?').get(id);
      assert.equal(hashes?.primary_hash, digest(oldBytes));
      assert.equal(hashes?.motion_hash, digest(oldMotion));
      // Also exercise a previously written archive with new disk hashes and old indexed hashes.
      backup.prepare('UPDATE backup_fingerprints SET primary_hash=?,motion_hash=? WHERE media_id=?')
        .run(digest(newBytes), digest(newMotion), id);
    } finally {
      backup.close();
    }
    const oldArchive = 'previously-created.zip';
    const stream = createWriteStream(path.join(cfg.backupsDir, oldArchive));
    const zip = new ZipArchive();
    zip.pipe(stream);
    const complete = finished(stream);
    zip.file(dbPath, { name: 'lumina.db' });
    await zip.finalize();
    await complete;

    db.prepare('UPDATE media SET notes=? WHERE id=?').run('current note', id);
    for (const archive of [filename, oldArchive]) {
      assert.equal((await restore(archive)).restoredMediaMeta, 0);
      assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(id)?.notes, 'current note');
    }
    await fs.writeFile(file, oldBytes);
    assert.equal((await restore(oldArchive)).restoredMediaMeta, 0, 'both parts must match');
    await fs.writeFile(motionFile, oldMotion);
    assert.equal((await restore(oldArchive)).restoredMediaMeta, 1);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(id)?.notes, 'archived note');
  } finally {
    await close();
  }
});

test('a new archive marks unverified bytes explicitly and cannot fall back to a path match', async t => {
  const { db, add, createBackup, restore, close } = await fixture(t);
  try {
    const initial = Buffer.from('before photo');
    const { id, file } = await add('photo.jpg', initial);
    await fs.writeFile(file, Buffer.from('after! photo'));
    await fs.utimes(file, indexedMtime, indexedMtime);
    const { filename, dbPath } = await createBackup();
    const backup = openDatabase(dbPath);
    try {
      assert.equal(backup.prepare('SELECT primary_hash FROM backup_fingerprints WHERE media_id=?').get(id)?.primary_hash, null);
    } finally {
      backup.close();
    }
    await fs.writeFile(file, initial);
    await fs.utimes(file, indexedMtime, indexedMtime);
    db.prepare('UPDATE media SET notes=? WHERE id=?').run('current note', id);
    assert.equal((await restore(filename)).restoredMediaMeta, 0);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(id)?.notes, 'current note');
  } finally {
    await close();
  }
});

test('changed bytes between quick-hash samples do not become an archived identity or overwrite the index', async t => {
  const { db, add, createBackup, close } = await fixture(t);
  try {
    const initial = Buffer.alloc(COMPLETE_QUICK_HASH_MAX_BYTES + 10, 65);
    const { id, file, quick } = await add('original.jpg', initial);
    const before = await createBackup();
    const verified = openDatabase(before.dbPath);
    try {
      assert.equal(verified.prepare('SELECT primary_hash FROM backup_fingerprints WHERE media_id=?').get(id)?.primary_hash, digest(initial));
    } finally {
      verified.close();
    }

    const replacement = Buffer.from(initial);
    replacement[Math.floor(replacement.length / 2)] = 66;
    await fs.writeFile(file, replacement);
    await fs.utimes(file, indexedMtime, indexedMtime);
    assert.equal(await computeQuickHash(file, replacement.length), quick);
    const { dbPath } = await createBackup();
    const unverified = openDatabase(dbPath);
    try {
      assert.equal(unverified.prepare('SELECT primary_hash FROM backup_fingerprints WHERE media_id=?').get(id)?.primary_hash, null);
    } finally {
      unverified.close();
    }

    db.prepare('UPDATE media SET full_hash=? WHERE id=?').run(digest(initial), id);
    await add('different.jpg', replacement, { indexedSha: true });
    assert.deepEqual(await verifyDuplicateGroupsInLibrary(db), []);
    assert.equal(db.prepare('SELECT full_hash FROM media WHERE id=?').get(id)?.full_hash, digest(initial));
  } finally {
    await close();
  }
});
