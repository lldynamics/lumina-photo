import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/exifTool.js';
import { transferMediaFiles } from '../src/media/fileTransfer.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { ScanManager } from '../src/media/scanner.js';
import { diskSpace, isDiskFull, DISK_RESERVE as GiB } from '../src/services/diskSpace.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { buildApp } from './fixtures/ownerApp.js';

after(() => exiftool.end());

function simulate(t: TestContext) {
  const volume = { free: 2 * GiB, failed: false, directory: '' };
  t.mock.method(fs, 'statfs', async (directory: string, opts?: { bigint?: boolean }) => {
    const other = volume.directory && directory !== volume.directory;
    if (!other && volume.failed) throw new Error('unavailable');
    const free = other ? 4 * GiB : volume.free;
    return opts?.bigint ? { bavail: BigInt(free), bsize: 1n } : { bavail: free, bsize: 1 };
  });
  return volume;
}

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-space-'));
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, adminPasscodeEnv: null });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const lan = new LanDiscoveryService();
  const app = await buildApp(cfg, db, scanner, lan);
  t.after(async () => {
    await scanner.stopAll();
    lan.stop();
    await app.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, cfg, db, scanner, app, space: diskSpace(cfg) };
}

test('monitor publishes transitions only and requires confirmed headroom to resume', async t => {
  const cfg = createConfig({ dataDir: os.tmpdir() });
  const volume = simulate(t);
  const space = diskSpace(cfg);
  assert.equal(diskSpace({ ...cfg }, cfg), space);
  const seen: string[] = [];
  const off = space.subscribe(level => seen.push(level));
  volume.directory = cfg.tmpDir;
  for (const free of [2 * GiB, 2 * GiB - 1, GiB, GiB - 1, 1.25 * GiB - 1]) {
    volume.free = free;
    await space.check(true);
  }
  assert.equal(space.blocked, true);
  volume.failed = true;
  assert.equal(await space.check(true), 'blocked');
  assert.equal(await space.wait(() => true), false);
  volume.failed = false;
  volume.free = 1.25 * GiB;
  assert.equal(await space.check(true), 'warning');
  assert.equal(await space.wait(() => false), true);
  volume.free = 2 * GiB;
  await space.check(true);
  off();
  volume.failed = true;
  assert.equal(await space.check(true), 'unknown');
  assert.deepEqual(seen, ['unknown', 'ok', 'warning', 'blocked', 'warning', 'ok']);
});

test('low space protects mutations, retains reads and cancellation, and resumes without replay', async t => {
  const { db, app, space, cfg } = await fixture(t);
  const volume = simulate(t);
  volume.directory = cfg.tmpDir;
  volume.free = GiB - 1;
  const create = () => app.inject({ method: 'POST', url: '/api/albums', payload: { name: 'trip' } });
  assert.equal((await create()).statusCode, 507);
  assert.equal((await app.inject('/api/system/info')).json().diskLevel, 'blocked');
  assert.equal((await app.inject('/api/timeline/skeleton')).statusCode, 200);
  const preview = await app.inject({ method: 'POST', url: '/api/media/purge/preview', payload: { mediaIds: 'all_trashed' } });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().count, 0);
  const datePreview = await app.inject({ method: 'POST', url: '/api/media/batch-date/preview', payload: { mediaIds: [] } });
  assert.equal(datePreview.statusCode, 400);
  assert.match(datePreview.json().error, /所选项目/);
  assert.equal((await app.inject({ method: 'POST', url: '/api/media/batch-date', payload: {} })).statusCode, 507);
  const check = await app.inject({ method: 'POST', url: '/api/import/check-duplicates', payload: { items: Array(501).fill({}) } });
  assert.equal(check.statusCode, 400);
  assert.match(check.json().error, /500/);
  assert.equal((await app.inject({ method: 'POST', url: '/api/media/purge', payload: {} })).statusCode, 507);
  assert.equal((await app.inject({ method: 'POST', url: '/api/backup/cancel' })).statusCode, 200);
  volume.free = GiB;
  assert.equal((await create()).statusCode, 507);
  volume.free = 1.25 * GiB;
  await space.check(true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM albums').get()?.n, 0);
  assert.equal((await create()).statusCode, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM albums').get()?.n, 1);
});

test('read-only selection POSTs finish while another SQLite writer holds the lock', async t => {
  const { db, cfg, app, root } = await fixture(t);
  const library = path.join(root, 'library');
  await fs.mkdir(library);
  db.prepare("INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (1,'test',?,?,'')").run(library, rootIdentity(library));
  const date = '2026-01-01T12:00:00Z';
  db.prepare(`INSERT INTO media (id, library_id, rel_path, folder_path, filename, ext, media_type, mime_type, file_size,
    mtime_ms, taken_at, taken_at_ts, month_bucket, day_bucket, created_at, updated_at)
    VALUES (1,1,'one.jpg','','one.jpg','jpg','photo','image/jpeg',10,1,?,?,'2026-01','2026-01-01',?,?)`)
    .run(date, Date.parse(date), date, date);
  const writer = openDatabase(cfg.dbPath);
  try {
    writer.exec('BEGIN IMMEDIATE');
    const check = await app.inject({ method: 'POST', url: '/api/import/check-duplicates', payload: { libraryId: 1, items: [] } });
    assert.equal(check.statusCode, 200, check.body);
    assert.deepEqual(check.json().duplicates, []);
    const preview = await app.inject({ method: 'POST', url: '/api/media/purge/preview', payload: { mediaIds: 'all_trashed' } });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().count, 0);
    const dates = await app.inject({ method: 'POST', url: '/api/media/batch-date/preview', payload: { mediaIds: [1] } });
    assert.equal(dates.statusCode, 200, dates.body);
    assert.equal(dates.json().sampleItem.id, 1);
  } finally {
    writer.close();
  }
});

test('disk-full errors engage protection immediately even if free space is stale', async t => {
  const { app, space } = await fixture(t);
  const volume = simulate(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert(isDiskFull({ code: 'EDQUOT' }));
  assert(isDiskFull({ code: 'ERR_SQLITE_ERROR', errcode: 13 }));
  assert(!isDiskFull({ code: 'ERR_SQLITE_ERROR', errcode: 10 }));
  app.get('/api/test-full', { config: { minRole: 'admin' } }, () => { throw Object.assign(new Error('fixture'), { code: 'ENOSPC' }); });
  assert.equal((await app.inject('/api/test-full')).statusCode, 507);
  assert.equal(await space.check(true), 'blocked');
  now += 10_001;
  assert.equal(await space.check(true), 'ok');
  volume.free = GiB;
  assert.equal((await app.inject({ method: 'POST', url: '/api/backup/create' })).statusCode, 507);
  assert.equal(space.blocked, false);
});

test('deferred scans rediscover source once and never replay a manual side effect', async t => {
  const { root, db, scanner, space, app } = await fixture(t);
  const library = path.join(root, 'library');
  await fs.mkdir(library);
  const original = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const file = path.join(library, 'test.jpg');
  await fs.writeFile(file, original);
  db.prepare('INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (1,?,?,?,?)')
    .run('fixture', library, rootIdentity(library), new Date().toISOString());
  const volume = simulate(t);
  volume.free = 0;
  await space.check(true);
  const beforeScan = t.mock.fn(() => true);
  await scanner.queueLibraryScan(1, { beforeScan });
  await scanner.queueLibraryScan(1);
  await scanner.processPendingThumbnails();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n, 0);
  volume.free = 2 * GiB;
  await space.check(true);
  await scanner.queueLibraryScan(0); // drain queued work
  await scanner.processPendingThumbnails();
  assert.equal(beforeScan.mock.callCount(), 0);
  assert.deepEqual(db.prepare('SELECT filename FROM media').all().map(x => x.filename), ['test.jpg']);
  assert.equal(db.prepare('SELECT thumb_ready FROM media').get()?.thumb_ready, 1);
  volume.free = 0;
  await space.check(true);
  const id = db.prepare('SELECT id FROM media').get()?.id;
  assert.equal((await app.inject(`/api/media/${id}/thumb/sm`)).statusCode, 200);
  assert.equal((await app.inject(`/api/media/${id}/thumb/lg`)).statusCode, 507);
  assert.deepEqual((await app.inject(`/api/media/${id}/original`)).rawPayload, original);
  assert.deepEqual(await fs.readFile(file), original);
});

test('a live pair must fit together on the destination before moving either source', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-pair-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const photo = path.join(root, 'live.jpg'), video = path.join(root, 'live.mov'), target = path.join(root, 'out');
  await fs.mkdir(target);
  await fs.writeFile(photo, 'jpg');
  await fs.writeFile(video, 'mov');
  const volume = simulate(t);
  volume.directory = target;
  volume.free = GiB + 5;
  const record = t.mock.fn(async () => {});
  await assert.rejects(transferMediaFiles(photo, video, target, 'live.jpg', 'move', record), { statusCode: 507 });
  assert.equal(record.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(target), []);
  assert.equal(await fs.readFile(photo, 'utf8'), 'jpg');
  assert.equal(await fs.readFile(video, 'utf8'), 'mov');
});

test('multipart returns committed receipts on 507 and retrying only unfinished files keeps each original once', async t => {
  const { root, db, app } = await fixture(t);
  const library = path.join(root, 'target');
  await fs.mkdir(library);
  db.prepare("INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (1,'test',?,?,'')").run(library, rootIdentity(library));
  const jpeg = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const upload = async (names: string[]) => {
    const form = new FormData();
    form.append('libraryId', '1');
    form.append('skipDuplicates', '0');
    for (const name of names) form.append('files', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), name);
    const body = new Response(form);
    return app.inject({
      method: 'POST', url: '/api/import/upload',
      payload: Buffer.from(await body.arrayBuffer()), headers: { 'content-type': body.headers.get('content-type')! },
    });
  };
  // Identical hashes serialize the copies. Simulate a full target after the first commit.
  const statfs = fs.statfs;
  const mock = t.mock.method(fs, 'statfs', async (dir: string, options?: { bigint?: boolean }) => {
    if (dir === library && db.prepare('SELECT id FROM media LIMIT 1').get()) {
      return options?.bigint ? { bavail: 0n, bsize: 1n } : { bavail: 0, bsize: 1 };
    }
    return statfs(dir, options);
  });
  const names = ['file-b.jpg', 'file-a.jpg', 'file-c.jpg'];
  const partial = await upload(names);
  assert.equal(partial.statusCode, 507, partial.body);
  const { partialResult } = partial.json();
  assert.equal(partialResult?.importedCount, 1, partial.body);
  assert.equal(partialResult.errorCount, 2);
  const status = partialResult.fileResults.map((row: { status: string }) => row.status);
  assert.equal(status.filter((s: string) => s === 'imported').length, 1);
  assert.equal(status.filter((s: string) => s === 'failed').length, 2);
  const completed = names.filter((_, i) => status[i] === 'imported');
  assert.deepEqual(await fs.readdir(library), completed);
  assert.equal(db.prepare("SELECT status FROM transfer_history WHERE source='web'").get()?.status, 'partial');
  mock.mock.restore();
  const retry = await upload(names.filter((_, i) => status[i] === 'failed'));
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().importedCount, 2);
  assert.deepEqual((await fs.readdir(library)).sort(), names.sort());
  for (const file of names) assert.deepEqual(await fs.readFile(path.join(library, file)), jpeg);
});

test('SQLite full rolls back the write and blocks the next mutation', async t => {
  const { db, app, space } = await fixture(t);
  db.exec('CREATE TABLE filled (bytes BLOB)');
  const pages = Number(db.prepare('PRAGMA page_count').get()?.page_count);
  db.exec(`PRAGMA max_page_count = ${pages}`);
  app.post('/api/test-write', { config: { minRole: 'admin' } }, () => db.prepare('INSERT INTO filled VALUES (zeroblob(8388608))').run());
  assert.equal((await app.inject({ method: 'POST', url: '/api/test-write' })).statusCode, 507);
  assert.equal(space.blocked, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM filled').get()?.n, 0);
  assert.equal((await app.inject({ method: 'POST', url: '/api/albums', payload: { name: 'blocked' } })).statusCode, 507);
});

test('authenticated event stream reflects the initial state, warning, pause and recovery', async t => {
  const { app, cfg, space } = await fixture(t);
  const volume = simulate(t);
  await space.check(true);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const owner = (await fs.readFile(path.join(cfg.dataDir, '.owner-access'), 'utf8')).trim();
  const response = await fetch(address + '/api/system/events', {
    headers: { 'x-lumina-local-owner': owner }, signal: AbortSignal.timeout(8000),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let data = '';
    for (const [free, expected] of [[2 * GiB, 'ok'], [GiB, 'warning'], [0, 'blocked'], [2 * GiB, 'ok']] as const) {
      volume.free = free;
      await space.check(true);
      while (!data.includes('event: disk\ndata:') || !data.split('event: disk\ndata:')[1].includes('\n\n')) {
        const next = await reader.read();
        assert(!next.done);
        data += next.value;
      }
      const event = data.split('event: disk\ndata:')[1];
      assert.equal(JSON.parse(event.split('\n')[0]), expected);
      data = event.slice(event.indexOf('\n\n') + 2);
    }
  } finally {
    await reader.cancel();
  }
});

test('a full external library preserves uploaded chunks and retry imports exactly once', async t => {
  const { root, cfg, app, db, space } = await fixture(t);
  const library = await fs.realpath(await fs.mkdtemp(path.join(root, 'external-')));
  db.prepare('INSERT INTO libraries (id,name,root_path,root_identity,created_at) VALUES (1,?,?,?,?)')
    .run('fixture', library, rootIdentity(library), new Date().toISOString());
  const original = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const init = await app.inject({ method: 'POST', url: '/api/import/chunked/init',
    payload: { libraryId: 1, filename: 'test.jpg', fileSize: original.length, organizeByMonth: false } });
  assert.equal(init.statusCode, 200);
  const { uploadId } = init.json();
  const url = '/api/import/chunked/' + uploadId;
  const put = await app.inject({ method: 'PUT', url: url + '/0', headers: { 'content-type': 'application/octet-stream' }, payload: original });
  assert.equal(put.statusCode, 200);
  const volume = simulate(t);
  volume.directory = library;
  volume.free = GiB + original.length - 1;
  const complete = () => app.inject({ method: 'POST', url: url + '/complete', payload: { operationId: '1234567890abcdef1234567890abcdef' } });
  assert.equal((await complete()).statusCode, 507);
  assert.equal(space.blocked, false);
  assert.deepEqual(await fs.readdir(library), []);
  assert.deepEqual(await fs.readFile(path.join(cfg.tmpDir, 'chunks', uploadId, 'chunk_0.part')), original);
  volume.free = 2 * GiB;
  const result = await complete();
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().importedCount, 1);
  assert.deepEqual((await complete()).json(), result.json());
  assert.deepEqual(await fs.readFile(path.join(library, 'test.jpg')), original);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n, 1);
});
