import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildApp } from '../src/app.js';
import { issueTrayLoginCode, trayLoginAvailable } from '../src/routes/auth.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

async function fixture(t: TestContext, options: {
  managed?: boolean; legacy?: boolean; trustProxy?: boolean; trustedProxyIps?: string[];
  trustedGalleryOrigins?: string[]; publicOrigin?: string; corsOrigins?: string[];
} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-setup-'));
  const cfg = createConfig({
    dataDir, port: 0, adminPasscodeEnv: options.managed ? 'managed-test' : null,
    trustedProxyIps: options.trustedProxyIps, trustProxy: options.trustProxy ?? false, storeAdminPasscode: false,
    trustedGalleryOrigins: options.trustedGalleryOrigins, publicOrigin: options.publicOrigin, corsOrigins: options.corsOrigins,
  });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  if (options.legacy) db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  let app = await buildApp(cfg, db, scanner, lan);
  t.after(async () => {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    get app() { return app; },
    cfg, db, dataDir,
    async restart() {
      await app.close();
      initSchema(db);
      app = await buildApp(cfg, db, scanner, lan);
    },
    setup(username: string, passcode = 'new-password', remoteAddress?: string, headers?: Record<string, string>) {
      return app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username, passcode }, remoteAddress, headers });
    },
  };
}

test('gallery aliases are canonical HTTPS origins declared by the host and sent only after authentication', async t => {
  for (const invalid of ['http://local.example','https://name@local.example','https://local.example/a',
    'https://*.example', 'https://local.example/#foo', 'https://local.example/?secret']) {
    assert.throws(() => createConfig({trustedGalleryOrigins:[invalid]}), /LUMINA_TRUSTED_GALLERY_ORIGINS/);
  }
  const { app, setup } = await fixture(t, {
    publicOrigin: 'https://PUBLIC.example:443/', trustedGalleryOrigins: ['https://public.example','https://lan.example:444'],
    corsOrigins: ['https://other.example'],
  });
  const login = await setup('fixture');
  assert.equal(login.statusCode, 200);
  const cookie = login.cookies.map(c => c.name + '=' + c.value).join('; ');
  const status = async (headers: Record<string,string>) => (await app.inject({url:'/api/auth/status', headers})).json();
  assert.equal((await status({})).trustedGalleryOrigins, undefined);
  assert.equal((await status({cookie})).trustedGalleryOrigins, undefined);
  const proven = await status({cookie, 'x-lumina-session-proof':String(login.headers['x-lumina-session-proof'])});
  assert.deepEqual(proven.trustedGalleryOrigins, ['https://public.example', 'https://lan.example:444']);
});

test('first setup accepts one username/password pair and persists the named administrator', async t => {
  const f = await fixture(t);
  const owner = fs.readFileSync(path.join(f.dataDir, '.owner-access'), 'utf8');
  await f.restart();
  const status = await f.app.inject('/api/auth/status');
  assert.equal(status.json().setupRequired, true);
  assert.equal(status.json().setupAllowed, true);
  assert.equal(status.json().authenticated, false);
  for (const name of ['', 'a', 'two words', 'x'.repeat(33)]) {
    assert.equal((await f.setup(name)).statusCode, 400);
  }
  for (const password of ['short', ' padding', 'a'.repeat(257)]) {
    assert.equal((await f.setup('test-user', password)).statusCode, 400);
  }
  const accounts = [['First.User', 'password-one'], ['Second_User', 'password-two']];
  const attempts = await Promise.all(accounts.map(([name, password]) => f.setup(name, password)));
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [200, 409]);
  const winner = attempts.findIndex(r => r.statusCode === 200);
  const [username, currentPasscode] = accounts[winner];
  const response = attempts[winner];
  const user = response.json().status.currentUser;
  assert.deepEqual(user, { id: 0, username, displayName: username, role: 'admin', allowedLibraryIds: null });
  assert.equal(response.json().status.requireOnLoopback, true);
  const cookie = response.cookies.map(c => c.name + '=' + c.value).join('; ');
  const headers = { cookie, 'x-lumina-session-proof': String(response.headers['x-lumina-session-proof']) };
  assert.equal((await f.app.inject({ url: '/api/libraries', headers })).statusCode, 200);
  assert.equal((await f.app.inject({ url: '/api/libraries', headers: { cookie } })).statusCode, 401);
  assert.equal((await f.app.inject({ url: '/api/libraries', headers: { 'x-lumina-local-owner': owner } })).statusCode, 401);
  await f.restart();
  const anonymous = (await f.app.inject('/api/auth/status')).json();
  assert.equal(anonymous.setupRequired, false);
  assert.equal(anonymous.usernameRequired, true);
  assert.equal(anonymous.currentUser, null);
  assert.deepEqual((await f.app.inject({ url: '/api/auth/status', headers })).json().currentUser, user);
  const login = (username: string | undefined, passcode: string) =>
    f.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, passcode } });
  for (const name of [undefined, 'admin', accounts[1 - winner][0]]) {
    assert.equal((await login(name, currentPasscode)).statusCode, 401);
  }
  assert.equal((await login(username, 'wrong-password')).statusCode, 401);
  assert.deepEqual((await login(username.toUpperCase(), currentPasscode)).json().status.currentUser, user);
  const addMember = (name: string) => f.app.inject({
    method: 'POST', url: '/api/users', headers, payload: { username: name, passcode: 'test-member' },
  });
  assert.equal((await addMember(username.toLowerCase())).statusCode, 409);
  assert.equal((await addMember('family')).statusCode, 201);
  assert.equal((await login('family', 'test-member')).json().status.currentUser.role, 'viewer');
  assert.equal((await f.app.inject({ method: 'POST', url: '/api/auth/passcode', headers, payload: { currentPasscode, newPasscode: null } })).statusCode, 200);
  await f.restart();
  assert.equal((await f.app.inject('/api/auth/status')).json().setupRequired, false);
  assert.equal((await f.setup('another')).statusCode, 409);
  assert.equal((await login(undefined, owner)).statusCode, 200);
});

test('setup refuses remote HTTP, untrusted forwarding and public clients, supports LAN HTTPS proxy', async t => {
  const remote = '192.168.1.42';
  const proxy = { 'x-forwarded-proto': 'https', 'x-forwarded-for': remote };
  const f = await fixture(t);
  assert.equal((await f.setup('owner', undefined, remote)).statusCode, 403);
  assert.equal((await f.setup('owner', undefined, remote, proxy)).statusCode, 403);
  const untrusted = await fixture(t, { trustProxy: true });
  assert.equal((await untrusted.setup('owner', undefined, remote, proxy)).statusCode, 403);
  const nas = await fixture(t, { trustProxy: true, trustedProxyIps: [remote] });
  for (const source of ['', '192.0.2.4', '192.0.2.4, 10.0.0.2']) {
    const headers = { ...proxy, 'x-forwarded-for': source };
    assert.equal((await nas.setup('owner', undefined, remote, headers)).statusCode, 403);
  }
  assert.equal((await nas.setup('owner', undefined, '192.0.2.4', proxy)).statusCode, 403);
  for (const header of ['x-real-ip', 'cf-connecting-ip']) {
    const check = await nas.app.inject({ url: '/api/auth/status', remoteAddress: remote, headers: { ...proxy, [header]: '203.0.113.5' } });
    assert.equal(check.json().setupAllowed, false);
    const mismatch = await nas.app.inject({ url: '/api/auth/status', remoteAddress: remote, headers: { ...proxy, [header]: '10.203.0.13' } });
    assert.equal(mismatch.json().setupAllowed, false);
  }
  const loopback = await nas.app.inject({ url: '/api/auth/status', remoteAddress: '127.0.0.1',
    headers: { ...proxy, 'x-forwarded-for': '::1' } });
  assert.equal(loopback.json().setupAllowed, true);
  const result = await nas.setup('admin', undefined, remote, proxy);
  assert.equal(result.statusCode, 200, result.body);
  assert.ok(result.cookies[0].secure);
  assert.equal((await nas.app.inject({method: 'POST', url: '/api/auth/login', payload: {passcode: 'new-password'}})).statusCode, 401);
});

test('managed, upgraded and previously used databases never accept initial setup', async t => {
  for (const options of [{ managed: true }, { legacy: true }]) {
    const f = await fixture(t, options);
    assert.equal((await f.app.inject('/api/auth/status')).json().setupRequired, false);
    assert.equal((await f.setup('invalid')).statusCode, 409);
  }
  const f = await fixture(t);
  f.db.exec("INSERT INTO libraries(name,root_path,created_at) VALUES ('test','/test','today'); DELETE FROM libraries");
  assert.equal((await f.setup('owner')).statusCode, 409);
});

test('tray login is explicit, local, one-use and only for existing galleries without a password', async t => {
  for (const options of [{}, { managed: true }]) {
    const { cfg, db } = await fixture(t, options);
    assert.equal(trayLoginAvailable(cfg, db), false);
    assert.equal(issueTrayLoginCode(cfg, db), null);
  }
  const f = await fixture(t, { legacy: true });
  const { cfg, db } = f;
  const login = (passcode: string, remoteAddress = '127.0.0.1') =>
    f.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload: { passcode } });
  assert.equal(trayLoginAvailable(cfg, db), true);
  const stale = issueTrayLoginCode(cfg, db)!;
  const code = issueTrayLoginCode(cfg, db)!;
  assert.ok(code && stale !== code);
  assert.equal((await f.app.inject('/api/auth/status')).body.includes(code), false);
  assert.equal((await login(code, '192.0.2.8')).statusCode, 400);
  assert.equal((await login(stale)).statusCode, 401);
  const response = await login(code);
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status.currentUser.role, 'admin');
  assert.ok(response.headers['x-lumina-session-proof']);
  assert.equal((await login(code)).statusCode, 401);
  const expired = issueTrayLoginCode(cfg, db, Date.now() - 61_000)!;
  assert.equal((await login(expired)).statusCode, 401);
  const pending = issueTrayLoginCode(cfg, db)!;
  await f.restart();
  assert.equal((await login(pending)).statusCode, 401);
  db.prepare("INSERT OR REPLACE INTO app_settings VALUES ('admin_passcode_hash', 'set', 'today')").run();
  assert.equal(trayLoginAvailable(cfg, db), false);
  assert.equal(issueTrayLoginCode(cfg, db), null);
});
