import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import Fastify from 'fastify';
import {initSchema} from '../src/db/schema.js';
import {setRequestAuth} from '../src/routes/auth.js';
import {registerFamilyAlbums} from '../src/routes/familyAlbums.js';
import {registerSearchConditions} from '../src/routes/searchConditions.js';

test('family ballot, scoped winners, deadlines and shared trip/movie revisions', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  initSchema(db);
  initSchema(db);
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  let id = 1;
  for (const n of [1,2,3,4]) {
    db.prepare("INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at) VALUES(?,?,?,?,'fixture','','')")
      .run(n,'u'+n,'u'+n,n===3?'viewer':'member');
    db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(?,?,?,'')").run(n,'l'+n,'/synthetic/'+n);
    db.prepare(`INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,
      taken_at_ts,month_bucket,day_bucket,created_at,updated_at) VALUES(?,?,'p','p','jpg',?,'image/jpeg',5,0,'',?,'','','','')`)
      .run(n,n,n===3?'video':'photo',n);
  }
  app.addHook('onRequest',async req => {
    setRequestAuth(req,{authenticated:true,authRequired:true,hasPasscode:true,isLoopback:false,requireOnLoopback:false,envManaged:false,
      currentUser:{role:id===3?'viewer':'member',id,username:'u'+id,displayName:'u'+id,allowedLibraryIds:id===2?[1,3]:null}});
  });
  registerFamilyAlbums(app,db);
  registerSearchConditions(app,db);
  const post = async (suffix:string,payload:Record<string,unknown>,expected=200) => {
    const result = await app.inject({method:'POST',url:'/api/family'+suffix,payload});
    assert.equal(result.statusCode,expected, suffix+' '+result.body);
  };
  const picks = async () => (await app.inject('/api/family/1/picks')).json();
  await post('',{name:'旅行'});
  await post('/1/items',{ids:[1,2,3]});
  await post('/1/member',{username:'u2',role:'add'});
  await post('/1/member',{username:'u3',role:'read'});
  db.exec("UPDATE media SET location_name='中国 · 浙江 · 杭州' WHERE id IN (1,2)");
  db.exec("INSERT INTO albums(name,created_at,updated_at) VALUES('相册','','')");
  db.exec("INSERT INTO album_media VALUES(1,1,'')");
  const face = db.prepare("INSERT INTO media_faces(media_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,1,1,1,1,X'01','')");
  for (const n of [1,1,2,2,4]) face.run(n);
  db.exec("UPDATE media SET day_bucket=CASE WHEN id=1 THEN '2024-01-02' ELSE '2025-11-03' END");
  const years = async () => (await app.inject('/api/family/1/years')).json().years;
  assert.deepEqual(await years(), [{year:2025,ids:[3,2]},{year:2024,ids:[1]}]);
  id=2;
  assert.deepEqual(await years(), [{year:2025,ids:[3]},{year:2024,ids:[1]}]);
  const read = async () => (await app.inject('/api/family/updates?interactions=1')).json().updates;
  const cursor = (await read())[0].latest;
  id=1;
  await post('/1/activity',{mediaId:1,kind:'comment',message:'Nice'});
  id=2;
  const update = (await read())[0];
  assert.ok(update.latest > cursor && update.reacted === update.latest && update.added === cursor);
  id=1;
  const original = db.prepare('SELECT COUNT(*) n FROM family_items').get()!.n;
  assert.equal(original,3);
  const search = async (query:string) => (await app.inject('/api/mobile/search-conditions?'+query)).json().ids.sort();
  assert.deepEqual(await search('group=1&city='+encodeURIComponent('杭州')+'&family=1'),[1,2]);
  assert.deepEqual(await search('album=out&family=1'),[2,3]);
  assert.deepEqual(await search('album=in'),[1]);
  assert.equal((await app.inject('/api/mobile/search-conditions?unknown=1')).statusCode,400);
  id=2;
  assert.deepEqual(await search('family=1&group=1'),[1]);
  assert.deepEqual(await search('album=out'),[3]);
  id=4;
  assert.deepEqual(await search('family=1'),[]);
  id=1;
  const closes = Date.now()+60000;
  await post('/1/picks/deadline',{closes:1,previous:0},400);
  await post('/1/picks/deadline',{closes,previous:0});
  await post('/1/picks/deadline',{closes,previous:0},409);
  const poll = (await picks()).poll.id;
  const vote = (mediaId:number,selected=true,status=200) => post('/1/picks/vote',{poll,mediaId,selected},status);
  await vote(4,true,404);
  await vote(2);
  id=2;
  assert.equal((await picks()).participants,0);
  await post('/1/picks/deadline',{closes,previous:closes},403);
  await vote(2,true,404);
  await vote(1);
  await vote(1);
  assert.deepEqual((await picks()).items[0],{id:1,video:false,count:1,mine:true});
  await vote(1,false);
  assert.equal((await picks()).participants,0);
  await vote(1);
  id=1;
  await vote(1);
  assert.equal((await picks()).participants,2);
  assert.equal((await picks()).items[0].count,2);
  const cut = {kind:'trip',title:'江南',ids:[2,1],version:0,seconds:4,fade:true,portrait:false,hd:true,sound:'舒缓'};
  const project = '/1/picks/project';
  await post(project,cut);
  await post(project,cut,409);
  await post(project,{...cut,kind:'movie',ids:[3]},400);
  await post(project,{...cut,kind:'movie',ids:[1,1]},400);
  await post(project,{...cut,kind:'movie',ids:[4]},403);
  await post(project,{...cut,kind:'movie',sound:'自选音频'},400);
  id=2;
  assert.deepEqual((await picks()).restricted,['trip']);
  assert.deepEqual((await picks()).projects,[]);
  await post(project,{...cut,version:1,ids:[1]},403);
  await post(project,{...cut,kind:'movie',ids:[1]});
  id=1;
  await post(project,{...cut,kind:'movie',version:1,ids:[1,2],seconds:6});
  const shared = (await picks()).projects;
  assert.deepEqual(shared.find((p:typeof cut)=>p.kind==='movie'),{...cut,kind:'movie',ids:[1,2],seconds:6,version:2});
  db.exec('UPDATE family_polls SET closes_ms=1');
  await vote(1,false,409);
  assert.equal((await picks()).items[0].count,2);
  await post('/1/picks/deadline',{closes,previous:1});
  await post('/1/member',{username:'u2',role:'read'});
  assert.equal((await picks()).participants,1);
  for (id of [2,3]) {
    assert.equal((await picks()).edit,false);
    await vote(1,true,403);
    await post(project,cut,403);
  }
  id=4;
  assert.equal((await app.inject('/api/family/1/picks')).statusCode,403);
  await vote(1,true,403);
  id=1;
  db.exec("UPDATE media SET deleted_at='gone' WHERE id=2");
  assert.deepEqual((await picks()).projects,[]);
  assert.equal((await picks()).items.length,2);
  await post(project,{...cut,kind:'movie',ids:[1],version:0},403);
  assert.equal(db.prepare("SELECT version FROM family_projects WHERE kind='movie'").get()!.version,2);
  assert.deepEqual(await years(), [{year:2025,ids:[3]},{year:2024,ids:[1]}]);
  db.exec('UPDATE media SET deleted_at=NULL WHERE id=2');
  initSchema(db);
  assert.equal((await picks()).projects.length,2);
  assert.deepEqual(await years(), [{year:2025,ids:[3,2]},{year:2024,ids:[1]}]);
  db.exec("UPDATE media SET deleted_at='gone' WHERE id=2");
  await vote(2,true,404);
  db.exec('DELETE FROM family_albums WHERE id=1');
  for(const table of ['family_votes','family_polls','family_pages','family_projects']){
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).get()!.n,0);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});
