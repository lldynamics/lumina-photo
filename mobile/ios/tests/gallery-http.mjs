// Optional cross-language contract test. Only synthetic rows in a disposable library.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../../../server/package.json', import.meta.url));
await import(pathToFileURL(require.resolve('tsx/esm')).href);
const { openDatabase } = await import('../../../server/src/db/connection.ts');
const { initSchema } = await import('../../../server/src/db/schema.ts');
const { createConfig, ensureDataDirs } = await import('../../../server/src/config.ts');
const { ScanManager } = await import('../../../server/src/media/scanner.ts');
const { rootIdentity } = await import('../../../server/src/media/libraryRoots.ts');
const { exiftool } = await import('../../../server/src/media/metadata.ts');
const { setRequestAuth } = await import('../../../server/src/routes/auth.ts');
const { registerFamilyAlbums } = await import('../../../server/src/routes/familyAlbums.ts');
const { registerSearchConditions } = await import('../../../server/src/routes/searchConditions.ts');
const { registerTimelineRoutes } = await import('../../../server/src/routes/timeline.ts');
const { registerMediaRoutes } = await import('../../../server/src/routes/media.ts');

const root = await mkdtemp(join(tmpdir(), 'lumina-mobile-http-'));
const cfg = createConfig({ dataDir: join(root, 'data'), adminPasscodeEnv: null });
ensureDataDirs(cfg);
const db = openDatabase(':memory:');
initSchema(db);
const scanner = new ScanManager(db, cfg);

async function run(mode, timeline = db) {
  const app = require('fastify')();
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (mode === 'legacy' && path === '/api/timeline/wall') return reply.code(404).send({});
    const purge = mode === 'purge' && ['/api/media/purge/preview', '/api/media/purge'].includes(path);
    if (!purge && !path.startsWith('/api/timeline/') && !path.startsWith('/api/family') &&
        !['/api/mobile/search-conditions', '/api/media/batch', '/api/media/batch-date'].includes(path)) {
      return reply.code(404).send({});
    }
    setRequestAuth(req, {
      authenticated: true, authRequired: true, hasPasscode: true, isLoopback: true, requireOnLoopback: false,
      envManaged: false, currentUser: { role: purge ? 'admin' : 'member', id: 1, username: 'test', displayName: 'Test', allowedLibraryIds: null },
    });
  });
  registerTimelineRoutes(app, timeline);
  if (mode === 'current' || mode === 'purge') {
    registerSearchConditions(app, db);
    registerFamilyAlbums(app, db);
    registerMediaRoutes(app, cfg, db, scanner);
  }
  try {
    if (mode === 'current') {
      const post = async (url, payload) => {
        const response = await app.inject({ method: 'POST', url, payload });
        assert.equal(response.statusCode, 200, response.body);
      };
      await post('/api/family', { name: '旅行' });
      await post('/api/family/1/items', { ids: [1, 2, 3] });
    }
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = spawn(process.argv[2], ['--loopback-fixture', origin, mode], { stdio: 'inherit' });
    const [code] = await once(client, 'exit');
    assert.equal(code, 0, 'Swift client failed in ' + mode + ' mode');
  } finally {
    await app.close();
  }
}

try {
  db.prepare("INSERT INTO libraries (name,root_path,created_at) VALUES ('Synthetic',?,'')").run(join(root, 'photos'));
  const insert = db.prepare(`INSERT INTO media (library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
    file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,width,height,created_at,updated_at,estimated_period,
    is_favorite,indexed_file_revision) VALUES (1,?,'',?,'.jpg','photo','image/jpeg',1000,?,?,?,?,?,1200,800,?,?,?,?,?)`);
  for (let i = 1; i <= 1530; i++) {
    const ts = Date.UTC(2026, 1, 1) - i * 930000;
    const iso = new Date(ts).toISOString();
    insert.run(i + '.jpg', i + '.jpg', ts, iso, ts, iso.slice(0, 7), iso.slice(0, 10), iso, iso,
      i === 4 ? '1980~1984~winter' : null, i % 3 === 0 ? 1 : 0, 'v' + i);
  }
  db.exec(`INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at)
      VALUES(1,'test','Test','member','fixture','','');
    INSERT INTO albums(id,name,created_at,updated_at) VALUES(1,'合成相册','','');
    INSERT INTO tags(path,created_at) VALUES('旅行/西湖','');
    INSERT INTO media_tags VALUES(1,1);
    UPDATE media SET location_name='中国 · 浙江 · 杭州', gps_lat=30, gps_lng=120 WHERE id IN (1,2);`);
  const face = db.prepare("INSERT INTO media_faces(media_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,1,1,1,1,X'01','')");
  for (const n of [1, 1, 2, 2, 3]) face.run(n);
  await run('legacy');
  await run('current');
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE rating=4').get().n, 513);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE deleted_at IS NULL').get().n, 1530);
  assert.equal(db.prepare('SELECT count(*) n FROM album_media').get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM media WHERE id IN (1,2) AND gps_lat=30 AND gps_lng=120 AND location_name='西湖'").get().n, 2);
  // Two catalog-only entries in an empty, disposable volume. No OS trash calls.
  const photos = join(root, 'photos');
  await mkdir(photos);
  db.prepare('UPDATE libraries SET root_identity=? WHERE id=1').run(rootIdentity(photos));
  db.exec("UPDATE media SET deleted_at='fixture' WHERE id IN (1529,1530)");
  await run('purge');
  assert.equal(db.prepare('SELECT count(*) n FROM media').get().n, 1528);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE id IN (1529,1530)').get().n, 0);
} finally {
  await scanner.stopAll();
  await exiftool.end();
  db.close();
  await rm(root, { recursive: true, force: true });
}

// Test real HTTP encoding and decoding on the Mac, without doubles for
// the timeline API, album IDs or page boundary calculations.
if (process.argv.includes('--benchmark')) {
  const index = openDatabase(':memory:');
  try {
    initSchema(index);
    index.prepare("INSERT INTO libraries (name,root_path,created_at) VALUES ('Synthetic',?,'')").run(join(root, 'benchmark'));
    const insert = index.prepare(`INSERT INTO media (library_id,rel_path,filename,ext,media_type,mime_type,file_size,
      mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,width,height,created_at,updated_at,is_favorite)
      VALUES (1,?,?,'jpg','photo','image/jpeg',1000,?,?,?,?,?,1200,800,?,?,?)`);
    let count = 0;
    for (const size of [100000, 300000, 500000]) {
      index.exec('BEGIN');
      while (count < size) {
        const ts = Date.UTC(2026, 6, 1) - count * 1000000;
        const iso = new Date(ts).toISOString();
        const file = ++count + '.jpg';
        insert.run(file, file, ts, iso, ts, iso.slice(0, 7), iso.slice(0, 10), iso, iso, count % 10 === 0 ? 1 : 0);
      }
      index.exec('COMMIT');
      await run(String(size), index);
    }
  } finally {
    index.close();
  }
}
