import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { safeExifToolPath, exiftool } from '../src/media/exifTool.js';
import { readPhotoDateForMigration } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { extractClientIp, hashSecretAsync, SlidingWindowRateLimiter } from '../src/services/cryptoAuth.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

test('reservations count in-flight attempts and a success releases only itself', () => {
  const limiter = new SlidingWindowRateLimiter(2, 60_000);
  const first = limiter.reserve('account');
  const second = limiter.reserve('account');
  assert.ok(first && second);
  assert.equal(limiter.reserve('account'), null);
  first();
  const third = limiter.reserve('account');
  assert.ok(third);
  assert.equal(limiter.reserve('account'), null);
  third();
  assert.ok(limiter.reserve('account'));
});

test('forwarded IPs require explicit proxy trust', () => {
  const req = { headers: { 'x-forwarded-for': '192.0.2.1, 203.0.113.9' }, raw: { socket: { remoteAddress: '127.0.0.1' } } };
  assert.equal(extractClientIp(req, { trustProxy: false }), '127.0.0.1');
  assert.equal(extractClientIp(req, { trustProxy: true }), '203.0.113.9');
});

test('ExifTool rejects newline-bearing paths while ordinary filenames work', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-exif-security-'));
  try {
    const normal = path.join(root, '普通照片.jpg');
    await sharp({ create: { width: 4, height: 4, channels: 3, background: '#204060' } }).jpeg().toFile(normal);
    assert.equal(await readPhotoDateForMigration(normal), null);
    const injected = `${normal}\n-execute\n-overwrite_original`;
    assert.throws(() => safeExifToolPath(injected));
    await assert.rejects(readPhotoDateForMigration(injected));
    assert.throws(() => safeExifToolPath(`${root}\rmalicious/file.jpg`));
    assert.ok(fs.existsSync(normal));
  } finally {
    await exiftool.end();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent logins, forged forwarding headers and browser origin defaults are constrained', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-auth-security-'));
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, trustProxy: false, corsOrigins: [], adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  if (process.platform !== 'win32') assert.equal(fs.statSync(cfg.dataDir).mode & 0o077, 0);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  try {
    const hash = await hashSecretAsync('correct-passcode');
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('admin_passcode_hash', ?, ?)").run(hash, new Date().toISOString());
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': `192.0.2.${i + 1}` }, payload: { passcode: 'wrong' },
    })));
    assert.equal(results.filter(r => r.statusCode === 401).length, 8);
    assert.equal(results.filter(r => r.statusCode === 429).length, 8);
    const good = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '198.51.100.20', payload: { passcode: 'correct-passcode' } });
    assert.equal(good.statusCode, 200);
    const origin = await app.inject({ method: 'GET', url: '/api/auth/status', headers: { origin: 'http://localhost:5173' } });
    assert.equal(origin.statusCode, 403);
    const page = await app.inject({ method: 'GET', url: '/' });
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
  } finally {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
