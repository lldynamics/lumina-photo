import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { AiManager, type AiManagerOverrides } from '../src/ai/aiManager.js';
import { clusterFaces, clusterFacesAsync, createFaceCentroidCache, serializeFaceEmbedding } from '../src/ai/faceEngine.js';
import { createConfig, ensureDataDirs, parseAiQuietHours } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { fileIdentity, computeQuickHash, fileRevision, fileMtimeMs } from '../src/media/hash.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { createBackupArchive, restoreFromBackupZipFile } from '../src/services/backupService.js';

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

for (const asyncMode of [false,true]) test('private centroids and assignments stay isolated across rule changes, async=' + asyncMode, async t => {
  const { db,add,face,person,assignment } = await setup(t);
  await add(1,'locked'); await add(2,'excluded'); await add(3);
  person(5,'private name'); person(6,null); face(1,1,5); face(2,2,6);
  const centroidCache = createFaceCentroidCache();
  const cluster = asyncMode ? clusterFacesAsync : clusterFaces;
  await cluster(db,{centroidCache,reclusterUnnamed:true});
  const hidden = assignment(2);
  db.exec(`INSERT INTO folder_privacy(library_id,folder_path,is_excluded,lock_passcode_hash,updated_at)
    VALUES(1,'locked',0,'hash','now'),(1,'excluded',1,NULL,'now')`);
  face(3,3,null); face(4,1,null);
  const result = await cluster(db,{centroidCache});
  assert.equal(result.assignedFaces,1);
  assert.notEqual(assignment(3),5);
  assert.equal(assignment(4),null);
  await cluster(db,{centroidCache,reclusterUnnamed:true});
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

async function waitForTask(ai: AiManager, key: 'face' | 'ocr' | 'clip') {
  const end = Date.now() + 8000;
  while (ai.getStatus().tasks[key].running && Date.now()<end) {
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
    else assert.ok((await next.queueAutoIndexForNewMedia(new Date(2026,1,2,1))).includes('face'));
    await waitForTask(next,'face');
    assert.equal(calls,1);
    assert.equal(next.getStatus().tasks.face.pending,0);
    assert.equal(next.getStatus().tasks.face.processed,1);
    assert.equal(next.getPeople().length,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_faces WHERE person_id IS NOT NULL').get()?.n,batchSize);
    assert.equal(db.prepare('SELECT person_id FROM media_faces WHERE id=100').get()?.person_id,null);
  } finally { await next.stopAll(); }
});

for (const asyncMode of [false,true]) test('repeated reclustering preserves hidden unnamed groups and permits unhiding, async=' + asyncMode, async t => {
  const { ai,db,add,face,person,assignment } = await setup(t);
  await add(1); person(7,null); face(1,1,7);
  ai.updatePerson(7,{isHidden:true});
  const cluster = asyncMode ? clusterFacesAsync : clusterFaces;
  const centroidCache = createFaceCentroidCache();
  for (let i=0;i<2;i++) {
    await cluster(db,{reclusterUnnamed:true,centroidCache});
    assert.equal(assignment(1),7);
    assert.equal(ai.getPeople().length,0);
    assert.equal(ai.getPeople(true)[0].isHidden,true);
  }
  ai.updatePerson(7,{isHidden:false});
  assert.equal(ai.getPeople()[0].id,7);
});
