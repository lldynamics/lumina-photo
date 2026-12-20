import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import {
  float32ToBuffer,
  l2Normalize,
  l2NormalizeInto,
  VectorIndex,
} from '../src/ai/vectorMath.js';
import { createConfig, ensureDataDirs, type AppConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { getOnThisDayMemories } from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { AutoIngestManager } from '../src/media/autoIngest.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp } from './fixtures/ownerApp.js';

function extractCookieHeader(
  resHeaders: Record<string, string | string[] | number | undefined>,
  cookieName: string,
): string | null {
  const raw = resHeaders['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  for (const c of list) {
    const first = c.split(';')[0];
    if (first.startsWith(`${cookieName}=`)) {
      return first;
    }
  }
  return null;
}

async function createJpeg(
  filePath: string,
  color: { r: number; g: number; b: number },
): Promise<void> {
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
  await sharp({
    create: { width: 160, height: 120, channels: 3, background: color },
  })
    .jpeg({ quality: 85 })
    .toFile(filePath);
}

function readHeadersOverHttp(
  url: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const out = { statusCode: res.statusCode ?? 0, headers: res.headers };
      res.destroy();
      req.destroy();
      resolve(out);
    });
    req.on('error', reject);
  });
}

describe('Phase 0 Security, Data Integrity & Query Performance Regressions', () => {
  let rootDir: string;
  let libADir: string;
  let libBDir: string;
  let dataDir: string;
  let cfg: AppConfig;
  let db: DatabaseSync;
  let scanner: ScanManager;
  let autoIngest: AutoIngestManager;
  let lan: LanDiscoveryService;
  let app: FastifyInstance;
  let libAId = 0;
  let libBId = 0;
  let photoAId = 0;
  let photoBId = 0;

  before(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lumina-phase0-'));
    libADir = path.join(rootDir, 'LibA');
    libBDir = path.join(rootDir, 'LibB');
    dataDir = path.join(rootDir, 'data');

    await createJpeg(path.join(libADir, 'move_me.jpg'), { r: 200, g: 50, b: 50 });
    await createJpeg(path.join(libBDir, 'secret_b.jpg'), { r: 40, g: 120, b: 220 });
    await fsPromises.mkdir(path.join(libADir, 'Dest'), { recursive: true });

    cfg = createConfig({
      dataDir,
      port: 0,
      scanConcurrency: 2,
      allowedRoots: [rootDir],
    });
    ensureDataDirs(cfg);
    db = openDatabase(cfg.dbPath);
    initSchema(db);
    scanner = new ScanManager(db, cfg);
    autoIngest = new AutoIngestManager(db, cfg, scanner, {
      settleDelayMs: 50,
      minFileAgeMs: 0,
      awaitWriteStabilityMs: 20,
    });
    lan = new LanDiscoveryService();
    app = await buildApp(cfg, db, scanner, lan, undefined, autoIngest);

    const resA = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: 'Library A', rootPath: libADir },
    });
    assert.equal(resA.statusCode, 201);
    libAId = resA.json().library.id;

    const resB = await app.inject({
      method: 'POST',
      url: '/api/libraries',
      payload: { name: 'Library B', rootPath: libBDir },
    });
    assert.equal(resB.statusCode, 201);
    libBId = resB.json().library.id;

    for (let i = 0; i < 80; i++) {
      const info = (await app.inject({ method: 'GET', url: '/api/system/info' })).json();
      if (info.scan.status === 'idle' && info.stats.totalMedia === 2) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    photoAId = Number(
      (db.prepare('SELECT id FROM media WHERE filename = ?').get('move_me.jpg') as { id: number | bigint }).id,
    );
    photoBId = Number(
      (db.prepare('SELECT id FROM media WHERE filename = ?').get('secret_b.jpg') as { id: number | bigint }).id,
    );
  });

  after(async () => {
    await app.close();
    await autoIngest.stopAll();
    await scanner.stopAll();
    await exiftool.end();
    db.close();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  it('preserves indexed_file_revision, full_hash, and AI state across move-to-folder and rescan', async () => {
    const nowIso = new Date().toISOString();
    const vec = l2Normalize([1, 0, 0, 0]);
    db.prepare(
      `INSERT OR REPLACE INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at)
       VALUES (?, 1, 1, 1, 'keep-ocr', ?)`,
    ).run(photoAId, nowIso);
    db.prepare(
      `INSERT OR REPLACE INTO media_embeddings (media_id, model, dim, vector, updated_at)
       VALUES (?, 'test-model', 4, ?, ?)`,
    ).run(photoAId, float32ToBuffer(vec), nowIso);

    const preview = await app.inject({ method: 'GET', url: '/api/timeline/items?ids=' + photoAId + '&contentKey=1' });
    assert.equal(preview.statusCode, 200);
    const row = preview.json().items[0];
    const token = row.sourceVersion || row.contentKey;
    assert.ok(token);
    const expected = { [photoAId]: token + '#' + row.filename };
    for (const stale of [{}, { [photoAId]: token + '#renamed.jpg' }, { [photoAId]: 'changed#' + row.filename }]) {
      const rejected = await app.inject({
        method: 'POST', url: '/api/media/move-to-folder',
        payload: { mediaIds: [photoAId], targetLibraryId: libAId, targetFolderPath: 'NeverCreated', mode: 'move', expected: stale },
      });
      assert.equal(rejected.statusCode, 409, rejected.body);
      assert.ok(fs.existsSync(path.join(libADir, 'move_me.jpg')));
      assert.ok(!fs.existsSync(path.join(libADir, 'NeverCreated')));
      assert.equal(db.prepare('SELECT rel_path FROM media WHERE id=?').get(photoAId)?.rel_path, 'move_me.jpg');
    }
    const moveRes = await app.inject({
      method: 'POST',
      url: '/api/media/move-to-folder',
      payload: {
        mediaIds: [photoAId],
        targetLibraryId: libAId,
        targetFolderPath: 'Dest',
        mode: 'move',
        expected,
      },
    });
    assert.equal(moveRes.statusCode, 200);
    assert.equal(moveRes.json().movedCount, 1);

    const movedRow = db
      .prepare('SELECT rel_path, full_hash, indexed_file_revision FROM media WHERE id = ?')
      .get(photoAId) as { rel_path: string; full_hash: string | null; indexed_file_revision: string | null };
    assert.equal(movedRow.rel_path, 'Dest/move_me.jpg');
    assert.ok(movedRow.full_hash && movedRow.full_hash.length === 64);
    assert.ok(movedRow.indexed_file_revision && movedRow.indexed_file_revision.includes('/'));

    await scanner.queueLibraryScan(libAId, { forcePrune: true });

    const aiRow = db
      .prepare('SELECT clip_done, face_done, ocr_done, ocr_text FROM media_ai_state WHERE media_id = ?')
      .get(photoAId) as { clip_done: number | bigint; face_done: number | bigint; ocr_done: number | bigint; ocr_text: string };
    assert.equal(Number(aiRow.clip_done), 1);
    assert.equal(Number(aiRow.face_done), 1);
    assert.equal(Number(aiRow.ocr_done), 1);
    assert.equal(aiRow.ocr_text, 'keep-ocr');

    const embRow = db
      .prepare('SELECT media_id FROM media_embeddings WHERE media_id = ?')
      .get(photoAId);
    assert.ok(embRow, 'media_embeddings must survive move + rescan');
  });

  it('sanitizes Infinity/NaN in vector normalization/search and updates VectorIndex libraryIds', () => {
    const n1 = l2Normalize([Infinity, 3, 4, NaN]);
    assert.ok(Array.from(n1).every(Number.isFinite));
    assert.ok(Math.abs(n1[1] - 0.6) < 1e-5);
    assert.ok(Math.abs(n1[2] - 0.8) < 1e-5);

    const dst = new Float32Array(4);
    l2NormalizeInto(new Float32Array([1, -Infinity, 0, NaN]), dst);
    assert.ok(Array.from(dst).every(Number.isFinite));
    assert.ok(Math.abs(dst[0] - 1) < 1e-5);

    const idx = new VectorIndex();
    idx.upsert(1, new Float32Array([1, 0, 0, 0]), 10);
    idx.upsert(2, new Float32Array([0, 1, 0, 0]), 10);
    idx.updateLibraryIds([2], 20);

    const scopedLib20 = idx.search(new Float32Array([0, 1, 0, 0]), 10, 0, undefined, null, {
      allowedLibraryIds: new Set([20]),
    });
    assert.deepEqual(
      scopedLib20.map((h) => h.mediaId),
      [2],
    );

    const nanQueryHits = idx.search(new Float32Array([NaN, 1, 0, 0]), 10, 0.1);
    assert.deepEqual(nanQueryHits.map((h) => h.mediaId), [2]);
    assert.ok(Number.isFinite(nanQueryHits[0].score));
    assert.equal(idx.search(new Float32Array([NaN, Infinity, -Infinity, NaN]), 10, 0.1).length, 0);
  });

  it('validates timeline cursor, rejects 304 for revoked sessions, and speeds On-This-Day memories with idx_media_month_day', async () => {
    const badCursor = await app.inject({
      method: 'GET',
      url: '/api/timeline/bucket/2025-07?cursor=:1',
    });
    assert.equal(badCursor.statusCode, 400);

    // Seed historical dates for On-This-Day check and verify index plan
    const targetDay = '2024-05-01';
    db.prepare(
      "UPDATE media SET day_bucket = ?, month_bucket = '2024-05', taken_at = '2024-05-01T12:00:00.000Z', taken_at_ts = ? WHERE id = ?",
    ).run(targetDay, Date.parse('2024-05-01T12:00:00.000Z'), photoAId);

    const memories = getOnThisDayMemories(db, new Date(2026, 4, 1));
    assert.equal(memories.length, 1);
    assert.equal(memories[0].year, 2024);
    assert.equal(memories[0].items[0].id, photoAId);

    const planRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM media m
         WHERE m.deleted_at IS NULL AND m.estimated_period IS NULL
           AND m.day_bucket < '2026-01-01' AND substr(m.day_bucket, 6, 5) IN ('05-01')`,
      )
      .all() as Array<{ detail: string }>;
    assert.ok(
      planRows.some((r) => String(r.detail).includes('idx_media_month_day')),
      `Expected idx_media_month_day in query plan, got: ${JSON.stringify(planRows)}`,
    );

    // 304 must still enforce session revocation
    const setPass = await app.inject({
      method: 'POST',
      url: '/api/auth/passcode',
      payload: { newPasscode: 'phase0-pass-1234', requireOnLoopback: true },
    });
    assert.equal(setPass.statusCode, 200);
    const adminCookie = extractCookieHeader(setPass.headers, 'lumina_admin_session');
    assert.ok(adminCookie);

    try {
      const skel1 = await app.inject({
        method: 'GET',
        url: '/api/timeline/skeleton',
        headers: { cookie: adminCookie },
      });
      assert.equal(skel1.statusCode, 200);
      const etag = skel1.headers.etag as string;
      assert.ok(etag);

      const skel304 = await app.inject({
        method: 'GET',
        url: '/api/timeline/skeleton',
        headers: { cookie: adminCookie, 'if-none-match': etag },
      });
      assert.equal(skel304.statusCode, 304);

      const logout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie: adminCookie },
      });
      assert.equal(logout.statusCode, 200);

      const revokedRevalidate = await app.inject({
        method: 'GET',
        url: '/api/timeline/skeleton',
        headers: { cookie: adminCookie, 'if-none-match': etag },
      });
      assert.equal(revokedRevalidate.statusCode, 401);
    } finally {
      await app.inject({
        method: 'POST',
        url: '/api/auth/passcode',
        payload: { newPasscode: '', requireOnLoopback: false },
      });
      // Re-acquire owner header behavior by clearing passcode directly via DB if needed
      db.prepare("DELETE FROM app_settings WHERE key IN ('admin_passcode_hash', 'admin_require_on_loopback')").run();
    }
  });

  it('blocks admin self-library-restriction, smart-album sub-album leaks, and hijacked header omissions', async () => {
    const owner = fs.readFileSync(path.join(cfg.dataDir, '.owner-access'), 'utf8').trim();

    // Create a named global admin + a sub-album containing a LibB photo
    const setPass = await app.inject({
      method: 'POST',
      url: '/api/auth/passcode',
      payload: { newPasscode: 'root-pass-phase0', requireOnLoopback: true },
    });
    assert.equal(setPass.statusCode, 200);
    const rootCookie = extractCookieHeader(setPass.headers, 'lumina_admin_session')!;

    try {
      const createAdmin = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { cookie: rootCookie },
        payload: {
          username: 'self_guard_admin',
          displayName: 'Self Guard',
          role: 'admin',
          passcode: 'admin-pass-1234',
          allowedLibraryIds: null,
        },
      });
      assert.equal(createAdmin.statusCode, 201);
      const adminUserId = createAdmin.json().user.id as number;

      const loginAdmin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'self_guard_admin', passcode: 'admin-pass-1234' },
      });
      assert.equal(loginAdmin.statusCode, 200);
      const adminCookie = extractCookieHeader(loginAdmin.headers, 'lumina_user_session')!;

      const selfRestrict = await app.inject({
        method: 'PATCH',
        url: `/api/users/${adminUserId}`,
        headers: { cookie: adminCookie },
        payload: { allowedLibraryIds: [libAId] },
      });
      assert.equal(selfRestrict.statusCode, 400);

      // Parent album + child album holding LibB photo
      const parentAlbum = await app.inject({
        method: 'POST',
        url: '/api/albums',
        headers: { cookie: rootCookie },
        payload: { name: 'Parent' },
      });
      assert.equal(parentAlbum.statusCode, 201);
      const parentId = parentAlbum.json().id as number;

      const childAlbum = await app.inject({
        method: 'POST',
        url: '/api/albums',
        headers: { cookie: rootCookie },
        payload: { name: 'Child', parentId },
      });
      assert.equal(childAlbum.statusCode, 201);
      const childId = childAlbum.json().id as number;

      const addToChild = await app.inject({
        method: 'POST',
        url: `/api/albums/${childId}/media`,
        headers: { cookie: rootCookie },
        payload: { mediaIds: [photoBId] },
      });
      assert.equal(addToChild.statusCode, 200);

      // Restricted member allowed only LibA must NOT create smart album referencing Parent
      const createMember = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { cookie: rootCookie },
        payload: {
          username: 'liba_member',
          displayName: 'LibA Member',
          role: 'member',
          passcode: 'member-pass-1234',
          allowedLibraryIds: [libAId],
        },
      });
      assert.equal(createMember.statusCode, 201);

      const loginMember = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'liba_member', passcode: 'member-pass-1234' },
      });
      assert.equal(loginMember.statusCode, 200);
      const memberCookie = extractCookieHeader(loginMember.headers, 'lumina_user_session')!;

      const leakSmartAlbum = await app.inject({
        method: 'POST',
        url: '/api/smart-albums',
        headers: { cookie: memberCookie },
        payload: {
          name: 'SubAlbum Leak',
          filter: { libraryId: libAId, albumId: parentId },
        },
      });
      assert.equal(leakSmartAlbum.statusCode, 403);

      const badFolderSmartAlbum = await app.inject({
        method: 'POST',
        url: '/api/smart-albums',
        headers: { cookie: memberCookie },
        payload: {
          name: 'Traversal',
          filter: { libraryId: libAId, folderPath: '../LibB' },
        },
      });
      assert.equal(badFolderSmartAlbum.statusCode, 400);

      // Verify security headers on hijacked SSE & export download endpoints
      const prep = await app.inject({
        method: 'POST',
        url: '/api/export/prepare',
        headers: { cookie: rootCookie },
        payload: { scope: 'selection', mediaIds: [photoAId], quality: 'original' },
      });
      assert.equal(prep.statusCode, 200);
      const jobId = prep.json().jobId as string;

      const dl = await app.inject({
        method: 'GET',
        url: `/api/export/download/${jobId}`,
        headers: { cookie: rootCookie },
      });
      assert.equal(dl.statusCode, 200);
      assert.equal(dl.headers['x-frame-options'], 'DENY');
      assert.equal(dl.headers['x-content-type-options'], 'nosniff');
      assert.equal(dl.headers['referrer-policy'], 'no-referrer');
      assert.match(String(dl.headers['content-security-policy']), /object-src 'none'; frame-ancestors 'none'; form-action 'self'/);

      // Remove auth requirement for clean HTTP SSE header probe
      db.prepare("DELETE FROM app_settings WHERE key IN ('admin_passcode_hash', 'admin_require_on_loopback')").run();
      db.prepare('DELETE FROM users').run();

      const addr = await app.listen({ port: 0, host: '127.0.0.1' });
      for (const ssePath of ['/api/system/events', '/api/ai/events']) {
        const sseRes = await readHeadersOverHttp(`${addr}${ssePath}`, {
          'x-lumina-local-owner': owner,
        });
        assert.equal(sseRes.statusCode, 200);
        assert.equal(sseRes.headers['x-frame-options'], 'DENY');
        assert.equal(sseRes.headers['x-content-type-options'], 'nosniff');
        assert.equal(sseRes.headers['referrer-policy'], 'no-referrer');
        assert.match(String(sseRes.headers['content-security-policy']), /object-src 'none'; frame-ancestors 'none'; form-action 'self'/);
      }
    } finally {
      db.prepare("DELETE FROM app_settings WHERE key IN ('admin_passcode_hash', 'admin_require_on_loopback')").run();
      db.prepare('DELETE FROM users').run();
    }
  });
});
