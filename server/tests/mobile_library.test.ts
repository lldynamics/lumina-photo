import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { initSchema } from '../src/db/schema.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerFamilyAlbums } from '../src/routes/familyAlbums.js';

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  initSchema(db);
  initSchema(db);
  const app = Fastify();
  t.after(async () => {await app.close(); db.close();});
  for (let i=1;i<=3;i++) {
    db.prepare(`INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at)
      VALUES(?,?,?,?,'test','','')`).run(i,'u'+i,'name'+i,i===3?'viewer':'member');
    db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(?,?,?,'')").run(i,'l'+i,'/l'+i);
  }
  const add = (n:number,lib:number) => db.prepare(`INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,
    mime_type,file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,camera_model,location_name,gps_lat,gps_lng,
    created_at,updated_at) VALUES(?,?,?,'a.jpg','jpg',?,'image/jpeg',8,123,'',?,'2025-12','2025-12-01',?,?,1,2,'','')`)
    .run(n,lib,'a'+n+'.jpg',n===2?'video':'photo',n,'Device'+lib,'City'+lib);
  add(1,1); add(2,1); add(3,2); add(4,1);
  db.exec("UPDATE media SET folder_path='private' WHERE id=4");
  const lock = () => db.exec(`INSERT INTO folder_privacy(library_id,folder_path,is_excluded,lock_passcode_hash,updated_at)
    VALUES(1,'private',0,'locked','')`);
  let id = 1;
  app.addHook('onRequest',async req => {
    if (id<0) return;
    setRequestAuth(req,{authenticated:true,authRequired:true,hasPasscode:true,isLoopback:false,requireOnLoopback:false,envManaged:false,
      currentUser:{role:id===3?'viewer':'member',id,username:'u'+id,displayName:'name'+id,allowedLibraryIds:id===2?[1]:null}});
  });
  registerFamilyAlbums(app,db);
  const send = (url:string,payload:Record<string,unknown>,method:'POST'|'PATCH'='POST') =>
    app.inject({method,url:'/api/'+url,payload});
  const get = (url:string)=> app.inject('/api/'+url);
  const data = async (url:string) => {const r=await get(url);assert.equal(r.statusCode,200,r.body);return r.json();};
  return {db,send,get,data,add,lock,as:(value:number)=>{id=value;}};
}

test('family updates, authorized cover, reactions, pagination, removal and revocation', async t=>{
  const {send,get,data,as,db,lock}=setup(t);
  await send('family',{name:'Home'});
  await send('family/1/member',{username:'u2',role:'add'});
  await send('family/1/member',{username:'u3',role:'read'});
  for(let i=0;i<2;i++) assert.equal((await send('family/1/items',{ids:[1,3,4]})).statusCode,200);
  const path='family/1/activity';
  const action = (kind:string,mediaId:number,message?:string)=>send(path,{kind,mediaId,message});
  assert.deepEqual((await data('family/updates')).updates,[]);
  assert.equal((await action('cover',3)).statusCode,200);
  assert.equal((await data('family')).albums[0].coverId,3);
  assert.equal((await action('comment',2,'outside')).statusCode,404);
  assert.equal((await action('comment',1,' ')).statusCode,400);
  assert.equal((await action('comment',1,'a'.repeat(501))).statusCode,400);
  await action('comment',3,'invisible');
  await action('comment',4,'private');
  as(2);
  assert.equal((await action('cover',1)).statusCode,403);
  assert.equal((await action('comment',3,'invisible')).statusCode,404);
  lock();
  assert.equal((await data('family')).albums[0].coverId,1);
  assert.deepEqual((await data('family')).albums[0].ids,[1]);
  const events=(await data(path)).events;
  assert.equal(events.length,1);
  assert.equal(events[0].author,'name1');
  assert.equal(events[0].mine,false);
  assert.deepEqual((await data('family/updates')).updates,[{album:1,latest:events[0].id}]);
  for (let i=0;i<2;i++) assert.equal((await action('like',1)).statusCode,200);
  assert.equal((await data(path+'?mediaId=1')).likes,1);
  assert.equal((await data(path+'?mediaId=1')).liked,true);
  await action('unlike',1);
  assert.equal((await data(path+'?mediaId=1')).likes,0);
  for(let i=0;i<51;i++) await action('comment',1,'test '+i);
  const first=await data(path);
  assert.ok(first.more);
  assert.equal(first.events[0].message,'test 50');
  assert.equal((await data(path+'?before='+first.events[49].id)).events.length,2);
  as(3);
  assert.equal((await action('like',1)).statusCode,403);
  as(1);
  await send('family/1/member',{username:'u2',role:'remove'});
  as(2);
  assert.equal((await get(path)).statusCode,403);
  assert.deepEqual((await data('family/updates')).updates,[]);
  db.exec('DELETE FROM media WHERE id=1');
  assert.equal(db.prepare('SELECT count(*) n FROM family_events WHERE media_id=1').get()!.n,0);
});
