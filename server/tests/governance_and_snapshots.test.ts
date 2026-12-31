import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { buildApp } from '../src/app.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { registerBackupRoutes, createBackupArchive, extractZipEntryToFile } from '../src/routes/backup.js';
import { createDatabaseSnapshot, getSnapshotsDir, listDatabaseSnapshots } from '../src/services/dbSnapshotService.js';

test('full snapshots isolate SQLite work, reject overlapping jobs and keep same-millisecond names unique', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-worker-snapshot-'));
  const cfg = createConfig({ dataDir: root });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  t.after(async () => { db.close(); await fs.rm(root, { recursive: true, force: true }); });
  initSchema(db);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const statements = t.mock.method(db, 'prepare');
  const take = () => createDatabaseSnapshot(cfg, db, { label: 'manual' });
  const [first, concurrent] = await Promise.allSettled([take(), take()]);
  assert.equal(first.status, 'fulfilled');
  assert.ok(concurrent.status === 'rejected' && concurrent.reason.statusCode === 409);
  const next = await take();
  assert.notEqual(first.value.name, next.name);
  assert.equal((await listDatabaseSnapshots(cfg)).length, 2);
  assert.equal(next.schemaVersion, db.prepare('PRAGMA user_version').get()?.user_version);
  assert.ok(!statements.mock.calls.some(call => /VACUUM|integrity_check|foreign_key_check/i.test(String(call.arguments[0]))));
  assert.equal(next.counts.media, 0);
});

test('full snapshots verify an in-memory backup and release the lock after a worker failure', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-memory-snapshot-'));
  const cfg = createConfig({ dataDir: root });
  ensureDataDirs(cfg);
  const db = openDatabase(':memory:');
  t.after(async () => { db.close(); await fs.rm(root, { recursive: true, force: true }); });
  db.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE libraries (id INTEGER PRIMARY KEY);
    CREATE TABLE media (library_id INTEGER REFERENCES libraries(id));
    INSERT INTO media VALUES (12);
    PRAGMA foreign_keys = ON;
  `);
  await assert.rejects(createDatabaseSnapshot(cfg, db), /外键校验发现 1 条异常/);
  assert.deepEqual(await fs.readdir(getSnapshotsDir(cfg)), []);
  db.exec('INSERT INTO libraries VALUES (12)');
  const verified = await createDatabaseSnapshot(cfg, db);
  assert.equal(verified.counts.media, 1);
  assert.equal(verified.sourcePath, ':memory:');
  assert.equal(verified.verified, true);
});

test('metadata archive excludes live sessions and audit details without changing the source', async t => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-redaction-')));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const cfg = createConfig({ dataDir });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  try {
    initSchema(db);
    db.exec(`
      INSERT INTO user_sessions(token_hash,username,display_name,role,ip,user_agent,created_at,last_seen_at,expires_at)
        VALUES ('fake-session-hash','fixture','Fixture','admin','192.0.2.1','synthetic-agent',1,1,2);
      INSERT INTO audit_logs(created_at,actor_username,actor_role,action,detail_json)
        VALUES ('2026-01-01','fixture','admin','auth.login','{"test":"synthetic-audit"}');
    `);
    const archive = await createBackupArchive(cfg, db, 'lumina-backup');
    const file = path.join(dataDir, 'export.db');
    await extractZipEntryToFile(path.join(cfg.backupsDir, archive.filename), 'lumina-v5.db', file);
    const exported = openDatabase(file);
    try {
      const counts = (source: typeof db) => ['user_sessions', 'audit_logs'].map(table =>
        source.prepare('SELECT count(*) AS n FROM ' + table).get()?.n);
      assert.deepEqual(counts(db), [1, 1]);
      assert.deepEqual(counts(exported), [0, 0]);
    } finally { exported.close(); }
    const bytes = await fs.readFile(file);
    for (const marker of ['fake-session-hash', 'synthetic-agent', 'synthetic-audit']) assert.ok(!bytes.includes(marker));
  } finally { db.close(); }
});

for (const hours of [0, 1, 1.5, 597, 720, 721]) {
  test(`snapshot timer respects ${hours} hours, shutdown and a single in-flight snapshot`, async t => {
    const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-rotation-')));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const cfg = createConfig({ dataDir, autoBackupIntervalHours: 0 });
    ensureDataDirs(cfg);
    const db = openDatabase(cfg.dbPath);
    const app = Fastify();
    initSchema(db);
    const old = process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS;
    const hour = 3_600_000;
    try {
      process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS = String(hours);
      t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1) });
      const intervals = t.mock.method(globalThis, 'setInterval');
      const timeouts = t.mock.method(globalThis, 'setTimeout');
      registerBackupRoutes(app, cfg, db);
      assert.equal(intervals.mock.callCount(), 0);
      if (!hours || !Number.isInteger(hours)) {
        assert.equal(timeouts.mock.callCount(), 0);
        return;
      }
      const period = Math.min(720, hours);
      for (let i = 0; i < period; i++) {
        assert.equal(timeouts.mock.calls[i].arguments[1], hour);
        t.mock.timers.tick(hour);
      }
      // File I/O has not completed yet. Even a second period cannot overlap it.
      t.mock.timers.tick(period * hour);
      assert.equal(timeouts.mock.callCount(), period);
      if (hours === 1) {
        // A completed rotation must rearm, while closing the app must disarm it.
        const deadline = performance.now() + 5000;
        while (timeouts.mock.callCount() === period && performance.now() < deadline) {
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        assert.equal(timeouts.mock.callCount(), period + 1);
        assert.equal(timeouts.mock.calls[period].arguments[1], hour);
      }
      await app.close();
      const items = await listDatabaseSnapshots(cfg);
      assert.equal(items.length, 1);
      assert.equal(items[0].automatic, true);
      assert.equal(items[0].verified, true);
      t.mock.timers.tick(hours * hour);
      assert.equal((await fs.readdir(getSnapshotsDir(cfg))).length, 1);
    } finally {
      if (old === undefined) delete process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS;
      else process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS = old;
      await app.close();
      db.close();
    }
  });
}

function extractAuthHeaders(res: { headers: Record<string, unknown> }): { cookie: string; proof: string } {
  const rawSetCookie = res.headers['set-cookie'];
  const list = Array.isArray(rawSetCookie) ? rawSetCookie : typeof rawSetCookie === 'string' ? [rawSetCookie] : [];
  const sessionCookie = list.map((c) => String(c).split(';')[0]).find((c) => c.startsWith('lumina_'));
  const proof = String(res.headers['x-lumina-session-proof'] ?? '');
  assert.ok(sessionCookie && proof, 'login should emit session cookie and proof header');
  return { cookie: sessionCookie, proof };
}

test('active sessions, audit logs, OpenAPI 3.1 contract and verified full DB snapshots work end-to-end', async (t) => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-gov-')));
  const cfg = createConfig({ dataDir, port: 0, adminPasscodeEnv: null, storeAdminPasscode: false });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  t.after(async () => {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    db.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  // 1. Initial admin setup creates session 1 + audit entry.
  const setupRes = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    headers: { 'user-agent': 'Device-A' },
    payload: { username: 'owner', passcode: 'supersecret123' },
  });
  assert.equal(setupRes.statusCode, 200, setupRes.body);
  const sessA = extractAuthHeaders(setupRes);

  // 2. Failed login records auth.login_failed audit event.
  const badLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'owner', passcode: 'wrongpass' },
  });
  assert.equal(badLogin.statusCode, 401);

  // 3. Second device login creates session 2.
  const loginB = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'user-agent': 'Device-B' },
    payload: { username: 'owner', passcode: 'supersecret123' },
  });
  assert.equal(loginB.statusCode, 200, loginB.body);
  const sessB = extractAuthHeaders(loginB);

  const authHeaders = (s: { cookie: string; proof: string }) => ({
    cookie: s.cookie,
    'x-lumina-session-proof': s.proof,
  });

  // 4. GET /api/auth/sessions lists both sessions and marks current accurately.
  const listRes = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: authHeaders(sessA) });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const { sessions } = listRes.json() as { sessions: Array<{ tokenHash: string; userAgent: string; isCurrent: boolean }> };
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s) => s.isCurrent).length, 1);
  const other = sessions.find((s) => !s.isCurrent)!;
  assert.equal(other.userAgent, 'Device-B');

  // 5. Revoke Device-B from Device-A; Device-B immediately gets 401!
  const revokeRes = await app.inject({
    method: 'DELETE',
    url: `/api/auth/sessions/${other.tokenHash}`,
    headers: authHeaders(sessA),
  });
  assert.equal(revokeRes.statusCode, 200, revokeRes.body);

  const afterRevokeB = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: authHeaders(sessB) });
  assert.equal(afterRevokeB.statusCode, 401);

  // 6. Invalid tokenHash fails Fastify schema validation with 400.
  const badHashRes = await app.inject({
    method: 'DELETE',
    url: '/api/auth/sessions/not-a-valid-hash',
    headers: authHeaders(sessA),
  });
  assert.equal(badHashRes.statusCode, 400);

  // 7. OpenAPI 3.1 document exposes live routes (>120 paths).
  const openApiRes = await app.inject({ method: 'GET', url: '/api/system/openapi.json', headers: authHeaders(sessA) });
  assert.equal(openApiRes.statusCode, 200, openApiRes.body);
  const spec = openApiRes.json() as { openapi: string; paths: Record<string, unknown> };
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(Object.keys(spec.paths).length > 100, `expected >100 paths, got ${Object.keys(spec.paths).length}`);
  assert.ok('/api/auth/sessions' in spec.paths);
  assert.ok('/api/backup/snapshots' in spec.paths);
  assert.ok('/api/media/{id}/hls/master.m3u8' in spec.paths);

  // 8. Full DB snapshot create, list and delete.
  const snapCreate = await app.inject({
    method: 'POST',
    url: '/api/backup/snapshots',
    headers: authHeaders(sessA),
    payload: { label: 'nightly' },
  });
  assert.equal(snapCreate.statusCode, 201, snapCreate.body);
  const createdSnap = snapCreate.json() as { name: string; sha256: string; verified: boolean; schemaVersion: number; revision: string };
  assert.match(createdSnap.name, /^snapshot-.*-nightly$/);
  assert.match(createdSnap.sha256, /^[a-f0-9]{64}$/);
  assert.equal(createdSnap.verified, true);
  assert.ok(createdSnap.schemaVersion >= 2);

  const snapList = await app.inject({ method: 'GET', url: '/api/backup/snapshots', headers: authHeaders(sessA) });
  assert.equal(snapList.statusCode, 200);
  assert.equal((snapList.json() as { items: unknown[] }).items.length, 1);

  const snapshotUrl = '/api/backup/snapshots/' + createdSnap.name;
  const headers = authHeaders(sessA);
  const payload = { revision: createdSnap.revision };
  assert.equal((await app.inject({ method: 'DELETE', url: snapshotUrl, headers })).statusCode, 400);
  assert.equal((await app.inject({ method: 'DELETE', url: snapshotUrl, headers, payload: { revision: 'a'.repeat(64) } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: snapshotUrl + '/rehearse', headers, payload })).statusCode, 200);
  const health = (await app.inject({ method: 'GET', url: '/api/backup/snapshots', headers })).json().health;
  assert.equal(health.rehearsal.ok, true);
  assert.equal(health.rehearsal.revision, createdSnap.revision);
  const snapDel = await app.inject({ method: 'DELETE', url: snapshotUrl, headers, payload });
  assert.equal(snapDel.statusCode, 200, snapDel.body);

  // 9. Audit logs contain the recorded actions and enforce admin-only + schema validation.
  const auditRes = await app.inject({ method: 'GET', url: '/api/system/audit-logs?limit=20', headers: authHeaders(sessA) });
  assert.equal(auditRes.statusCode, 200, auditRes.body);
  const auditActions = (auditRes.json() as { items: Array<{ action: string }> }).items.map((i) => i.action);
  for (const expected of ['auth.setup', 'auth.login_failed', 'auth.login', 'auth.session_revoke', 'backup.snapshot_create', 'backup.snapshot_delete']) {
    assert.ok(auditActions.includes(expected), `expected audit action ${expected} in ${JSON.stringify(auditActions)}`);
  }

  const badAuditLimit = await app.inject({ method: 'GET', url: '/api/system/audit-logs?limit=9999', headers: authHeaders(sessA) });
  assert.equal(badAuditLimit.statusCode, 400);

  // 10. Create a viewer user and confirm viewer can manage own sessions but cannot access OpenAPI/audit-logs/snapshots.
  const createViewer = await app.inject({
    method: 'POST',
    url: '/api/users',
    headers: authHeaders(sessA),
    payload: { username: 'guest1', displayName: 'Guest', role: 'viewer', passcode: 'guestpass123' },
  });
  assert.equal(createViewer.statusCode, 201, createViewer.body);

  const guestLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'guest1', passcode: 'guestpass123' },
  });
  assert.equal(guestLogin.statusCode, 200);
  const guestSess = extractAuthHeaders(guestLogin);

  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: authHeaders(guestSess) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/sessions/revoke-others', headers: authHeaders(guestSess) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/system/openapi.json', headers: authHeaders(guestSess) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/system/audit-logs', headers: authHeaders(guestSess) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/backup/snapshots', headers: authHeaders(guestSess) })).statusCode, 403);
});
