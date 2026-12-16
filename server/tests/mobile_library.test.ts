import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { initSchema } from '../src/db/schema.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerMobileLibrary } from '../src/routes/mobileLibrary.js';
import { registerFamilyAlbums } from '../src/routes/familyAlbums.js';
import { registerSmartAlbumRoutes } from '../src/routes/smartAlbums.js';
import { registerAiRoutes } from '../src/routes/ai.js';
import { getPeople, listPersonFaces, movePersonFaces, updatePerson } from '../src/ai/peopleService.js';
import type { AiManager } from '../src/ai/aiManager.js';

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
  const ai = {
    listPersonFaces:listPersonFaces.bind(null,db), movePersonFaces:movePersonFaces.bind(null,db),
    updatePerson:updatePerson.bind(null,db), getPeople:getPeople.bind(null,db),
  } as unknown as AiManager;
  registerAiRoutes(app,ai,()=>true,()=>true);
  registerMobileLibrary(app,db,'.');
  registerFamilyAlbums(app,db);
  registerSmartAlbumRoutes(app,db);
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

test('account-scoped mobile changes reject stale versions and invisible, malformed or replaced items', async t=>{
  const {db,send,data,as,get,lock}=setup(t);
  const path='mobile/sync';
  const change={kind:'progress',item:2,revision:0,mtime:123,bytes:8,payload:'{"seconds":15}'};
  const layout={kind:'layout',item:0,revision:0,payload:'{"order":"","hidden":"","pins":[]}'};
  const post=(...changes:object[])=>send(path,{changes});
  const a=await post(change, layout);
  assert.equal(a.statusCode,200,a.body);
  const revision=a.json().result[0].revision;
  assert.ok(revision>0);
  assert.equal((await post(change)).json().result[0].revision,revision);
  assert.equal((await post({...change,payload:'{"seconds":20}'})).json().result[0].conflict,true);
  assert.equal((await data(path)).photos[0].id,2);
  assert.equal((await post({...change,revision,payload:'{"seconds":20}'})).json().result[0].conflict,false);
  assert.equal((await data(path+'?after='+revision)).changes[1].payload,'{"seconds":20}');
  for(const bad of [{item:0},{kind:'other'},{payload:'{"seconds":-1}'},{payload:'{"seconds":1,"token":1}'}])
    assert.equal((await post({...change,...bad})).statusCode,400);
  assert.equal((await post(change,change)).statusCode,400);
  assert.equal((await post({...change,bytes:9})).statusCode,409);
  as(2);
  assert.deepEqual((await data(path)).changes,[]);
  assert.equal((await post({...change,item:3})).statusCode,409);
  const review={...change,kind:'review',item:4,payload:'{"pending":true,"kept":[],"ignored":[]}'};
  assert.equal((await post(review)).statusCode,200);
  lock();
  assert.deepEqual((await data(path)).changes,[]);
  assert.equal((await post(review)).statusCode,409);
  as(3);
  assert.equal((await post(layout)).statusCode,403);
  as(-1);
  assert.equal((await get(path)).statusCode,401);
  as(1);
  db.exec('UPDATE media SET file_size=9 WHERE id=2');
  assert.equal((await data(path)).changes.length,1);
  db.exec('DELETE FROM users WHERE id=1');
  assert.deepEqual((await data(path)).changes,[]);
});

test('sync pages keep one visible bookmark, preserve revisions and reject mismatched media types',async t=>{
  const {data,send,add,lock}=setup(t);
  const path='mobile/sync';
  const post=(...changes:object[])=>send(path,{changes});
  const current={kind:'wall',item:4,revision:0,mtime:123,bytes:8,payload:'{"source":"nas"}'};
  const next={...current,item:1};
  assert.equal((await post(current,next)).statusCode,400);
  assert.equal((await post(current)).statusCode,200);
  assert.equal((await post(next)).json().result[0].conflict,true);
  lock();
  assert.deepEqual((await data(path)).changes,[]);
  assert.equal((await post(next)).json().result[0].conflict,false);
  const adjust={turn:0,exposure:0,x:0.5,y:0.5,crop:1,ratio:'方形',filter:'鲜明'};
  const record={...next,kind:'adjust',payload:JSON.stringify(adjust)};
  assert.equal((await post({...next,kind:'progress',payload:'{"seconds":2}'})).statusCode,400);
  assert.equal((await post({...record,item:2})).statusCode,400);
  for(const props of [{filter:'x'},{ratio:'x'},{vertical:2},{warmth:2},{contrast:-1},{saturation:3}])
    assert.equal((await post({...record,payload:JSON.stringify({...adjust,...props})})).statusCode,400);
  const batch = Array.from({length:130},(_,n)=>{add(5+n,1);return {...record,item:5+n};});
  assert.equal((await post(...batch)).statusCode,400);
  assert.equal((await post(...batch.slice(0,80))).statusCode,200);
  assert.equal((await post(...batch.slice(80))).statusCode,200);
  const first=await data(path);
  assert.equal(first.changes.length,128);
  assert.equal(first.more,true);
  assert.equal(first.changes[0].item,1);
  const last=await data(path+'?after='+first.changes[127].revision);
  assert.equal(last.more,false);
  assert.equal(last.changes.length,3);
  assert.equal(new Set([...first.changes,...last.changes].map(entry=>entry.item)).size,131);
});

test('NAS smart rules, calendar and camera totals react to new files and respect visibility',async t=>{
  const {add,send,data,as,lock}=setup(t);
  as(2); lock();
  assert.equal((await send('smart-albums',{name:'Photos',filter:{mediaType:'photo'}})).statusCode,200);
  const count=async()=> (await data('smart-albums')).smartAlbums.find((a:{name:string})=>a.name==='Photos').itemCount;
  assert.equal(await count(),1);
  add(5,1);
  assert.equal(await count(),2);
  const summary=await data('mobile/overview?year=2025');
  assert.deepEqual(summary.months.map((m:{bytes:number})=>m.bytes),[16,8]);
  assert.deepEqual(summary.devices,[{name:'Device1',count:3}]);
  assert.equal(summary.visits[0].count,3);
  assert.deepEqual((await data('mobile/overview?year=2024')).months,[]);
  const space=await data('mobile/capacity');
  assert.ok(space.total>0 && space.free>=0 && space.total>=space.free);
});

test('person thumbnail, multi-face split and correction preserve covers and reject partial or inaccessible moves',async t=>{
  const {send,db,as,data,lock}=setup(t);
  db.exec(`INSERT INTO people(id,name,cover_face_id,created_at,updated_at) VALUES(1,'a',1,'',''),(2,'b',4,'',''),(3,'c',5,'','')`);
  for(const [id,media,person] of [[1,1,1],[2,2,1],[3,2,1],[4,3,2],[5,4,3]])
    db.prepare(`INSERT INTO media_faces(id,media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at)
      VALUES(?,?,?,0,0,1,1,1,X'00','')`).run(id,media,person);
  as(2); lock();
  assert.equal((await data('people/1/faces')).faces.length,3);
  assert.deepEqual((await data('people/2/faces')).faces,[]);
  assert.deepEqual((await data('people/3/faces')).faces,[]);
  assert.equal((await send('people/1',{coverFaceId:2},'PATCH')).json().person.coverFaceId,2);
  assert.equal((await send('people/1',{coverFaceId:4},'PATCH')).statusCode,409);
  assert.equal((await send('people/1',{coverFaceId:0},'PATCH')).statusCode,400);
  assert.equal(db.prepare('SELECT cover_face_id FROM people WHERE id=1').get()!.cover_face_id,2);
  const move = (faceIds:number[],targetPersonId?:number)=>send('people/1/move',targetPersonId?
    {faceIds,targetPersonId}:{faceIds,newPersonName:'Split'});
  assert.equal((await move([1,4])).statusCode,409);
  assert.equal((await move([1],2)).statusCode,404);
  assert.equal((await move([1],3)).statusCode,403);
  assert.equal((await data('people/1/faces')).faces.length,3);
  const split=await move([1,2]);
  assert.equal(split.statusCode,200,split.body);
  assert.equal(split.json().moved,2);
  assert.equal(db.prepare('SELECT cover_face_id FROM people WHERE id=1').get()!.cover_face_id,3);
  assert.equal((await move([3],split.json().personId)).statusCode,200);
  assert.equal(db.prepare('SELECT id FROM people WHERE id=1').get(),undefined);
  assert.equal((await data('people/'+split.json().personId+'/faces')).faces.length,3);
});
