import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { exiftool } from '../src/media/exifTool.js';
import { ScanManager } from '../src/media/scanner.js';
import { hashSecretAsync } from '../src/services/cryptoAuth.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

const cookie = (headers: Record<string, string | string[] | number | undefined>, name: string) => {
  const values = headers['set-cookie'];
  const match = (Array.isArray(values) ? values : typeof values === 'string' ? [values] : []).find(value => value.startsWith(`${name}=`));
  assert.ok(match, `missing cookie ${name}`);
  return match.split(';')[0];
};

test('retained originals require source access and incomplete upload sessions are bounded', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-workflow-security-'));
  const source = path.join(root, 'source'), target = path.join(root, 'target');
  fs.mkdirSync(path.join(source, 'vault', '.lumina-originals', 'rotation-test'), { recursive: true });
  fs.mkdirSync(target);
  const image = async (color: string) => sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).jpeg().toBuffer();
  const before = await image('#003366'), edited = await image('#aa6644');
  fs.writeFileSync(path.join(source, 'vault', '.lumina-originals', 'rotation-test', 'photo.jpg'), before);
  fs.writeFileSync(path.join(target, 'photo.jpg'), edited);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, corsOrigins: [], trustProxy: false, adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath); initSchema(db);
  const scanner = new ScanManager(db, cfg), lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  try {
    const now = new Date().toISOString();
    const addLib = db.prepare('INSERT INTO libraries (name, root_path, root_identity, created_at) VALUES (?, ?, ?, ?)');
    const sourceId = Number(addLib.run('source', source, rootIdentity(source), now).lastInsertRowid);
    const targetId = Number(addLib.run('target', target, rootIdentity(target), now).lastInsertRowid);
    const stat = fs.statSync(path.join(target, 'photo.jpg'));
    const media = Number(db.prepare(`INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type,
      mime_type, file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at)
      VALUES (?, 'photo.jpg', '', 'photo.jpg', 'jpg', 'photo', 'image/jpeg', ?, ?, ?, 1, '2026-01', '2026-01-01', ?, ?)`)
      .run(targetId, edited.length, Math.round(stat.mtimeMs), now, now, now).lastInsertRowid);
    const digest = (value: Buffer) => crypto.createHash('sha256').update(value).digest('hex');
    db.prepare('INSERT INTO edit_originals VALUES (?, ?, ?, ?, ?)').run(media, sourceId,
      'vault/.lumina-originals/rotation-test/photo.jpg', digest(before), digest(edited));
    const folderHash = await hashSecretAsync('folder-password');
    db.prepare('INSERT INTO folder_privacy VALUES (?, ?, 0, ?, ?, ?)').run(sourceId, 'vault', folderHash, now, now);
    const userHash = await hashSecretAsync('member-password');
    const user = Number(db.prepare(`INSERT INTO users (username, display_name, role, passcode_hash, allowed_library_ids, created_at, updated_at)
      VALUES ('member', 'member', 'member', ?, ?, ?, ?)`).run(userHash, JSON.stringify([targetId]), now, now).lastInsertRowid);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '198.51.100.20', payload: { username: 'member', passcode: 'member-password' } });
    assert.equal(login.statusCode, 200);
    const session = cookie(login.headers, 'lumina_user_session');
    const revert = (headers: string) => app.inject({ method: 'POST', url: `/api/media/${media}/revert-original`, remoteAddress: '198.51.100.20', headers: { cookie: headers } });
    assert.equal((await revert(session)).statusCode, 403);
    assert.deepEqual(fs.readFileSync(path.join(target, 'photo.jpg')), edited);
    db.prepare('UPDATE users SET allowed_library_ids = ? WHERE id = ?').run(JSON.stringify([sourceId, targetId]), user);
    assert.equal((await revert(session)).statusCode, 403);
    const unlock = await app.inject({ method: 'POST', url: '/api/folder-privacy/unlock', remoteAddress: '198.51.100.20', headers: { cookie: session }, payload: { libraryId: sourceId, folderPath: 'vault', passcode: 'folder-password' } });
    assert.equal(unlock.statusCode, 200);
    const grant = cookie(unlock.headers, 'lumina_folder_unlocks');
    assert.equal((await revert(`${session}; ${grant}`)).statusCode, 200);
    assert.deepEqual(fs.readFileSync(path.join(target, 'photo.jpg')), before);

    for (let i = 0; i < 32; i++) {
      const response = await app.inject({ method: 'POST', url: '/api/import/chunked/init', payload: { libraryId: targetId, filename: `file-${i}.jpg`, fileSize: 1024 } });
      assert.equal(response.statusCode, 200, response.body);
    }
    const denied = await app.inject({ method: 'POST', url: '/api/import/chunked/init', payload: { libraryId: targetId, filename: 'excess.jpg', fileSize: 1024 } });
    assert.equal(denied.statusCode, 429);
  } finally {
    await scanner.stopAll(); lan.stop(); await app.close(); await exiftool.end(); db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
