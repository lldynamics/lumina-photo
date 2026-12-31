import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { buildApp } from './fixtures/ownerApp.js';
import { buildApp as buildProductionApp } from '../src/app.js';
import { createConfig, ensureDataDirs, ensurePrivateDataRoot } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/exifTool.js';
import { canonicalizeLibraryFolderPath, getBlockingLockForFolder } from '../src/media/folderPrivacy.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { openCheckedReadFile } from '../src/media/osTrash.js';
import { ScanManager } from '../src/media/scanner.js';
import { ZipEntryNames } from '../src/media/zipEntries.js';
import { configureAdminCredential } from '../src/routes/auth.js';
import { getOrCreateHmacSecret, verifySecretAsync } from '../src/services/cryptoAuth.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

const remoteAddress = '192.0.2.12';
after(() => exiftool.end());

async function setup(t: TestContext, adminPasscodeEnv: string | null = null, build = buildApp) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-security-followup-'));
  const library = path.join(root, 'library');
  fs.mkdirSync(library);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, adminPasscodeEnv });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await build(cfg, db, scanner, lan);
  t.after(async () => {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const libraryId = Number(db.prepare('INSERT INTO libraries (name, root_path, root_identity, created_at) VALUES (?, ?, ?, ?)')
    .run('fixture', library, rootIdentity(library), new Date().toISOString()).lastInsertRowid);
  return { app, cfg, db, root, library, libraryId };
}

function sessionCookie(header: string | string[] | undefined) {
  assert.equal(typeof header, 'string');
  return String(header).split(';')[0];
}

function delayHash(t: TestContext, passcode: string) {
  const original = crypto.scrypt;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(crypto, 'scrypt', (...args: Parameters<typeof original>) => {
    if (args[0] !== passcode) return original(...args);
    entered.resolve();
    void release.promise.then(() => original(...args));
  });
  return { entered: entered.promise, release: release.resolve };
}

test('account and share writes require a valid session immediately before commit', { timeout: 10000 }, async (t) => {
  const { app, db, libraryId } = await setup(t);
  const createUser = async (username: string, role: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/users', payload: { username, role, passcode: 'fixture-user' } });
    assert.equal(res.statusCode, 201, res.body);
    const login = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress, payload: { username, passcode: 'fixture-user' },
    });
    assert.equal(login.statusCode, 200, login.body);
    return { id: res.json().user.id, cookie: sessionCookie(login.headers['set-cookie']) };
  };
  const admin = await createUser('named-admin', 'admin');
  await createUser('second-admin', 'admin');
  const member = await createUser('named-member', 'member');
  const adminGate = delayHash(t, 'fixture-new-password');
  const pendingUpdate = app.inject({
    method: 'PATCH', url: '/api/users/' + admin.id, remoteAddress, headers: { cookie: admin.cookie },
    payload: { role: 'admin', passcode: 'fixture-new-password' },
  });
  await adminGate.entered;
  try {
    const demoted = await app.inject({ method: 'PATCH', url: '/api/users/' + admin.id, payload: { role: 'member' } });
    assert.equal(demoted.statusCode, 200, demoted.body);
  } finally {
    adminGate.release();
  }
  assert.equal((await pendingUpdate).statusCode, 403);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = ?').get(admin.id)?.role, 'member');

  const allowed = await app.inject({
    method: 'POST', url: '/api/shares', remoteAddress, headers: { cookie: member.cookie },
    payload: { shareType: 'folder', libraryId, passcode: 'fixture-share' },
  });
  assert.equal(allowed.statusCode, 201, allowed.body);
  const shareGate = delayHash(t, 'fixture-pending-share');
  const pendingShare = app.inject({
    method: 'POST', url: '/api/shares', remoteAddress, headers: { cookie: member.cookie },
    payload: { shareType: 'folder', libraryId, passcode: 'fixture-pending-share' },
  });
  await shareGate.entered;
  try {
    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', remoteAddress, headers: { cookie: member.cookie } });
    assert.equal(logout.statusCode, 200);
  } finally {
    shareGate.release();
  }
  assert.equal((await pendingShare).statusCode, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shares').get()?.n, 1);
});

test('environment credential mode persists across startup and can store a new local credential explicitly', async (t) => {
  const { cfg, db } = await setup(t, 'fixture-admin');
  const setting = db.prepare('SELECT value FROM app_settings WHERE key = ?');
  assert.equal(setting.get('admin_passcode_mode')?.value, 'environment');
  await assert.rejects(configureAdminCredential({ ...cfg, adminPasscodeEnv: null }, db), /LUMINA_ADMIN_PASSCODE/);
  const shared = { ...cfg, adminPasscodeEnv: 'fixture-new', storeAdminPasscode: true };
  const local = await configureAdminCredential(shared, db);
  assert.equal(local, shared);
  assert.equal(local.adminPasscodeEnv, null);
  assert.equal(setting.get('admin_passcode_mode'), undefined);
  assert.equal(setting.get('admin_require_on_loopback')?.value, '1');
  assert.equal(await verifySecretAsync('fixture-new', String(setting.get('admin_passcode_hash')?.value)), true);
});

test('anonymous logout creates no revocation records and environment cookies have keyed fingerprints', async (t) => {
  const { app, db, cfg } = await setup(t, 'fixture-admin');
  assert.equal((await app.inject('/api/auth/status')).json().requireOnLoopback, true);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload: { passcode: cfg.adminPasscodeEnv } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = sessionCookie(login.headers['set-cookie']);
  const { fp } = JSON.parse(Buffer.from(cookie.slice(cookie.indexOf('=') + 1).split('.')[0], 'base64url').toString());
  assert.notEqual(fp, crypto.createHash('sha256').update('env:' + cfg.adminPasscodeEnv).digest('hex'));
  const status = () => app.inject({ method: 'GET', url: '/api/auth/status', remoteAddress, headers: { cookie } });
  assert.equal((await status()).json().authenticated, true);
  const guestLogout = await app.inject({
    method: 'POST', url: '/api/auth/logout', remoteAddress, headers: { cookie: 'lumina_admin_session=invalid' },
  });
  assert.equal(guestLogout.statusCode, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM revoked_sessions').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM folder_unlock_generations').get()?.n, 0);
  await app.inject({ method: 'POST', url: '/api/auth/logout', remoteAddress, headers: { cookie } });
  assert.equal((await status()).json().authenticated, false);
  const browser = await app.inject({ method: 'GET', url: '/api/auth/status', headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(browser.statusCode, 403);
});

test('logout reports a failed revocation and can be retried without losing the session', async t => {
  const { app, db, cfg } = await setup(t, 'fixture-admin', buildProductionApp);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload: { passcode: cfg.adminPasscodeEnv } });
  assert.equal(login.statusCode, 200);
  const headers = { cookie: sessionCookie(login.headers['set-cookie']), 'x-lumina-session-proof': String(login.headers['x-lumina-session-proof']) };
  const logout = () => app.inject({ method: 'POST', url: '/api/auth/logout', remoteAddress, headers });
  const active = async () => (await app.inject({ url: '/api/auth/status', remoteAddress, headers })).json().authenticated;
  assert.equal(await active(), true);
  db.exec('PRAGMA query_only=ON');
  try {
    const failed = await logout();
    assert.equal(failed.statusCode, 503);
    assert.equal(failed.headers['set-cookie'], undefined);
    assert.ok(!failed.json().ok);
  } finally {
    db.exec('PRAGMA query_only=OFF');
  }
  assert.equal(await active(), true);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_logs WHERE action='auth.logout'").get()?.n, 0);
  // A failure after the first write must roll back the whole change.
  db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON user_sessions BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.equal((await logout()).statusCode, 503);
  assert.equal(db.prepare('SELECT count(*) n FROM revoked_sessions').get()?.n, 0);
  assert.equal(await active(), true);
  db.exec('DROP TRIGGER fail_delete');
  assert.equal((await logout()).statusCode, 200);
  assert.equal(await active(), false);
  assert.equal(db.prepare('SELECT count(*) n FROM user_sessions').get()?.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM revoked_sessions').get()?.n, 1);
});

test('folder creation uses the same path for privacy checks and disk operations', async (t) => {
  const { app, db, library, libraryId } = await setup(t);
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(library, 'vault'));
  db.prepare('INSERT INTO folder_privacy VALUES (?, ?, 0, ?, ?, ?)').run(libraryId, 'vault', 'fixture-lock', now, now);
  const create = (name: string) => app.inject({ method: 'POST', url: '/api/folder-albums/create', payload: { libraryId, name } });
  assert.equal((await create(' vault / child ')).statusCode, 403);
  assert.equal(fs.existsSync(path.join(library, 'vault', 'child')), false);
  assert.equal((await create('public / child')).statusCode, 201);
  assert.equal(fs.existsSync(path.join(library, 'public', 'child')), true);
  if (process.platform !== 'win32') {
    const literal = 'literal\\folder';
    fs.mkdirSync(path.join(library, literal));
    assert.equal(canonicalizeLibraryFolderPath(library, literal), literal);
    db.prepare('INSERT INTO folder_privacy VALUES (?, ?, 0, ?, ?, ?)').run(libraryId, literal, 'fixture-lock', now, now);
    assert.equal(getBlockingLockForFolder(db, libraryId, literal)?.folderPath, literal);
    assert.equal(getBlockingLockForFolder(db, libraryId, 'literal/folder'), null);
  }
});

test('chunk assembly reserves space for the second copy and can retry when space returns', async (t) => {
  const { app, cfg, library, libraryId } = await setup(t);
  const corrupt = path.join(cfg.tmpDir, 'chunks', '0'.repeat(24));
  fs.mkdirSync(corrupt, {recursive:true});
  fs.writeFileSync(path.join(corrupt,'meta.json'), '{');
  const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const init = await app.inject({ method: 'POST', url: '/api/import/chunked/init', payload: { libraryId, filename: 'image.jpg', fileSize: image.length } });
  assert.equal(init.statusCode, 200, init.body);
  const url = '/api/import/chunked/' + init.json().uploadId;
  const part = await app.inject({ method: 'PUT', url: url + '/0', headers: { 'content-type': 'application/octet-stream' }, payload: image });
  assert.equal(part.statusCode, 200, part.body);
  const constrained = t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 1024 ** 3, bsize: 1 }));
  try {
    const denied = await app.inject({ method: 'POST', url: url + '/complete' });
    assert.equal(denied.statusCode, 507, denied.body);
    assert.equal(fs.existsSync(path.join(library, 'image.jpg')), false);
  } finally {
    constrained.mock.restore();
  }
  const complete = await app.inject({ method: 'POST', url: url + '/complete' });
  assert.equal(complete.statusCode, 200, complete.body);
  assert.deepEqual(fs.readFileSync(path.join(library, 'image.jpg')), image);
});

test('original handle stays attached to the opened file and ZIP entry names are portable', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-read-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(root, 'original.jpg');
  fs.writeFileSync(original, 'original');
  const { handle } = await openCheckedReadFile(original, root);
  try {
    fs.renameSync(original, path.join(root, 'archived.jpg'));
    fs.writeFileSync(original, 'replacement');
    assert.equal(await handle.readFile('utf8'), 'original');
  } finally {
    await handle.close();
  }
  if (process.platform !== 'win32') {
    const shared = path.join(root, 'shared-data');
    fs.mkdirSync(shared, { mode: 0o755 });
    fs.chmodSync(shared, 0o755);
    assert.throws(() => ensurePrivateDataRoot(shared), /0700/);
  }
  const entry = new ZipEntryNames().reserve('', 'family\\photo.jpg', '.mov');
  assert.equal(entry.primary, 'family_photo.jpg');
  assert.equal(entry.motion, 'family_photo.mov');
});

test('local enrollment requires the owner file and signed-in browser access requires its origin proof', async t => {
  const { app, cfg } = await setup(t, null, buildProductionApp);
  const owner = fs.readFileSync(path.join(cfg.dataDir, '.owner-access'), 'utf8').trim();
  assert.equal((await app.inject('/api/auth/status')).json().authenticated, false);
  const payload = { passcode: owner };
  const proxied = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': '127.0.0.1' }, payload });
  assert.equal(proxied.statusCode, 400);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload });
  assert.equal(login.statusCode, 200);
  const cookie = sessionCookie(login.headers['set-cookie']);
  const proof = String(login.headers['x-lumina-session-proof']);
  assert.match(proof, /^[0-9a-f]{64}$/);
  const status = await app.inject({ url: '/api/auth/status', headers: { cookie } });
  assert.equal(status.json().authenticated, false);
  const read = await app.inject({ url: '/api/system/network', headers: { cookie, 'x-lumina-session-proof': proof } });
  assert.equal(read.statusCode, 200);
  const mac = crypto.createHmac('sha256', proof).update('GET /api/system/network?').digest('hex');
  assert.equal((await app.inject({ url: '/api/system/network?lumina_sig=' + mac, headers: { cookie } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/system/info?lumina_sig=' + mac, headers: { cookie } })).statusCode, 401);
  const changed = await app.inject({ method: 'POST', url: '/api/auth/passcode', headers: { cookie, 'x-lumina-session-proof': proof }, payload: { newPasscode: 'fixture-pass' } });
  assert.equal(changed.statusCode, 200);
  assert.equal((await app.inject({ url: '/api/system/network', headers: { cookie, 'x-lumina-session-proof': proof } })).statusCode, 401);
});

test('passcode update rechecks global library scope after hashing', { timeout: 10000 }, async t => {
  const { app, db } = await setup(t);
  const created = await app.inject({ method: 'POST', url: '/api/users', payload: {
    username: 'scope-admin', role: 'admin', passcode: 'fixture-user',
  } });
  assert.equal(created.statusCode, 201);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload: { username: 'scope-admin', passcode: 'fixture-user' } });
  const gate = delayHash(t, 'scope-change');
  const pending = app.inject({ method: 'POST', url: '/api/auth/passcode', remoteAddress,
    headers: { cookie: sessionCookie(login.headers['set-cookie']) }, payload: { newPasscode: 'scope-change' } });
  await gate.entered;
  try { db.prepare('UPDATE users SET allowed_library_ids = ? WHERE id = ?').run('[]', created.json().user.id); }
  finally { gate.release(); }
  assert.equal((await pending).statusCode, 409);
  assert.equal(db.prepare("SELECT value FROM app_settings WHERE key='admin_passcode_hash'").get(), undefined);
});

test('concurrent multipart streams share the available space and release their reservations', {timeout: 15000}, async t => {
  const {app,cfg,libraryId} = await setup(t);
  const upload = async (color: string) => {
    const image = await sharp({create:{width:6,height:6,channels:3,background:color}}).jpeg().toBuffer();
    const form = new FormData();
    form.append('libraryId', String(libraryId));
    form.append('files', new Blob([new Uint8Array(image)], {type:'image/jpeg'}), color + '.jpg');
    const encoded = new Response(form);
    return app.inject({method:'POST',url:'/api/import/upload',
      headers:{'content-type':encoded.headers.get('content-type')!}, payload:Buffer.from(await encoded.arrayBuffer())});
  };
  assert.equal((await upload('green')).statusCode,200);
  const original = fs.promises.statfs;
  t.mock.method(fs.promises, 'statfs', async (dir: string) =>
    dir === cfg.tmpDir ? { bavail: 1024 ** 3 + 48 * 1024 ** 2, bsize: 1 } : original(dir));
  // Hold the first request after its write, with its next window still reserved.
  const staged = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const lstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', async (...args: Parameters<typeof lstat>) => {
    const file = String(args[0]);
    if (file.startsWith(cfg.tmpDir + path.sep) && path.basename(file) === 'navy.jpg' && fs.existsSync(file)) {
      staged.resolve();
      await resume.promise;
    }
    return lstat(...args);
  });
  const first = upload('navy');
  await staged.promise;
  try {
    const denied = await upload('red');
    assert.equal(denied.statusCode,507,denied.body);
  } finally { resume.resolve(); }
  assert.equal((await first).statusCode,200);
  assert.equal((await upload('yellow')).statusCode,200);
});

test('active mobile session rotates once on the final day and keeps viewer permissions', async t => {
  const { app, db } = await setup(t);
  const username = 'reader', passcode = 'fixture-reader';
  const result = await app.inject({ method: 'POST', url: '/api/users', payload: { username, role: 'viewer', passcode } });
  assert.equal(result.statusCode, 201, result.body);
  const start = Date.now(), day = 86_400_000;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload: { username, passcode } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = sessionCookie(login.headers['set-cookie']);
  const renew = (value: string) => app.inject({ method: 'POST', url: '/api/auth/renew', remoteAddress, headers: { cookie: value } });
  assert.equal((await renew(cookie)).statusCode, 409);
  now += 29.5 * day;
  db.exec("CREATE TRIGGER reject_session BEFORE INSERT ON user_sessions BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  const rejected = await renew(cookie);
  assert.equal(rejected.statusCode, 503);
  assert.equal(rejected.headers['set-cookie'], undefined);
  assert.equal(rejected.headers['x-lumina-session-proof'], undefined);
  db.exec('DROP TRIGGER reject_session');
  const response = await renew(cookie);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().status.currentUser.role, 'viewer');
  assert.equal((await renew(cookie)).statusCode, 401);
  const next = sessionCookie(response.headers['set-cookie']);
  assert.notEqual(cookie, next);
  now += 29.5 * day;
  assert.equal((await renew(next)).statusCode, 409);
  now += day;
  assert.equal((await renew(next)).statusCode, 401);
});

test('passcode changes record exactly one new owner session and roll back on a registry failure', async t => {
  const { app, db } = await setup(t);
  const change = (payload: object, cookie?: string) => app.inject({
    method: 'POST', url: '/api/auth/passcode', payload, headers: cookie ? { cookie } : {},
  });
  const active = async (cookie: string) => (await app.inject({url: '/api/auth/status', headers: {cookie}})).json().authenticated;
  const currentPasscode = 'fixture-only';
  const first = await change({newPasscode: currentPasscode});
  assert.equal(first.statusCode, 200);
  const original = sessionCookie(first.headers['set-cookie']);
  const rotated = await change({currentPasscode, requireOnLoopback: true}, original);
  assert.equal(rotated.statusCode, 200, rotated.body);
  const current = sessionCookie(rotated.headers['set-cookie']);
  assert.equal(await active(original), false);
  const sessions = (await app.inject({url:'/api/auth/sessions', headers:{ cookie:current }})).json().sessions;
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].isCurrent, true);
  db.exec("CREATE TRIGGER reject_session BEFORE INSERT ON user_sessions BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  const failure = await change({currentPasscode, newPasscode:'another-fixture'}, current);
  assert.equal(failure.statusCode, 500);
  assert.equal(failure.headers['set-cookie'], undefined);
  assert.equal(await active(current), true);
  db.exec('DROP TRIGGER reject_session');
  assert.equal((await change({currentPasscode, newPasscode: null}, current)).statusCode, 200);
  assert.equal(await active(current), false);
  assert.equal(db.prepare('SELECT count(*) n FROM user_sessions WHERE user_id IS NULL').get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_logs WHERE action='auth.passcode'").get()?.n, 3);
});

test('login attempts share an IP limit even when a normalized name budget is exhausted', async t => {
  const { app } = await setup(t, 'fixture-only');
  const login = (username: string) => app.inject({method:'POST', url:'/api/auth/login', remoteAddress,
    payload:{username, passcode:'invalid'}});
  for (let i = 0; i < 8; i++) assert.equal((await login(i % 2 ? 'Example' : 'example')).statusCode, 401);
  assert.equal((await login('different')).statusCode, 401);
  for (let i = 9; i < 24; i++) assert.equal((await login('example')).statusCode, 429);
  assert.equal((await login('admin')).statusCode, 429);
  assert.equal((await login('other')).statusCode, 429);
});

test('named owner login failures use the same response as other invalid names after remote login is disabled', async t => {
  const { app, db } = await setup(t);
  db.exec("INSERT OR REPLACE INTO app_settings VALUES('admin_username','fixture-owner','now')");
  const login = (username:string) => app.inject({method:'POST',url:'/api/auth/login', remoteAddress,
    payload:{username, passcode:'invalid'}});
  const named = await login('fixture-owner'), missing = await login('missing');
  assert.equal(named.statusCode, 401);
  assert.equal(missing.statusCode, named.statusCode);
  assert.deepEqual(named.json(), missing.json());
});

test('folder rule changes and unlocks share a verification budget and identify password errors', async t => {
  const { app, libraryId } = await setup(t);
  const rule = (payload: object) => app.inject({method:'PUT', url:'/api/folder-privacy/rule', payload:{ libraryId, ...payload }});
  assert.equal((await rule({lockAction:'set', newPasscode:'fixture-only'})).statusCode, 200);
  const unlock = await app.inject({method:'POST', url:'/api/folder-privacy/unlock', payload:{libraryId, passcode:'wrong'}});
  assert.equal(unlock.statusCode, 401);
  assert.equal(unlock.json().code, 'FOLDER_PASSCODE_INVALID');
  for (let i = 1; i < 10; i++) {
    assert.equal((await rule({ lockAction:'remove', currentPasscode:'x'.repeat(257) })).statusCode, 401);
  }
  assert.equal((await rule({ lockAction:'change', currentPasscode:'wrong', newPasscode:'another' })).statusCode, 429);
});

test('folder shares check the registered root before creation and on public reads', async t => {
  const { app, db, libraryId } = await setup(t);
  const create = () => app.inject({method:'POST', url:'/api/shares', payload:{shareType:'folder', libraryId}});
  const result = await create();
  assert.equal(result.statusCode, 201, result.body);
  const url = '/api/public/shares/' + result.json().share.token;
  assert.equal((await app.inject(url)).statusCode, 200);
  db.exec("UPDATE libraries SET root_identity='stale'");
  assert.equal((await create()).statusCode, 404);
  assert.equal((await app.inject(url)).statusCode, 404);
});

test('tags attached to globally excluded files cannot be renamed, previewed or deleted through their ancestor', async t => {
  const { app, db } = await setup(t);
  db.exec(`INSERT INTO tags (id,path,created_at) VALUES(1,'tree',''),(2,'tree/private','');
    INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES (1,1,'hidden/a.jpg','hidden','a.jpg','jpg','photo','image/jpeg',10,1,'',1,'','','','');
    INSERT INTO media_tags(tag_id,media_id) VALUES (2,1);
    INSERT INTO folder_privacy (library_id,folder_path,is_excluded,updated_at) VALUES (1,'hidden',1,'now')`);
  const missing = await app.inject('/api/tags/999/delete-preview');
  assert.equal(missing.statusCode, 404);
  for (const base of ['/api/tags/', '/api/tags/spaces/']) {
    const url = base + '2';
    for (const response of [await app.inject(url + '/delete-preview'), await app.inject({method:'DELETE',url}),
      await app.inject({method:'PATCH', url, payload:{path:'moved'}})]) {
      assert.equal(response.statusCode, 404);
      assert.deepEqual(response.json(), missing.json());
      assert.ok(!response.body.includes('private'));
    }
  }
  // The visible ancestor behaves exactly as a stand-alone tag. Even a
  // successful rename and cascading delete cannot touch an invisible child.
  const rename = await app.inject({method:'PATCH',url:'/api/tags/1',payload:{path:'moved'}});
  assert.equal(rename.statusCode, 200);
  assert.ok(!rename.body.includes('private'));
  const preview = await app.inject('/api/tags/1/delete-preview');
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().childCount, 0);
  assert.equal(preview.json().mediaCount, 0);
  assert.ok(!preview.body.includes('private'));
  const deletion = await app.inject({method:'DELETE',url:'/api/tags/1?expectedVersion=' + preview.json().version});
  assert.equal(deletion.statusCode, 200);
  assert.ok(!deletion.body.includes('private'));
  assert.equal(db.prepare('SELECT path FROM tags WHERE id=2').get()?.path,'tree/private');
  assert.equal(db.prepare('SELECT media_id FROM media_tags WHERE tag_id=2').get()?.media_id, 1);
  const created = await app.inject({method:'POST',url:'/api/tags',payload:{path:'tree/private'}});
  assert.equal(created.statusCode, 201);
  assert.notEqual(created.json().id, 2);
  assert.deepEqual(created.json().tags.map((tag: { id: number }) => tag.id), [created.json().id]);
  for (let i = 0; i < 30; i++) {
    const response = await app.inject({method:'POST',url:'/api/tags',payload:{path:'tree/private'}});
    assert.equal(response.statusCode, 409);
    assert.ok(!response.body.includes('private'));
  }
  const blocked = await app.inject({method:'POST',url:'/api/tags',payload:{path:'new'}});
  assert.equal(blocked.statusCode, 429);
  assert.equal(db.prepare('SELECT media_id FROM media_tags WHERE tag_id=2').get()?.media_id, 1);
});

test('secret files reject links without changing permissions on the target', {skip:process.platform === 'win32'}, t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-secret-test-'));
  t.after(() => fs.rmSync(dataDir,{recursive:true,force:true}));
  const cfg = createConfig({dataDir});
  const target = path.join(dataDir,'fixture');
  fs.writeFileSync(target,'a'.repeat(64));
  fs.chmodSync(target,0o644);
  fs.symlinkSync(target,path.join(dataDir,'.admin_secret'));
  fs.linkSync(target,path.join(dataDir,'.share_secret'));
  for (const file of ['.admin_secret','.share_secret']) assert.throws(() => getOrCreateHmacSecret(cfg,file), /链接/);
  assert.equal(fs.statSync(target).mode & 0o777,0o644);
});

test('a cancelled compressed response closes the still-open source stream', async t => {
  const { app } = await setup(t);
  const source = new Readable({read() {}});
  app.get('/fixture-stream', async (_req, reply) => reply.type('text/plain').send(source));
  app.addHook('onSend', async (req, _reply, payload) => {
    if (req.url !== '/fixture-stream') return payload;
    assert.ok(payload instanceof Readable && payload !== source);
    payload.destroy();
    return Buffer.alloc(0);
  });
  const response = await app.inject({url:'/fixture-stream', headers:{'accept-encoding':'gzip'}});
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-encoding'], 'gzip');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(source.destroyed, true);
});

test('chunk admission skips previously closed responses and leaves the session writable and deletable', async t => {
  const {app, libraryId} = await setup(t);
  // Simulate a disconnect in an earlier global hook. Convert hijack() into
  // an observable response so the in-memory test transport can finish.
  app.addHook('onRequest', async (req,reply) => {
    if (!req.headers['x-fixture-disconnect']) return;
    Object.defineProperty(reply.raw, 'closed', {configurable:true, value:true});
    reply.hijack = () => {
      Reflect.deleteProperty(reply.raw, 'closed');
      return reply.code(204).send();
    };
  });
  const init = await app.inject({method:'POST',url:'/api/import/chunked/init',
    payload:{libraryId, filename:'fixture.jpg',fileSize:4}});
  assert.equal(init.statusCode, 200, init.body);
  const base = '/api/import/chunked/' + init.json().uploadId;
  const put = (closed:boolean) => app.inject({method:'PUT',url:base + '/0',payload:Buffer.alloc(4),
    headers:{'content-type':'application/octet-stream', ...(closed ? {'x-fixture-disconnect':'1'} : {})}});
  assert.equal((await put(true)).statusCode, 204);
  assert.equal((await put(false)).statusCode, 200);
  assert.equal((await app.inject({method:'DELETE',url:base})).statusCode, 200);
});
