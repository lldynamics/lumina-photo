import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { initCatalogRevisions } from '../src/db/catalogRevisions.js';
import { openDatabase } from '../src/db/connection.js';
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, initSchema } from '../src/db/schema.js';

function legacyTags(db: DatabaseSync) {
  initSchema(db);
  db.exec(`
    DROP TRIGGER lumina_catalog_tag_unlink;
    DROP TRIGGER lumina_catalog_tag_reassign;
    DROP TRIGGER lumina_catalog_tag_media;
    DROP TRIGGER lumina_catalog_tag_library;
    DROP TRIGGER tag_account_created;
    DROP TABLE tag_accounts;
    DELETE FROM app_settings WHERE key='tag_catalog_uid';
    DROP TABLE tags;
    CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, color TEXT, created_at TEXT NOT NULL);
    INSERT INTO tags(id,path,color,created_at) VALUES(7,'family','red','then'),(23,'family/trip',NULL,'later'),(99,'removed',NULL,'');
    DELETE FROM tags WHERE id=99;
    INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at)
      VALUES(4,'one','one','member','test','','');
    INSERT INTO libraries(id,name,root_path,created_at) VALUES(1,'library','/fixture','');
    INSERT INTO folder_privacy(library_id,folder_path,is_excluded,lock_passcode_hash,updated_at)
      VALUES(1,'hidden',1,'locked','');
    INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
      VALUES(3,1,'hidden/a.jpg','hidden','a.jpg','jpg','photo','image/jpeg',12,0,'',0,'','','','');
    INSERT INTO media_tags(tag_id,media_id) VALUES(7,3),(23,3);
    PRAGMA user_version=4;
  `);
  initCatalogRevisions(db);
}

test('v5 preserves legacy tag IDs, links, high water mark and revisions through a failed upgrade and retry', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  legacyTags(db);
  const links = () => db.prepare('SELECT tag_id,media_id FROM media_tags ORDER BY tag_id').all();
  const previous = links();
  const exec = db.exec.bind(db);
  const failure = t.mock.method(db,'exec',(sql:string) => {
    if (sql.includes('PRAGMA user_version = 5')) throw new Error('simulated interruption');
    return exec(sql);
  });
  assert.throws(() => initSchema(db),/simulated interruption/);
  failure.mock.restore();
  assert.equal(db.isTransaction,false);
  assert.equal(getSchemaVersion(db),4);
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys,1);
  assert.equal(db.prepare('PRAGMA table_info(tags)').all().length,4);
  assert.deepEqual(links(),previous);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('tags_v5','media_tags_v5','tag_accounts')").get(),undefined);
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='tags'").get()?.seq,99);
  assert.throws(() => db.exec("INSERT INTO tags(path,created_at) VALUES('family','')"),/UNIQUE/);
  initSchema(db);
  assert.equal(getSchemaVersion(db),5);
  const tags = db.prepare('SELECT id,path,color,created_at,space,uid FROM tags ORDER BY id').all();
  assert.deepEqual(tags.map(({uid,...tag}) => tag),[
    {id:7,path:'family',color:'red',created_at:'then',space:'shared'},
    {id:23,path:'family/trip',color:null,created_at:'later',space:'shared'},
  ]);
  for (const tag of tags) assert.match(String(tag.uid),/^[0-9a-f]{32}$/);
  assert.notEqual(tags[0].uid,tags[1].uid);
  assert.deepEqual(links(),previous);
  assert.equal(db.prepare("SELECT is_excluded FROM folder_privacy WHERE lock_passcode_hash='locked'").get()?.is_excluded,1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'lumina_catalog_%' AND tbl_name IN ('tags','media_tags','tag_accounts')").get()?.n,11);
  const revision = () => Number(db.prepare("SELECT revision FROM catalog_revisions WHERE domain='tags'").get()?.revision);
  const before = revision();
  const insert = db.prepare("INSERT INTO tags(path,space,created_at) VALUES('family',?,'')");
  assert.equal(insert.run('shared').lastInsertRowid,100);
  insert.run('personal:0');
  insert.run('protected');
  assert.equal(revision(),before+3);
  assert.throws(() => db.prepare("INSERT INTO tags(path,uid,created_at) VALUES('other',?,'')").run(tags[0].uid),/UNIQUE/);
  initSchema(db);
  assert.deepEqual(db.prepare('SELECT * FROM tags WHERE id<100 ORDER BY id').all(),tags);
  db.exec('DELETE FROM tags WHERE id=7');
  assert.deepEqual(links(),previous.slice(1));
  assert.equal(revision(),before+5);
});

test('v5 preserves an empty tag sequence and never assigns orphan personal tags to a new account', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  legacyTags(db);
  db.exec('DELETE FROM tags');
  initSchema(db);
  const catalog = db.prepare("SELECT value FROM app_settings WHERE key='tag_catalog_uid'").get()?.value;
  const user = db.prepare('SELECT uid FROM tag_accounts WHERE user_id=4').get()?.uid;
  for (const uid of [catalog,user]) assert.match(String(uid),/^[0-9a-f]{32}$/);
  assert.equal(db.prepare("INSERT INTO tags(path,space,created_at) VALUES('mine','personal:4','')").run().lastInsertRowid,100);
  db.exec('DELETE FROM users WHERE id=4');
  assert.equal(db.prepare('SELECT 1 FROM tag_accounts WHERE user_id=4').get(),undefined);
  const create = db.prepare("INSERT INTO users(id,username,display_name,role,passcode_hash,created_at,updated_at) VALUES(?,'one','one','member','test','','')");
  assert.throws(() => create.run(4),/历史个人标签/);
  assert.equal(create.run(null).lastInsertRowid,5);
  const next = db.prepare('SELECT uid FROM tag_accounts WHERE user_id=5').get()?.uid;
  assert.match(String(next),/^[0-9a-f]{32}$/);
  assert.notEqual(next,user);
  assert.equal(db.prepare('SELECT space FROM tags WHERE id=100').get()?.space,'personal:4');
  initSchema(db);
  assert.equal(db.prepare("SELECT value FROM app_settings WHERE key='tag_catalog_uid'").get()?.value,catalog);
});

test('last shared tag link keeps its protection on detach, reassignment and cascading removal', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  legacyTags(db);
  initSchema(db);
  const space = (id:number) => db.prepare('SELECT space FROM tags WHERE id=?').get(id)?.space;
  db.exec(`
    INSERT INTO libraries(id,name,root_path,created_at) VALUES(2,'other','/other','');
    INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
      VALUES(4,1,'b.jpg','','b.jpg','jpg','photo','image/jpeg',12,0,'',0,'','','',''),
            (5,2,'c.jpg','','c.jpg','jpg','photo','image/jpeg',12,0,'',0,'','','','');
    INSERT INTO tags(id,path,created_at) VALUES(100,'empty',''),(101,'public',''),(102,'limited',''),(103,'mixed','');
    INSERT INTO media_tags VALUES(101,4),(102,5),(103,3),(103,5);
    UPDATE users SET allowed_library_ids='[1]';
    UPDATE folder_privacy SET folder_path='',is_excluded=2,lock_passcode_hash=NULL;
    DELETE FROM media_tags WHERE tag_id IN (101,102);
  `);
  assert.equal(space(100),'shared');
  assert.equal(space(101),'shared');
  assert.equal(space(102),'protected');
  db.exec(`UPDATE users SET allowed_library_ids=NULL;
    UPDATE folder_privacy SET folder_path='hidden',is_excluded=0,lock_passcode_hash='locked';
    UPDATE media_tags SET media_id=4 WHERE tag_id=7;
    UPDATE media_tags SET tag_id=100 WHERE tag_id=23;
    DELETE FROM media_tags WHERE tag_id=103 AND media_id=3`);
  assert.equal(space(7),'protected');
  assert.equal(space(23),'protected');
  assert.equal(space(103),'shared');
  db.exec('BEGIN; DELETE FROM media_tags WHERE tag_id=100');
  assert.equal(space(100),'protected');
  db.exec('ROLLBACK');
  assert.equal(space(100),'shared');
  db.exec("UPDATE folder_privacy SET lock_passcode_hash=NULL,is_excluded=1; DELETE FROM media WHERE id=3");
  assert.equal(space(100),'protected');
  db.exec(`UPDATE folder_privacy SET folder_path='';
    INSERT INTO media_tags VALUES(101,4),(103,4);
    DELETE FROM libraries WHERE id=1`);
  assert.equal(space(101),'protected');
  assert.equal(space(103),'shared');
  db.exec('DELETE FROM libraries WHERE id=2');
  assert.equal(space(103),'shared');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('an opener observing a newer schema under the migration lock cannot overwrite its version', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  legacyTags(db);
  const exec = db.exec.bind(db);
  t.mock.method(db,'exec',(sql:string) => {
    if (sql==='BEGIN IMMEDIATE') exec('PRAGMA user_version=6');
    return exec(sql);
  });
  assert.throws(() => initSchema(db),/架构版本已变化/);
  assert.equal(getSchemaVersion(db),6);
  assert.equal(db.prepare('PRAGMA table_info(tags)').all().length,4);
});

test('protected startup snapshots v4 before changing tags and preserves separate account identities on restored forks', async t => {
  const { initializeProtectedSchema } = await import('../src/services/schemaUpgrade.js');
  const { createDatabaseSnapshot, getSnapshotsDir } = await import('../src/services/dbSnapshotService.js');
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'lumina-tag-migration-'));
  const cfg = createConfig({dataDir});
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  t.after(async () => { db.close(); await rm(dataDir,{recursive:true,force:true}); });
  legacyTags(db);
  const point = await initializeProtectedSchema(cfg,db);
  assert.ok(point?.verified);
  assert.equal(point.automatic,false);
  assert.equal(point.schemaVersion,4);
  assert.match(point.name,/pre-upgrade-v4$/);
  assert.equal(getSchemaVersion(db),5);
  assert.equal(await initializeProtectedSchema(cfg,db),undefined);
  const restore = async (name:string, version:number) => {
    const target = path.join(dataDir,'restored-v'+version+'.db');
    await copyFile(path.join(getSnapshotsDir(cfg),name,'lumina.db'),target);
    return openDatabase(target);
  };
  const previous = await restore(point.name,4);
  try {
    assert.equal(getSchemaVersion(previous),4);
    assert.equal(previous.prepare('PRAGMA table_info(tags)').all().length,4);
    assert.equal(previous.prepare('SELECT COUNT(*) n FROM media_tags').get()?.n,2);
    assert.equal(previous.prepare("SELECT seq FROM sqlite_sequence WHERE name='tags'").get()?.seq,99);
  } finally { previous.close(); }
  const current = await createDatabaseSnapshot(cfg,db);
  assert.ok(current.verified);
  const fork = await restore(current.name,5);
  try {
    const account = (connection:DatabaseSync,id:number) =>
      connection.prepare('SELECT uid FROM tag_accounts WHERE user_id=?').get(id)?.uid;
    const catalog = (connection:DatabaseSync) =>
      connection.prepare("SELECT value FROM app_settings WHERE key='tag_catalog_uid'").get()?.value;
    assert.equal(catalog(fork),catalog(db));
    assert.equal(account(fork,4),account(db,4));
    for (const connection of [fork,db]) {
      connection.exec("INSERT INTO users(username,display_name,role,passcode_hash,created_at,updated_at) VALUES('new','new','member','test','','')");
      assert.match(String(account(connection,5)),/^[0-9a-f]{32}$/);
    }
    assert.notEqual(account(fork,5),account(db,5));
  } finally { fork.close(); }
});

test('interrupted first enrollment rolls back schema, metadata and version together', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const exec = db.exec.bind(db);
  const fail = t.mock.method(db, 'exec', (sql: string) => {
    if (sql.includes("VALUES ('admin_setup_pending'")) throw new Error('simulated interruption');
    return exec(sql);
  });
  assert.throws(() => initSchema(db), /simulated interruption/);
  fail.mock.restore();
  assert.equal(getSchemaVersion(db), 0);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get(), undefined);
  initSchema(db);
  assert.equal(db.prepare("SELECT value FROM app_settings WHERE key='admin_setup_pending'").get()?.value, '1');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM smart_albums').get()?.n, 3);
  db.exec("DELETE FROM app_settings WHERE key='admin_setup_pending'; PRAGMA user_version=3");
  initSchema(db);
  assert.equal(db.prepare("SELECT value FROM app_settings WHERE key='admin_setup_pending'").get(), undefined);
});

test('initSchema stamps PRAGMA user_version, takes zero-DDL fast path, upgrades v1->v2 and blocks future downgrades', (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());

  assert.equal(getSchemaVersion(db), 0);
  initSchema(db);
  assert.equal(getSchemaVersion(db), CURRENT_SCHEMA_VERSION);

  // Tables from v2 exist.
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name),
  );
  assert.ok(tables.has('user_sessions'));
  assert.ok(tables.has('audit_logs'));

  // Second initSchema must take the fast path without running PRAGMA table_info introspection.
  const origPrepare = db.prepare.bind(db);
  let tableInfoCalls = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('PRAGMA table_info')) tableInfoCalls++;
    return origPrepare(sql);
  });
  initSchema(db);
  assert.equal(tableInfoCalls, 0, 'up-to-date schema must skip PRAGMA table_info introspection');

  // Simulate a v1 database lacking v2 tables: upgrading adds them cleanly.
  db.exec('DROP TABLE user_sessions; DROP TABLE audit_logs; PRAGMA user_version = 1;');
  assert.equal(getSchemaVersion(db), 1);
  initSchema(db);
  assert.equal(getSchemaVersion(db), CURRENT_SCHEMA_VERSION);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='user_sessions'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_logs'").get());

  // Future schema version must fail closed.
  db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
  assert.throws(() => initSchema(db), /高于当前程序支持的版本/);
});
