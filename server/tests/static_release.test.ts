import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { buildApp } from '../src/app.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

test('a running server serves assets from the current web build and returns 404 for missing resources', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-static-release-'));
  const dist = path.join(root, 'dist');
  const stage = path.join(root, 'next');
  const cfg = createConfig({ dataDir: path.join(root, 'data'), webDistDir: dist, host: '127.0.0.1', port: 0, adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeBuild(destination: string, hash: string) {
    await fs.mkdir(path.join(destination, 'assets'), { recursive: true });
    await fs.writeFile(path.join(destination, 'index.html'), `<script type="module" src="/assets/index-${hash}.js"></script>`);
    await fs.writeFile(path.join(destination, 'assets', `index-${hash}.js`), `console.log('${hash}');`);
    await fs.writeFile(path.join(destination, 'assets', '.internal'), 'internal');
    await fs.writeFile(path.join(destination, 'manifest.webmanifest'), '{}');
    await fs.writeFile(path.join(destination, 'sw.js'), `const hash = '${hash}';`);
    await fs.writeFile(path.join(destination, 'theme-init.js'), `const hash = '${hash}';`);
  }

  assert.match((await app.inject('/')).body, /前端尚未构建/);
  await writeBuild(dist, 'previous');
  const before = await app.inject('/assets/index-previous.js');
  assert.equal(before.statusCode, 200);
  assert.match(String(before.headers['content-type']), /javascript/);

  await writeBuild(stage, 'current');
  await fs.rename(dist, path.join(root, 'previous'));
  await fs.rename(stage, dist);

  for (const url of ['/', '/s/exampleToken?preview=1', '/s/exampleToken/']) {
    const page = await app.inject(url);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /index-current\.js/);
    assert.equal(page.headers['cache-control'], url.startsWith('/s/') ? 'private, no-store' : 'no-cache');
  }
  for (const url of ['/s/', '/s/%E4%BB', '/s/' + 'a'.repeat(150)]) {
    const invalid = await app.inject(url);
    assert.ok([400, 414].includes(invalid.statusCode), url);
    assert.match(invalid.body, /分享链接无效/);
    assert.equal(invalid.headers['cache-control'], 'private, no-store');
  }
  const badApi = await app.inject('/api/public/shares/%E4%BB');
  assert.equal(badApi.statusCode, 400);
  assert.equal(badApi.json().code, 'FST_ERR_BAD_URL');
  assert.equal((await app.inject('/api/auth/status')).headers['cache-control'], 'private, no-store');
  assert.equal((await app.inject('/api/shares')).headers['cache-control'], 'private, no-store');
  const after = await app.inject('/assets/index-current.js');
  assert.equal(after.statusCode, 200);
  assert.match(String(after.headers['content-type']), /javascript/);
  assert.match(String(after.headers['cache-control']), /immutable/);
  assert.equal(after.body, "console.log('current');");

  // Large content-hashed static bundles are compressed via Brotli when requested.
  const largeBundle = `export const payload = ${JSON.stringify('lumina-bundle-'.repeat(200))};\n`;
  await fs.writeFile(path.join(dist, 'assets', 'chunk-large.js'), largeBundle);
  const compressed = await app.inject({
    url: '/assets/chunk-large.js',
    headers: { 'accept-encoding': 'br, gzip' },
  });
  assert.equal(compressed.statusCode, 200);
  assert.equal(compressed.headers['content-encoding'], 'br');
  assert.match(String(compressed.headers['cache-control']), /immutable/);
  assert.equal(zlib.brotliDecompressSync(compressed.rawPayload).toString('utf8'), largeBundle);
  const head = await app.inject({ method: 'HEAD', url: '/assets/index-current.js' });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, '');
  assert.match((await app.inject('/sw.js')).body, /current/);
  const theme = await app.inject('/theme-init.js');
  assert.match(theme.body, /current/);
  assert.match(String(theme.headers['content-type']), /javascript/);
  assert.equal((await app.inject('/manifest.webmanifest')).statusCode, 200);

  for (const url of ['/assets/index-previous.js', '/assets/.internal', '/not-a-route', '/s/token/extra', '/api/missing', '/missing.js']) {
    const missing = await app.inject({ url, headers: { 'x-lumina-local-owner': (await fs.readFile(path.join(cfg.dataDir, '.owner-access'), 'utf8')).trim() } });
    assert.equal(missing.statusCode, 404, url);
    assert.doesNotMatch(missing.body, /index-current\.js|internal/);
  }
});
