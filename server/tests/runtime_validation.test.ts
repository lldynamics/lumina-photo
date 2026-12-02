import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isSupportedNodeVersion, requireSupportedRuntime } from '../../scripts/check-runtime.mjs';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';

test('the launcher accepts the supported Node.js branches and probes for working FTS5', async () => {
  for (const version of ['20.19.0', '22.13.0', '22.15.0', '23.5.0', '23.11.1']) {
    assert.equal(isSupportedNodeVersion(version), false, version);
  }
  for (const version of ['22.16.0', '22.21.1', '24.0.0', '26.0.0']) {
    assert.equal(isSupportedNodeVersion(version), true, version);
  }
  assert.equal(await requireSupportedRuntime(), DatabaseSync);
});

test('the server rejects a runtime without FTS5 before opening the library database', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-database-runtime-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const dbPath = path.join(root, 'data', 'lumina.db');
  const exec = DatabaseSync.prototype.exec;
  const withoutFts = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql.includes('USING fts5')) throw new Error('no such module: fts5');
    return exec.call(this, sql);
  });
  assert.throws(() => openDatabase(dbPath), /缺少 SQLite FTS5/);
  assert.deepEqual(await fs.readdir(root), []);
  withoutFts.mock.restore();

  const db = openDatabase(dbPath);
  try {
    initSchema(db);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'media_fts'").get()?.name, 'media_fts');
  } finally {
    db.close();
  }
});
