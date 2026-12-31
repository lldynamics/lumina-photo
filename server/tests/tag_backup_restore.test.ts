import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { createBackupArchive, restoreFromBackupZipFile } from '../src/services/backupService.js';
import { applyTagRestore, planTagRestore } from '../src/services/restoreTags.js';
import { extractZipEntryToFile } from '../src/services/zipExtractor.js';

async function fixture(t: TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-tags-backup-')));
  const lib = path.join(dir, 'lib');
  await fs.mkdir(path.join(lib, 'private'), { recursive: true });
  const cfg = createConfig({ dataDir: path.join(dir, 'data'), allowedRoots: [dir] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  t.after(async () => { db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  initSchema(db);
  db.prepare("INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'lib',?,?,'now')").run(lib, rootIdentity(lib));
  db.exec(`
    INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at)
      VALUES(7,'fake-user-login','Demo','member','fake-user-secret','','');
    INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'private','fake-folder-secret','');
  `);
  for (const [id, folder] of [[1, ''], [2, 'private']] as const) {
    const bytes = Buffer.from('synthetic-' + id);
    const relative = path.posix.join(folder, 'test.jpg');
    const file = path.join(lib, relative);
    await fs.writeFile(file, bytes);
    db.prepare(`INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,full_hash,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
      VALUES(?,1,?,?,'test.jpg','jpg','photo','image/jpeg',?,?,?,'2024-01-01',1,'2024-01','2024-01-01','','')`)
      .run(id, relative, folder, bytes.length, Math.round((await fs.stat(file)).mtimeMs), createHash('sha256').update(bytes).digest('hex'));
  }
  function actions(zip: string) {
    const preview = () => restoreFromBackupZipFile(cfg, db, zip, undefined, undefined, { preview: true });
    const merge = (planId?: string) => restoreFromBackupZipFile(cfg, db, zip, undefined, undefined, { planId });
    return { zip, preview, merge };
  }
  async function archive() {
    return actions(path.join(cfg.backupsDir, (await createBackupArchive(cfg, db, 'synthetic')).filename));
  }
  let sequence = 0;
  async function repackage(zip: string, names: string[], sql = '') {
    const file = path.join(dir, 'sample-' + (++sequence) + '.db');
    assert.ok(await extractZipEntryToFile(zip, 'lumina-v5.db', file));
    const copy = openDatabase(file);
    try { if (sql) copy.exec(sql); } finally { copy.close(); }
    const result = file + '.zip';
    const stream = createWriteStream(result);
    const done = finished(stream);
    const out = new ZipArchive();
    out.pipe(stream);
    for (const name of names) out.file(file, { name });
    await out.finalize();
    await done;
    return actions(result);
  }
  return { db, dir, lib, archive, repackage };
}

test('v5 ZIP keeps distinct same-name tags and personal owners, never duplicates or reverts a rename', async t => {
  const { db, dir, archive } = await fixture(t);
  db.exec(`
    INSERT INTO tags(id,path,space,created_at) VALUES
      (1,'same','shared','1'),(2,'same','shared','2'),(3,'same','personal:0','3'),
      (4,'same','personal:7','4'),(5,'same','protected','5');
    INSERT INTO media_tags VALUES(1,1),(2,2),(3,1),(4,1),(5,2);
  `);
  const links = () => db.prepare('SELECT uid,space,media_id FROM tags JOIN media_tags ON tag_id=tags.id ORDER BY uid').all();
  const expected = links();
  const { zip, preview, merge } = await archive();
  const file = path.join(dir, 'sanitized.db');
  await extractZipEntryToFile(zip, 'lumina-v5.db', file);
  const bytes = await fs.readFile(file);
  for (const marker of ['fake-user-login', 'fake-user-secret', 'fake-folder-secret']) assert.ok(!bytes.includes(marker));
  const exported = openDatabase(file);
  try {
    assert.equal(exported.prepare('SELECT COUNT(*) n FROM tag_accounts').get()?.n, 0);
    assert.deepEqual(exported.prepare('SELECT user_id,uid FROM backup_tag_accounts').all(), db.prepare('SELECT user_id,uid FROM tag_accounts').all());
  } finally { exported.close(); }

  db.exec("DELETE FROM tags WHERE id<>1; UPDATE tags SET path='renamed'; DELETE FROM media_tags");
  for (let i = 0; i < 2; ++i) {
    const plan = await preview();
    assert.equal(plan.restoredTags, 5);
    assert.equal(plan.skippedTagLinks, 0);
    const result = await merge(plan.planId);
    assert.equal(result.skippedTags, 0);
    assert.deepEqual(links(), expected);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM tags WHERE path='same'").get()?.n, 4);
    assert.equal(db.prepare('SELECT path FROM tags WHERE id=1').get()?.path, 'renamed');
  }
});

test('v5 ZIP cannot attach by recycled member ID, foreign catalog ID or conflicting tag space', async t => {
  const { db, archive } = await fixture(t);
  db.exec(`
    INSERT INTO tags(id,path,space,created_at) VALUES(1,'a','personal:7','1'),(2,'b','personal:0','2'),(3,'c','shared','3');
    INSERT INTO media_tags VALUES(1,1),(2,1),(3,1);
  `);
  const { preview, merge } = await archive();
  db.exec("DELETE FROM media_tags; DELETE FROM tags WHERE id<>3; UPDATE tags SET space='personal:7'");
  const stale = await preview();
  assert.equal(stale.skippedTags, 1);
  db.exec('UPDATE tag_accounts SET uid=lower(hex(randomblob(16))) WHERE user_id=7');
  await assert.rejects(merge(stale.planId), /重新预览/);
  assert.equal((await preview()).skippedTags, 2);
  db.exec("UPDATE app_settings SET value=lower(hex(randomblob(16))) WHERE key='tag_catalog_uid'");
  const result = await merge((await preview()).planId);
  assert.equal(result.skippedTags, 3);
  assert.equal(result.skippedTagLinks, 3);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM media_tags').get()?.n, 0);
});

test('v5 ZIP refuses downgraded locks and restricted library grants, keeps safe partial links', async t => {
  const { db, archive } = await fixture(t);
  db.exec(`
    UPDATE users SET allowed_library_ids='[]';
    INSERT INTO tags(id,path,space,created_at) VALUES(1,'p','protected','1'),(2,'s','shared','2');
    INSERT INTO media_tags VALUES(1,1),(1,2),(2,2);
  `);
  const { preview, merge } = await archive();
  db.exec('DELETE FROM tags');
  assert.equal((await preview()).skippedTagLinks, 0);
  db.exec('UPDATE users SET allowed_library_ids=NULL');
  assert.equal((await preview()).skippedTagLinks, 3);
  db.exec("UPDATE users SET allowed_library_ids='[]'; DELETE FROM folder_privacy");
  const plan = await preview();
  assert.equal(plan.skippedTagLinks, 2);
  assert.equal(plan.skippedTags, 1);
  const result = await merge(plan.planId);
  assert.equal(result.skippedTagLinks, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tags').get()?.n, 1);
  assert.equal(db.prepare("SELECT media_id FROM media_tags JOIN tags ON tags.id=tag_id WHERE space='protected'").get()?.media_id, 1);
});

test('v4 archive requires more than path equality and reuses a deterministic legacy identity on retry', async t => {
  const { db } = await fixture(t);
  const source = openDatabase(':memory:');
  t.after(() => source.close());
  source.exec(`
    PRAGMA user_version=4;
    CREATE TABLE tags(id INTEGER, path TEXT, color TEXT, created_at TEXT);
    CREATE TABLE media_tags(tag_id INTEGER,media_id INTEGER);
    INSERT INTO tags VALUES(1,'migrated',NULL,'then'),(2,'fresh',NULL,'then'),
      (3,'reused',NULL,'then'),(4,'mine',NULL,'then'),(5,'ambiguous',NULL,'then');
    INSERT INTO media_tags VALUES(1,1),(2,1),(3,1),(4,1),(5,1);
  `);
  db.exec(`
    INSERT INTO tags(id,path,space,created_at) VALUES(1,'migrated','shared','then'),(3,'reused','shared','now'),
      (4,'mine','personal:7','then'),(5,'ambiguous','shared','then'),(6,'ambiguous','shared','now');
  `);
  const media = new Map([[1, 1]]);
  for (let i = 0; i < 2; ++i) {
    const plan = planTagRestore(db, source, ['tags', 'media_tags'], media, new Set());
    assert.equal(plan.skippedTags, 3);
    assert.equal(plan.skippedTagLinks, 3);
    applyTagRestore(db, plan, media, new Set());
    assert.deepEqual(db.prepare('SELECT path FROM tags JOIN media_tags ON tags.id=tag_id ORDER BY path').all().map(t => t.path), ['fresh', 'migrated']);
  }
  db.exec("UPDATE tags SET path='renamed' WHERE id=1");
  const again = planTagRestore(db, source, ['tags', 'media_tags'], media, new Set());
  assert.equal(again.skippedTags, 4);
  applyTagRestore(db, again, media, new Set());
  assert.equal(db.prepare("SELECT id FROM tags WHERE path='migrated'").get(), undefined);
});

test('v5 ZIP is invisible to the old basename lookup, rejects ambiguous and inconsistent archives', async t => {
  const { db, archive, repackage } = await fixture(t);
  db.exec("INSERT INTO tags(path,space,created_at) VALUES('private-label','personal:7','now')");
  const { zip } = await archive();
  assert.equal(await extractZipEntryToFile(zip, 'lumina.db', null), false);
  assert.equal(await extractZipEntryToFile(zip, 'lumina-v5.db', null), true);
  for (const [names, sql, expected] of [
    [['lumina.db'], '', /版本/],
    [['lumina.db', 'lumina-v5.db'], '', /多个/],
    [['lumina-v5.db'], 'PRAGMA user_version=6', /版本/],
    [['lumina-v5.db'], 'DROP TABLE backup_tag_privacy', /身份表/],
    [['lumina-v5.db'], 'DROP TRIGGER tag_account_created; DROP INDEX idx_tags_space_path; ALTER TABLE tags DROP COLUMN space', /字段/],
    [['lumina.db'], 'PRAGMA user_version=4', /标签身份/],
  ] as const) {
    const changed = await repackage(zip, [...names], sql);
    await assert.rejects(changed.preview(), expected);
  }
});

test('nested locks gate all metadata and smart album rules, including deleted private album witnesses', async t => {
  const { db, archive } = await fixture(t);
  db.exec(`
    INSERT INTO folder_privacy(library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'','parent-lock','');
    UPDATE media SET notes='protected notes',rating=4 WHERE id=2;
    INSERT INTO media_ai_state(media_id,ocr_done,ocr_text,updated_at) VALUES(2,1,'private OCR','');
    INSERT INTO tags(id,path,space,created_at) VALUES(1,'protected/sub','protected','');
    INSERT INTO media_tags VALUES(1,2);
    INSERT INTO albums(id,name,description,created_at,updated_at) VALUES(1,'private album','private description','','');
    INSERT INTO album_media(album_id,media_id,added_at) VALUES(1,2,'');
    INSERT INTO smart_albums(name,filter_json,created_at,updated_at) VALUES
      ('protected smart','{"tagPath":"protected"}','',''),
      ('folder smart','{"libraryId":1,"folderPath":"private"}','','');
  `);
  const good = await archive();
  db.exec("UPDATE media SET deleted_at='today' WHERE id=2");
  const deleted = await archive();
  db.exec(`
    UPDATE media SET deleted_at=NULL,notes='current',rating=1 WHERE id=2;
    DELETE FROM tags; DELETE FROM albums; DELETE FROM smart_albums; DELETE FROM media_ai_state;
  `);
  const first = await good.merge((await good.preview()).planId);
  assert.equal(first.skippedPrivateMedia, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM smart_albums WHERE name LIKE '% smart'").get()?.n, 2);
  db.exec(`
    DELETE FROM folder_privacy WHERE folder_path='private';
    UPDATE media SET notes='current',rating=1 WHERE id=2;
    DELETE FROM tags; DELETE FROM albums; DELETE FROM smart_albums; DELETE FROM media_ai_state;
  `);
  const plan = await good.preview();
  assert.equal(plan.skippedPrivateMedia, 1);
  assert.equal(plan.restoredMediaMeta, 1);
  const result = await good.merge(plan.planId);
  assert.equal(result.skippedPrivateMedia, 1);
  assert.equal(db.prepare('SELECT notes FROM media WHERE id=2').get()?.notes, 'current');
  assert.equal(db.prepare('SELECT rating FROM media WHERE id=2').get()?.rating, 1);
  assert.equal(db.prepare('SELECT ocr_text FROM media_ai_state WHERE media_id=2').get(), undefined);
  assert.equal(db.prepare('SELECT id FROM albums').get(), undefined);
  assert.equal(db.prepare("SELECT name FROM smart_albums WHERE name LIKE '% smart'").get(), undefined);
  assert.equal(db.prepare('SELECT id FROM tags').get(), undefined);
  const fromTrash = await deleted.merge((await deleted.preview()).planId);
  assert.equal(fromTrash.skippedPrivateMedia, 0);
  assert.equal(db.prepare('SELECT id FROM albums').get(), undefined);
});

test('v4 ZIP preserves public relocation and excludes a private folder when its original policy is missing', async t => {
  const { db, lib, archive, repackage } = await fixture(t);
  db.exec("UPDATE media SET notes='original'; UPDATE folder_privacy SET is_excluded=1");
  const old = await repackage((await archive()).zip, ['lumina.db'], `
    DROP TABLE backup_tag_accounts; DROP TABLE backup_tag_privacy; DROP TABLE backup_tag_libraries;
    DROP TRIGGER tag_account_created; DROP TABLE tag_accounts;
    DELETE FROM app_settings WHERE key='tag_catalog_uid';
    DROP TABLE tags;
    CREATE TABLE tags(id INTEGER PRIMARY KEY, path TEXT UNIQUE, color TEXT, created_at TEXT);
    INSERT INTO tags(id,path,created_at) VALUES(1,'public','then'),(2,'hidden','then');
    INSERT INTO media_tags VALUES(1,1),(2,2);
    PRAGMA user_version=4;
  `);
  await fs.mkdir(path.join(lib, 'moved'));
  await fs.rename(path.join(lib, 'test.jpg'), path.join(lib, 'moved/test.jpg'));
  db.exec(`
    DELETE FROM folder_privacy;
    UPDATE media SET rel_path='moved/test.jpg',folder_path='moved' WHERE id=1;
    UPDATE media SET notes='current';
  `);
  const plan = await old.preview();
  assert.equal(plan.legacyPrivacy, true);
  assert.equal(plan.skippedPrivateMedia, 1);
  const result = await old.merge(plan.planId);
  assert.equal(result.restoredTags, 1);
  assert.equal(result.skippedTags, 1);
  assert.equal(db.prepare('SELECT path FROM tags').get()?.path, 'public');
  assert.equal(db.prepare('SELECT notes FROM media WHERE id=1').get()?.notes, 'original');
  assert.equal(db.prepare('SELECT notes FROM media WHERE id=2').get()?.notes, 'current');
});

test('an older public link cannot expose a tag renamed after its only remaining photo became private', async t => {
  const { db, archive } = await fixture(t);
  db.exec(`
    INSERT INTO tags(id,path,space,created_at) VALUES(1,'old name','shared','');
    INSERT INTO media_tags VALUES(1,1),(1,2);
  `);
  const old = await archive();
  db.exec("DELETE FROM media_tags WHERE media_id=1; UPDATE tags SET path='private name'");
  const plan = await old.preview();
  assert.equal(plan.skippedTagLinks, 1);
  const result = await old.merge(plan.planId);
  assert.equal(result.skippedTagLinks, 1);
  assert.deepEqual(db.prepare('SELECT media_id FROM media_tags WHERE tag_id=1').all().map(row => row.media_id), [2]);
  assert.equal(db.prepare('SELECT path FROM tags WHERE id=1').get()?.path, 'private name');
});
