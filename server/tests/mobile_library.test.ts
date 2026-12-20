import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { initSchema } from '../src/db/schema.js';
import { setRequestUnlockedFolders, folderPrivacyKey } from '../src/media/folderPrivacy.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerMobileLibrary } from '../src/routes/mobileLibrary.js';
import { registerFamilyAlbums } from '../src/routes/familyAlbums.js';
import { registerSearchConditions } from '../src/routes/searchConditions.js';
import { withSearchTags } from '../src/routes/timeline.js';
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
  const unlocked = new Set<string>();
  app.addHook('onRequest',async req => {
    if (id<0) return;
    setRequestUnlockedFolders(req, new Set(unlocked));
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
  registerSearchConditions(app, db);
  registerSmartAlbumRoutes(app,db);
  const send = (url:string,payload:Record<string,unknown>,method:'POST'|'PATCH'='POST') =>
    app.inject({method,url:'/api/'+url,payload});
  const get = (url:string)=> app.inject('/api/'+url);
  const data = async (url:string) => {const r=await get(url);assert.equal(r.statusCode,200,r.body);return r.json();};
  return {db,send,get,data,add,lock,unlocked,as:(value:number)=>{id=value;}};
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
  const {db,send,data,as,get,lock,unlocked}=setup(t);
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
  unlocked.add(folderPrivacyKey(1,'private'));
  assert.equal((await data(path)).photos[0]?.id,4);
  assert.equal((await post(review)).statusCode,200);
  unlocked.clear();
  assert.deepEqual((await data(path)).photos,[]);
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

test('mobile sync round-trips the full iOS adjustment payload and rejects out-of-range edit controls', async t => {
  const {data,send} = setup(t);
  const path = 'mobile/sync';
  const settings = {turn:1,exposure:1.5,x:0.5,y:0.5,crop:0.75,ratio:'原比例',filter:'原色',
    brightness:0,contrast:1,saturation:1,warmth:-1,vertical:1,horizontal:0,flipH:true,flipV:false,
    angle:-45,highlights:0.4,shadows:-0.6,sharpness:1,vignette:0.25};
  const post = (patch: object) => send(path,{changes:[{kind:'adjust',item:1,revision:0,mtime:123,bytes:8,
    payload:JSON.stringify({...settings,...patch})}]});
  for (const patch of [{flipH:1}, {flipV:'false'}, {angle:-46}, {angle:46}, {highlights:2},
    {shadows:-2}, {sharpness:-1}, {vignette:1.01}, {unknown:0}]) {
    assert.equal((await post(patch)).statusCode,400);
  }
  assert.equal((await post({})).statusCode,200);
  const saved = await data(path);
  assert.equal(saved.changes.length,1);
  assert.deepEqual(JSON.parse(saved.changes[0].payload),settings);
});

test('upgrading a populated mobile catalog keeps edits, playback positions, layout and Live Photo revisions', async t => {
  const {db, data} = setup(t);
  // Recreate the previous mobile_state shape in this test's in-memory catalog.
  db.exec(`ALTER TABLE mobile_state DROP COLUMN source_revision;
    ALTER TABLE mobile_state DROP COLUMN content_key;
    ALTER TABLE media DROP COLUMN source_epoch;
    UPDATE media SET indexed_file_revision='original-' || id;
    UPDATE media SET live_photo_rel_path='motion.mov', live_photo_size=20 WHERE id=1;`);
  const photo = 'a'.repeat(64), motion = 'b'.repeat(64);
  db.prepare('UPDATE media SET full_hash=? WHERE id=1').run(photo);
  db.prepare("INSERT INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(1,?,123,'motion-A')").run(motion);
  const old = db.prepare('INSERT INTO mobile_state(account,kind,item,payload,changed_ms) VALUES(1,?,?,?,10)');
  const adjustment = JSON.stringify({turn:0,exposure:1.5,x:0.5,y:0.5,crop:1,ratio:'原比例',filter:'原色'});
  old.run('adjust',1,adjustment);
  old.run('progress',2,'{"seconds":15}');
  old.run('layout',0,'{"order":"","hidden":"","pins":[]}');
  const expected = db.prepare('SELECT revision,item,kind,payload FROM mobile_state ORDER BY revision').all()
    .map(row => ({...row}));
  initSchema(db);
  initSchema(db);
  const initial = await data('mobile/sync');
  assert.deepEqual(initial.changes, expected);
  assert.equal(initial.photos[0].contentKey, photo + ':' + motion);
  db.prepare('UPDATE media SET full_hash=? WHERE id=2').run('c'.repeat(64));
  assert.deepEqual((await data('mobile/sync')).changes, expected);
  db.exec("UPDATE live_fingerprints SET file_revision='motion-B' WHERE media_id=1");
  initSchema(db);
  assert.deepEqual((await data('mobile/sync')).changes, expected.slice(1));
  assert.equal(db.prepare('SELECT payload FROM mobile_state WHERE item=1').get()?.payload, adjustment);
});

test('lazy hashing retains adjustments while a same-size, same-mtime replacement isolates the previous revision', async t => {
  const {db, data, send} = setup(t);
  const path = 'mobile/sync';
  db.exec("UPDATE media SET indexed_file_revision='scan-A',full_hash=NULL WHERE id=1");
  const change = { kind:'adjust', item:1, revision:0, mtime:123, bytes:8,
    payload:JSON.stringify({turn:0,exposure:1.5,x:0.5,y:0.5,crop:1,ratio:'原比例',filter:'原色'}) };
  assert.equal((await send(path, {changes:[change]})).statusCode, 200);
  const first = await data(path);
  db.prepare('UPDATE media SET full_hash=? WHERE id=1').run('a'.repeat(64));
  const hashed = await data(path);
  assert.equal(hashed.photos[0].sourceVersion, first.photos[0].sourceVersion);
  assert.equal(hashed.photos[0].contentKey, 'a'.repeat(64));
  assert.equal(hashed.changes[0].payload, change.payload);
  const stale = {...change, sourceVersion: hashed.photos[0].sourceVersion, revision: hashed.changes[0].revision};
  assert.equal((await send(path, {changes:[{...stale,contentKey:'b'.repeat(64)}]})).statusCode, 409);
  db.prepare("UPDATE media SET indexed_file_revision='scan-B',full_hash=? WHERE id=1").run('b'.repeat(64));
  assert.deepEqual((await data(path)).changes, []);
  assert.equal((await send(path, {changes:[stale]})).statusCode, 409);
  assert.equal((await send(path, {changes:[change]})).json().result[0].conflict, false);
  assert.notEqual((await data(path)).photos[0].sourceVersion, first.photos[0].sourceVersion);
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
  // A fully hidden person is indistinguishable from an absent person.
  assert.equal((await move([1],3)).statusCode,404);
  assert.equal((await move([1],999)).statusCode,404);
  db.exec("INSERT INTO media_faces(id,media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at) VALUES(6,1,3,0,0,1,1,1,X'00','')");
  assert.equal((await move([1],3)).statusCode,403);
  db.exec("DELETE FROM media_faces WHERE id=6");
  assert.equal((await data('people/1/faces')).faces.length,3);
  const split=await move([1,2]);
  assert.equal(split.statusCode,200,split.body);
  assert.equal(split.json().moved,2);
  assert.equal(db.prepare('SELECT cover_face_id FROM people WHERE id=1').get()!.cover_face_id,3);
  assert.equal((await move([3],split.json().personId)).statusCode,200);
  assert.equal(db.prepare('SELECT id FROM people WHERE id=1').get(),undefined);
  assert.equal((await data('people/'+split.json().personId+'/faces')).faces.length,3);
});

test('mobile overview reuses only the same scope and invalidates on camera changes and locks', async t => {
  const { data, db, lock, as } = setup(t);
  const prepare = t.mock.method(db, 'prepare');
  const all = await data('mobile/overview');
  prepare.mock.resetCalls();
  assert.deepEqual(await data('mobile/overview'), all);
  assert.equal(prepare.mock.calls.filter(call => call.arguments[0].includes('GROUP BY m.month_bucket')).length, 0);
  as(2);
  assert.deepEqual((await data('mobile/overview')).devices, [{ name: 'Device1', count: 3 }]);
  lock();
  assert.deepEqual((await data('mobile/overview')).devices, [{ name: 'Device1', count: 2 }]);
  db.exec("UPDATE media SET camera_model='',camera_make='New' WHERE id=1");
  assert.equal((await data('mobile/overview')).devices[1].name, 'New');
  assert.deepEqual((await data('mobile/overview?year=2024')).devices, []);
});

test('family grid reads a single requested page and preserves cursor clients', async t => {
  const {add,send,data,get}=setup(t);
  for (let n=5;n<=125;n++) add(n,1);
  await send('family',{name:'Large',ids:Array.from({length:125},(_,i)=>i+1)});
  const url='family/1/items';
  const summary = async () => (await data('family?summary=1')).albums[0];
  const version = (await summary()).itemVersion;
  assert.ok(version);
  assert.equal((await summary()).itemVersion,version);
  const all=(await data(url)).ids;
  assert.equal(all.length,125);
  for(let page=0;page<3;page++) {
    const part=await data(url+'?page='+page);
    assert.equal(part.page,page);
    assert.deepEqual(part.ids,all.slice(page*60,page*60+60));
  }
  assert.equal((await get(url+'?page=-1')).statusCode,400);
  await send('family/1/activity',{kind:'cover',mediaId:4});
  const refreshed = await summary();
  assert.notEqual(refreshed.itemVersion,version);
  assert.equal(refreshed.coverId,4);
});

test('estimated periods appear in every matching year and never leak into exact date cards', async t => {
  const {db,data}=setup(t);
  const {getTimelineSelection} = await import('../src/db/timelineQueries.js');
  const key = '1984~1988~winter';
  db.prepare('UPDATE media SET estimated_period=? WHERE id=1').run(key);
  const year=await data('mobile/overview?year=1985');
  assert.deepEqual(year.months.map((r:{month:string})=>r.month),[key]);
  assert.equal(year.visits[0].day,key);
  assert.deepEqual((await data('mobile/overview?year=1989')).months,[]);
  const ids=(overviewBucket:string)=>getTimelineSelection(db,{overviewBucket}).buckets.flatMap(b=>b.ids);
  assert.deepEqual(ids(key),[1]);
  assert.deepEqual(ids('2025-12'),[4,3,2]);
  assert.deepEqual(ids('2025-12-01'),[4,3,2]);
  assert.equal((await data('mobile/overview?year=2025')).months.reduce((n:number,m:{count:number})=>n+m.count,0),3);
});

test('组合搜索按当前图库、相册、有效人脸、夜间时区、大小和截图来源取交集', async t => {
  const { db, send, get, data, lock, as } = setup(t);
  const find = (q: string) => data('mobile/search-conditions?' + q).then(r => r.ids);
  await send('family', { name: 'Home' });
  await send('family/1/items', { ids: [1,3,4] });
  db.exec("UPDATE media SET taken_at_ts=1736157600000,location_name='浙江 · 杭州',is_screenshot=1 WHERE id IN (1,3,4)");
  db.exec("UPDATE media SET file_size=1000000000,is_favorite=1,taken_at_ts=1736136000000 WHERE id=2");
  db.exec("INSERT INTO albums(id,name,created_at,updated_at) VALUES(1,'A','','')");
  db.exec("INSERT INTO album_media VALUES(1,1,'')");
  db.exec("INSERT INTO people(id,name,created_at,updated_at) VALUES(1,'p','','')");
  for (const id of [1,1,3,3,4,4]) {
    db.prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at) VALUES(?,1,0,0,1,1,1,X'00','')").run(id);
  }
  lock();
  assert.deepEqual(await find('city=杭州&group=1&family=1'), [1,3]);
  // Batch location accepts city followed by a landmark. Search on the city
  // component must agree with offline search and avoid similarly named places.
  db.exec("UPDATE media SET location_name='杭州 · 西湖' WHERE id=1");
  db.exec("UPDATE media SET location_name='浙江·杭州市·西湖区' WHERE id=3");
  db.exec("UPDATE media SET location_name='宁波 · 杭州湾' WHERE id=2");
  assert.deepEqual(await find('city=杭州'), [1,3]);
  assert.deepEqual(await find('city=杭州市&group=1&family=1'), [1,3]);
  assert.deepEqual(await find('album=in&unfavorited=1'), [1]);
  assert.deepEqual(await find('album=out&minBytes=1000000000'), [2]);
  assert.deepEqual(await find('screenshotsOrChat=1&album=out'), [3]);
  db.exec("UPDATE media SET filename='mmexport42.jpg',is_screenshot=0 WHERE id=1");
  as(2);
  assert.deepEqual(await find('screenshotsOrChat=1'), [1]);
  assert.deepEqual(await find('city=杭州&family=1'), []);
  assert.deepEqual(await find('night=1&timeZone=Asia%2FShanghai&person=1'), [1]);
  // 1 is at 10:00 UTC (18:00 Shanghai), 2 is at 04:00 UTC (12:00 Shanghai).
  assert.deepEqual(await find('night=1&timeZone=UTC'), [2]);
  assert.deepEqual(await find('night=1&timeZone=UTC&person=1'), []);
  assert.deepEqual(await find('night=1&timeZone=Asia%2FShanghai'), [1]);
  db.exec("UPDATE people SET is_hidden=1");
  assert.deepEqual(await find('person=1'), []);
  assert.deepEqual(await find('unfavorited=1'), [1]);
  for (const q of ['', 'minBytes=-1','night=1&timeZone=bad-zone','timeZone=UTC','backup=1','group=2','city=a&city=b']) {
    assert.equal((await get('mobile/search-conditions?'+q)).statusCode, 400);
  }
  as(-1);
  assert.equal((await get('mobile/search-conditions?group=1')).statusCode,401);
});

test('offline search tags are scoped to the requested visible page and keep its order', t => {
  const {db} = setup(t);
  db.exec("INSERT INTO tags(id,path,created_at) VALUES(1,'旅行/杭州',''),(2,'家庭',''),(3,'无关','')");
  db.exec("INSERT INTO media_tags VALUES(1,1),(2,1),(3,3)");
  assert.deepEqual(withSearchTags(db,[{id:2},{id:1}]), [{id:2,searchTags:[]},{id:1,searchTags:['家庭','旅行/杭州']}]);
  assert.deepEqual(withSearchTags(db,[]),[]);
});
