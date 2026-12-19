import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { hashSecretAsync } from '../src/services/cryptoAuth.js';

test('upgrade preserves an existing named owner and keeps the mobile account ID stable', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-named-owner-'));
  const cfg = createConfig({ dataDir, port: 0, adminPasscodeEnv: null, storeAdminPasscode: false });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const save = db.prepare('INSERT OR REPLACE INTO app_settings (key,value,updated_at) VALUES (?,?,?)');
  const username = 'GalleryOwner';
  const passcode = 'fixture-only';
  save.run('admin_username', username, 'now');
  save.run('admin_passcode_hash', await hashSecretAsync(passcode), 'now');
  save.run('admin_require_on_loopback', '1', 'now');
  const settings = () => db.prepare("SELECT * FROM app_settings WHERE key LIKE 'admin_%' ORDER BY key").all();
  const before = settings();
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  t.after(async () => {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const status = (await app.inject('/api/auth/status')).json();
  assert.equal(status.authenticated, false);
  assert.equal(status.usernameRequired, true);
  assert.equal(status.currentUser, null);
  const login = (name?: string) =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, passcode } });
  assert.equal((await login()).statusCode, 401);
  assert.equal((await login('admin')).statusCode, 401);
  const response = await login(username.toLowerCase());
  assert.equal(response.statusCode, 200);
  const owner = { id: 0, username, displayName: username, role: 'admin', allowedLibraryIds: null };
  assert.deepEqual(response.json().status.currentUser, owner);
  const cookie = response.cookies.map(c => c.name + '=' + c.value).join('; ');
  const headers = { cookie, 'x-lumina-session-proof': String(response.headers['x-lumina-session-proof']) };
  assert.deepEqual((await app.inject({ url: '/api/auth/status', headers })).json().currentUser, owner);
  const clash = await app.inject({
    method: 'POST', url: '/api/users', headers, payload: { username: username.toUpperCase(), passcode: 'fixture-member' },
  });
  assert.equal(clash.statusCode, 409);
  assert.deepEqual(settings(), before);
});
