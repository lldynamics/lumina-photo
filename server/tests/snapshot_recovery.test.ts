import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, initSchema } from '../src/db/schema.js';
import {
  createDatabaseSnapshot, deleteDatabaseSnapshot, getSnapshotsDir, listDatabaseSnapshots, pruneAutoDatabaseSnapshots,
  rehearseDatabaseRestore, verifyDatabaseSnapshots,
} from '../src/services/dbSnapshotService.js';
import { initializeProtectedSchema } from '../src/services/schemaUpgrade.js';
import { startSnapshotSchedule } from '../src/services/snapshotSchedule.js';
import { backupHealth } from '../src/services/backupHealth.js';

const cli = (...args: string[]) => promisify(execFile)(process.execPath, [path.resolve('../scripts/database-snapshot.mjs'), ...args]);

async function fixture(t: TestContext, initialize = true) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-recovery-')));
  const cfg = createConfig({ dataDir, autoBackupIntervalHours: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  t.after(async () => { db.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  if (initialize) initSchema(db);
  return { cfg, db, root: getSnapshotsDir(cfg), dataDir };
}

test('Web and CLI recovery interoperate, including legacy manifests, without replacing an existing database', async t => {
  const { cfg, db, root, dataDir } = await fixture(t);
  db.exec("INSERT INTO family_albums(name,owner) VALUES('only-in-recovery',0)");
  const item = await createDatabaseSnapshot(cfg, db, { label: 'review' });
  const web = path.join(root, item.name);
  await cli('verify', web);
  await cli('restore', web, path.join(dataDir, 'web-copy'));
  await assert.rejects(cli('restore', web, dataDir), /EEXIST/);
  const fromCLI = path.join(root, 'snapshot-cli');
  await cli('create', dataDir, fromCLI);
  const items = await verifyDatabaseSnapshots(cfg);
  assert.equal(items.length, 2);
  assert.ok(items.every(i => i.verified && i.counts.family_albums === 1));
  const manifestPath = path.join(web, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  assert.equal(manifest.format, 2);
  for (const changed of [{ schemaVersion: 999 }, { counts: { ...manifest.counts, media: 1 } }, { sizeBytes: 1 }, { format: 42 }]) {
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, ...changed }));
    await assert.rejects(cli('verify', web), /校验失败/);
  }
  delete manifest.format;
  manifest.counts = Object.fromEntries(['libraries', 'media', 'albums', 'users', 'family_albums', 'shares'].map(k => [k, item.counts[k]]));
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await cli('verify', web);
  await cli('restore', web, path.join(dataDir, 'legacy-web'));
  const old = path.join(root, 'snapshot-old-cli-auto');
  await fs.mkdir(old);
  await fs.copyFile(path.join(web, 'lumina.db'), path.join(old, 'snapshot.sqlite'));
  const counts = Object.fromEntries(['media', 'users', 'family_albums', 'family_items', 'family_events', 'family_projects',
    'family_votes', 'mobile_state', 'transfer_history', 'ingest_watchers'].map(k => [k, item.counts[k]]));
  await fs.writeFile(path.join(old, 'snapshot.json'), JSON.stringify({ format: 1, sha256: item.sha256, counts }));
  await cli('restore', old, path.join(dataDir, 'legacy-cli'));
  const previous = (await verifyDatabaseSnapshots(cfg)).find(i => i.name === 'snapshot-old-cli-auto');
  assert.ok(previous?.legacyCLI && previous.verified && !previous.automatic);
  assert.equal(previous.schemaVersion, item.schemaVersion);
  assert.equal(previous.createdAt, '');
  await rehearseDatabaseRestore(cfg, previous.name, previous.revision!);
  await fs.appendFile(path.join(old, 'snapshot.sqlite'), 'damage');
  assert.equal((await verifyDatabaseSnapshots(cfg)).find(i => i.name === previous.name)?.status, 'invalid');
  await assert.rejects(deleteDatabaseSnapshot(cfg, previous.name, previous.revision!), /变更/);
  await assert.rejects(cli('verify', old), /校验失败/);
  await fs.writeFile(path.join(web, 'lumina.db-wal'), 'stale');
  await assert.rejects(cli('verify', web), /额外的 SQLite 日志/);
});

test('rotation counts only independently verified replacements and never prunes manual, missing or changed snapshots', async t => {
  const { cfg, db, root } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 1, 1) });
  const take = () => {
    t.mock.timers.tick(1000);
    return createDatabaseSnapshot(cfg, db, { automatic: true });
  };
  const oldest = await take();
  const missing = await take();
  const damaged = await take();
  const good = await take();
  const manual = await createDatabaseSnapshot(cfg, db, { label: 'auto' });
  const image = (name: string) => path.join(root, name, 'lumina.db');
  await fs.rename(image(missing.name), path.join(root, '.missing'));
  const file = await fs.open(image(damaged.name), 'r+');
  try { await file.write(Buffer.from('damaged'), 0, 7, 0); } finally { await file.close(); }
  assert.equal((await listDatabaseSnapshots(cfg)).find(i => i.name === damaged.name)?.verified, false);
  assert.ok((await listDatabaseSnapshots({ ...cfg })).every(i => !i.verified));
  assert.equal(await pruneAutoDatabaseSnapshots(cfg, 2), 0);
  const after = await listDatabaseSnapshots(cfg);
  assert.equal(after.find(i => i.name === damaged.name)?.status, 'invalid');
  assert.equal(after.find(i => i.name === missing.name)?.status, 'missing');
  assert.equal(after.find(i => i.name === oldest.name)?.verified, true);
  assert.equal(after.find(i => i.name === good.name)?.verified, true);
  await assert.rejects(deleteDatabaseSnapshot(cfg, damaged.name, damaged.revision!), /变更/);
  const valid = await take();
  assert.equal(await pruneAutoDatabaseSnapshots(cfg, 2), 1);
  const remaining = (await listDatabaseSnapshots(cfg)).map(i => i.name);
  assert.deepEqual(new Set(remaining), new Set([missing.name, damaged.name, good.name, valid.name, manual.name]));
  assert.equal(await pruneAutoDatabaseSnapshots(cfg, 0), 0);
  await fs.writeFile(path.join(root, good.name, 'unrelated'), 'keep');
  await assert.rejects(deleteDatabaseSnapshot(cfg, good.name, good.revision!), /变更/);
  assert.equal(await fs.readFile(path.join(root, good.name, 'unrelated'), 'utf8'), 'keep');
});

test('malformed manifests and links are visible as unavailable, never trusted or followed', async t => {
  const { cfg, db, root } = await fixture(t);
  const snap = await createDatabaseSnapshot(cfg, db);
  const directory = path.join(root, snap.name);
  const image = path.join(directory, 'lumina.db');
  const saved = path.join(root, 'saved');
  await fs.rename(image, saved);
  await fs.symlink(saved, image);
  assert.equal((await listDatabaseSnapshots(cfg))[0].status, 'invalid');
  await assert.rejects(cli('verify', directory), /校验失败/);
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ ...snap, createdAt: { bad: true } }));
  assert.equal((await verifyDatabaseSnapshots(cfg))[0].status, 'invalid');
  await assert.rejects(deleteDatabaseSnapshot(cfg, snap.name, snap.revision!), /变更/);
  assert.equal((await fs.stat(saved)).size, snap.sizeBytes);
});

test('startup retains a v2 recovery point, rehearses rollback and refuses unprotected upgrades', async t => {
  const { cfg, db, root, dataDir } = await fixture(t, false);
  assert.equal(await initializeProtectedSchema(cfg, db), undefined);
  db.exec("INSERT INTO family_albums(name,owner) VALUES('rollback',0);" +
    "INSERT INTO mobile_state(account,kind,item,payload,changed_ms) VALUES(0,'layout',0,'{}',10);" +
    'DROP INDEX idx_media_rating_pos; CREATE INDEX idx_media_quick_hash ON media(quick_hash); PRAGMA user_version=2');
  await fs.writeFile(root, 'not a directory');
  await assert.rejects(initializeProtectedSchema(cfg, db));
  assert.equal(getSchemaVersion(db), 2);
  await fs.unlink(root);
  const point = await initializeProtectedSchema(cfg, db);
  assert.ok(point?.verified);
  assert.equal(point.automatic, false);
  assert.equal(point.schemaVersion, 2);
  assert.equal(getSchemaVersion(db), CURRENT_SCHEMA_VERSION);
  assert.equal(await initializeProtectedSchema(cfg, db), undefined);
  assert.equal((await rehearseDatabaseRestore(cfg, point.name, point.revision!)).verified, true);
  assert.deepEqual(await fs.readdir(root), [point.name]);
  const restored = path.join(dataDir, 'old-version');
  await cli('restore', path.join(root, point.name), restored);
  const previous = openDatabase(path.join(restored, 'lumina.db'));
  try {
    for (const connection of [db, previous]) {
      assert.equal(connection.prepare('SELECT name FROM family_albums').get()?.name, 'rollback');
      assert.equal(connection.prepare('SELECT kind FROM mobile_state').get()?.kind, 'layout');
    }
    assert.equal(getSchemaVersion(previous), 2);
    assert.ok(previous.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_media_quick_hash'").get());
  } finally { previous.close(); }
  db.exec('PRAGMA user_version=999');
  await assert.rejects(initializeProtectedSchema(cfg, db), /高于当前程序/);
  assert.equal(getSchemaVersion(db), 999);
  assert.equal((await listDatabaseSnapshots(cfg)).length, 1);
});

test('automatic snapshot deadline survives short sessions and catches up after downtime', async t => {
  const { cfg, db } = await fixture(t);
  const old = process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS;
  t.after(() => {
    if (old === undefined) delete process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS;
    else process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS = old;
  });
  process.env.LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS = '24';
  const start = Date.UTC(2026, 0, 1);
  const hour = 3600_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  for (let i = 0; i < 3; i++) {
    const scheduler = startSnapshotSchedule(cfg, db, () => false);
    assert.equal(scheduler.status().nextDueAt, new Date(start + 24 * hour).toISOString());
    for (let j = 0; j < 8; j++) t.mock.timers.tick(hour);
    await scheduler.drain();
    scheduler.stop();
    assert.equal((await listDatabaseSnapshots(cfg)).length, i === 2 ? 1 : 0);
  }
  t.mock.timers.tick(25 * hour);
  const scheduler = startSnapshotSchedule(cfg, db, () => false);
  t.mock.timers.tick(1);
  await scheduler.drain();
  scheduler.stop();
  assert.equal((await listDatabaseSnapshots(cfg)).length, 2);
  assert.equal(scheduler.status().nextDueAt, new Date(Date.now() + 24 * hour).toISOString());

  // Simulate a missing snapshot directory and a temporarily busy ZIP job.
  const previous = path.join(cfg.backupsDir, 'offline');
  await fs.rename(getSnapshotsDir(cfg), previous);
  let busy = true;
  const recovery = startSnapshotSchedule(cfg, db, () => busy);
  t.mock.timers.tick(1);
  await recovery.drain();
  assert.equal((await listDatabaseSnapshots(cfg)).length, 0);
  busy = false;
  t.mock.timers.tick(60_000);
  await recovery.drain();
  recovery.stop();
  const replacement = await listDatabaseSnapshots(cfg);
  assert.equal(replacement.length, 1);
  assert.ok(replacement[0].verified);
  assert.equal((await fs.readdir(previous)).length, 2);
});

test('health separates 90-day iPhone receipt events from whole library and metadata protection', async t => {
  const { cfg, db } = await fixture(t);
  const now = Date.now();
  const insert = db.prepare('INSERT INTO transfer_history(recorded_at,source,device_id,device_name,user_name,status,imported,duplicates,errors,bytes,backup_verified) VALUES(?,?,1,1,1,?,0,0,0,0,?)');
  insert.run(now, 'iphone', 'success', 1);
  insert.run(now, 'iphone', 'success', 0);
  insert.run(now, 'iphone', 'partial', null);
  insert.run(now, 'web', 'success', 1);
  insert.run(now - 91 * 86400_000, 'iphone', 'success', 1);
  const health = await backupHealth(cfg, db, { intervalHours: 0, keep: 5, nextDueAt: null, lastFailure: null });
  assert.deepEqual(health.receipts, { verified: 1, pending: 1, failures: 1, lastVerifiedAt: now });
  assert.equal(health.originals.indexed, 0);
  assert.equal(health.storage.sameVolume, true);
  assert.equal(health.rehearsal, null);
});

test('snapshot operations reject overlap and preserve partial or unrelated files', async t => {
  const { cfg, db, root } = await fixture(t);
  const first = createDatabaseSnapshot(cfg, db, { automatic: true });
  await assert.rejects(createDatabaseSnapshot({ ...cfg }, db), { statusCode: 409 });
  await assert.rejects(verifyDatabaseSnapshots(cfg), { statusCode: 409 });
  const created = await first;
  const partial = path.join(root, '.snapshot-interrupted.tmp');
  await fs.mkdir(partial);
  await fs.writeFile(path.join(partial, 'lumina.db'), 'pending');
  const incomplete = path.join(root, 'snapshot-no-manifest-auto');
  await fs.mkdir(incomplete);
  await fs.writeFile(path.join(incomplete, 'lumina.db'), 'partial');
  const listing = await verifyDatabaseSnapshots(cfg);
  assert.equal(listing.length, 2);
  assert.equal(listing.find(i => i.name === path.basename(incomplete))?.status, 'missing');
  assert.equal(await pruneAutoDatabaseSnapshots(cfg, 1), 0);
  await assert.rejects(deleteDatabaseSnapshot(cfg, created.name, created.revision!, () => {
    throw Object.assign(new Error('expired'), { statusCode: 403 });
  }), { statusCode: 403 });
  assert.equal(await fs.readFile(path.join(partial, 'lumina.db'), 'utf8'), 'pending');
  assert.equal(await fs.readFile(path.join(incomplete, 'lumina.db'), 'utf8'), 'partial');
  await cli('verify', path.join(root, created.name));
});
