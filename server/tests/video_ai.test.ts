import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AiManager } from '../src/ai/aiManager.js';
import type { AppConfig } from '../src/config.js';
import { initSchema } from '../src/db/schema.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { FFMPEG_BIN } from '../src/media/videoPipeline.js';

test('local AI CLIP semantic search and face indexing cover video keyframes via decoded posters', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-video-ai-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const libDir = path.join(root, 'library');
  const thumbsSmDir = path.join(root, 'thumbs', 'sm');
  const thumbsLgDir = path.join(root, 'thumbs', 'lg');
  const facesCacheDir = path.join(root, 'thumbs', 'faces');
  const tmpDir = path.join(root, 'tmp');
  await Promise.all([
    fs.mkdir(libDir, { recursive: true }),
    fs.mkdir(thumbsSmDir, { recursive: true }),
    fs.mkdir(thumbsLgDir, { recursive: true }),
    fs.mkdir(facesCacheDir, { recursive: true }),
    fs.mkdir(tmpDir, { recursive: true }),
  ]);

  const videoPath = path.join(libDir, 'sunset-clip.mp4');
  execFileSync(FFMPEG_BIN, [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    videoPath,
  ]);
  const stat = await fs.stat(videoPath);

  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  initSchema(db);

  db.prepare(`INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Main',?,?,'')`)
    .run(libDir, rootIdentity(libDir));
  db.prepare(`
    INSERT INTO media(id,library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      duration_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES(1,1,'sunset-clip.mp4','sunset-clip.mp4','mp4','video','video/mp4',?,?,2000,'2025-06-01T12:00:00Z',1748779200000,'2025-06','2025-06-01','','')
  `).run(stat.size, stat.mtimeMs);

  const cfg = {
    dataDir: root,
    dbPath: path.join(root, 'test.db'),
    thumbsSmDir,
    thumbsLgDir,
    facesCacheDir,
    videoPreviewsDir: path.join(root, 'video-previews'),
    aiModelsDir: path.join(root, 'ai-models'),
    backupsDir: path.join(root, 'backups'),
    tmpDir,
    lgCacheMaxBytes: 128 * 1024 * 1024,
    aiThrottleMs: 0,
    aiQuietHours: null,
  } as unknown as AppConfig;

  const clipInputs: string[] = [];
  const faceInputs: string[] = [];
  const vec = new Float32Array([0.8, 0.6, 0, 0]);
  const faceVec = new Float32Array(128).fill(0.1);

  const ai = new AiManager(db, cfg, {
    clipEngine: {
      modelId: 'fixture-clip',
      isLoaded: () => true,
      dispose: async () => {},
      embedText: async () => vec,
      embedImage: async (file) => {
        clipInputs.push(file);
        return vec;
      },
    },
    faceEngine: {
      isLoaded: () => true,
      dispose: async () => {},
      detectFaces: async (file) => {
        faceInputs.push(file);
        return [{ boxX: 0.2, boxY: 0.2, boxW: 0.3, boxH: 0.3, confidence: 0.95, embedding: faceVec }];
      },
    },
  });
  t.after(async () => {
    await ai.stopAll();
    db.close();
  });

  // 1. Video counts toward visual CLIP & Face tasks, but NOT OCR.
  const initialStatus = ai.getStatus();
  assert.equal(initialStatus.tasks.clip.total, 1);
  assert.equal(initialStatus.tasks.face.total, 1);
  assert.equal(initialStatus.tasks.ocr.total, 0);

  // 2. Run CLIP indexing on the video — must decode poster WebP instead of passing raw .mp4.
  await ai.startTask('clip');
  while (ai.getStatus().tasks.clip.running) await new Promise((r) => setTimeout(r, 10));
  assert.equal(clipInputs.length, 1);
  assert.ok(!clipInputs[0].endsWith('.mp4'), 'CLIP should receive extracted poster image, not raw .mp4');

  // 3. Semantic search returns the indexed video!
  const search = await ai.semanticSearch('sunset clip', 10);
  assert.equal(search.indexedCount, 1);
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].media.id, 1);
  assert.equal(search.items[0].media.mediaType, 'video');

  // 4. Face detection indexes faces from video poster and generates face thumbnail!
  await ai.startTask('face');
  while (ai.getStatus().tasks.face.running) await new Promise((r) => setTimeout(r, 10));
  assert.equal(faceInputs.length, 1);
  assert.ok(!faceInputs[0].endsWith('.mp4'), 'Face engine should receive extracted poster image, not raw .mp4');

  const people = ai.getPeople();
  assert.equal(people.length, 1);
  assert.equal(people[0].faceCount, 1);
  const thumbPath = await ai.ensureFaceThumb(people[0].coverFaceId!);
  assert.ok(thumbPath && thumbPath.endsWith('.webp'));
  const thumbStat = await fs.stat(thumbPath);
  assert.ok(thumbStat.size > 0);
});
