import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { createUpdateChecker } from '../src/services/softwareUpdates.js';
import { buildApp } from './fixtures/ownerApp.js';

const local = {
  version: '1.9.1', commit: null, committedAt: null,
  platform: 'darwin', arch: 'arm64', installation: 'macos' as const,
};
const name = 'LuminaPhoto-v1.10.0-macos-arm64-min14.0.dmg';
const stable = {
  tag_name: 'v1.10.0', published_at: '2026-01-02T00:00:00Z', draft: false, prerelease: false,
  body: '更新说明', html_url: 'https://example.com',
  assets: [{ name, state: 'uploaded', digest: 'sha256:' + 'a'.repeat(64), browser_download_url: 'https://example.com' }],
};

test('checks stable releases on demand, shares concurrent checks and selects official packages', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.github.com/repos/lldynamics/lumina-photo/releases/latest');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(init.headers, { Accept: 'application/vnd.github+json', 'User-Agent': 'LuminaPhoto' });
    assert.ok(init.signal);
    return Response.json(stable);
  });
  const checker = createUpdateChecker(local);
  assert.equal(checker.status().release, null);
  assert.equal(fetch.mock.callCount(), 0);
  const [first, second] = await Promise.all([checker.check(), checker.check()]);
  assert.deepEqual(first, second);
  assert.deepEqual(await checker.check(), first);
  assert.deepEqual(checker.status(), first);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(first.release?.comparison, 'available');
  assert.equal(first.release.url, 'https://github.com/lldynamics/lumina-photo/releases/tag/v1.10.0');
  assert.equal(first.release.download?.url, 'https://github.com/lldynamics/lumina-photo/releases/download/v1.10.0/' + name);
  assert.equal(first.release.download.sha256, 'a'.repeat(64));
  const now = t.mock.method(Date, 'now', () => Date.parse(first.release!.checkedAt) + 60_001);
  assert.equal(checker.status().release, null);
  assert.equal(fetch.mock.callCount(), 1);
  now.mock.restore();
  await checker.check();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal((await createUpdateChecker({ ...local, arch: 'x64' }).check()).release?.download, null);
  assert.equal((await createUpdateChecker({ ...local, installation: 'container' }).check()).release?.download, null);
  const source = await createUpdateChecker({ ...local, installation: 'source' }).check();
  assert.equal(source.release?.download?.url, 'https://github.com/lldynamics/lumina-photo/archive/refs/tags/v1.10.0.zip');
});

test('avoids downgrade links, handles later source commits, and selects NAS bundles independently', async t => {
  const nas = 'Lumina-Release-aaaabbbbccccdddd.zip';
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ...stable, assets: [...stable.assets, { name: nas, state: 'uploaded' }],
  }));
  for (const [version, expected] of [['1.10.0', 'current'], ['v2.0.0', 'ahead'], ['unknown', 'unknown'], ['1.2.0-dev', 'unknown']]) {
    const { release } = await createUpdateChecker({ ...local, version }).check();
    assert.equal(release?.comparison, expected);
    assert.equal(release?.download, null);
  }
  const container = { ...local, installation: 'container' as const, platform: 'linux' };
  assert.equal((await createUpdateChecker(container).check()).release?.download?.name, nas);
  const { release } = await createUpdateChecker({ ...container, committedAt: '2026-01-03T00:00:00Z' }).check();
  assert.equal(release?.comparison, 'laterCommit');
  assert.equal(release.download, null);
});

test('rejects pre-releases, malformed or oversized responses, and permits retry after failures', async t => {
  const replies = [
    Response.json({ ...stable, draft: true }), Response.json({ ...stable, prerelease: true }),
    Response.json({ ...stable, tag_name: 'v1.10.0-rc.1' }), Response.json({ ...stable, tag_name: 'v1.10.0/other' }),
    Response.json({ ...stable, published_at: null }), new Response('broken'),
    Response.json({ ...stable, body: 'a'.repeat(524288) }),
  ];
  t.mock.method(globalThis, 'fetch', async () => replies.shift() ?? Response.json(stable));
  const checker = createUpdateChecker(local);
  while (replies.length) await assert.rejects(checker.check(), /格式异常/);
  assert.equal(checker.status().release, null);
  assert.equal((await checker.check()).release?.comparison, 'available');
});

test('only global admins can request a check, and offline errors never report a current release', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-updates-'));
  const cfg = createConfig({ dataDir: root, port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const get = { method: 'GET' as const, url: '/api/system/updates' };
  const check = { method: 'POST' as const, url: '/api/system/updates/check' };
  for (const req of [get, check]) {
    assert.equal((await app.inject({ ...req, remoteAddress: '192.0.2.1' })).statusCode, 401);
  }
  for (const role of ['viewer', 'member']) {
    const payload = { username: 'update' + role, passcode: 'test-password-123' };
    const user = await app.inject({ method: 'POST', url: '/api/users', payload: { ...payload, displayName: role, role } });
    assert.equal(user.statusCode, 201);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload });
    assert.equal(login.statusCode, 200);
    const cookie = login.cookies.map(c => c.name + '=' + c.value).join('; ');
    for (const req of [get, check]) assert.equal((await app.inject({ ...req, headers: { cookie } })).statusCode, 403);
  }
  assert.equal((await app.inject(get)).json().release, null);
  assert.equal(fetch.mock.callCount(), 0);
  const failed = await app.inject(check);
  assert.equal(failed.statusCode, 502);
  assert.match(failed.json().error, /无法连接 GitHub/);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 429 }));
  assert.match((await app.inject(check)).json().error, /限制/);
  fetch.mock.mockImplementation(async () => Response.json(stable));
  assert.equal((await app.inject(check)).json().release.version, '1.10.0');
  assert.equal((await app.inject(get)).json().release.version, '1.10.0');
  assert.equal(fetch.mock.callCount(), 3);
});
