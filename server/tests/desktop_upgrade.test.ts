import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { initializeDesktopDatabase } from '../src/db/desktopUpgrade.js';
import { initSchema } from '../src/db/schema.js';

test('a desktop upgrade preserves an intact pre-migration snapshot and only takes it once', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-desktop-upgrade-'));
  const db = new DatabaseSync(path.join(directory, 'gallery.db'));
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  initSchema(db);
  db.exec('PRAGMA user_version = 1');
  db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
    .run('admin_passcode_hash', 'local-fingerprint', new Date().toISOString());

  await assert.rejects(initializeDesktopDatabase(db, path.join(directory, 'missing')), /无法保存升级前/);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);

  const backups = path.join(directory, 'backups');
  fs.mkdirSync(backups);
  await initializeDesktopDatabase(db, backups);
  await initializeDesktopDatabase(db, backups);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2);
  const snapshots = fs.readdirSync(backups);
  assert.equal(snapshots.length, 1);
  const snapshotPath = path.join(backups, snapshots[0], 'lumina.db');
  assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o600);
  const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(snapshot.prepare("SELECT value FROM app_settings WHERE key='admin_passcode_hash'").get()?.value, 'local-fingerprint');
  } finally {
    snapshot.close();
  }
});
