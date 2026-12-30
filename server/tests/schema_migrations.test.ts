import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, initSchema } from '../src/db/schema.js';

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
