// Optional cross-language contract test. Only synthetic rows in a disposable library.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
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
const { fileRevision, fileMtimeMs } = await import('../../../server/src/media/hash.ts');
const { exiftool } = await import('../../../server/src/media/metadata.ts');
const { setRequestAuth } = await import('../../../server/src/routes/auth.ts');
const { registerMobileLibrary } = await import('../../../server/src/routes/mobileLibrary.ts');
const { registerFamilyAlbums } = await import('../../../server/src/routes/familyAlbums.ts');
const { registerSearchConditions } = await import('../../../server/src/routes/searchConditions.ts');
const { registerTimelineRoutes } = await import('../../../server/src/routes/timeline.ts');
const { registerMediaRoutes } = await import('../../../server/src/routes/media.ts');
const { newTriage, resolvePicks, pickAdvance, pickPending } = await import('../../../web/src/lib/triageDraft.ts');

const root = await mkdtemp(join(tmpdir(), 'lumina-mobile-http-'));
const cfg = createConfig({ dataDir: join(root, 'data'), adminPasscodeEnv: null });
ensureDataDirs(cfg);
const db = openDatabase(':memory:');
initSchema(db);
const scanner = new ScanManager(db, cfg);

// Exercise both shipping codecs against the same temporary album. The web
// picker only loads a small window. The other IDs are bound on the server.
async function startWebHandoff(app) {
  const url = '/api/mobile/pick-draft';
  const selection = (await app.inject('/api/timeline/selection?picking=1')).json();
  const {selectionRevision} = selection;
  assert.ok(Number.isSafeInteger(selectionRevision));
  const load = async ids => {
    const response = await app.inject('/api/timeline/items?contentKey=1&selectionRevision=' + selectionRevision + '&ids=' + ids.join(','));
    assert.equal(response.statusCode, 200);
    return response.json().items;
  };
  const ids = selection.buckets.flatMap(b => b.ids).filter(id => id >= 2 && id <= 601).sort((a,b) => b-a);
  const source = newTriage(ids, selectionRevision);
  assert.deepEqual(source.ids, Array.from({ length: 600 }, (_,i) => 601 - i));
  const { board } = await resolvePicks(source, load);
  assert.equal(board.rows.size, 64);
  // No row for #119 was loaded in the browser. Its replacement must be
  // excluded before any NAS draft has been written. Roll back the fixture.
  assert.equal(board.draft.versions[119], undefined);
  db.exec("SAVEPOINT local_resume; UPDATE media SET indexed_file_revision='before-handoff' WHERE id=119");
  try {
    const local = await resolvePicks(board.draft, load, undefined, async (ids,versions) => {
      const checked = await app.inject({method:'POST',url:'/api/timeline/check-items',payload:{ids,versions,selectionRevision}});
      assert.equal(checked.statusCode, 200, checked.body);
      return checked.json().removed;
    });
    assert.deepEqual(local.board.draft.ids, ids.filter(id => id !== 119));
    assert.equal(local.removed, 1);
    assert.equal((await load([119])).length, 0);
    assert.equal((await app.inject(url)).json().revision, null);
    console.log('Local draft: unseen replacement rejected before first handoff without saving any device progress');
  } finally {
    db.exec('ROLLBACK TO local_resume; RELEASE local_resume');
  }
  let draft = board.draft;
  for (const mark of ['k','s','t']) draft = pickAdvance(draft, board.rows.get(draft.ids[draft.marks.length]), mark);
  draft.preferred = 601;
  draft.batchStart = 1;
  const write = await app.inject({method: 'POST', url, payload: {revision:null, draft, summary:true}});
  assert.equal(write.statusCode, 200, write.body);
  const saved = write.json();
  assert.deepEqual(saved.summary, {count:600, viewed:3});
  // Replace a seen and an unseen original before the phone resumes.
  db.exec("UPDATE media SET indexed_file_revision='replacement' WHERE id IN (600,119)");
  return async () => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200);
    const latest = response.json();
    assert.notEqual(latest.revision, saved.revision);
    const restored = await resolvePicks(latest.draft, load, undefined, undefined, true);
    assert.equal(restored.removed, 0);
    const back = restored.board.draft;
    assert.deepEqual(back.ids, source.ids.filter(id => id !== 600 && id !== 119));
    assert.equal(back.marks, 'ktf');
    assert.equal(back.ids[back.marks.length], 597);
    assert.equal(back.preferred, 601);
    assert.equal(back.batchStart, 1);
    assert.equal(back.batchSize, 20);
    assert.deepEqual(pickPending(restored.board,'t').map(row => row.id), [599]);
    assert.deepEqual(pickPending(restored.board,'f').map(row => row.id), [598]);
    const stale = await app.inject({method:'POST', url, payload:{revision:saved.revision, draft:null}});
    assert.equal(stale.statusCode, 409);
    const clear = await app.inject({method:'POST', url, payload:{revision:latest.revision, draft:null}});
    assert.equal(clear.statusCode, 200);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media WHERE id IN (598,599) AND (deleted_at IS NOT NULL OR is_favorite)').get().n, 0);
    console.log('Web → Swift → Web: 600 originals, seen and unseen replacements, position, preference, pending edits, conflict and cleanup passed');
  };
}

async function run(mode, timeline = db) {
  const app = require('fastify')();
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (mode === 'legacy' && path === '/api/timeline/wall') return reply.code(404).send({});
    const purge = mode === 'purge' && ['/api/media/purge/preview', '/api/media/purge'].includes(path);
    const hdr = mode === 'current' && path === '/api/media/1/hdr';
    const original = mode === 'original' && path === '/api/media/1201/original';
    if (!purge && !hdr && !original && !path.startsWith('/api/timeline/') && !path.startsWith('/api/family') &&
        !['/api/mobile/search-conditions', '/api/mobile/pick-draft', '/api/media/batch', '/api/media/batch-date'].includes(path)) {
      return reply.code(404).send({});
    }
    setRequestAuth(req, {
      authenticated: true, authRequired: true, hasPasscode: true, isLoopback: true, requireOnLoopback: false,
      envManaged: false, currentUser: { role: purge ? 'admin' : 'member', id: 1, username: 'test', displayName: 'Test', allowedLibraryIds: null },
    });
  });
  registerTimelineRoutes(app, timeline);
  if (mode === 'current' || mode === 'purge' || mode === 'handoff' || mode === 'original') {
    registerSearchConditions(app, db);
    registerMobileLibrary(app, db, cfg.dataDir);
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
    const verify = mode === 'handoff' ? await startWebHandoff(app) : null;
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = spawn(process.argv[2], ['--loopback-fixture', origin, mode], { stdio: 'inherit' });
    const [code] = await once(client, 'exit');
    assert.equal(code, 0, 'Swift client failed in ' + mode + ' mode');
    if (verify) await verify();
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
  db.exec('UPDATE media SET is_hdr = (id=1) WHERE id IN (1,2)');
  await run('current');
  await run('handoff');
  assert.equal(db.prepare('SELECT count(*) n FROM pick_drafts').get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM family_albums WHERE name='补全西湖'").get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE rating=4').get().n, 513);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE deleted_at IS NULL').get().n, 1530);
  assert.equal(db.prepare('SELECT count(*) n FROM album_media').get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM media WHERE id IN (1,2) AND gps_lat=30 AND gps_lng=120 AND location_name='西湖'").get().n, 2);
  // A real, synthetic original outside the initial wall window. Start with no cached digest.
  const photos = join(root, 'photos');
  await mkdir(photos);
  db.prepare('UPDATE libraries SET root_identity=? WHERE id=1').run(rootIdentity(photos));
  const file = join(photos, '1201.heic');
  await copyFile(new URL('../../../server/tests/fixtures/synthetic.heic', import.meta.url), file);
  const stat = await lstat(file, { bigint: true });
  db.prepare("UPDATE media SET filename='1201.heic', rel_path='1201.heic', ext='.heic', mime_type='image/heic', file_size=?, mtime_ms=?, indexed_file_revision=?, full_hash=NULL WHERE id=1201")
    .run(Number(stat.size), fileMtimeMs(stat), fileRevision(stat));
  db.exec("UPDATE media SET missing_since='fixture' WHERE id=1202");
  await run('original');
  // Two catalog-only entries in a disposable volume. No OS trash calls.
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
