import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { rootAvailable, rootIdentity, scanRootIdentity } from '../src/media/libraryRoots.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';

after(() => exiftool.end());

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-scan-root-')));
  const library = path.join(root, 'library');
  await fs.mkdir(library);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const manager = new ScanManager(db, cfg);
  t.after(async () => {
    await manager.stopAll();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO libraries (id,name,root_path,created_at) VALUES (1,'Photos',?,'now')").run(library);
  return { root, library, db, manager };
}

test('a cold scan identifies the volume without blocking the macOS request loop on stat or diskutil', async t => {
  const { library, db, manager } = await fixture(t);
  const blocking = t.mock.method(childProcess, 'execFileSync');
  syncBuiltinESMExports();
  try {
    await manager.queueLibraryScan(1);
    if (process.platform === 'darwin') {
      const probes = blocking.mock.calls.map(c => c.arguments[0])
        .filter(file => file === '/usr/bin/stat' || file === '/usr/sbin/diskutil');
      assert.deepEqual(probes, []);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const identity = db.prepare('SELECT root_identity FROM libraries WHERE id=1').get()!.root_identity;
  assert.ok(identity);
  assert.equal(identity, rootIdentity(library));
  assert.equal(rootAvailable(library, identity), true);
  await fs.rename(library, library + '.original');
  await fs.mkdir(library);
  assert.equal(rootAvailable(library, identity), false);
});

test('an async volume probe rejects a replaced directory and an obsolete library registration',
  { skip: process.platform !== 'darwin' }, async t => {
    const { library, db, manager } = await fixture(t);
    const originalStat = fs.stat.bind(fs);
    const substitute = library + '.other';
    await fs.mkdir(substitute);
    let change = 'replace';
    t.mock.method(fs, 'stat', async (...args: Parameters<typeof fs.stat>) => {
      const info = await originalStat(...args);
      if (args[0] === library && change === 'replace') {
        await fs.rename(library, library + '.original');
        await fs.mkdir(library);
        change = 'register';
      } else if (args[0] === library && change === 'register') {
        db.prepare('UPDATE libraries SET root_path=? WHERE id=1').run(substitute);
        change = 'done';
      }
      return info;
    });
    assert.equal(await scanRootIdentity(library), null);
    await manager.queueLibraryScan(1);
    const entry = db.prepare('SELECT root_path,root_identity FROM libraries WHERE id=1').get()!;
    assert.equal(change, 'done');
    assert.equal(entry.root_path, substitute);
    assert.equal(entry.root_identity, null);
  });

test('one timeline read can defer scans only until its original deadline', async t => {
  const { manager } = await fixture(t);
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let finish!: () => void;
    const read = new Promise<void>(resolve => { finish = resolve; });
    let released = false;
    const priority = manager.prioritizeTimelineRead(read);
    void Promise.resolve(priority).then(() => { released = true; });
    await tick(210);
    assert.equal(released, false, 'a busy reader can finish just after 200ms');
    assert.equal(manager.prioritizeTimelineRead(read), priority);
    await tick(40);
    assert.equal(released, true, 'a stalled read must release the writer');
    assert.equal(manager.prioritizeTimelineRead(read), priority, 'repeated requests cannot reset that deadline');
    finish();
    await tick(0);

    const next = manager.prioritizeTimelineRead(Promise.resolve());
    assert.notEqual(next, priority);
    await next;
    const failed = manager.prioritizeTimelineRead(Promise.reject(new Error('simulated read failure')));
    assert.notEqual(failed, next);
    await failed;
  } finally {
    t.mock.timers.reset();
  }
});

test('a real scan commits without subscribing again to an expired timeline read', { timeout: 15_000 }, async t => {
  const { library, db, manager } = await fixture(t);
  const file = path.join(library, 'new.jpg');
  await sharp({ create: { width: 32, height: 24, channels: 3, background: 'blue' } }).jpeg().toFile(file);
  let finish!: () => void;
  const stalled = new Promise<void>(resolve => { finish = resolve; });
  const subscriptions = t.mock.method(stalled, 'then');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const window = manager.prioritizeTimelineRead(stalled);
    t.mock.timers.tick(250);
    await window;
  } finally {
    t.mock.timers.reset();
  }
  const original = subscriptions.mock.callCount();
  try {
    await manager.queueLibraryScan(1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()!.n, 1);
    assert.equal(subscriptions.mock.callCount(), original, 'committing must not wait for the same job again');
  } finally {
    finish();
  }
});

test('a slow last file check cannot hold the timeline until the scan completes', {timeout: 15_000}, async t => {
  const { library, db, manager } = await fixture(t);
  const file = path.join(library, 'sample.jpg');
  await sharp({create: { width: 32, height: 24, channels: 3, background: 'teal' }}).jpeg().toFile(file);
  const lstat = fs.lstat.bind(fs);
  let releasedBeforeWrite = false;
  let sharedWindow = false;
  let expired = false;
  t.mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
    const info = await lstat(...args);
    if (args[0] === file) {
      const pending = manager.pendingTimelineCommit;
      if (pending) {
        sharedWindow = manager.pendingTimelineCommit === pending;
        await pending;
        expired = !manager.pendingTimelineCommit;
        releasedBeforeWrite = db.prepare('SELECT COUNT(*) AS n FROM media').get()!.n === 0;
      }
    }
    return info;
  });
  assert.equal(manager.pendingTimelineCommit, undefined);
  await manager.queueLibraryScan(1);
  assert.equal(releasedBeforeWrite, true);
  assert.equal(sharedWindow, true, 'concurrent readers should only start one timer');
  assert.equal(expired, true, 'later reads should not pay another timeout for a stalled volume');
  assert.equal(manager.pendingTimelineCommit, undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()!.n, 1);
});
