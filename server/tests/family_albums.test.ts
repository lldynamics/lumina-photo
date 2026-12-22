import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import Fastify from 'fastify';
import {getMediaItemsByIds} from '../src/db/timelineQueries.js';
import {initSchema} from '../src/db/schema.js';
import {setRequestAuth} from '../src/routes/auth.js';
import {registerFamilyAlbums} from '../src/routes/familyAlbums.js';

test('family album roles, gallery scope, deduplication and revocation', async t => {
  const db = new DatabaseSync(':memory:');
  initSchema(db);
  initSchema(db);
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  let id = 1;
  for (const n of [1,2,3]) {
    db.prepare("INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at) VALUES(?,?,?,?,'test','','')")
      .run(n,'u'+n,'u'+n,n===3?'viewer':'member');
    db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(?,?,?,'')").run(n,'l'+n,'/l'+n);
    db.prepare(`INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,
      taken_at_ts,month_bucket,day_bucket,created_at,updated_at) VALUES(?,?,'a.jpg','a.jpg','jpg','photo','image/jpeg',5,0,'',?,'','','','')`).run(n,n,n);
  }
  app.addHook('onRequest',async req => {
    setRequestAuth(req,{authenticated:true,authRequired:true,hasPasscode:true,isLoopback:false,requireOnLoopback:false,envManaged:false,
      currentUser:{role:id===3?'viewer':'member',id,username:'u'+id,displayName:'u'+id,allowedLibraryIds:id===2?[1]:null}});
  });
  registerFamilyAlbums(app,db);
  const post = (suffix:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:'/api/family'+suffix,payload});
  const list = async ()=>(await app.inject('/api/family')).json().albums;
  assert.equal((await post('',{name:'Family'})).json().id,1);
  assert.equal((await post('/1/items',{ids:[2,3]})).statusCode,200);
  assert.equal((await post('/1/member',{username:'u3',role:'add'})).statusCode,403);
  assert.equal((await post('/1/member',{username:'u2',role:'read'})).statusCode,200);
  id=2;
  assert.deepEqual((await list())[0].ids,[]);
  assert.equal((await post('/1/items',{ids:[1]})).statusCode,403);
  assert.equal((await post('/1/member',{username:'u2',role:'add'})).statusCode,403);
  id=1;
  assert.equal((await post('/1/member',{username:'u2',role:'add'})).statusCode,200);
  id=2;
  assert.equal((await post('/1/items',{ids:[1,3]})).statusCode,403);
  assert.deepEqual((await list())[0].ids,[]);
  for (let i=0;i<2;i++) assert.equal((await post('/1/items',{ids:[1]})).statusCode,200);
  assert.deepEqual((await list())[0].ids,[1]);
  id=1;
  assert.deepEqual((await list())[0].ids,[3,2,1]);
  assert.equal((await post('/1/member',{username:'u2',role:'remove'})).statusCode,200);
  id=2;
  assert.deepEqual(await list(),[]);
  assert.equal((await post('/1/items',{ids:[1]})).statusCode,403);

  db.exec("UPDATE media SET indexed_file_revision = 'initial'");
  const versions = Object.fromEntries(getMediaItemsByIds(db, [1,2], {}, true).map(item => [item.id,item.sourceVersion]));
  const trip = { name: 'Trip', ids: [1,2], expectedSourceVersions: versions };
  assert.equal((await post('/from-trip',trip)).statusCode,403);
  id=1;
  assert.equal((await post('/from-trip',{name:'Trip',ids:[1]})).statusCode,400);
  assert.equal((await post('/from-trip',trip)).statusCode,200);
  db.exec("UPDATE media SET indexed_file_revision = 'new' WHERE id = 2");
  assert.equal((await post('/from-trip',trip)).statusCode,409);
  assert.equal(db.prepare('SELECT count(*) n FROM family_albums').get()?.n,2);
  id=3;
  assert.equal((await post('/from-trip',trip)).statusCode,403);
});
