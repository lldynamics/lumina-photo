import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AiManager, AiPermissionError } from '../src/ai/aiManager.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { getAlbumTree, getLibraries, getSmartAlbumsWithCounts, getTagsWithCounts } from '../src/db/queries.js';
import { initSchema } from '../src/db/schema.js';
import { albumHasUnauthorizedMedia } from '../src/routes/albums.js';
import { buildUnlockCookieValue, canonicalizeLibraryFolderPath, directLibraryFolderPath, folderPrivacyKey, isPathCoveredByRule, parseUnlockedFolderKeys, revokeFolderUnlocks } from '../src/media/folderPrivacy.js';
import { hashSecretAsync } from '../src/services/cryptoAuth.js';
import { resolveSafeMediaPath, UnsafePathError } from '../src/media/osTrash.js';

test('privacy mutations and metadata respect locks, trash, scope and current unlocks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-privacy-security-'));
  const lib1 = path.join(root, 'library1'), lib2 = path.join(root, 'library2');
  fs.mkdirSync(path.join(lib1, 'vault', 'nested'), { recursive: true });
  fs.mkdirSync(lib2);
  fs.symlinkSync(path.join(lib1, 'vault', 'nested'), path.join(lib1, 'alias'));
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const ai = new AiManager(db, cfg, { clipEngine: {
    modelId: 'mock', isLoaded: () => true, embedImage: async () => new Float32Array([1]),
    embedText: async () => new Float32Array([1]), dispose: async () => {},
  }});
  try {
    const now = new Date().toISOString();
    const insertLib = db.prepare('INSERT INTO libraries (name, root_path, created_at) VALUES (?, ?, ?)');
    const a = Number(insertLib.run('A', lib1, now).lastInsertRowid);
    const b = Number(insertLib.run('B', lib2, now).lastInsertRowid);
    const insertMedia = db.prepare(`INSERT INTO media (library_id, rel_path, folder_path, filename, ext, media_type,
      mime_type, file_size, mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, deleted_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'jpg', 'photo', 'image/jpeg', ?, 1, ?, 1, '2026-01', '2026-01-01', ?, ?, ?)`);
    const visible = Number(insertMedia.run(a, 'public.jpg', '', 'public.jpg', 10, now, null, now, now).lastInsertRowid);
    const locked = Number(insertMedia.run(a, 'vault/secret.jpg', 'vault', 'secret.jpg', 30, now, null, now, now).lastInsertRowid);
    const trash = Number(insertMedia.run(b, 'trash.jpg', '', 'trash.jpg', 20, now, now, now, now).lastInsertRowid);
    const hash = await hashSecretAsync('vault-password');
    db.prepare('INSERT INTO folder_privacy VALUES (?, ?, 0, ?, ?, ?)').run(a, 'vault', hash, now, now);
    const makeAlbum = db.prepare('INSERT INTO albums (name, created_at, updated_at) VALUES (?, ?, ?)');
    const mixed = Number(makeAlbum.run('mixed', now, now).lastInsertRowid);
    const privateAlbum = Number(makeAlbum.run('private name', now, now).lastInsertRowid);
    const assoc = db.prepare('INSERT INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)');
    assoc.run(mixed, visible, now); assoc.run(mixed, trash, now); assoc.run(privateAlbum, locked, now);
    const tag = Number(db.prepare('INSERT INTO tags (path, created_at) VALUES (?, ?)').run('secret/tag', now).lastInsertRowid);
    db.prepare('INSERT INTO media_tags VALUES (?, ?)').run(tag, locked);
    const key = folderPrivacyKey(a, 'vault');
    const unlocked = new Set([key]);
    assert.equal(albumHasUnauthorizedMedia(db, [mixed], [a], unlocked), true);
    assert.equal(albumHasUnauthorizedMedia(db, [privateAlbum], [a]), true);
    assert.equal(albumHasUnauthorizedMedia(db, [privateAlbum], [a], unlocked), false);
    assert.equal(getAlbumTree(db, [a]).some(item => item.name === 'private name'), false);
    assert.equal(getAlbumTree(db, [a], unlocked).some(item => item.name === 'private name'), true);
    assert.equal(getTagsWithCounts(db, [a]).some(item => item.path === 'secret/tag'), false);
    assert.equal(getTagsWithCounts(db, [a], unlocked).some(item => item.path === 'secret/tag'), true);
    assert.equal(getLibraries(db).find(lib => lib.id === a)?.itemCount, 1);
    assert.equal(getLibraries(db, unlocked).find(lib => lib.id === a)?.totalBytes, 40);

    const smart = db.prepare("INSERT INTO smart_albums (name, icon, filter_json, sort_order, created_at, updated_at) VALUES (?, 'sparkles', ?, 0, ?, ?)");
    smart.run('global sensitive', JSON.stringify({ search: 'secret' }), now, now);
    smart.run('locked path', JSON.stringify({ libraryId: a, folderPath: 'vault/nested' }), now, now);
    assert.deepEqual(getSmartAlbumsWithCounts(db, [a]).map(x => x.name), []);
    assert.deepEqual(getSmartAlbumsWithCounts(db, [a], unlocked).map(x => x.name), ['locked path']);

    const person = Number(db.prepare('INSERT INTO people (name, created_at, updated_at) VALUES (?, ?, ?)').run('person', now, now).lastInsertRowid);
    const face = db.prepare('INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, embedding, created_at) VALUES (?, ?, 0, 0, 1, 1, ?, ?)');
    face.run(visible, person, Buffer.from([1]), now); face.run(locked, person, Buffer.from([1]), now);
    assert.throws(() => ai.updatePerson(person, { name: 'blocked' }, [a]), AiPermissionError);
    ai.updatePerson(person, { name: 'allowed' }, [a], unlocked);
    assert.equal(db.prepare('SELECT name FROM people WHERE id = ?').get(person)?.name, 'allowed');
    face.run(trash, person, Buffer.from([1]), now);
    assert.throws(() => ai.updatePerson(person, { name: 'blocked again' }, [a], unlocked), AiPermissionError);

    assert.equal(canonicalizeLibraryFolderPath(lib1, 'alias'), 'vault/nested');
    assert.equal(directLibraryFolderPath(lib1, 'vault/nested'), 'vault/nested');
    assert.throws(() => directLibraryFolderPath(lib1, 'alias'), { statusCode: 403 });
    assert.throws(() => directLibraryFolderPath(lib1, 'alias/child'), { statusCode: 403 });
    fs.writeFileSync(path.join(lib1, 'vault', 'nested', 'photo.jpg'), 'original');
    fs.symlinkSync(path.join(lib1, 'vault', 'nested', 'photo.jpg'), path.join(lib1, 'public-link.jpg'));
    assert.throws(() => resolveSafeMediaPath(lib1, 'public-link.jpg'), UnsafePathError);
    assert.throws(() => resolveSafeMediaPath(lib1, 'alias/photo.jpg'), UnsafePathError);
    assert.equal(resolveSafeMediaPath(lib1, 'vault/nested/photo.jpg'), path.join(lib1, 'vault', 'nested', 'photo.jpg'));
    assert.equal(isPathCoveredByRule(a, 'ÄLBUM/Nested', { libraryId: a, folderPath: 'älbum', caseInsensitive: true }), true);
    assert.equal(db.prepare("SELECT lumina_privacy_fold('ÄLBUM') = lumina_privacy_fold('älbum') AS equal").get()?.equal, 1);
  } finally {
    await ai.stopAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('re-lock invalidates every earlier folder grant for the same session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-grant-security-'));
  const db = openDatabase(':memory:'); initSchema(db);
  try {
    const now = new Date().toISOString();
    const lib = Number(db.prepare('INSERT INTO libraries (name, root_path, created_at) VALUES (?, ?, ?)').run('test', root, now).lastInsertRowid);
    const hash = await hashSecretAsync('secret');
    db.prepare('INSERT INTO folder_privacy VALUES (?, ?, 0, ?, ?, ?)').run(lib, 'vault', hash, now, now);
    const keys = [folderPrivacyKey(lib, 'vault')];
    const first = buildUnlockCookieValue(keys, db, 'test-secret', 'session-a')!;
    const parallel = buildUnlockCookieValue(keys, db, 'test-secret', 'session-a')!;
    const request = (value: string) => ({ cookies: { lumina_folder_unlocks: value } }) as never;
    assert.equal(parseUnlockedFolderKeys(request(first), db, 'test-secret', 'session-a').size, 1);
    revokeFolderUnlocks(db, 'session-a');
    assert.equal(parseUnlockedFolderKeys(request(first), db, 'test-secret', 'session-a').size, 0);
    assert.equal(parseUnlockedFolderKeys(request(parallel), db, 'test-secret', 'session-a').size, 0);
    const next = buildUnlockCookieValue(keys, db, 'test-secret', 'session-a')!;
    assert.equal(parseUnlockedFolderKeys(request(next), db, 'test-secret', 'session-a').size, 1);
    assert.equal(parseUnlockedFolderKeys(request(next), db, 'test-secret', 'session-b').size, 0);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
