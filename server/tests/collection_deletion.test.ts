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
