import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { AutoIngestManager } from '../src/media/autoIngest.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { TRANSFER_QUEUE, watchIgnored } from '../src/media/transferIngest.js';

after(() => exiftool.end());

test('iPhone handoff correlates the imported object, adds nested albums, and acknowledges metadata-only updates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lumina-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = join(root, 'Library');
  const inbox = join(root, 'Inbox');
  const queue = join(inbox, TRANSFER_QUEUE);
  const acks = join(queue, 'acks');
  await mkdir(library);
  await mkdir(acks, { recursive: true });
  const cfg = createConfig({ dataDir: join(root, 'db'), port: 0 });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const scanner = new ScanManager(db, cfg);
  const manager = new AutoIngestManager(db, cfg, scanner, { minFileAgeMs: 0 });
  t.after(async () => { await manager.stopAll(); await scanner.stopAll(); db.close(); });
  db.prepare(`INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Library',?,?,?)`)
    .run(library, rootIdentity(library), new Date().toISOString());
  const watcher = manager.createWatcher({ targetLibraryId: 1, sourcePath: inbox, enabled: false, structureMode: 'flat' });
  const photo = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const sha256 = createHash('sha256').update(photo).digest('hex');
  const receiptId = createHash('sha256').update('photo').digest('hex');
  const file = 'IMG_2222.jpg';
  const unit = { role: 'photo', sha256, bytes: photo.length };
  async function enqueue(albumPaths: string[], attributes = {}, receipt = receiptId) {
    const requestId = randomUUID();
    const name = receipt + '-' + requestId + '.json';
    const manifest = {
      receiptId: receipt, requestId, deviceId: 'phone-id', deviceName: 'Fixture', favorite: true, syntheticOnly: true,
      backupVerified: true, albumPaths, resources: [unit], exportedPaths: [file], ...attributes,
    };
    assert.equal(watchIgnored(inbox, join(queue, name)), false);
    assert.equal(watchIgnored(inbox, join(acks, name)), true);
    await writeFile(join(queue, name), JSON.stringify(manifest));
    return name;
  }
  const ack = async (name: string) => JSON.parse(await readFile(join(acks, name), 'utf8')).ingestStatus;
  await writeFile(join(inbox, file), photo);
  const first = await enqueue(['家庭/旅行', '家庭/精选']);
  const imported = await manager.runWatcherNow(watcher.id);
  assert.equal(imported.importedCount, 1);
  assert.equal(imported.errorCount, 0, imported.errors.join(' '));
  assert.equal(await ack(first), 'imported');
  assert.equal(db.prepare('SELECT is_favorite FROM media').get()?.is_favorite, 1);
  const albums = () => db.prepare(`SELECT a.name FROM albums a JOIN album_media am ON am.album_id=a.id
     JOIN albums p ON p.id=a.parent_id WHERE p.name='家庭' ORDER BY a.name`).all().map(x => x.name);
  assert.deepEqual(albums(), ['旅行','精选'].sort());
  const history = () => db.prepare("SELECT * FROM transfer_history WHERE source='iphone' AND device_id='phone-id'").all();
  assert.equal(history().length, 1);
  assert.equal(history()[0].backup_verified, 0, 'test receipt must not claim a real secondary backup');

  const update = await enqueue(['家庭/旅行','家庭/精选','家庭/节日']);
  assert.equal((await manager.runWatcherNow(watcher.id)).importedCount, 0);
  assert.equal(await ack(update), 'imported');
  assert.deepEqual(albums(), ['旅行','精选','节日'].sort());
  assert.equal(history().length, 1, 'a metadata update must not add a second history row');
  assert.deepEqual(await readdir(queue), ['acks']);

  await t.test('a metadata-only request must not confirm a missing or replaced original', async () => {
    const original = join(library, file);
    const saved = join(root, 'original.jpg');
    await rename(original, saved);
    const states: string[] = [];
    try {
      for (const replaced of [false, true]) {
        if (replaced) await writeFile(original, Buffer.alloc(photo.length));
        const stale = await enqueue(['家庭/已失效']);
        await manager.runWatcherNow(watcher.id);
        states.push(await ack(stale));
      }
    } finally {
      await rename(saved, original);
    }
    assert.deepEqual(states, ['failed', 'failed']);
    assert.deepEqual(albums(), ['旅行','精选','节日'].sort());
  });

  const wrong = await enqueue(['家庭/错误'], { resources:[{ ...unit, sha256:'a'.repeat(64) }] });
  assert.equal((await manager.runWatcherNow(watcher.id)).errorCount, 1);
  assert.equal(await ack(wrong), 'failed');
  assert.deepEqual(albums(), ['旅行','精选','节日'].sort());

  const duplicate = await enqueue(['家庭/纪念'], { deviceId:'other' });
  await writeFile(join(inbox, file), photo);
  const result = await manager.runWatcherNow(watcher.id);
  assert.equal(result.duplicateCount, 1);
  assert.equal(await ack(duplicate), 'duplicate');
  assert.equal(db.prepare('SELECT count(*) AS count FROM media').get()?.count, 1);
  assert.deepEqual(albums(), ['旅行','精选','节日','纪念'].sort());

  await t.test('a new phone request still receives its acknowledgement if the acknowledgement directory is absent', async () => {
    await rename(acks, join(root, 'previous-acks'));
    const other = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'blue' } }).jpeg().toBuffer();
    const otherName = 'IMG_3333.jpg';
    await writeFile(join(inbox, otherName), other);
    const request = await enqueue(['家庭/新照片'], {
      exportedPaths: [otherName],
      resources: [{ ...unit, bytes: other.length, sha256: createHash('sha256').update(other).digest('hex') }],
    }, createHash('sha256').update('other').digest('hex'));
    await writeFile(acks, 'Directory not available');
    await assert.rejects(manager.runWatcherNow(watcher.id), /回执目录不可用/);
    assert.deepEqual(await readFile(join(inbox, otherName)), other);
    await rename(acks, join(root, 'obstruction'));
    const next = await manager.runWatcherNow(watcher.id);
    assert.equal(next.importedCount, 1);
    assert.equal(await ack(request), 'imported');
    assert.deepEqual(await readdir(queue), ['acks']);
    assert.ok(albums().includes('新照片'));
  });

  await t.test('a failed album update can be retried after a phone original has already been moved', async () => {
    const name = 'IMG_4444.jpg';
    const image = await sharp({ create: { width: 60, height: 42, channels: 3, background: 'yellow' } }).jpeg().toBuffer();
    const receipt = createHash('sha256').update('retry').digest('hex');
    const request = () => enqueue(['家庭/稍后同步', '家庭/暂不可用'], {
      exportedPaths: [name],
      resources: [{ ...unit, bytes: image.length, sha256: createHash('sha256').update(image).digest('hex') }],
    }, receipt);
    await writeFile(join(inbox, name), image);
    const first = await request();
    db.exec(`CREATE TEMP TRIGGER reject_album BEFORE INSERT ON albums WHEN NEW.name='暂不可用'
      BEGIN SELECT RAISE(ABORT, 'album temporarily unavailable'); END`);
    try {
      const failed = await manager.runWatcherNow(watcher.id);
      assert.equal(failed.importedCount, 1);
      assert.equal(failed.errorCount, 1);
      assert.equal(await ack(first), 'failed');
      assert.ok(!albums().includes('稍后同步'));
    } finally {
      db.exec('DROP TRIGGER reject_album');
    }
    assert.deepEqual(await readFile(join(library, name)), image);
    assert.ok(!(await readdir(inbox)).includes(name));
    const retry = await request();
    const result = await manager.runWatcherNow(watcher.id);
    assert.equal(result.importedCount, 0);
    assert.equal(await ack(retry), 'imported');
    assert.equal(result.errorCount, 0);
    assert.ok(albums().includes('稍后同步') && albums().includes('暂不可用'));
    assert.equal(db.prepare('SELECT count(*) AS n FROM media WHERE filename=?').get(name)?.n, 1);
  });
});
