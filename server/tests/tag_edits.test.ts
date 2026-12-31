import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase, withTransaction } from '../src/db/connection.js';
import { cloneMediaRow, syncMediaFtsBatch } from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { resolveTagEdits } from '../src/db/tagSpaces.js';
import { folderPrivacyKey } from '../src/media/folderPrivacy.js';
import { exiftool } from '../src/media/exifTool.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp, extractCookieHeader } from './fixtures/ownerApp.js';

after(() => exiftool.end());

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-tag-edits-'));
  const library = path.join(root, 'library');
  await fs.mkdir(path.join(library, 'locked'), { recursive: true });
  const cfg = createConfig({ dataDir: path.join(root, 'data'), allowedRoots: [root], adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'photos',?,?,'')")
    .run(library, rootIdentity(library));
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    lan.stop();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const add = (id: number, folder = '', libraryId = 1) => {
    const name = id + '.jpg';
    db.prepare(`INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
      file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
      VALUES(?,?,?,?,?,'jpg','photo','image/jpeg',1,0,'2026-01-01',0,'2026-01','2026-01-01','now','now')`)
      .run(id, libraryId, path.posix.join(folder, name), folder, name);
    syncMediaFtsBatch(db, [id]);
  };
  const edit = (action: 'addTag' | 'removeTag', mediaIds: number[],
    tag: { tagPath?: string; tagId?: number; expectedTagPath?: string }) =>
    app.inject({ method: 'POST', url: '/api/media/batch', payload: { action, mediaIds, ...tag, requireAll: true } });
  const links = () => db.prepare(`SELECT m.filename,t.space,t.path FROM media_tags mt
    JOIN tags t ON t.id=mt.tag_id JOIN media m ON m.id=mt.media_id ORDER BY m.filename,t.space,t.path`)
    .all().map(row => [row.filename, row.space, row.path]);
  const upload = async (target: string, cookie: string) => {
    const jpeg = await sharp({ create: { width: 24, height: 24, channels: 3, background: 'blue' } }).jpeg().toBuffer();
    const form = new FormData();
    form.append('libraryId', '1');
    form.append('targetFolderPath', target);
    form.append('skipDuplicates', '0');
    form.append('tagPaths', JSON.stringify(['/旅行/', '旅行']));
    form.append('files', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), target + '.jpg');
    const body = new Response(form);
    const response = await app.inject({ method: 'POST', url: '/api/import/upload',
      headers: { cookie, 'content-type': body.headers.get('content-type')! }, payload: Buffer.from(await body.arrayBuffer()) });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().importedCount, 1, response.body);
  };
  return { app, db, add, edit, links, upload, root };
}

test('path-only batch edits keep same-named shared and excluded tags separate and reject stale IDs', async t => {
  const { db, add, edit, links } = await fixture(t);
  add(1);
  add(2, 'excluded');
  db.exec("INSERT INTO folder_privacy VALUES(1,'excluded',1,NULL,NULL,'')");
  const tagged = await edit('addTag', [1, 2], { tagPath: '/旅行//海边/' });
  assert.equal(tagged.statusCode, 200, tagged.body);
  const expected = [['1.jpg', 'shared', '旅行/海边'], ['2.jpg', 'protected', '旅行/海边']];
  assert.deepEqual(links(), expected);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE is_organized=1').get()?.n, 2);
  const shared = Number(db.prepare("SELECT id FROM tags WHERE space='shared'").get()?.id);
  for (const action of ['addTag', 'removeTag'] as const) {
    const stale = await edit(action, [1], { expectedTagPath: '旧路径', tagId: shared });
    assert.ok(stale.statusCode >= 400 && stale.statusCode < 500, stale.body);
    for (const invalid of [{ tagId: 0 }, { tagId: shared, tagPath: '旅行/海边' },
      { tagId: shared, expectedTagPath: '' }, { expectedTagPath: '旅行/海边' }, {}]) {
      assert.equal((await edit(action, [1], invalid)).statusCode, 400);
    }
    assert.deepEqual(links(), expected);
  }
  const removed = await edit('removeTag', [1, 2], { tagPath: '旅行/海边' });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(links(), []);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE is_organized=1').get()?.n, 0);
});

test('explicit personal batch tags leave the shared document, timestamp and organization untouched', async t => {
  const { db, add, edit, links } = await fixture(t);
  add(1);
  db.exec(`INSERT INTO tags(id,path,space,created_at) VALUES
    (1,'旅行','shared',''),(2,'旅行','personal:0',''),(3,'旅行','personal:7','')`);
  const publicState = () => db.prepare(`SELECT m.updated_at,m.is_organized,f.tags_text,
    (SELECT revision FROM catalog_revisions WHERE domain='search') AS revision
    FROM media m JOIN media_fts f ON f.rowid=m.id WHERE m.id=1`).get();
  const before = publicState();
  assert.ok(before);
  const tagged = await edit('addTag', [1], { tagId: 2, expectedTagPath: '旅行' });
  assert.equal(tagged.statusCode, 200, tagged.body);
  assert.deepEqual(links(), [['1.jpg', 'personal:0', '旅行']]);
  assert.deepEqual(publicState(), before);
  const foreign = await edit('addTag', [1], { tagId: 3, expectedTagPath: '旅行' });
  assert.equal(foreign.statusCode, 404, foreign.body);
  const removed = await edit('removeTag', [1], { tagId: 2 });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(links(), []);
  assert.deepEqual(publicState(), before);
});

test('multipart tag assignment uses the current unlock and never adopts a personal tag by path', async t => {
  const { app, db, links, upload } = await fixture(t);
  db.exec("INSERT INTO tags(path,space,created_at) VALUES('旅行','personal:0','')");
  const folder = { libraryId: 1, folderPath: 'locked' };
  const passcode = 'test-passcode';
  const lock = await app.inject({ method: 'PUT', url: '/api/folder-privacy/rule',
    payload: { ...folder, lockAction: 'set', newPasscode: passcode } });
  assert.equal(lock.statusCode, 200, lock.body);
  const unlock = await app.inject({ method: 'POST', url: '/api/folder-privacy/unlock', payload: { ...folder, passcode } });
  assert.equal(unlock.statusCode, 200, unlock.body);
  const cookie = extractCookieHeader(unlock.headers, 'lumina_folder_unlocks');
  await upload('locked', cookie);
  await upload('open', cookie);
  assert.deepEqual(links(), [['locked.jpg', 'protected', '旅行'], ['open.jpg', 'shared', '旅行']]);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE is_organized=1').get()?.n, 2);
});

test('a restricted member uploading a familiar name gets an independent tag in the allowed library', async t => {
  const { app, root, db, upload, add } = await fixture(t);
  const second = path.join(root, 'second');
  await fs.mkdir(second);
  await sharp({ create: { width: 24, height: 24, channels: 3, background: 'red' } }).jpeg().toFile(path.join(second, '1.jpg'));
  db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(2,'second',?,?,'')")
    .run(second, rootIdentity(second));
  add(1, '', 2);
  db.exec("INSERT INTO tags(id,path,created_at) VALUES(1,'旅行',''); INSERT INTO media_tags VALUES(1,1)");
  const user = { username: 'tag-member', passcode: 'test-member' };
  const created = await app.inject({ method: 'POST', url: '/api/users',
    payload: { ...user, role: 'member', allowedLibraryIds: [1] } });
  assert.equal(created.statusCode, 201, created.body);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: user });
  assert.equal(login.statusCode, 200);
  const cookie = extractCookieHeader(login.headers, 'lumina_user_session');
  await upload('open', cookie);
  const assigned = db.prepare(`SELECT t.id,t.path FROM tags t JOIN media_tags mt ON mt.tag_id=t.id
    JOIN media m ON m.id=mt.media_id WHERE m.library_id=1`).all();
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].path, '旅行');
  assert.notEqual(assigned[0].id, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM media_tags WHERE tag_id=1').get()?.n, 1);
});

test('edited and folder copies inherit only the acting account’s tags and respect protected folder boundaries', async t => {
  const { app, db, upload } = await fixture(t);
  await upload('open', '');
  const source = db.prepare('SELECT * FROM media').get()!;
  const id = Number(source.id);
  const tag = db.prepare("INSERT INTO tags(path,space,created_at) VALUES(?,?,'')");
  const link = db.prepare('INSERT INTO media_tags(tag_id,media_id) VALUES(?,?)');
  for (const [name, space] of [['我的', 'personal:0'], ['其他成员', 'personal:7'], ['仅原目录', 'protected']]) {
    link.run(tag.run(name, space).lastInsertRowid, id);
  }
  const labels = (mediaId: number) => db.prepare(`SELECT t.space FROM media_tags mt JOIN tags t ON t.id=mt.tag_id
    WHERE mt.media_id=? ORDER BY t.space`).all(mediaId).map(row => row.space);
  const edit = await app.inject({ method: 'POST', url: `/api/media/${id}/transform`,
    payload: { flipH: true, saveMode: 'copy' } });
  assert.equal(edit.statusCode, 200, edit.body);
  assert.deepEqual(labels(edit.json().createdMediaId), ['personal:0', 'protected', 'shared']);
  const copy = await app.inject({ method: 'POST', url: '/api/media/move-to-folder',
    payload: { mediaIds: [id], targetLibraryId: 1, targetFolderPath: 'other', mode: 'copy' } });
  assert.equal(copy.statusCode, 200, copy.body);
  assert.equal(copy.json().copiedCount, 1, copy.body);
  const copied = Number(db.prepare("SELECT id FROM media WHERE folder_path='other'").get()?.id);
  assert.deepEqual(labels(copied), ['personal:0', 'shared']);
  assert.equal(db.prepare('SELECT tags_text FROM media_fts WHERE rowid=?').get(copied)?.tags_text, '旅行');
  const anonymous = cloneMediaRow(db, source, {
    libraryId: 1, relPath: 'open/anonymous.jpg', folderPath: 'open', filename: 'anonymous.jpg', fileSize: 1, mtimeMs: 1,
  }, { copyTagsFromId: id });
  assert.deepEqual(labels(anonymous), ['protected', 'shared']);
  assert.deepEqual(labels(id), ['personal:0', 'personal:7', 'protected', 'shared']);
});

test('a guessed ID or a mixed selection cannot extend an excluded label onto an open photo', async t => {
  const { db, app, add, edit, links } = await fixture(t);
  add(1, 'excluded');
  add(2);
  db.exec(`INSERT INTO folder_privacy VALUES(1,'excluded',1,NULL,NULL,'');
    INSERT INTO tags(id,path,space,created_at) VALUES
      (1,'hidden','shared',''), (2,'hidden','personal:0',''), (3,'hidden','protected','');
    INSERT INTO media_tags VALUES(1,1),(2,1),(3,1)`);
  const before = links();
  for (const tagId of [1,2,3,999]) {
    for (const mediaIds of [[2],[1,2]]) {
      const res = await edit('addTag', mediaIds, { tagId, expectedTagPath: 'other' });
      assert.equal(res.statusCode, 404, res.body);
      assert.deepEqual(res.json(), { error: '标签不存在' });
      assert.equal((await edit('addTag', mediaIds, { tagId })).statusCode, 404);
    }
  }
  assert.deepEqual(links(), before);
  for (const tagId of [1,2,3]) {
    assert.equal((await edit('removeTag', [1], { tagId, expectedTagPath: 'hidden' })).statusCode, 200);
  }
  assert.deepEqual(links(), []);
  assert.deepEqual((await app.inject('/api/tags')).json().tags, []);
});

test('legacy path edits keep separate IDs, refuse ambiguity and make repeated assignment idempotent', async t => {
  const { db, add, edit } = await fixture(t);
  add(1);
  add(2);
  add(3);
  db.exec(`INSERT INTO tags(id,path,created_at) VALUES (1,'same',''),(2,'same','');
    INSERT INTO media_tags VALUES(1,1),(2,2)`);
  const ids = () => db.prepare('SELECT tag_id,media_id FROM media_tags ORDER BY tag_id,media_id')
    .all().map(row => [row.tag_id,row.media_id]);
  assert.equal((await edit('addTag', [1,2], { tagPath: 'same' })).statusCode, 200);
  assert.equal((await edit('addTag', [1,2,3], { tagPath: 'same' })).statusCode, 409);
  assert.deepEqual(ids(), [[1,1],[2,2]]);
  assert.equal((await edit('addTag', [1], { tagId: 2 })).statusCode, 200);
  assert.equal((await edit('removeTag', [1,2], { tagPath: 'same' })).statusCode, 409);
  assert.deepEqual(ids(), [[1,1],[2,1],[2,2]]);
  assert.equal((await edit('removeTag', [1], { tagId: 1 })).statusCode, 200);
  assert.deepEqual(ids(), [[2,1],[2,2]]);
});

test('temporary unlocks do not publish a legacy tag or bypass the write-time access check', async t => {
  const { db, add } = await fixture(t);
  add(1, 'locked');
  add(2);
  db.exec(`INSERT INTO folder_privacy VALUES(1,'locked',0,'fixture',NULL,'');
    INSERT INTO tags(id,path,created_at) VALUES(1,'vault','');
    INSERT INTO media_tags VALUES(1,1)`);
  const unlocked = new Set([folderPrivacyKey(1, 'locked')]);
  const resolve = (mediaIds: number[], tagId?: number) => withTransaction(db, () => resolveTagEdits(db,
    { path: 'vault', mediaIds, tagId, remove: false, allowed: [1], unlocked }));
  assert.throws(() => resolve([2], 1), { statusCode: 403 });
  const edits = resolve([2]);
  assert.equal(edits.length, 1);
  assert.notEqual(edits[0].tagId, 1);
  unlocked.clear();
  assert.throws(() => resolve([2], 1), { statusCode: 404 });
  assert.throws(() => resolve([1,2]), { statusCode: 403 });
});
