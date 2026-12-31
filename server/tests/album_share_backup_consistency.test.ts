import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { getAlbumTree, getMediaDetail, getStorageBreakdown } from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { initWallIndexes } from '../src/db/wallOrder.js';
import { selectionBatch } from '../src/exportSelection.js';
import { canonicalTarget, canonicalTargetBestEffort } from '../src/media/canonicalPath.js';
import { folderPrivacyKey } from '../src/media/folderPrivacy.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { ScanManager } from '../src/media/scanner.js';
import { setRequestAuth } from '../src/routes/auth.js';
import { registerFamilyAlbums } from '../src/routes/familyAlbums.js';
import { createBackupArchive, restoreFromBackupZipFile } from '../src/services/backupService.js';
import { extractClientIp } from '../src/services/cryptoAuth.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { runChild } from '../../scripts/run-child.mjs';
import { buildApp } from './fixtures/ownerApp.js';

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-v8-followup-'));
  const lib1 = path.join(root, 'lib1');
  const lib2 = path.join(root, 'lib2');
  await fs.mkdir(lib1, { recursive: true });
  await fs.mkdir(lib2, { recursive: true });
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  db.prepare("INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (1,'Lib1',?,?,'now')").run(lib1, rootIdentity(lib1));
  db.prepare("INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (2,'Lib2',?,?,'now')").run(lib2, rootIdentity(lib2));
  db.exec(`
    INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
      file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES
      (1,1,'a.jpg','','a.jpg','jpg','photo','image/jpeg',100,1700000000000,'2023-11-14T22:13:20.000Z',1700000000000,'2023-11','2023-11-14','2023-11-14T22:13:20.000Z','2023-11-14T22:13:20.000Z'),
      (2,1,'vault/secret.jpg','vault','secret.jpg','jpg','photo','image/jpeg',100,-63000000000000,'2023-11-14T22:13:20.000Z',1700000000000,'2023-11','2023-11-14','2023-11-14T22:13:20.000Z','2023-11-14T22:13:20.000Z'),
      (3,2,'other.jpg','','other.jpg','jpg','photo','image/jpeg',100,1700000000000,'2023-11-14T22:13:20.000Z',1700000000000,'2023-11','2023-11-14','2023-11-14T22:13:20.000Z','2023-11-14T22:13:20.000Z')
  `);
  const scanner = new ScanManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, lib1, lib2, cfg, db, app };
}

test('album creation checks edit pages inside the transaction before creating any rows', async (t) => {
  const { app, db } = await fixture(t);
  const versions = await app.inject('/api/timeline/items?ids=1,3&editCheck=1&contentKey=1');
  assert.equal(versions.statusCode, 200);
  const expectedEditPages = [versions.json().editVersion];
  assert.match(expectedEditPages[0], /^[a-f0-9]{64}$/);
  const create = (mediaIds: number[]) => app.inject({
    method: 'POST', url: '/api/albums',
    payload: { name: 'Weekend', mediaIds, requireAll: true, expectedEditPages },
  });
  assert.equal((await create([3, 1])).statusCode, 409);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM albums').get()?.n, 0);
  const result = await create([1, 3]);
  assert.equal(result.statusCode, 201);
  assert.equal(result.json().addedCount, 2);
  db.prepare('UPDATE media SET mtime_ms=mtime_ms+1 WHERE id=3').run();
  assert.equal((await create([1, 3])).statusCode, 409);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM albums').get()?.n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM album_media').get()?.n, 2);
});

test('familyPicks lets authorized owners rebuild a project after a photo is trashed or locked while blocking restricted members', async (t) => {
  const db = openDatabase(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  initSchema(db);
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  let actorId = 1;
  for (const n of [1, 2]) {
    db.prepare("INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at) VALUES(?,?,?,'member','fixture','','')").run(n, `u${n}`, `u${n}`);
    db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(?,?,?,'')").run(n, `l${n}`, `/synthetic/${n}`);
    db.prepare(`INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,
      taken_at_ts,month_bucket,day_bucket,created_at,updated_at) VALUES(?,?,'p.jpg','','p.jpg','jpg','photo','image/jpeg',5,0,'',?,'','','','')`).run(n, n, n);
  }
  app.addHook('onRequest', async (req) => {
    setRequestAuth(req, {
      authenticated: true, authRequired: true, hasPasscode: true, isLoopback: false, requireOnLoopback: false, envManaged: false,
      currentUser: { role: 'member', id: actorId, username: `u${actorId}`, displayName: `u${actorId}`, allowedLibraryIds: actorId === 2 ? [1] : null },
    });
  });
  registerFamilyAlbums(app, db);

  await app.inject({ method: 'POST', url: '/api/family', payload: { name: 'Trip' } });
  await app.inject({ method: 'POST', url: '/api/family/1/items', payload: { ids: [1, 2] } });
  await app.inject({ method: 'POST', url: '/api/family/1/member', payload: { username: 'u2', role: 'add' } });
  const cut = { kind: 'trip', title: 'Cut', ids: [1, 2], version: 0, seconds: 4, fade: true, portrait: false, hd: true, sound: '舒缓' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/family/1/picks/project', payload: cut })).statusCode, 200);

  // Restricted member u2 still cannot read or overwrite live library-2 project
  actorId = 2;
  assert.deepEqual((await app.inject('/api/family/1/picks')).json().restricted, ['trip']);
  assert.equal((await app.inject({ method: 'POST', url: '/api/family/1/picks/project', payload: { ...cut, version: 1, ids: [1] } })).statusCode, 403);

  // Soft-deleting photo 2 hides the incomplete cut without permanently bricking owner updates
  actorId = 1;
  db.exec("UPDATE media SET deleted_at='gone' WHERE id=2");
  const afterTrash = (await app.inject('/api/family/1/picks')).json();
  assert.deepEqual(afterTrash.projects, []);
  assert.deepEqual(afterTrash.restricted, []);
  const save = (payload: object) => app.inject({ method: 'POST', url: '/api/family/1/picks/project', payload });
  assert.equal((await save({ ...cut, ids: [1] })).statusCode, 403);
  const { version, stamp } = afterTrash.rebuild.trip;
  assert.equal(version, 1);
  const replacement = { ...cut, version, rebuildStamp: stamp, ids: [1] };
  actorId = 2;
  assert.deepEqual((await app.inject('/api/family/1/picks')).json().rebuild, {});
  assert.equal((await save(replacement)).statusCode, 403);
  actorId = 1;
  db.exec('UPDATE media SET deleted_at=NULL WHERE id=2');
  assert.equal((await save(replacement)).statusCode, 409);
  db.exec("UPDATE media SET deleted_at='gone' WHERE id=2");
  assert.equal((await save({ ...replacement, rebuildStamp: 'stale' })).statusCode, 409);
  const rebuilt = await save(replacement);
  assert.equal(rebuilt.statusCode, 200, rebuilt.body);
  assert.equal(rebuilt.json().version, 2);
  assert.equal((await save(replacement)).statusCode, 409);
});

test('POST /api/shares never 500s on nonexistent mediaIds and never leaks locked-folder IDs without unlock', async (t) => {
  const { app, db } = await fixture(t);
  // No locked folders yet: nonexistent ID must return 400 (not 500 FK crash)
  const missing1 = await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'selection', mediaIds: [999999] } });
  assert.equal(missing1.statusCode, 400);

  // Lock 'vault': nonexistent ID and un-unlocked vault photo both return 400 (no oracle)
  db.exec("INSERT INTO folder_privacy (library_id,folder_path,lock_passcode_hash,updated_at) VALUES (1,'vault','fixture','now')");
  const missing2 = await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'selection', mediaIds: [999999] } });
  assert.equal(missing2.statusCode, 400);
  const lockedNoUnlock = await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'selection', mediaIds: [2] } });
  assert.equal(lockedNoUnlock.statusCode, 400);
});

test('extractClientIp allows direct loopback with proxyIpHeader and normalizes IPv4-mapped IPv6', () => {
  const direct = {
    raw: { socket: { remoteAddress: '::ffff:127.0.0.1' } },
    headers: { host: '127.0.0.1:3840' },
  };
  assert.equal(extractClientIp(direct, { trustProxy: true, proxyIpHeader: 'x-real-ip' }), '127.0.0.1');

  const dualStack = {
    raw: { socket: { remoteAddress: '127.0.0.1' } },
    headers: { 'x-forwarded-for': '::ffff:192.0.2.5', 'x-real-ip': '192.0.2.5' },
  };
  assert.equal(extractClientIp(dualStack, { trustProxy: true }), '192.0.2.5');
});

test('wallOrder clamps pre-year-0 mtime_ms and upgrades stale expression indexes', async (t) => {
  const { app, db } = await fixture(t);
  db.exec('DROP INDEX idx_media_wall_modified; CREATE INDEX idx_media_wall_modified ON media(deleted_at, mtime_ms);');
  initWallIndexes(db);
  const ddl = String(db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='idx_media_wall_modified'").get()?.sql ?? '');
  assert.match(ddl, /BETWEEN -62135596800000 AND 253402300799999/);

  const res1 = await app.inject('/api/timeline/wall?order=modified');
  assert.equal(res1.statusCode, 200, res1.body);
  const days = res1.json().days as Array<{ stamp: string }>;
  assert.ok(days.some((d) => d.stamp === '0000-00-00'));
  const res2 = await app.inject('/api/timeline/wall?order=modified&first=0000-00-00&last=0000-00-00');
  assert.equal(res2.statusCode, 200, res2.body);
});

test('getAlbumTree counts distinct items across parent/child albums and getMediaDetail scopes hasOriginalBackup', async (t) => {
  const { db, lib1, lib2 } = await fixture(t);
  db.exec(`
    INSERT INTO albums (id,name,parent_id,created_at,updated_at) VALUES (1,'Parent',NULL,'now','now'),(2,'Child',1,'now','now');
    INSERT INTO album_media VALUES (1,1,'now'),(2,1,'now');
  `);
  const tree = getAlbumTree(db);
  assert.equal(tree[0].itemCount, 1);
  assert.equal(tree[0].children[0].itemCount, 1);

  // Backup stored in lib2 for a photo now in lib1 must not appear accessible to a lib1-only user
  await fs.writeFile(path.join(lib1, 'a.jpg'), 'edited');
  await fs.mkdir(path.join(lib2, 'vault', '.lumina-originals', 'rotation-test'), { recursive: true });
  await fs.writeFile(path.join(lib2, 'vault', '.lumina-originals', 'rotation-test', 'a.jpg'), 'orig');
  db.prepare(`INSERT INTO edit_originals (media_id,backup_library_id,backup_rel_path,original_sha256,edited_sha256)
    VALUES (1,2,'vault/.lumina-originals/rotation-test/a.jpg','h1','h2')`).run();
  assert.equal(getMediaDetail(db, 1, null)?.hasOriginalBackup, true);
  assert.equal(getMediaDetail(db, 1, [1])?.hasOriginalBackup, false);
  // Locking the backup's source folder hides hasOriginalBackup until that folder is unlocked
  db.prepare(`INSERT INTO folder_privacy (library_id,folder_path,is_excluded,lock_passcode_hash,lock_updated_at,updated_at)
    VALUES (2,'vault',0,'hash','now','now')`).run();
  assert.equal(getMediaDetail(db, 1, null)?.hasOriginalBackup, false);
  assert.equal(getMediaDetail(db, 1, null, new Set([folderPrivacyKey(2, 'vault')]))?.hasOriginalBackup, true);
});

test('input validation guards non-string dates/tags/IDs, NaN limits, and batch offsets cleanly', async (t) => {
  const { app, db } = await fixture(t);
  assert.deepEqual(selectionBatch([1, 2, 3], Number.NaN), { count: 1, index: 0, offset: 0, ids: [1, 2, 3] });
  assert.deepEqual(selectionBatch([1, 2, 3], 0.7), { count: 1, index: 0, offset: 0, ids: [1, 2, 3] });
  assert.ok(getStorageBreakdown(db, { limit: Number.NaN }).largestItems.length <= 100);

  assert.equal((await app.inject({ method: 'PATCH', url: '/api/media/1', payload: { takenAt: null } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/media/1', payload: { takenAt: true } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/media/batch-date', payload: { mediaIds: [1], mode: 'set', takenAt: [] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/albums/abc/media', payload: { mediaIds: [1] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/media/batch', payload: { action: 'addTag', mediaIds: [1], tagPath: 123 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/folder-albums/create', payload: { libraryId: 1, name: 123 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/import/local/preview', payload: { sourcePath: 123 } })).statusCode, 400);
});

test('canonicalTargetBestEffort survives dangling symlinks and runChild rejects spawn ENOENT immediately', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-dangling-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dangling = path.join(root, 'dangling-link');
  await fs.symlink(path.join(root, 'nonexistent-target'), dangling);
  assert.throws(() => canonicalTarget(dangling));
  assert.equal(canonicalTargetBestEffort(dangling), path.resolve(dangling));

  const started = Date.now();
  await assert.rejects(runChild(path.join(root, 'definitely-not-a-binary'), [], { timeoutMs: 60_000 }));
  assert.ok(Date.now() - started < 5000);
});

test('backup preview reports skippedFaces as 0 instead of total assigned backup faces', async (t) => {
  const { cfg, db } = await fixture(t);
  db.exec(`
    INSERT INTO people (id,name,created_at,updated_at) VALUES (1,'Alice','now','now');
    INSERT INTO media_faces (id,media_id,person_id,box_x,box_y,box_w,box_h,confidence,embedding,created_at)
      VALUES (1,1,1,0.1,0.1,0.2,0.2,0.9,X'01020304','now');
  `);
  const archive = await createBackupArchive(cfg, db, 'preview-test');
  const preview = await restoreFromBackupZipFile(cfg, db, path.join(cfg.backupsDir, archive.filename), undefined, undefined, { preview: true });
  assert.equal(preview.skippedFaces, 0);
});

test('familyPicks blocks scoped overwrite of soft-deleted cross-library projects and prunes empty projects on hard delete', async (t) => {
  const db = openDatabase(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  initSchema(db);
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  let actorId = 1;
  for (const n of [1, 2]) {
    db.prepare("INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at) VALUES(?,?,?,'member','fixture','','')").run(n, `u${n}`, `u${n}`);
    db.prepare("INSERT INTO libraries(id,name,root_path,created_at) VALUES(?,?,?,'')").run(n, `l${n}`, `/synthetic/${n}`);
    db.prepare(`INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,
      taken_at_ts,month_bucket,day_bucket,created_at,updated_at) VALUES(?,?,'p.jpg','','p.jpg','jpg','photo','image/jpeg',5,0,'',?,'','','','')`).run(n, n, n);
  }
  app.addHook('preHandler', async (req) => {
    const allowedLibraryIds = actorId === 2 ? [1] : null;
    setRequestAuth(req, {
      authRequired: true, authenticated: true, hasPasscode: true, isLoopback: true, requireOnLoopback: false, envManaged: false,
      currentUser: { id: actorId, username: `u${actorId}`, displayName: `u${actorId}`, role: 'member', allowedLibraryIds },
    });
  });
  registerFamilyAlbums(app, db);
  db.exec("INSERT INTO family_albums(id,name,owner) VALUES(1,'Trip',1); INSERT INTO family_roles VALUES(1,1,'add'),(1,2,'add'); INSERT INTO family_items VALUES(1,1),(1,2);");

  const save = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/family/1/picks/project', payload });
  assert.equal((await save({ kind: 'trip', title: 'Secret Lib2 Cut', version: 0, ids: [1, 2], seconds: 3, portrait: true, fade: true, hd: true, sound: '轻快' })).statusCode, 200);

  // Soft-deleting photo 2 (in lib2) must NOT let lib1-only user 2 overwrite user 1's cross-library project
  db.prepare("UPDATE media SET deleted_at='2026-01-01T00:00:00.000Z' WHERE id=2").run();
  actorId = 2;
  const hijack = await save({ kind: 'trip', title: 'Hijacked', version: 0, ids: [1], seconds: 3, portrait: true, fade: true, hd: true, sound: '轻快' });
  assert.equal(hijack.statusCode, 403);

  // Hard-deleting all items in the project prunes the orphaned family_projects row so title/settings never leak
  db.prepare('DELETE FROM media WHERE id IN (1, 2)').run();
  const picks = (await app.inject('/api/family/1/picks')).json();
  assert.deepEqual(picks.projects, []);
  assert.deepEqual(picks.restricted, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM family_projects WHERE album=1').get()?.n, 0);
});

test('POST /api/shares protects hidden locked albums and prevents subfolder probing under locked folders', async (t) => {
  const { app, db, lib1 } = await fixture(t);
  await fs.mkdir(path.join(lib1, 'vault', 'nested'), { recursive: true });
  db.prepare(`INSERT INTO folder_privacy (library_id,folder_path,is_excluded,lock_passcode_hash,lock_updated_at,updated_at)
    VALUES (1,'vault',0,'hash','now','now')`).run();
  db.exec(`
    INSERT INTO albums (id,name,parent_id,created_at,updated_at) VALUES (10,'Locked Only',NULL,'now','now');
    INSERT INTO album_media VALUES (10,2,'now');
  `);

  // Hidden locked-only album returns 404 (no existence oracle, no pre-planted public link)
  const hiddenAlb = await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'album', albumId: 10 } });
  assert.equal(hiddenAlb.statusCode, 404);

  // Folder share under sealed locked folder returns identical 403 for both existing and nonexistent subfolders
  const existingSub = await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'folder', libraryId: 1, folderPath: 'vault/nested' } });
  const missingSub = await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'folder', libraryId: 1, folderPath: 'vault/does-not-exist' } });
  assert.equal(existingSub.statusCode, 403);
  assert.equal(missingSub.statusCode, 403);
  assert.equal(existingSub.json().folderLocked, true);
  assert.equal(missingSub.json().folderLocked, true);
});

test('extractClientIp rejects HTTP/2 non-loopback :authority and malformed bracketed hosts under proxyIpHeader', () => {
  const h2 = {
    raw: { socket: { remoteAddress: '127.0.0.1' } },
    headers: { ':authority': 'photos.example.com:443' },
  };
  assert.throws(() => extractClientIp(h2, { trustProxy: true, proxyIpHeader: 'x-real-ip' }));

  const malformed = {
    raw: { socket: { remoteAddress: '127.0.0.1' } },
    headers: { host: '[127.0.0.1x' },
  };
  assert.throws(() => extractClientIp(malformed, { trustProxy: true, proxyIpHeader: 'x-real-ip' }));
});

test('malformed JSON objects and duplicate query parameters return 400 instead of 500', async (t) => {
  const { app, db } = await fixture(t);
  db.prepare(`INSERT INTO folder_privacy (library_id,folder_path,is_excluded,lock_passcode_hash,lock_updated_at,updated_at)
    VALUES (1,'vault',0,'hash','now','now')`).run();
  assert.equal((await app.inject({ method: 'POST', url: '/api/shares', payload: { shareType: 'folder', libraryId: { valueOf: 1, toString: 1 } } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/folder-privacy/unlock', payload: { libraryId: 1, folderPath: 'vault', passcode: { toString: 1 } } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/smart-albums', payload: { name: { toString: 1 }, filter: {} } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: '/api/media/thumbs/sm-batch?ids=1&ids=2' })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: '/api/system/browse-dirs?path=/a&path=/b' })).statusCode, 400);
});

test('deactivating a user permanently invalidates old session cookies even after reactivation', async (t) => {
  const { app } = await fixture(t);
  const created = await app.inject({
    method: 'POST',
    url: '/api/users',
    payload: { username: 'bob_rev', displayName: 'Bob', role: 'member', passcode: 'bobpass1234', allowedLibraryIds: [1] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const userId = created.json().user.id as number;
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'bob_rev', passcode: 'bobpass1234' },
  });
  assert.equal(login.statusCode, 200);
  const setCookie = [login.headers['set-cookie']].flat().find((c) => c?.startsWith('lumina_user_session='));
  assert.ok(setCookie);
  const cookie = setCookie.split(';')[0];
  const proof = String(login.headers['x-lumina-session-proof']);

  assert.equal((await app.inject({ method: 'PATCH', url: `/api/users/${userId}`, payload: { isActive: false } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/users/${userId}`, payload: { isActive: true } })).statusCode, 200);

  const authCheck = await app.inject({
    method: 'GET',
    url: '/api/auth/status',
    headers: { cookie, 'x-lumina-session-proof': proof },
  });
  assert.equal(authCheck.json().currentUser?.username !== 'bob_rev', true);
});

test('tags reparent onto overlapping ancestor cleanly, storage breakdown counts excluded/unlocked trash, and chunked init keys structureMode', async (t) => {
  const { app, db } = await fixture(t);
  // Tag reparent: a/b + a/b/b -> a + a/b
  const t1 = (await app.inject({ method: 'POST', url: '/api/tags', payload: { path: 'a/b' } })).json().id as number;
  await app.inject({ method: 'POST', url: '/api/tags', payload: { path: 'a/b/b' } });
  const reparent = await app.inject({ method: 'PATCH', url: `/api/tags/${t1}`, payload: { path: 'a' } });
  assert.equal(reparent.statusCode, 200, reparent.body);
  const paths = (reparent.json().tags as Array<{ path: string }>).map((x) => x.path).sort();
  assert.deepEqual(paths, ['a', 'a/b']);

  // Storage breakdown trash count includes excluded folder trash and unlocked locked-folder trash
  db.prepare(`INSERT INTO folder_privacy (library_id,folder_path,is_excluded,lock_passcode_hash,lock_updated_at,updated_at)
    VALUES (1,'vault',1,NULL,NULL,'now')`).run();
  db.prepare("UPDATE media SET deleted_at='2026-01-01T00:00:00.000Z', file_size=5000 WHERE id=2").run();
  const storage = getStorageBreakdown(db);
  assert.equal(storage.trashCount, 1);
  assert.equal(storage.trashBytes, 5000);

  // Chunked init differentiates flat vs by_month structureMode in uploadId
  const hash = 'a'.repeat(64);
  const flatInit = await app.inject({
    method: 'POST',
    url: '/api/import/chunked/init',
    payload: { filename: 'mode.jpg', fileSize: 1024, libraryId: 1, organizeByMonth: false, structureMode: 'flat', chunkHashes: [hash] },
  });
  const monthInit = await app.inject({
    method: 'POST',
    url: '/api/import/chunked/init',
    payload: { filename: 'mode.jpg', fileSize: 1024, libraryId: 1, organizeByMonth: false, structureMode: 'by_month', chunkHashes: [hash] },
  });
  assert.equal(flatInit.statusCode, 200, flatInit.body);
  assert.equal(monthInit.statusCode, 200, monthInit.body);
  assert.notEqual(flatInit.json().uploadId, monthInit.json().uploadId);
});
