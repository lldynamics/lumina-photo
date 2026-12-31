import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { initSchema } from '../src/db/schema.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerFamilyAlbums } from '../src/routes/familyAlbums.js';
import { setRequestUnlockedFolders, folderPrivacyKey } from '../src/media/folderPrivacy.js';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  initSchema(db);
  initSchema(db);
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  db.exec(`INSERT INTO app_settings VALUES('admin_username','River','now');
    INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at)
    VALUES(1,'Sam','Sam','member','fixture','',''),(2,'ELI','Eli','member','fixture','','');
    INSERT INTO libraries(id,name,root_path,created_at) VALUES(1,'Example','/example','');
    INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES (1,1,'a.jpg','','a.jpg','jpg','photo','image/jpeg',10,1,'',1,'','','',''),
           (2,1,'hidden/b.jpg','hidden','b.jpg','jpg','photo','image/jpeg',10,1,'',2,'','','','');
    INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'hidden','fixture','now')`);
  let id = 1;
  app.addHook('onRequest', async req => {
    setRequestAuth(req, { authenticated:true, authRequired:true, hasPasscode:true, isLoopback:false, requireOnLoopback:false,
      envManaged:false, currentUser:{id: id || null, role:id ? 'member' : 'admin', username:id ? 'Sam' : 'River',
        displayName:id ? 'Sam' : 'River', allowedLibraryIds:null} });
    setRequestUnlockedFolders(req,new Set([folderPrivacyKey(1,'hidden')]));
  });
  registerFamilyAlbums(app, db);
  const post = (suffix: string, payload: Record<string,unknown>) => app.inject({method:'POST',url:'/api/family'+suffix,payload});
  const list = async () => (await app.inject('/api/family')).json().albums;
  return { db, app, post, list, login: (next: number) => { id = next; } };
}

test('creating and filling a family album is atomic even when a private item has a local unlock', async t => {
  const { post, list, db } = fixture(t);
  assert.equal((await post('', { name:'Private', ids:[1,2] })).statusCode, 403);
  assert.equal((await post('', { name:'Missing', ids:[1,99] })).statusCode, 403);
  assert.equal((await post('', { name:'Malformed', ids:[1,null] })).statusCode, 400);
  assert.deepEqual(await list(), []);
  assert.equal((await post('', { name:'Valid', ids:[1] })).statusCode, 200);
  assert.deepEqual((await list())[0].ids, [1]);
  assert.equal((await post('/1/items', {ids:[2]})).statusCode, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM family_events').get()?.n, 1);
  db.exec("CREATE TRIGGER reject_item BEFORE INSERT ON family_items BEGIN SELECT RAISE(ABORT,'busy'); END");
  assert.equal((await post('', { name:'Rollback', ids:[1] })).statusCode, 500);
  assert.equal((await list()).length, 1);
});

test('family membership accepts the configured built-in owner, case-insensitive names and revocation', async t => {
  const { post, list, db, app, login } = fixture(t);
  await post('', {name:'Trip'});
  assert.equal((await post('/1/member', {username:'rIVer',role:'add'})).statusCode, 200);
  assert.equal((await post('/1/member', {username:'eli',role:'read'})).statusCode, 200);
  assert.deepEqual((await list())[0].members, [{username:'ELI',role:'read'},{username:'River',role:'add'}]);
  login(0);
  assert.equal((await list())[0].role, 'add');
  assert.equal((await post('/1/items',{ids:[1]})).statusCode,200);
  login(1);
  const feed = (await app.inject('/api/family/1/activity')).json();
  assert.equal(feed.events[0].author, 'River');
  assert.equal((await post('/1/member', {username:'RIVER',role:'read'})).statusCode, 200);
  login(0);
  assert.equal((await post('/1/items',{ids:[1]})).statusCode,403);
  login(1);
  await post('/1/member', {username:'river',role:'remove'});
  login(0);
  assert.deepEqual(await list(), []);
  assert.equal((await app.inject('/api/family/1/activity')).statusCode,403);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('album summaries and item cursors preserve ordering, cover and privacy with equal timestamps', async t => {
  const { db, app, post, login } = fixture(t);
  await post('', {name:'Travel'});
  db.exec(`INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,
    taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    WITH RECURSIVE n(i) AS (SELECT 3 UNION ALL SELECT i+1 FROM n WHERE i<2005)
    SELECT i,1,i||'.jpg',i||'.jpg','jpg','photo','image/jpeg',5,0,'',i/1000,'','','','' FROM n;
    INSERT INTO family_items SELECT 1,id FROM media;
    INSERT INTO family_covers VALUES(1,2)`);
  const summary = (await app.inject('/api/family?summary=1')).json().albums[0];
  assert.deepEqual(summary.ids, []);
  assert.equal(summary.itemCount, 2004);
  assert.equal(summary.coverId, 2005);
  const ids: number[] = [];
  let cursor = '';
  do {
    const res = await app.inject('/api/family/1/items' + cursor);
    assert.equal(res.statusCode, 200);
    const page = res.json();
    assert.ok(page.ids.length <= 1000);
    ids.push(...page.ids);
    cursor = page.next ? '?beforeTs=' + page.next.ts + '&beforeId=' + page.next.id : '';
  } while (cursor && ids.length <= 2005);
  const expected = db.prepare('SELECT id FROM media WHERE id<>2 ORDER BY taken_at_ts DESC,id DESC').all().map(row => row.id);
  assert.deepEqual(ids, expected);
  assert.equal((await app.inject('/api/family/1/items?beforeId=1')).statusCode, 400);
  login(2);
  assert.equal((await app.inject('/api/family/1/items')).statusCode, 403);
});

test('membership attempts have an actor budget and uniform responses for ineligible accounts', async t => {
  const { post, db } = fixture(t);
  assert.equal((await post('', {name:'Album'})).statusCode, 200);
  db.exec("UPDATE users SET role='viewer' WHERE id=2");
  const add = (username: string) => post('/1/member', {username, role:'add'});
  const denied = await add('eli');
  assert.equal(denied.statusCode, 403);
  for (let i = 1; i < 30; i++) {
    const missing = await add('missing');
    assert.equal(missing.statusCode, denied.statusCode);
    assert.deepEqual(missing.json(), denied.json());
  }
  assert.equal((await add('eli')).statusCode, 429);
  assert.equal((await post('/1/member', {username:'missing', role:'remove'})).statusCode, 429);
});

test('family write bursts are limited independently by actor and action', async t => {
  const { post, login } = fixture(t);
  for (let i=0; i<30; i++) assert.equal((await post('', {name:'album'+i})).statusCode, 200);
  assert.equal((await post('', {name:'one more'})).statusCode, 429);
  await post('/1/items',{ids:[1]});
  const comment = () => post('/1/activity',{mediaId:1,kind:'comment',message:'Nice'});
  for (let i=0; i<120; i++) assert.equal((await comment()).statusCode, 200);
  assert.equal((await comment()).statusCode, 429);
  login(2);
  assert.equal((await post('',{name:'second'})).statusCode, 200);
});
