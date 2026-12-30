import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { attachRouteRecorder, buildOpenApiDocument } from '../src/services/apiContract.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp, extractCookieHeader } from './fixtures/ownerApp.js';

test('the route recorder refuses unclassified APIs, including custom HEAD routes', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  attachRouteRecorder(app);
  assert.throws(() => app.post('/api/unclassified', async () => ({})), /minRole/);
  assert.throws(() => app.head('/api/unclassified', async () => ({})), /minRole/);
});

test('all registered API operations declare a minimum role and enforce it before handler side effects', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-roles-'));
  const cfg = createConfig({ dataDir: root, port: 0, adminPasscodeEnv: null });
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
    await rm(root, { recursive: true, force: true });
  });
  let dispatched = false;
  app.get(
    '/api/role-check',
    {
      config: { minRole: 'member' },
      preValidation: async () => {
        db.exec("UPDATE users SET role='viewer' WHERE username='member'");
      },
    },
    async () => {
      dispatched = true;
      return {};
    },
  );
  app.post(
    '/api/role-check',
    {
      config: { minRole: 'admin' },
      preValidation: async () => {
        db.exec("UPDATE users SET role='member' WHERE username='operator'");
      },
    },
    async () => {
      dispatched = true;
      return {};
    },
  );
  await app.ready();
  const doc = buildOpenApiDocument(app, 'fixture') as {
    paths: Record<string, Record<string, { 'x-min-role': string; security: unknown[] }>>;
  };
  const publicRoutes = new Set([
    'GET /api/health',
    'GET /api/auth/status',
    'POST /api/auth/setup',
    'POST /api/auth/login',
    'POST /api/auth/logout',
    'GET /api/system/pwa-icon/{size}',
  ]);
  let count = 0;
  const roles: Record<string, number> = {};
  for (const [url, methods] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      count++;
      const key = method.toUpperCase() + ' ' + url;
      const role = op['x-min-role'];
      assert.ok(['public', 'viewer', 'member', 'admin'].includes(role), key);
      if (url !== '/api/role-check') roles[role] = (roles[role] ?? 0) + 1;
      assert.equal(op.security.length === 0, role === 'public', key);
      assert.equal(
        role === 'public',
        publicRoutes.has(key) || url.startsWith('/api/public/shares/{token}'),
        key,
      );
      if (
        /^\/api\/(?:backup|users|ingest|import\/local|media\/purge|export\/local)(?:\/|$)/.test(
          url,
        ) ||
        key === 'POST /api/libraries' ||
        key === 'DELETE /api/libraries/{id}'
      )
        assert.equal(role, 'admin', key);
    }
  }
  assert.ok(count >= 187, 'including all nested and generated API routes');
  t.diagnostic('Production API minimum roles ' + JSON.stringify(roles));
  const remoteAddress = '192.0.2.30';
  assert.equal((await app.inject({ url: '/api/backup/summary', remoteAddress })).statusCode, 401);
  for (const role of ['viewer', 'member', 'admin', 'operator']) {
    const username = role === 'admin' ? 'scoped' : role;
    const payload = {
      username,
      passcode: 'fixture-pass',
      role: role === 'operator' ? 'admin' : role,
      allowedLibraryIds: role === 'admin' ? [] : null,
    };
    const created = await app.inject({ method: 'POST', url: '/api/users', payload });
    assert.equal(created.statusCode, 201, created.body);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress,
      payload,
    });
    assert.equal(login.statusCode, 200, login.body);
    const headers = { cookie: extractCookieHeader(login.headers, 'lumina_user_session') };
    const request = (method: 'GET' | 'POST' | 'DELETE' | 'HEAD', url: string) =>
      app.inject({ method, url, headers, remoteAddress });
    assert.equal((await request('GET', '/api/libraries')).statusCode, 200);
    assert.equal((await request('GET', '/api/auth/sessions')).statusCode, 200);
    if (role === 'operator') {
      assert.equal((await request('GET', '/api/backup/progress')).statusCode, 200);
      assert.equal((await request('POST', '/api/role-check')).statusCode, 403);
      assert.equal(dispatched, false);
      continue;
    }
    assert.equal((await request('GET', '/api/shares')).statusCode, role === 'viewer' ? 403 : 200);
    for (const [method, url] of [
      ['GET', '/api/backup/download/example.zip'],
      ['HEAD', '/api/backup/summary'],
      ['POST', '/api/backup/create'],
      ['POST', '/api/backup/restore'],
      ['POST', '/api/libraries'],
      ['DELETE', '/api/libraries/1'],
      ['POST', '/api/media/purge/preview'],
      ['POST', '/api/media/purge'],
      ['POST', '/api/export/local'],
      ['GET', '/api/system/network'],
      ['POST', '/api/ai/start'],
    ] as const)
      assert.equal((await request(method, url)).statusCode, 403, role + ' ' + method + ' ' + url);
    if (role === 'member') {
      assert.equal((await request('GET', '/api/role-check')).statusCode, 403);
      assert.equal(dispatched, false);
    }
  }
});
