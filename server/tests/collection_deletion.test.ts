import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { registerAlbumRoutes } from '../src/routes/albums.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerTagRoutes } from '../src/routes/tags.js';

function fixture(t: TestContext) {
  const db = openDatabase(':memory:');
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  initSchema(db);
  db.exec(`
    INSERT INTO libraries(id,name,root_path,created_at) VALUES(1,'Lib','/synthetic/1',''),(2,'Other','/synthetic/2','');
    INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,
      taken_at_ts,month_bucket,day_bucket,created_at,updated_at) VALUES
      (1,1,'a.jpg','','a.jpg','jpg','photo','image/jpeg',5,0,'',1,'','','',''),
      (2,1,'b.jpg','','b.jpg','jpg','photo','image/jpeg',5,0,'',2,'','','',''),
      (3,2,'c.jpg','','c.jpg','jpg','photo','image/jpeg',5,0,'',3,'','','','');
    INSERT INTO albums(id,name,parent_id,created_at,updated_at) VALUES
      (1,'Trip',NULL,'',''),(2,'Day',1,'',''),(3,'Morning',2,'',''),(4,'Other',NULL,'','');
    INSERT INTO album_media(album_id,media_id,added_at) VALUES(2,1,''),(3,1,''),(3,2,'');
    INSERT INTO shares(id,token,title,share_type,album_id,created_at) VALUES
      (1,'fixture1','Sample','album',3,''),(2,'fixture2','Other','album',4,'');
    INSERT INTO tags(id,path,created_at) VALUES(1,'Trip',''),(2,'Trip/Day',''),(3,'Trip/Day/Morning',''),(4,'trip/Day','');
    INSERT INTO media_tags(tag_id,media_id) VALUES(2,1),(3,1),(3,2),(4,1);
  `);
  app.addHook('onRequest', async req => {
    setRequestAuth(req, {
      authenticated: true, authRequired: true, hasPasscode: true, isLoopback: false, requireOnLoopback: false, envManaged: false,
      currentUser: { role: 'member', id: 1, username: 'sample', displayName: 'sample', allowedLibraryIds: [1] },
    });
  });
  registerAlbumRoutes(app, db);
  registerTagRoutes(app, db);
  return { db, app };
}

test('a restricted member can create shared tags while all path conflicts use one message and budget', async t => {
  const { db, app } = fixture(t);
  db.exec(`
    INSERT INTO tags(id,path,created_at) VALUES(5,'Hidden/Day','');
    INSERT INTO media_tags(tag_id,media_id) VALUES(5,3);
  `);
  const create = (path: string) => app.inject({ method:'POST', url:'/api/tags', payload:{ path } });
  const rename = (id: number, path: string) => app.inject({ method:'PATCH', url:'/api/tags/' + id, payload:{ path } });
  const created = await create('Shared');
  assert.equal(created.statusCode, 201, created.body);
  const { id, tags } = created.json<{ id: number; tags: Array<{ id: number; path: string }> }>();
  assert.ok(tags.some(tag => tag.id === id && tag.path === 'Shared'));
  assert.ok(!tags.some(tag => tag.id === 5));
  assert.equal(db.prepare("SELECT id FROM tags WHERE path='Shared'").get()?.id, id);
  assert.equal((await rename(id, 'Renamed')).statusCode, 200);

  // The name is available until this member can see a label of that name.
  assert.equal((await rename(id, 'Hidden/Day')).statusCode, 200);
  assert.equal((await rename(id, 'Renamed')).statusCode, 200);
  assert.equal((await rename(1, 'Hidden')).statusCode, 200);
  assert.equal(db.prepare('SELECT path FROM tags WHERE id=2').get()?.path, 'Hidden/Day');
  assert.equal((await rename(1, 'Trip')).statusCode, 200);
  const sameName = await create('Hidden/Day');
  assert.equal(sameName.statusCode, 201, sameName.body);
  assert.notEqual(sameName.json().id, 5);
  assert.deepEqual(sameName.json().tags.filter((item: { path: string }) => item.path === 'Hidden/Day')
    .map((item: { id: number }) => item.id), [sameName.json().id]);
  const conflicts = [
    () => create('Renamed'),          // visible path
    () => create('Hidden/Day'),       // now a visible collision
    () => rename(id, 'Hidden/Day'),   // direct collision on rename
    () => rename(1, 'Hidden'),        // Trip/Day would become Hidden/Day
  ];
  for (let i = 0; i < 30; i++) {
    const response = await conflicts[i % conflicts.length]();
    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json(), { error: '无法使用该标签路径，请更换名称' });
  }
  assert.equal((await create('Unused')).statusCode, 429);
  assert.equal((await rename(id, 'Unused')).statusCode, 429);
  assert.equal(db.prepare('SELECT path FROM tags WHERE id=?').get(id)?.path, 'Renamed');
  assert.equal(db.prepare('SELECT path FROM tags WHERE id=2').get()?.path, 'Trip/Day');
  assert.equal(db.prepare('SELECT path FROM tags WHERE id=5').get()?.path, 'Hidden/Day');
});

test('personal tag CRUD and cascades are confined to one account and never reachable on a legacy route', async t => {
  const { db, app } = fixture(t);
  db.exec(`INSERT INTO tags(id,path,space,created_at) VALUES(5,'Trip','personal:2',''),
    (6,'Trip/Other','personal:2',''),(7,'Trip','protected','');
    INSERT INTO media_tags(tag_id,media_id) VALUES(5,1),(7,1)`);
  const base = '/api/tags/spaces';
  const create = (path: string, space = 'personal', url = base) =>
    app.inject({ method: 'POST', url, payload: { path, space, color: 'blue' } });
  assert.equal((await create('Trip', 'personal', '/api/tags')).statusCode, 400);
  for (const invalid of ['protected', 'personal:2', '']) assert.equal((await create('Trip', invalid)).statusCode, 400);
  const result = await create('Trip');
  assert.equal(result.statusCode, 201, result.body);
  const { id, tagSpacesSupported } = result.json();
  assert.equal(tagSpacesSupported, true);
  assert.equal((await create('Trip')).statusCode, 409);
  const child = (await create('Trip/Day')).json().id;
  const legacy = (await app.inject('/api/tags')).json();
  assert.equal(legacy.tagSpacesSupported, undefined);
  assert.deepEqual(legacy.tags.map((tag: { id: number }) => tag.id).sort(), [1,2,3,4,7]);
  const list = (await app.inject('/api/tags?spaces=1')).json();
  assert.equal(list.tagSpacesSupported, true);
  assert.deepEqual(list.tags.filter((item: { path: string }) => item.path === 'Trip')
    .map((item: { space: string }) => item.space).sort(), ['personal','protected','shared']);
  for (const url of ['/api/tags/' + id, base + '/5', base + '/999']) {
    for (const res of [await app.inject(url + '/delete-preview'), await app.inject({ method: 'DELETE', url }),
      await app.inject({ method: 'PATCH', url, payload: { path: 'Public' } })]) {
      assert.equal(res.statusCode, 404);
      assert.deepEqual(res.json(), { error: '标签不存在' });
    }
  }
  const url = base + '/' + id;
  assert.equal((await app.inject({ method: 'PATCH', url, payload: { space: 'shared' } })).statusCode, 400);
  const renamed = await app.inject({ method: 'PATCH', url, payload: { path: 'New', color: 'red' } });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().tagSpacesSupported, true);
  assert.equal(db.prepare('SELECT path FROM tags WHERE id=?').get(child)?.path, 'New/Day');
  const preview = (await app.inject(url + '/delete-preview')).json();
  assert.equal(preview.childCount, 1);
  assert.equal((await app.inject({ method: 'DELETE', url: url + '?expectedVersion=' + preview.version })).statusCode, 200);
  assert.deepEqual(db.prepare('SELECT id FROM tags ORDER BY id').all().map(row => row.id), [1,2,3,4,5,6,7]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tags WHERE path='Trip'").get()?.n, 3);
});

test('ambiguous roots cannot cascade into each other when library access changes', async t => {
  const { app, db } = fixture(t);
  db.exec("INSERT INTO tags(id,path,created_at) VALUES(5,'Trip','')");
  for (const id of [1, 5]) {
    const url = '/api/tags/spaces/' + id;
    assert.equal((await app.inject(url + '/delete-preview')).statusCode, 409);
    assert.equal((await app.inject({ method: 'DELETE', url })).statusCode, 409);
    assert.equal((await app.inject({ method: 'PATCH', url, payload: { path: 'Move' } })).statusCode, 409);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM tags WHERE path='Trip' OR path LIKE 'Trip/%'").get()?.n, 5);
  assert.equal(db.prepare('SELECT count(*) n FROM media_tags').get()?.n, 4);
});

for (const kind of ['albums', 'tags'] as const) {
  const path = '/api/' + kind + '/1';
  const preview = path + '/delete-preview';
  const checked = (version: string) => path + '?expectedVersion=' + version;
  const album = kind === 'albums';

  test(kind + ' reject stale and malformed versions without falling back to unchecked deletion', async t => {
    const { db, app } = fixture(t);
    for (const version of ['0'.repeat(64), '', 'bad', 'bad&expectedVersion=bad']) {
      assert.equal((await app.inject({ method: 'DELETE', url: checked(version) })).statusCode, 409);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + kind).get()?.n, 4);
    }
  });

  test(kind + ' preserve descendants added between preview and confirmation', async t => {
    const { db, app } = fixture(t);
    const version = (await app.inject(preview)).json().version;
    db.exec(album
      ? "INSERT INTO albums(id,name,parent_id,created_at,updated_at) VALUES(5,'Evening',2,'','')"
      : "INSERT INTO tags(id,path,created_at) VALUES(5,'Trip/Day/Evening','')");
    assert.equal((await app.inject({ method: 'DELETE', url: checked(version) })).statusCode, 409);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + kind).get()?.n, 5);
    const refreshed = (await app.inject(preview)).json();
    assert.equal(refreshed.childCount, 3);
    assert.notEqual(refreshed.version, version);
  });

  test(kind + ' bind a cascading delete to the exact preview, preserving other branches and originals', async t => {
    const { db, app } = fixture(t);
    const inspect = async () => {
      const res = await app.inject(preview);
      assert.equal(res.statusCode, 200, res.body);
      assert.match(String(res.headers['cache-control']), /no-store/);
      const { version, ...counts } = res.json();
      assert.match(version, /^[a-f0-9]{64}$/);
      assert.deepEqual(counts, { id: 1, title: 'Trip', childCount: 2, mediaCount: 2, shareCount: album ? 1 : 0 });
      return String(version);
    };
    let version = await inspect();
    assert.equal(await inspect(), version);
    const changes = album ? [
      'UPDATE album_media SET media_id=2 WHERE album_id=2',
      "UPDATE albums SET name='Noon' WHERE id=3",
      'UPDATE shares SET id=3 WHERE id=1',
    ] : [
      'UPDATE media_tags SET media_id=2 WHERE tag_id=2',
      "UPDATE tags SET path='Trip/Day/Noon' WHERE id=3",
    ];
    for (const sql of changes) {
      db.exec(sql);
      assert.equal((await app.inject({ method: 'DELETE', url: checked(version) })).statusCode, 409);
      version = await inspect();
    }
    const res = await app.inject({ method: 'DELETE', url: checked(version) });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(db.prepare('SELECT id FROM ' + kind).all().map(r => r.id), [4]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NULL').get()?.n, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shares').get()?.n, album ? 1 : 2);
    assert.equal((await app.inject(preview)).statusCode, 404);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/' + kind + '/4' })).statusCode, 200);
  });

  test(kind + ' check descendant access on preview and again inside deletion', async t => {
    const { db, app } = fixture(t);
    const version = (await app.inject(preview)).json().version;
    db.exec(album ? "INSERT INTO album_media VALUES(3,3,'')" : 'INSERT INTO media_tags(media_id,tag_id) VALUES(3,3)');
    const denied = await app.inject(preview);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().title, undefined);
    assert.equal((await app.inject({ method: 'DELETE', url: checked(version) })).statusCode, 403);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + kind).get()?.n, 4);
  });
}
