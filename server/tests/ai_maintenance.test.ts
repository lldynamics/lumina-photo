import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { AiManager, type AiManagerOverrides } from '../src/ai/aiManager.js';
import { ensureFaceThumb } from '../src/ai/peopleService.js';
import Fastify from 'fastify';
import { registerAiRoutes } from '../src/routes/ai.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { prepareModel } from '../src/ai/siglipFiles.js';
import { DownloadMeter } from '../src/ai/downloadMeter.js';
import { Siglip2Engine } from '../src/ai/clipEngine.js';
import { TesseractOcrEngine } from '../src/ai/ocrEngine.js';
import { clusterFacesAsync, createFaceCentroidCache, serializeFaceEmbedding } from '../src/ai/faceEngine.js';
import { createConfig, ensureDataDirs, parseAiQuietHours } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { indexedSourceHash, snapshotPrimaryHash } from '../src/db/restoreIdentity.js';
import { fileIdentity, computeQuickHash, fileRevision, fileMtimeMs } from '../src/media/hash.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { createBackupArchive, restoreFromBackupZipFile } from '../src/services/backupService.js';
import { planPeople, restorePeopleAndFaces } from '../src/services/restorePeople.js';

async function setup(t: TestContext, overrides: AiManagerOverrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-v8-ai-'));
  const lib = path.join(root, 'library');
  await mkdir(lib);
  const cfg = createConfig({ dataDir: path.join(root,'data'), port: 0, aiThrottleMs: 0, aiQuietHours: parseAiQuietHours('23:00-06:00') });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const ai = new AiManager(db, cfg, {
    clipEngine: {
      modelId: 'fixture', isLoaded: () => true,
      embedImage: async () => new Float32Array([1,0]),
      embedText: async () => new Float32Array([1,0]),
      dispose: async () => {},
    }, ...overrides,
  });
  t.after(async () => { await ai.stopAll(); db.close(); await rm(root,{recursive:true,force:true}); });
  db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES (1,'library',?,?,'now')").run(lib,rootIdentity(lib));
  const data = await sharp({create:{width:20,height:16,channels:3,background:'royalblue'}}).jpeg().toBuffer();
  const add = async (id: number, folder = '') => {
    const rel = folder ? folder + '/' + id + '.jpg' : id + '.jpg';
    const file = path.join(lib, rel);
    await mkdir(path.dirname(file), {recursive:true});
    await writeFile(file, data);
    const {hash, stat} = await fileIdentity(file);
    db.prepare(`INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,
      mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at,full_hash,quick_hash,indexed_file_revision)
      VALUES (?,1,?,?,?,'jpg','photo','image/jpeg',?,?,'2025-08-01',?,'2025-08','2025-08-01','now','now',?,?,?)`)
      .run(id,rel,folder,path.basename(file),data.length,Math.round(fileMtimeMs(stat)),id,hash,await computeQuickHash(file,data.length),fileRevision(stat));
    return { hash,file };
  };
  const face = (id: number, mediaId: number, person: number | null) => {
    db.prepare(`INSERT INTO media_faces(id,media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at)
      VALUES (?,?,?,0.1,0.1,0.2,0.2,1,?,'now')`).run(id,mediaId,person,serializeFaceEmbedding(new Float32Array([1,0,0,0])));
  };
  const person = (id: number, name: string | null) => db.prepare("INSERT INTO people (id,name,created_at,updated_at) VALUES (?,?,'now','now')").run(id,name);
  const assignment = (id: number) => db.prepare('SELECT person_id FROM media_faces WHERE id=?').get(id)?.person_id;
  return { db,cfg,ai,add,face,person,assignment };
}

for (const cancel of [true,false]) test('restore preserves AI search and status subscribers, cancelled=' + cancel, async t => {
  const { db,cfg,ai,add } = await setup(t);
  await add(1);
  const archive = await createBackupArchive(cfg,db,'lumina-backup');
  let signals = 0;
  ai.onStatusChange(() => { signals++; });
  const controller = new AbortController();
  const restore = restoreFromBackupZipFile(cfg,db,path.join(cfg.backupsDir,archive.filename),ai,undefined,{
    planId:(await restoreFromBackupZipFile(cfg,db,path.join(cfg.backupsDir,archive.filename),ai,undefined,{preview:true})).planId,
    signal: controller.signal, onProgress: p => { if (cancel && p.phase === 'matching') controller.abort(); },
  });
  if (cancel) await assert.rejects(restore); else await restore;
  const before = signals;
  await ai.stopTask('ocr');
  assert.ok(signals > before,'existing status subscription is alive');
  assert.equal((await ai.semanticSearch('test')).query,'test');
});

test('a session revoked during fingerprint matching cannot commit the restore', async t => {
  const { db,cfg,ai,add } = await setup(t);
  await add(1);
  const archive = await createBackupArchive(cfg,db,'lumina-backup');
  db.exec("UPDATE media SET notes='keep this'");
  let current = true;
  await assert.rejects(restoreFromBackupZipFile(cfg,db,path.join(cfg.backupsDir,archive.filename),ai,undefined,{
    planId:(await restoreFromBackupZipFile(cfg,db,path.join(cfg.backupsDir,archive.filename),ai,undefined,{preview:true})).planId,
    onProgress: p => { if (p.phase === 'matching') current = false; },
    assertAllowed: () => { if (!current) throw new Error('revoked'); },
  }), /revoked/);
  assert.equal(db.prepare('SELECT notes FROM media').get()?.notes,'keep this');
  assert.equal((await ai.semanticSearch('test')).query,'test');
});

test('snapshot tolerates only a changed device number on the same verified volume', async t => {
  const { db,add } = await setup(t);
  const { hash } = await add(1);
  const row = db.prepare('SELECT m.*,l.root_path,l.root_identity FROM media m JOIN libraries l ON m.library_id=l.id').get()!;
  const parts = String(row.indexed_file_revision).split('/');
  parts[0] = '948961';
  assert.equal(await snapshotPrimaryHash({...row,full_hash:null,indexed_file_revision:parts.join('/')}),hash);
  const originalCtime = parts[4];
  parts[4] = '1';
  const renamed = {...row,full_hash:null,indexed_file_revision:parts.join('/')};
  assert.equal(await snapshotPrimaryHash(renamed),null);
  assert.equal(await indexedSourceHash(renamed),hash);
  assert.equal(await indexedSourceHash({...renamed,quick_hash:'mismatched'}),null);
  parts[4] = originalCtime;
  parts[1] = '0';
  assert.equal(await indexedSourceHash({...renamed,indexed_file_revision:parts.join('/')}),null);
  assert.equal(await snapshotPrimaryHash({...row,full_hash:null,indexed_file_revision:parts.join('/')}),null);
});

test('restoring a person name also refreshes existing media outside the archive', async t => {
  const { db,add,face,person } = await setup(t);
  await add(1); await add(2);
  person(8,'before'); face(1,1,8); face(2,2,8);
  const faces = db.prepare('SELECT * FROM media_faces WHERE id=1').all();
  const media = new Map([[1,1]]);
  const touched = new Set<number>();
  restorePeopleAndFaces(db,[{id:8,name:'after',is_hidden:0}],faces,media,'now',touched,planPeople(db,faces,media));
  assert.deepEqual([...touched].sort(),[1,2]);
});

test('private centroids and assignments stay isolated across rule changes', async t => {
  const { db,add,face,person,assignment } = await setup(t);
  await add(1,'locked'); await add(2,'excluded'); await add(3);
  person(5,'private name'); person(6,null); face(1,1,5); face(2,2,6);
  const centroidCache = createFaceCentroidCache();
  await clusterFacesAsync(db,{centroidCache,reclusterUnnamed:true});
  const hidden = assignment(2);
  db.exec(`INSERT INTO folder_privacy(library_id,folder_path,is_excluded,lock_passcode_hash,updated_at)
    VALUES(1,'locked',0,'hash','now'),(1,'excluded',1,NULL,'now')`);
  face(3,3,null); face(4,1,null);
  const result = await clusterFacesAsync(db,{centroidCache});
  assert.equal(result.assignedFaces,1);
  assert.notEqual(assignment(3),5);
  assert.equal(assignment(4),null);
  await clusterFacesAsync(db,{centroidCache,reclusterUnnamed:true});
  assert.equal(assignment(2),hidden);
  assert.equal(assignment(4),null);
  assert.equal(centroidCache.centroids.has(5),false);
});

test('a person named during an async clustering yield keeps the original face', async t => {
  const { db,ai,add,face,person,assignment } = await setup(t);
  await add(1); person(5,null);
  db.exec('BEGIN');
  for (let i=1; i<=1001; i++) face(i,1,i===1?5:null);
  db.exec('COMMIT');
  const pending = clusterFacesAsync(db,{reclusterUnnamed:true});
  ai.updatePerson(5,{name:'chosen'});
  await pending;
  assert.equal(assignment(1),5);
  assert.equal(db.prepare('SELECT name FROM people WHERE id=5').get()?.name,'chosen');
});

test('reclustering keeps original edit assignments and ignores rating writes while paging', async t => {
  const { db,add,face,person,assignment } = await setup(t);
  await add(1); person(5,null);
  db.exec(`INSERT INTO edit_originals VALUES(1,1,'original','a','b');
    INSERT INTO edit_geometry VALUES(1,'[]');
    INSERT INTO edit_face_origins(media_id,face_id,box_x,box_y,box_w,box_h,person_id)
      VALUES(1,2000,0,0,1,1,5)`);
  face(1,1,5);
  for (let i=2; i<=1002; i++) face(i,1,null);
  const prepare = t.mock.method(db, 'prepare');
  const centroidCache = createFaceCentroidCache();
  const pending = clusterFacesAsync(db,{reclusterUnnamed:true,centroidCache});
  db.exec('UPDATE media SET rating=5, is_favorite=1');
  const result = await pending;
  assert.deepEqual(result, {assignedFaces:1001,newPeople:0});
  assert.equal(assignment(1002),5);
  assert.equal(centroidCache.centroids.get(5)?.count,1002);
  const scans = prepare.mock.calls.filter(call =>
    /^SELECT .*FROM media_faces mf/s.test(call.arguments[0]) && call.arguments[0].includes('ORDER BY mf.confidence DESC, mf.id ASC'));
  assert.equal(scans.length,1);
  assert.doesNotMatch(scans[0].arguments[0], /embedding/);
});

test('AI status never uses stale counts across privacy changes', async t => {
  const { db,ai,add,face } = await setup(t);
  await add(1,'private'); face(1,1,null);
  const counts = () => ai.getStatus(null,{allowStaleMs:4000});
  assert.equal(counts().facesCount,1);
  db.exec("INSERT INTO folder_privacy VALUES(1,'private',0,'hash',NULL,'')");
  assert.equal(counts().facesCount,0);
  assert.equal(counts().totalPhotos,0);
});

test('cold similarity lookup cannot put a deleted source back in the vector index', async t => {
  const { db,ai,add } = await setup(t);
  await add(1);
  db.prepare("INSERT INTO media_embeddings VALUES(1,'fixture',2,?,'')").run(serializeFaceEmbedding(new Float32Array([1,0])));
  const pending = ai.findSimilarByMediaId(1,10,null,undefined,false);
  db.exec("UPDATE media SET deleted_at='now' WHERE id=1");
  assert.equal(await pending,null);
  const state = ai as unknown as { vectorIndex: { getVector(id:number): Float32Array | null } };
  assert.equal(state.vectorIndex.getVector(1),null);
});

test('face thumbnails bound simultaneous decodes and never publish an obsolete crop', async t => {
  const { db,cfg,add,face } = await setup(t);
  const { file } = await add(1);
  let active = 0, peak = 0;
  const inflight = new Map<number, Promise<string | null>>();
  const jobs = Array.from({length:10}, (_,i) => {
    face(i+1,1,null);
    return ensureFaceThumb(db,cfg.facesCacheDir,inflight,async row => {
      assert.equal(row.id,1);
      peak = Math.max(peak,++active);
      await new Promise(resolve => setImmediate(resolve));
      if (!i) db.exec('UPDATE media_faces SET box_x=0.5 WHERE id=1');
      return { filePath:file, cleanup:async () => { active--; } };
    },i+1);
  });
  const results = await Promise.all(jobs);
  assert.equal(peak,4);
  assert.equal(results[0],null);
  assert.equal(results.filter(Boolean).length,9);
  assert.equal((await readdir(cfg.facesCacheDir)).includes('1.webp'),false);
});

test('maintenance cancels task-specific model loads and resumes manual indexing as manual', {timeout:5000}, async t => {
  const loading = Promise.withResolvers<void>();
  const attempts: AbortSignal[] = [];
  const { ai,add } = await setup(t, {clipEngine:{
    modelId:'fixture', isLoaded:()=>true, dispose:async()=>{}, embedText:async()=>new Float32Array([1,0]),
    embedImage:async (_file,_progress,signal) => {
      assert.ok(signal);
      attempts.push(signal);
      if (attempts.length > 1) return new Float32Array([1,0]);
      loading.resolve();
      return new Promise<never>((_,reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  }});
  await add(1);
  const starts = t.mock.method(ai,'startTask');
  await ai.startTask('clip');
  await loading.promise;
  await ai.withTasksPaused(async () => { assert.equal(attempts[0].aborted,true); });
  await waitForTask(ai,'clip');
  assert.equal(starts.mock.calls[1].arguments[1]?.automatic,false);
  assert.equal(attempts.length,2);
  assert.equal(attempts[1].aborted,false);
});

test('a cancelled queued embedding leaves the independent model download running', {timeout:5000}, async t => {
  const { cfg } = await setup(t);
  const engine = new Siglip2Engine(cfg);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const calls: string[] = [];
  const channel = engine as unknown as { ensureChannelLoaded: (kind: string) => Promise<void> };
  channel.ensureChannelLoaded = async kind => {
    calls.push(kind);
    entered.resolve();
    await gate.promise;
  };
  const download = engine.prefetch();
  await entered.promise;
  const controller = new AbortController();
  try {
    const pending = engine.embedImage('must-never-be-opened', undefined, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name:'AbortError' });
    assert.deepEqual(calls,['vision']);
  } finally {
    gate.resolve();
    await download;
    await engine.dispose();
  }
  assert.deepEqual(calls,['vision','text']);
});

test('user pause during cancellation of a maintenance drain prevents a stale restart', {timeout:5000}, async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { ai, add } = await setup(t, {faceEngine:{
    isLoaded:()=>true, dispose:async()=>{},
    detectFaces:async () => { entered.resolve(); await release.promise; return []; },
  }});
  await add(1);
  const starts = t.mock.method(ai,'startTask');
  await ai.startTask('face');
  await entered.promise;
  const controller = new AbortController();
  const drain = ai.withTasksPaused(async () => assert.fail('cancelled maintenance ran'), controller.signal);
  controller.abort();
  try { await assert.rejects(drain, { name:'AbortError' }); }
  finally {
    const pause = ai.stopTask('face');
    release.resolve();
    await pause;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts.mock.calls.length,1);
});

test('serial AI indexing retires OCR and face workers before the next engine runs', async t => {
  const events: string[] = [];
  const { ai,db,add } = await setup(t, {
    ocrEngine:{isLoaded:()=>true,extractText:async()=>{ events.push('ocr'); return 'text'; },dispose:async()=>{events.push('ocr-end');}},
    faceEngine:{isLoaded:()=>true,detectFaces:async()=>{events.push('face');return [];},dispose:async()=>{events.push('face-end');}},
    clipEngine:{modelId:'fixture',isLoaded:()=>true,dispose:async()=>{},embedText:async()=>new Float32Array([1,0]),
      embedImage:async()=>{events.push('clip');return new Float32Array([1,0]);}},
  });
  await add(1);
  db.exec('UPDATE media SET is_screenshot=1');
  await ai.startTask('all');
  await waitForTask(ai,'clip');
  assert.deepEqual(events,['ocr','ocr-end','face','face-end','clip']);
});

test('semantic queries do not cancel a scheduled quiet-hours run', async t => {
  const { ai } = await setup(t);
  await ai.queueAutoIndexForNewMedia(new Date('2026-01-01T12:00:00'));
  const state = ai as unknown as {quietHoursTimer: NodeJS.Timeout | null};
  const timer = state.quietHoursTimer;
  assert.ok(timer);
  await ai.semanticSearch('hello');
  assert.equal(state.quietHoursTimer,timer);
});

async function waitForTask(ai: AiManager, key: 'face' | 'ocr' | 'clip') {
  const end = performance.now() + 8000;
  while (ai.getStatus().tasks[key].running && performance.now()<end) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(ai.getStatus().tasks[key].running,false);
}

for (const batchSize of [1, 40]) test('resuming a paused face batch groups persisted detections without rescanning, size=' + batchSize, async t => {
  let pause!: () => void;
  let calls = 0;
  const engine = {
    isLoaded: () => true, dispose: async () => {},
    detectFaces: async () => {
      calls++;
      pause();
      return Array.from({length: batchSize}, () => ({
        boxX:0.1,boxY:0.1,boxW:0.3,boxH:0.3,confidence:1,embedding:new Float32Array([1,0,0,0]),
      }));
    },
  };
  const { db,cfg,ai,add,face } = await setup(t, {faceEngine: engine});
  await add(1);
  pause = () => { void ai.stopTask('face'); };
  await ai.startTask('face');
  await waitForTask(ai, 'face');
  assert.equal(db.prepare('SELECT face_done FROM media_ai_state WHERE media_id=1').get()?.face_done,1);
  assert.equal(ai.getStatus().tasks.face.pending,1);
  assert.equal(ai.getStatus().tasks.face.paused,true);
  await ai.stopAll();
  await add(2,'locked');
  face(100,2,null);
  db.exec("INSERT INTO folder_privacy(library_id,folder_path,is_excluded,lock_passcode_hash,updated_at) VALUES(1,'locked',0,'hash','now')");
  const next = new AiManager(db, cfg, {faceEngine: engine});
  try {
    const status = next.getStatus().tasks.face;
    assert.equal(status.processed,0);
    assert.equal(status.pendingClustering,1);
    assert.equal(next.getStatus([]).tasks.face.pendingClustering,0);
    if (batchSize === 1) await next.startTask('face');
    else {
      // Both the scheduler and the worker check quiet hours, including mid-batch.
      // Keep Date in that window without freezing the real timeout above.
      const resumeTime = new Date(2026,1,2,1);
      t.mock.timers.enable({ apis: ['Date'], now: resumeTime.getTime() });
      assert.ok((await next.queueAutoIndexForNewMedia(resumeTime)).includes('face'));
    }
    await waitForTask(next,'face');
    assert.equal(calls,1);
    assert.equal(next.getStatus().tasks.face.pending,0);
    assert.equal(next.getStatus().tasks.face.processed,1);
    assert.equal(next.getPeople().length,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_faces WHERE person_id IS NOT NULL').get()?.n,batchSize);
    assert.equal(db.prepare('SELECT person_id FROM media_faces WHERE id=100').get()?.person_id,null);
  } finally { await next.stopAll(); }
});

test('repeated reclustering preserves hidden unnamed groups and permits unhiding', async t => {
  const { ai,db,add,face,person,assignment } = await setup(t);
  await add(1); person(7,null); face(1,1,7);
  ai.updatePerson(7,{isHidden:true});
  const centroidCache = createFaceCentroidCache();
  for (let i=0;i<2;i++) {
    await clusterFacesAsync(db,{reclusterUnnamed:true,centroidCache});
    assert.equal(assignment(1),7);
    assert.equal(ai.getPeople().length,0);
    assert.equal(ai.getPeople(true)[0].isHidden,true);
  }
  ai.updatePerson(7,{isHidden:false});
  assert.equal(ai.getPeople()[0].id,7);
});

test('a reset OCR worker defers only the failing photo, preserving retry on a later run', async t => {
  let calls = 0;
  const { ai,db,add } = await setup(t,{ocrEngine:{
    isLoaded: () => calls > 1,
    extractText: async () => { if (++calls === 1) throw new Error('recognizer reset'); return 'text'; },
    dispose: async () => {},
  }});
  await add(1); await add(2);
  db.exec('UPDATE media SET is_screenshot=1');
  await ai.startTask('ocr');
  await waitForTask(ai,'ocr');
  assert.equal(calls,2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_ai_state WHERE ocr_done=1').get()?.n,1);
  await ai.startTask('ocr');
  await waitForTask(ai,'ocr');
  assert.equal(calls,3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_ai_state WHERE ocr_done=1').get()?.n,2);
});

test('an OCR disposal request waits in the recognition queue before accepting another image', async t => {
  const { cfg,add } = await setup(t);
  const { file } = await add(1);
  const engine = new TesseractOcrEngine(cfg);
  const events: string[] = [];
  const mock = engine as unknown as {worker: unknown; getWorker: () => Promise<unknown>};
  let serial = 0;
  mock.getWorker = async () => {
    if (!mock.worker) {
      const id = ++serial;
      mock.worker = {
        recognize: async () => { events.push('read' + id); return {data:{text:'ok'}}; },
        terminate: async () => { events.push('stop' + id); },
      };
    }
    return mock.worker;
  };
  await Promise.all([engine.extractText(file),engine.dispose(),engine.extractText(file)]);
  await engine.dispose();
  assert.deepEqual(events,['read1','stop1','read2','stop2']);
});

test('an analysis started before locking cannot commit private faces, text or embeddings', async t => {
  let lock!: () => void;
  const { db,ai,add } = await setup(t, {
    faceEngine: {isLoaded:()=>true,dispose:async()=>{},detectFaces:async()=>{
      lock();
      return [{boxX:0.1,boxY:0.1,boxW:0.3,boxH:0.3,confidence:1,embedding:new Float32Array([1,0])}];
    }},
    ocrEngine: {isLoaded:()=>true,dispose:async()=>{},extractText:async()=>{ lock(); return 'text'; }},
    clipEngine: {modelId:'fixture',isLoaded:()=>true,dispose:async()=>{},embedText:async()=>new Float32Array([1,0]),
      embedImage:async()=>{ lock(); return new Float32Array([1,0]); }},
  });
  await add(1,'secret');
  db.exec('UPDATE media SET is_screenshot=1');
  lock = () => db.exec("INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'secret','hash','now')");
  for (const key of ['face','clip','ocr'] as const) {
    db.exec('DELETE FROM folder_privacy');
    await ai.startTask(key);
    await waitForTask(ai,key);
    for (const table of ['media_faces','media_ai_state','media_embeddings']) {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).get()?.n,0,table);
    }
  }
});

test('face reindex removes obsolete unnamed people and repairs the remaining cover', async t => {
  const { db,ai,add,face,person } = await setup(t, {
    faceEngine: {isLoaded:()=>true,dispose:async()=>{},detectFaces:async()=>[]},
  });
  await add(1); await add(2,'locked');
  person(1,null); person(2,null);
  face(1,1,1); face(2,1,2); face(3,2,2);
  db.exec(`UPDATE people SET cover_face_id=id;
    INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'locked','hash','now')`);
  await ai.startTask('face',{reindex:true});
  await waitForTask(ai,'face');
  assert.equal(db.prepare('SELECT id FROM people WHERE id=1').get(),undefined);
  assert.equal(db.prepare('SELECT cover_face_id FROM people WHERE id=2').get()?.cover_face_id,3);
});

test('mixed dimensions cannot overrun the packed face store', async t => {
  const { db,add,person,face } = await setup(t);
  await add(1);
  for (let i=1;i<=150;i++) {
    person(i,'name'+i);
    face(i,1,i);
    if (i>1 && i<150) db.prepare('UPDATE media_faces SET embedding=? WHERE id=?').run(serializeFaceEmbedding(new Float32Array([1,0])),i);
  }
  face(151,1,null);
  assert.equal((await clusterFacesAsync(db)).assignedFaces,1);
});

test('a member can reopen an idle cached text channel but cannot initiate a download', async t => {
  const { cfg,db } = await setup(t);
  const engine = new Siglip2Engine(cfg);
  let cached = false;
  engine.getCacheInfo = () => ({cacheDir:'',sizeBytes:20,visionCached:false,textCached:cached,cached:false});
  const requests: boolean[] = [];
  const intercept = engine as unknown as {getTransformersModule: () => Promise<unknown>};
  intercept.getTransformersModule = async () => ({
    hf: {
      AutoTokenizer:{from_pretrained:async (_id: string, opts: {local_files_only:boolean}) => {
        requests.push(opts.local_files_only); return () => ({});
      }},
      SiglipTextModel:{from_pretrained:async (_id: string, opts: {local_files_only:boolean}) => {
        requests.push(opts.local_files_only); return () => ({pooler_output:{data:[1,0]}});
      }},
    },
  });
  const ai = new AiManager(db,cfg,{clipEngine:engine});
  const app = Fastify();
  app.addHook('onRequest',async req=>{
    setRequestAuth(req,{authenticated:true,authRequired:true,hasPasscode:true,isLoopback:false,requireOnLoopback:false,envManaged:false,
      currentUser:{role:'member',id:1,username:'u1',displayName:'name1',allowedLibraryIds:[1]}});
  });
  registerAiRoutes(app,ai,()=>true,()=>true);
  try {
    assert.equal((await app.inject({ method:'POST', url:'/api/ai/models/clip/download/cancel' })).statusCode,403);
    assert.equal((await app.inject('/api/ai/search?q=test&libraryId=1')).statusCode,400);
    assert.equal((await app.inject('/api/ai/similar-visual/1?libraryId=1')).statusCode,400);
    assert.equal((await app.inject('/api/ai/similar-visual/1?libraryId=1&folderPath=&includeSubfolders=2')).statusCode,400);
    assert.equal((await app.inject('/api/ai/search?q=test')).statusCode,403);
    assert.deepEqual(requests,[]);
    cached = true;
    const response = await app.inject('/api/ai/search?q=test');
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(requests,[true,true]);
  } finally { await app.close(); await ai.stopAll(); }
});

test('a failed tokenizer load disposes the companion ONNX model even if it resolves later', async t => {
  const { cfg } = await setup(t);
  const engine = new Siglip2Engine(cfg);
  let disposed = 0;
  const intercept = engine as unknown as {getTransformersModule: () => Promise<unknown>};
  intercept.getTransformersModule = async () => ({
    hf: {
      AutoTokenizer:{from_pretrained:async () => { throw new Error('bad tokenizer'); }},
      SiglipTextModel:{from_pretrained:async () => {
        await new Promise(resolve => setImmediate(resolve));
        return {dispose:async () => { disposed++; }};
      }},
    },
  });
  await assert.rejects(engine.embedText('test'),/bad tokenizer/);
  await new Promise(resolve => setImmediate(resolve));
  await engine.dispose();
  assert.equal(disposed,1);
});

test('a failed semantic search clears stale progress and throttles status notifications', async t => {
  const { ai } = await setup(t,{clipEngine:{
    modelId:'fixture',isLoaded:()=>false,dispose:async()=>{},embedImage:async()=>new Float32Array([1]),
    embedText:async (_text,onProgress)=>{
      for(let i=0;i<20;i++) onProgress?.(i,'loading');
      throw new Error('cancelled');
    },
  }});
  let updates = 0;
  ai.onStatusChange(()=>{updates++;});
  await assert.rejects(ai.semanticSearch('test'),/cancelled/);
  assert.equal(ai.getStatus().tasks.clip.downloadProgress,null);
  assert.ok(updates < 5);
});

test('shutdown frees a loaded model even if the companion processor never resolves', { timeout: 5000 }, async t => {
  const { db, cfg } = await setup(t);
  const engine = new Siglip2Engine(cfg);
  const ai = new AiManager(db, cfg, { clipEngine: engine });
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<unknown>();
  let disposed = 0;
  const intercept = engine as unknown as { getTransformersModule: () => Promise<unknown> };
  intercept.getTransformersModule = async () => ({
    hf: {
      AutoProcessor: { from_pretrained: () => pending.promise },
      SiglipVisionModel: { from_pretrained: async () => {
        started.resolve();
        return { dispose: async () => { disposed++; } };
      } },
    },
  });
  try {
    await ai.downloadClipModel();
    await started.promise;
    await ai.stopAll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(disposed, 1);
    assert.equal(engine.isLoaded('vision'), false);
  } finally {
    pending.resolve({});
    await new Promise(resolve => setImmediate(resolve));
    await ai.stopAll();
  }
  assert.equal(disposed, 1);
});

test('face runtime can be retired and recreated with an independent WASM heap', async t => {
  const { cfg } = await setup(t);
  const { HumanWasmFaceEngine } = await import('../src/ai/faceEngine.js');
  const file = path.join(cfg.tmpDir,'blank.png');
  await sharp({create:{width:100,height:100,channels:3,background:'blue'}}).png().toFile(file);
  const engine = new HumanWasmFaceEngine();
  t.after(() => engine.dispose());
  const damaged = path.join(cfg.tmpDir,'damaged.bmp');
  await writeFile(damaged,'not a valid image');
  await assert.rejects(engine.detectFaces(damaged));
  assert.equal(engine.isLoaded(),true);
  const state = engine as unknown as {worker: import('node:worker_threads').Worker};
  const started = state.worker;
  assert.deepEqual(await engine.detectFaces(file), []);
  assert.equal(state.worker,started);
  await started.terminate();
  assert.equal(engine.isLoaded(),false);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await engine.detectFaces(file), []);
    await engine.dispose();
    assert.equal(engine.isLoaded(),false);
  }
});

test('SigLIP rejects altered bytes from either host and keeps local-only requests offline', async t => {
  const { cfg } = await setup(t);
  const { prepareModel, REVISION } = await import('../src/ai/siglipFiles.js');
  const urls: string[] = [];
  t.mock.method(globalThis,'fetch',async (url: string) => {
    urls.push(url);
    return new Response(new Uint8Array(435));
  });
  const load = (mirror: boolean, offline: boolean) =>
    prepareModel(cfg.tmpDir,'vision',mirror,offline,new AbortController().signal,() => {});
  await assert.rejects(load(false,true),/本地/);
  assert.equal(urls.length,0);
  for (const mirror of [false,true]) await assert.rejects(load(mirror,false),/SHA-256/);
  assert.equal(urls.length,2);
  assert.ok(urls.every(url => url.endsWith('/resolve/' + REVISION + '/config.json')));
});

test('ONNX releases aliased output tensors once, including when inference throws', async t => {
  const { cfg } = await setup(t);
  const engine = new Siglip2Engine(cfg);
  let disposed = 0;
  const tensor = () => ({data:[2,0],dispose:() => { disposed++; }});
  const mocked = engine as unknown as {getTransformersModule: () => Promise<unknown>};
  let fail = false;
  mocked.getTransformersModule = async () => ({hf:{
    AutoTokenizer:{from_pretrained:async () => (_text: string[], options: unknown) => {
      assert.deepEqual(options,{padding:'max_length',max_length:64,truncation:true});
      return {input:tensor()};
    }},
    SiglipTextModel:{from_pretrained:async () => () => {
      if (fail) throw new Error('inference failed');
      const out = tensor();
      return {pooler_output:out,text_embeds:out};
    }},
  }});
  assert.deepEqual(Array.from(await engine.embedText('blue')),[1,0]);
  assert.equal(disposed,2);
  fail = true;
  await assert.rejects(engine.embedText('red'),/inference failed/);
  assert.equal(disposed,3);
});

test('AI folder restriction applies before ranking, counts and member scope', async t => {
  const { ai, db, add } = await setup(t);
  const put = db.prepare("INSERT INTO media_embeddings VALUES(?,'fixture',2,?,'now')");
  for (const [i, folder] of ['other', 'trip2', 'trip-old', 'trip', 'trip/day', ''].entries()) {
    await add(i + 1, folder);
    put.run(i + 1, Buffer.from(new Float32Array([1, i + 1]).buffer));
  }
  const folder = { libraryId: 1, folderPath: 'trip', includeSubfolders: false };
  const single = await ai.semanticSearch('海边', 1, [1], true, folder);
  assert.deepEqual(single.items.map(item => item.media.id), [4]);
  assert.deepEqual([single.indexedCount, single.totalPhotos], [1, 1]);
  const nested = await ai.semanticSearch('海边', 10, [1], true, { ...folder, includeSubfolders: true });
  assert.deepEqual(nested.items.map(item => item.media.id), [4, 5]);
  assert.deepEqual([nested.indexedCount, nested.totalPhotos], [2, 2]);
  const sameFolder = await ai.findSimilarByMediaId(4, 10, [1], undefined, false, folder);
  assert.ok(sameFolder);
  assert.deepEqual(sameFolder.items, []);
  assert.deepEqual([sameFolder.indexedCount, sameFolder.totalPhotos], [1, 1]);
  const similar = await ai.findSimilarByMediaId(4, 1, [1], undefined, false, { ...folder, includeSubfolders: true });
  assert.ok(similar);
  assert.deepEqual(similar.items.map(item => item.media.id), [5]);
  assert.deepEqual([similar.indexedCount, similar.totalPhotos], [2, 2]);
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async req => {
    setRequestAuth(req, {
      authenticated: true, authRequired: true, hasPasscode: true, isLoopback: false, requireOnLoopback: false, envManaged: false,
      currentUser: { role: 'member', id: 1, username: 'u1', displayName: 'name1', allowedLibraryIds: [1] },
    });
  });
  registerAiRoutes(app, ai, () => true, () => true);
  const response = await app.inject('/api/ai/similar-visual/4?libraryId=1&folderPath=trip&includeSubfolders=1&limit=1');
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().items, similar.items);
  assert.equal(response.json().totalPhotos, 2);
  const root = await ai.semanticSearch('', 10, [1], true, { ...folder, folderPath: '' });
  assert.deepEqual([root.indexedCount, root.totalPhotos], [1, 1]);
  const denied = await ai.semanticSearch('海边', 10, [], true, folder);
  assert.deepEqual([denied.items, denied.indexedCount, denied.totalPhotos], [[], 0, 0]);
  db.exec("INSERT INTO folder_privacy(library_id,folder_path,is_excluded,updated_at) VALUES(1,'trip',1,'now')");
  const excluded = await ai.semanticSearch('海边', 1, [1], true, folder);
  assert.deepEqual([excluded.items, excluded.indexedCount, excluded.totalPhotos], [[], 0, 0]);
});

test('cancelling a partial model file removes the incomplete download and supports switching source', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lumina-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    hosts.push(new URL(url).hostname);
    return new Response(new Uint8Array(32));
  });
  for (const mirror of [false, true]) {
    const controller = new AbortController();
    let bytes = 0;
    await assert.rejects(prepareModel(dir, 'vision', mirror, false, controller.signal, (_, _name, chunk) => {
      bytes += chunk ?? 0;
      controller.abort();
    }), { name: 'AbortError' });
    assert.equal(bytes, 32);
    assert.deepEqual((await readdir(dir, { recursive: true })).filter(name => name.includes('.tmp.')), []);
  }
  assert.deepEqual(hosts, ['huggingface.co', 'hf-mirror.com']);
});

test('download speed excludes cache hits and drops to zero when the transfer stalls', () => {
  const meter = new DownloadMeter();
  meter.record(0, 0);
  assert.equal(meter.bytesPerSecond(100), 0);
  meter.record(1024, 500);
  meter.record(1024, 600);
  assert.equal(meter.bytesPerSecond(1500), 2048);
  assert.equal(meter.bytesPerSecond(4000), 0);
  meter.record(512, 4500);
  assert.equal(meter.bytesPerSecond(4600), 512);
  assert.equal(meter.receivedBytes, 2560);
});

test('prefetch cancellation isolates stale progress, retry and text search', async t => {
  const old = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const { ai } = await setup(t, { clipEngine: {
    modelId: 'fixture', isLoaded: () => true, dispose: async () => {},
    embedImage: async () => new Float32Array([1]), embedText: async () => new Float32Array([1]),
    prefetch: async (progress, signal) => {
      assert.ok(signal);
      signals.push(signal);
      progress?.(10, 'receiving', 512);
      await (signals.length === 1 ? old : retry).promise;
      progress?.(99, 'late', 999);
      signal.throwIfAborted();
    },
  } });
  try {
    const started = (await ai.downloadClipModel()).clipModel;
    assert.equal(started.receivedBytes, 512);
    assert.ok((started.bytesPerSecond ?? 0) > 0);
    assert.equal(ai.cancelClipDownload().clipModel.downloading, false);
    assert.equal(signals[0].aborted, true);
    await ai.downloadClipModel();
    old.resolve();
    await new Promise(resolve => setImmediate(resolve));
    const next = ai.getStatus().clipModel;
    assert.deepEqual([next.downloading, next.receivedBytes, next.downloadProgress, next.lastError], [true, 512, 10, null]);
    assert.equal((await ai.semanticSearch('海边')).query, '海边');
    retry.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ai.getStatus().clipModel.downloading, false);
    assert.equal(signals[1].aborted, false);
  } finally { old.resolve(); retry.resolve(); }
});

test('prefetch abort reaches the active engine channel without closing the engine', async t => {
  const { cfg } = await setup(t);
  const engine = new Siglip2Engine(cfg);
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  let loads = 0;
  const intercept = engine as unknown as { getTransformersModule: (cb: unknown, channel: string, signal: AbortSignal) => Promise<unknown> };
  intercept.getTransformersModule = async (_cb, _channel, signal) => {
    if (++loads > 1) throw new Error('retry reached loader');
    started.resolve(signal);
    return await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  try {
    const download = engine.prefetch(undefined, controller.signal);
    const active = await started.promise;
    controller.abort();
    await assert.rejects(download, { name: 'AbortError' });
    assert.ok(active.aborted);
    await assert.rejects(engine.prefetch(), /retry reached loader/);
    await assert.rejects(engine.prefetch(undefined, controller.signal), { name: 'AbortError' });
    assert.equal(loads, 2);
  } finally { await engine.dispose(); }
});
