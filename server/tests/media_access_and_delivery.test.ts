import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsPromises, { mkdtemp, mkdir, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Readable } from 'node:stream';
import { AiManager } from '../src/ai/aiManager.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { catalogRevision, initCatalogRevisions } from '../src/db/catalogRevisions.js';
import { cloneMediaRow, getOnThisDayMemoriesWithFallback, getTimelineSkeleton, syncMediaFts } from '../src/db/queries.js';
import { SkeletonReader } from '../src/db/skeletonReader.js';
import { buildUnlockCookieValue, folderPrivacyKey, parseUnlockedFolderKeys, revokeFolderUnlocks } from '../src/media/folderPrivacy.js';
import { privacyCaseFold } from '../src/db/privacyCaseFold.js';
import { extractClientIp, getOrCreateHmacSecret } from '../src/services/cryptoAuth.js';
import { openSseStream } from '../src/routes/routeUtils.js';
import { ScanManager } from '../src/media/scanner.js';
import { exiftool, extractMediaMetadata } from '../src/media/metadata.js';
import { buildVideoTranscodeArgs, extractVideoPoster, FFMPEG_BIN, streamVideoRange } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { decodeThumbBatchBinary, decodeTimelineSkeletonBinary, encodeTimelineSkeletonBinary } from '../src/timelineBinary.js';
import { localExportDestination } from '../src/exportSelection.js';
import { buildApp } from './fixtures/ownerApp.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-v8-'));
  const lib = path.join(root, 'library');
  await mkdir(lib);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root], corsOrigins: ['https://viewer.example'] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  db.prepare("INSERT INTO libraries (id,name,root_path,created_at) VALUES (1,'Lib',?,'now')").run(lib);
  db.exec("INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type," +
    "file_size,live_photo_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at) " +
    "VALUES (20001,1,'travel.jpg','','travel.jpg','jpg','photo','image/jpeg',10,20,1,'2025-12-31',1,'2025-12','2025-12-31','now','now')");
  syncMediaFts(db, 20001);
  const scanner = new ScanManager(db, cfg);
  const app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  t.after(async () => {
    await app.close();
    await scanner.stopAll();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, lib, cfg, db, app };
}

test('video decoders allow only single-file containers and accept ordinary local video', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-video-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const ext of ['mp4', 'mkv', 'avi', 'ts']) {
    const inputFile = path.join(root, 'test.' + ext);
    const out = inputFile + '.jpg';
    execFileSync(FFMPEG_BIN, ['-v','error','-f','lavfi','-i','color=s=64x64:r=25','-t','2','-c:v','mpeg2video',inputFile]);
    await extractVideoPoster(inputFile, out, 600, { libraryRoot: root });
    assert.ok((await stat(out)).size > 0);
  }
  // A valid image is not a video container, even when a video decoder can inspect it.
  await assert.rejects(extractVideoPoster(path.join(root, 'test.mp4.jpg'), path.join(root, 'still.jpg'), null, { libraryRoot: root }));
  for (const mode of ['file', 'stream'] as const) {
    const args = buildVideoTranscodeArgs({ inputFile: '/movie.mov', outputFile: 'out.mp4', mode, encoder: null });
    const input = args.slice(0, args.indexOf('-i'));
    assert.equal(input[input.indexOf('-protocol_whitelist') + 1], 'file');
    assert.deepEqual(input[input.indexOf('-format_whitelist') + 1].split(','), ['mov','mp4','m4a','3gp','3g2','mj2','matroska','webm','avi','mpegts']);
  }
});

test('invalid upload names are rejected before allocating upload state', async t => {
  const { app } = await fixture(t);
  const init = (filename: string) => app.inject({ method: 'POST', url: '/api/import/chunked/init', payload: { filename, libraryId: 1, fileSize: 5 } });
  assert.equal((await init('相片.jpg')).statusCode, 200);
  for (const name of ['a\0b.jpg', '.\0.', 'x\r.jpg', '.hidden.jpg']) assert.equal((await init(name)).statusCode, 400);
});

test('invalid filter strings never reach MATCH or poison saved searches', async t => {
  const { app, db } = await fixture(t);
  assert.equal(getTimelineSkeleton(db, { search: 'travel' }, 10).header.totalCount, 1);
  for (const term of ['a\0b', '\0', 'tra\0vel']) assert.equal(getTimelineSkeleton(db, { search: term }, 10).header.totalCount, 0);
  for (const filter of [{ search: 'a\0b' }, { folderPath: 'a\0b' }, { folderPath: 'a\nb' }]) {
    const res = await app.inject({ method: 'POST', url: '/api/smart-albums', payload: { name: 'bad', filter } });
    assert.equal(res.statusCode, 400, res.body);
    db.prepare("INSERT INTO smart_albums (name,filter_json,sort_order,created_at,updated_at) VALUES ('old',?,1,'now','now')").run(JSON.stringify(filter));
  }
  db.exec("INSERT INTO folder_privacy (library_id,folder_path,lock_passcode_hash,updated_at) VALUES(1,'other','fixture','now')");
  const albums = await app.inject('/api/smart-albums');
  assert.equal(albums.statusCode, 200);
  assert.equal(albums.json().smartAlbums.some((a: { name: string }) => a.name === 'old'), false);
  const badId = db.prepare("SELECT id FROM smart_albums WHERE name='old'").get()!.id;
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/smart-albums/' + String(badId) })).statusCode, 200);
  assert.equal((await app.inject('/api/timeline/skeleton?search=travel')).statusCode, 200);
});

test('worker matches live-pair size filters and survives a failed query', async t => {
  const { db } = await fixture(t);
  const reader = new SkeletonReader(db);
  try {
    const compare = async (filter: { minFileSizeBytes?: number; maxFileSizeBytes?: number }) => {
      const expected = getTimelineSkeleton(db, filter, 20);
      const actual = await reader.read(JSON.stringify(filter), filter, 20, 'month');
      assert.deepEqual(actual, Buffer.from(encodeTimelineSkeletonBinary(expected.header, expected.ids, expected.ratios)));
    };
    await compare({});
    await compare({ minFileSizeBytes: 30 });
    await compare({ maxFileSizeBytes: 29 });
    db.exec('ALTER TABLE media RENAME TO temporarily_unavailable');
    assert.equal(await reader.read('missing', {}, 20, 'month'), null);
    db.exec('ALTER TABLE temporarily_unavailable RENAME TO media');
    await compare({});
  } finally { await reader.close(); }
});

test('schema upgrades replace stale media triggers and cover all wall sort and size fields', async t => {
  const { db } = await fixture(t);
  db.exec('DROP TRIGGER lumina_catalog_media_UPDATE; CREATE TRIGGER lumina_catalog_media_UPDATE AFTER UPDATE ON media BEGIN SELECT 1; END;');
  initCatalogRevisions(db);
  for (const field of ['mtime_ms','taken_at','created_at','live_photo_size']) {
    const before = catalogRevision(db, ['media']);
    db.exec("UPDATE media SET " + field + " = 42");
    assert.notEqual(catalogRevision(db, ['media']), before, field);
  }
});

test('private album ancestors and descendants constrain mutations and saved filters', async t => {
  const { db, app } = await fixture(t);
  db.exec(`
    INSERT INTO albums (id,name,parent_id,created_at,updated_at) VALUES (1,'top',NULL,'now','now'),(2,'mid',1,'now','now'),(3,'leaf',2,'now','now'),(4,'public',NULL,'now','now'),(5,'empty sibling',1,'now','now');
    INSERT INTO album_media VALUES (2,20001,'now');
    INSERT INTO smart_albums (name,filter_json,created_at,updated_at) VALUES ('via leaf','{"albumId":3}','now','now');
    INSERT INTO folder_privacy (library_id,folder_path,lock_passcode_hash,updated_at) VALUES (1,'','fixture','now');
  `);
  for (const id of [1,3,5]) {
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/albums/' + id, payload: { name: 'changed' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/smart-albums', payload: { name: 'new', filter: { albumId: id, includeSubAlbums: false } } })).statusCode, 403);
  }
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/albums/3' })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/albums/4', payload: { name: 'changed' } })).statusCode, 200);
  assert.equal((await app.inject('/api/smart-albums')).json().smartAlbums.some((a: { name: string }) => a.name === 'via leaf'), false);
});

test('tag subtrees are case sensitive, copies retain marks and index copied tags', async t => {
  const { app, db } = await fixture(t);
  db.exec(`
    INSERT INTO tags (id,path,created_at) VALUES (1,'Trip','now'),(2,'trip/holiday','now'),(3,'Trip/key','now');
    INSERT INTO media_tags (media_id,tag_id) VALUES (20001,2);
    UPDATE media SET manual_organized=1, is_organized=1;
  `);
  assert.equal(getTimelineSkeleton(db, { tagPath: 'Trip' }).header.totalCount, 0);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/tags/1' })).statusCode, 200);
  assert.equal(db.prepare('SELECT group_concat(path) AS p FROM tags').get()?.p, 'trip/holiday');
  const id = cloneMediaRow(db, db.prepare('SELECT * FROM media').get()!, {
    libraryId: 1, filename: 'copy.jpg', relPath: 'copy.jpg', folderPath: '', fileSize: 10, mtimeMs: 1,
  }, { copyTagsFromId: 20001, syncFts: true });
  assert.equal(db.prepare('SELECT manual_organized FROM media WHERE id=?').get(id)?.manual_organized, 1);
  assert.ok(getTimelineSkeleton(db, { search: 'holiday' }).ids.includes(id));
});

test('early January memories exclude the immediate past December', async t => {
  const { db } = await fixture(t);
  assert.equal(getOnThisDayMemoriesWithFallback(db, new Date(2026,0,1)).memories.length, 0);
  assert.equal(getOnThisDayMemoriesWithFallback(db, new Date(2027,0,1)).memories.length, 1);
});

test('a fresh grant survives pruning by another session but never its own re-lock', async t => {
  const { db } = await fixture(t);
  db.exec("INSERT INTO folder_privacy (library_id,folder_path,lock_passcode_hash,updated_at) VALUES (1,'vault','fixture','now')");
  const keys = [folderPrivacyKey(1, 'vault')];
  const issue = () => buildUnlockCookieValue(keys, db, 'fixture-secret', 'a')!;
  const valid = (token: string) => parseUnlockedFolderKeys({ cookies: { lumina_folder_unlocks: token } } as never, db, 'fixture-secret', 'a').size;
  revokeFolderUnlocks(db, 'a');
  db.exec("UPDATE folder_unlock_generations SET updated_at = 1");
  const token = issue();
  assert.equal(valid(token), 1);
  revokeFolderUnlocks(db, 'b');
  assert.equal(valid(token), 1);
  revokeFolderUnlocks(db, 'a');
  assert.equal(valid(token), 0);
  assert.equal(valid(issue()), 1);
});

test('privacy case folding preserves real segment boundaries and canonical spellings', () => {
  assert.notEqual(privacyCaseFold('A／B'), privacyCaseFold('A/B'));
  assert.equal(privacyCaseFold('Straße/Café'), privacyCaseFold('STRASSE/Cafe\u0301'));
});

test('export preparation rejects invalid names and paths and CORS exposes the login proof', async t => {
  const { app } = await fixture(t);
  const payload = { scope: 'selection', mediaIds: [20001] };
  const prepare = (opts: object) => app.inject({ method: 'POST', url: '/api/export/prepare', payload: { ...payload, ...opts } });
  assert.equal((await prepare({ zipName: 'Gallery' })).statusCode, 200);
  for (const opts of [{ zipName: 42 }, { destPath: [] }, { zipName: 'a\0b' }]) assert.equal((await prepare(opts)).statusCode, 400);
  const res = await app.inject({ url: '/api/auth/status', headers: { origin: 'https://viewer.example' } });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['access-control-expose-headers']), /x-lumina-session-proof/i);
});

test('conflicting forwarding chains cannot select arbitrary rate-limit buckets', () => {
  const req = { raw: { socket: { remoteAddress: '127.0.0.1' } }, headers: { 'x-real-ip': '192.0.2.1', 'x-forwarded-for': '192.0.2.2' } };
  assert.throws(() => extractClientIp(req, { trustProxy: true }), /代理/);
  assert.equal(extractClientIp(req, { trustProxy: false }), '127.0.0.1');
});

test('SSE refuses already closed connections before acquiring a slot', () => {
  const streams = new Map();
  const req = { raw: { httpVersionMajor: 1 } };
  const res = { destroyed: true, writeHead() { assert.fail('closed stream must not receive headers'); } };
  assert.equal(openSseStream(req as never, { raw: res, hijack() {} } as never, {
    streams, owner: null, limitError: 'busy', sessionStillCurrent: () => true, heartbeatMs: 100, heartbeatPayload: '', onClose() {},
  }), null);
  assert.equal(streams.size, 0);
});

test('timestamp-only scans use UTC while explicit camera and filename dates survive a day boundary', async t => {
  const mtime = new Date('2024-01-01T00:30:00Z');
  const tags: Record<string, unknown> = { ImageWidth: 32, ImageHeight: 16 };
  t.mock.method(exiftool, 'read', async () => tags);
  const scan = (name: string) => extractMediaMetadata(name, 'jpg', 'photo', {mtime});
  const bare = await scan('bare.jpg');
  assert.equal(bare.timeSource, 'mtime');
  assert.equal(bare.dayBucket, '2024-01-01');
  for (const clock of ['000001', '235959']) {
    const named = await scan('IMG_20240201_' + clock + '.jpg');
    assert.equal(named.timeSource, 'filename');
    assert.equal(named.dayBucket, '2024-02-01');
  }
  tags.DateTimeOriginal = '2023-12-31T16:30:00-08:00';
  const camera = await scan('IMG_20240201_000001.jpg');
  assert.equal(camera.timeSource, 'exif');
  assert.equal(camera.takenAtTs, mtime.getTime());
  assert.equal(camera.dayBucket, '2023-12-31');
  assert.equal(camera.monthBucket, '2023-12');
});

test('manual dates use the editor time zone per instant without changing timestamps', async t => {
  const { app, db } = await fixture(t);
  const change = (takenAt: string, timeZone: unknown) =>
    app.inject({ method:'PATCH', url:'/api/media/20001', payload:{takenAt,timeZone} });
  const instant = '2025-12-31T16:01:00.000Z';
  assert.equal((await change(instant, 'Asia/Shanghai')).statusCode, 200);
  const read = () => db.prepare('SELECT taken_at,taken_at_ts,month_bucket,day_bucket FROM media ORDER BY id').all()
    .map(row => [row.taken_at, row.taken_at_ts, row.month_bucket, row.day_bucket]);
  assert.deepEqual(read(), [[instant, Date.parse(instant), '2026-01', '2026-01-01']]);
  for (const zone of ['no/such-zone', null, 5, '']) assert.equal((await change(instant, zone)).statusCode, 400);
  assert.equal((await change('0001-01-01T00:00:00Z', 'America/New_York')).statusCode, 400);
  db.exec(`INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
    file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES (20002,1,'b.jpg','','b.jpg','jpg','photo','image/jpeg',10,1,'2026-01-02',1767312000000,'2026-01','2026-01-02','now','now')`);
  const batch = (payload: object) => app.inject({ method:'POST', url:'/api/media/batch-date', payload:{
    mediaIds:[20001,20002], timeZone:'America/Los_Angeles', ...payload,
  }});
  // Local 23:30 PST, then 00:30 PDT two calendar days later.
  assert.equal((await batch({mode:'set',takenAt:'2025-03-09T07:30:00Z',incrementSeconds:86400})).statusCode, 200);
  assert.deepEqual(read().map(r => r[3]), ['2025-03-08', '2025-03-10']);
  assert.equal((await batch({mode:'offset',offsetMinutes:60})).statusCode, 200);
  assert.deepEqual(read().map(r => [r[0], r[3]]), [
    ['2025-03-09T08:30:00.000Z','2025-03-09'], ['2025-03-10T08:30:00.000Z','2025-03-10'],
  ]);
  const before = read();
  assert.equal((await batch({mode:'offset',offsetMinutes:60,timeZone:'bad'})).statusCode, 400);
  assert.deepEqual(read(), before);
});

test('manual dates keep valid four-digit local buckets and roll back an overflowing sequence', async t => {
  const { app, db } = await fixture(t);
  const change = (takenAt: string) => app.inject({ method: 'PATCH', url: '/api/media/20001', payload: { takenAt } });
  for (const year of ['0000','+010000']) assert.equal((await change(year + '-01-01T12:00:00')).statusCode, 400);
  assert.equal((await change('0001-01-01T12:00:00')).statusCode, 200);
  const batch = (payload: object) => app.inject({ method: 'POST', url: '/api/media/batch-date', payload });
  assert.equal((await batch({ mediaIds: [20001], mode: 'offset', offsetMinutes: -1440 })).statusCode, 400);
  db.exec(`INSERT INTO media (id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,
    file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES (20002,1,'b.jpg','','b.jpg','jpg','photo','image/jpeg',10,1,'2025-12-31',1,'2025-12','2025-12-31','now','now')`);
  const payload = { mediaIds: [20001, 20002], mode: 'set', takenAt: '9999-12-31T23:59:59', incrementSeconds: 1 };
  assert.equal((await batch(payload)).statusCode, 400);
  assert.equal(db.prepare('SELECT day_bucket FROM media WHERE id=20001').get()?.day_bucket,'0001-01-01');
  assert.equal((await batch({ ...payload, takenAt: '2026-12-31T23:59:59' })).statusCode, 200);
  assert.equal(db.prepare('SELECT day_bucket FROM media WHERE id=20002').get()?.day_bucket,'2027-01-01');
});

test('storage rejects a fractional limit, and thumbnail batches declare persistence safety', async t => {
  const { app } = await fixture(t);
  assert.equal((await app.inject('/api/timeline/storage?limit=15.5')).statusCode, 400);
  assert.equal((await app.inject('/api/timeline/storage?limit=15')).statusCode, 200);
  const thumb = await app.inject('/api/media/thumbs/sm-batch?ids=20001');
  assert.equal(thumb.statusCode, 200);
  assert.equal(thumb.headers['x-lumina-persist-allowed'], '1');
});

test('timeline lengths and thumbnail offsets are checked before forming typed array views', () => {
  function wire(magic: string, header: unknown) {
    const bytes = Buffer.from(JSON.stringify(header));
    const out = new Uint8Array(8 + bytes.length + 24);
    out.set(Buffer.from(magic));
    new DataView(out.buffer).setUint32(4, bytes.length, true);
    out.set(bytes, 8);
    return out.buffer;
  }
  for (const totalCount of [-1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => decodeTimelineSkeletonBinary(wire('LMS1',
      { version: 1, mode: 'fallback', totalCount, buckets: [] })), /数量/);
  }
  for (const byteLength of [-1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => decodeThumbBatchBinary(wire('LMT1',
      { version: 1, items: [{ id: 1, mtimeMs: 1.25, status: 'ok', byteLength }] })), /长度/);
  }
});

test('an optional local export component is a single child name on both supported path styles', () => {
  for (const sub of ['..', ' . ', '../', 'a/b', 'a\\b', 'a\0b']) {
    assert.throws(() => localExportDestination('/tmp/photos', sub, ''), /子目录/);
  }
  assert.equal(localExportDestination('/photos/', ' 旅行 ／ 夏 ', 'batch-1-of-2'), '/photos/旅行 ／ 夏/batch-1-of-2');
});

test('transfer pairing rejects embedded controls and empty fragment or query delimiters', async t => {
  const { app } = await fixture(t);
  const post = (endpoint: string) => app.inject({
    method: 'POST', url: '/api/ingest/transfer-pairing', payload: { endpoint },
  });
  assert.equal((await post('https://nas.example.test/receiver/')).statusCode, 200);
  for (const endpoint of ['https://nas.example.test/?', 'https://nas.example.test/#', 'https://nas.example.test/rece\niver']) {
    assert.equal((await post(endpoint)).statusCode, 400, endpoint);
  }
});

test('malformed JSON fields fail as client errors before changing settings or the library', async t => {
  const { app, db, lib } = await fixture(t);
  db.exec("INSERT INTO tags(id,path,created_at) VALUES (1,'Home','now'); INSERT INTO albums(id,name,created_at,updated_at) VALUES (1,'Home','now','now')");
  const selection = { shareType: 'selection', mediaIds: [20001] };
  const cases: [string, Record<string, unknown>][] = [
    ['/api/albums', { name: [] }], ['/api/albums', { name: 'bad', description: 42 }],
    ['/api/albums/1', { name: null }], ['/api/albums/1', { description: {} }],
    ['/api/tags', { path: 42 }], ['/api/tags', { path: 'test', color: false }],
    ['/api/tags/1', { path: null }], ['/api/tags/1', { color: true }],
    ['/api/libraries', { rootPath: 3 }], ['/api/libraries', { rootPath: lib, name: 2 }],
    ['/api/auth/passcode', { newPasscode: true }], ['/api/users/3', { passcode: [] }],
    ['/api/shares', { ...selection, expiresInHours: 1e40 }], ['/api/shares', { ...selection, title: [] }],
    ['/api/shares', { ...selection, allowDownload: 'false' }],
    ['/api/shares', { ...selection, passcode: 'sample' }],
    ['/api/users', { username: ['invalid'], passcode: 1234 }], ['/api/auth/passcode', { requireOnLoopback: 'false' }],
  ];
  const errors = [];
  for (const [url, payload] of cases) {
    const response = await app.inject({ method: /\d$/.test(url) ? 'PATCH' : 'POST', url, payload });
    if (response.statusCode !== 400) errors.push([url, Object.keys(payload), response.statusCode]);
  }
  assert.deepEqual(errors, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shares').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get()?.n, 0);
  const result = await app.inject({ method: 'POST', url: '/api/shares', payload: { ...selection, passcode: 'sample-8', expiresInHours: 2 } });
  assert.ok(result.statusCode < 300, result.body);
  const { token } = db.prepare('SELECT token FROM shares').get()!;
  const unlock = await app.inject({ method: 'POST', url: '/api/public/shares/' + String(token) + '/unlock', payload: { passcode: [] } });
  assert.equal(unlock.statusCode, 400);
});

test('an admin session expiring during a read invalidates the response without a database write', async t => {
  const { app } = await fixture(t);
  const setup = await app.inject({ method: 'POST', url: '/api/auth/passcode',
    payload: { newPasscode: 'fixture-passcode', requireOnLoopback: true } });
  assert.equal(setup.statusCode, 200, setup.body);
  const token = setup.cookies.find(c => c.name === 'lumina_admin_session' && c.value)?.value;
  assert.ok(token);
  const query = () => app.inject({ url: '/api/ai/search?q=fixture', headers: { cookie: 'lumina_admin_session=' + token } });
  const now = Date.now();
  let elapsed = 0, requests = 0;
  t.mock.method(Date, 'now', () => now + elapsed);
  t.mock.method(AiManager.prototype, 'semanticSearch', async () => {
    if (++requests === 2) elapsed = 31 * 86400_000;
    return { items: [] };
  });
  assert.equal((await query()).statusCode, 200);
  assert.equal((await query()).statusCode, 403);
  assert.equal(requests, 2);
});

test('an unlock expiring during a read takes effect with no intervening writes', async t => {
  const { app, cfg, db } = await fixture(t);
  db.exec("INSERT INTO folder_privacy (library_id,folder_path,lock_passcode_hash,updated_at) VALUES (1,'vault','secret','now');" +
    "UPDATE media SET folder_path='vault',rel_path='vault/travel.jpg'");
  const keys = new Set([folderPrivacyKey(1, 'vault')]);
  const token = buildUnlockCookieValue(keys, db, getOrCreateHmacSecret(cfg, '.admin_secret'), 'admin:local');
  assert.ok(token);
  const query = () => app.inject({ url: '/api/ai/similar-visual/20001', headers: { cookie: 'lumina_folder_unlocks=' + token } });
  const now = Date.now();
  let elapsed = 0, requests = 0;
  t.mock.method(Date, 'now', () => now + elapsed);
  t.mock.method(AiManager.prototype, 'findSimilarByMediaId', async () => {
    if (++requests === 2) elapsed = 5 * 3600_000;
    return { items: [] };
  });
  assert.equal((await query()).statusCode, 200);
  assert.equal((await query()).statusCode, 404);
  assert.equal(requests, 2);
});

test('relocating a grant checks both moved and unrelated lock fingerprints', async t => {
  const { db } = await fixture(t);
  db.exec("INSERT INTO folder_privacy (library_id,folder_path,lock_passcode_hash,updated_at) VALUES " +
    "(1,'a','first','now'),(1,'b','second','now'),(1,'c','third','now')");
  const keys = new Set(['a','b','c'].map(f => folderPrivacyKey(1, f)));
  const token = buildUnlockCookieValue(keys, db, 'fixture', 'admin');
  db.exec("UPDATE folder_privacy SET folder_path='moved' WHERE folder_path='a'; " +
    "UPDATE folder_privacy SET lock_passcode_hash='changed' WHERE folder_path='b'");
  const req = { cookies: { lumina_folder_unlocks: token } } as never;
  const valid = parseUnlockedFolderKeys(req, db, 'fixture', 'admin', {
    mapKey: key => key === folderPrivacyKey(1, 'a') ? folderPrivacyKey(1, 'moved') : key,
  });
  assert.deepEqual(valid, new Set([folderPrivacyKey(1, 'moved'), folderPrivacyKey(1, 'c')]));
});

test('range streams recheck access and release the file on early disconnection', async t => {
  const { root } = await fixture(t);
  const file = path.join(root, 'clip.mp4');
  const size = 512 * 1024;
  await writeFile(file, Buffer.alloc(size, 7));
  const opened: FileHandle[] = [];
  const open = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === file) opened.push(handle);
    return handle;
  });
  let clock = Date.now();
  t.mock.method(Date, 'now', () => (clock += 300));
  async function request(aborted: boolean, checkAccess: () => void) {
    const req = { raw: { aborted }, headers: { range: 'bytes=10-400000' } };
    const reply = {
      raw: new EventEmitter(), status: 0, body: null as Readable | null,
      code(n: number) { this.status = n; return this; },
      header() { return this; },
      send(stream: Readable) { this.body = stream; return this; },
    };
    await streamVideoRange(req as never, reply as never, file, 'video/mp4', undefined, root, checkAccess);
    return reply;
  }
  const normal = await request(false, () => {});
  assert.equal(normal.status, 206);
  assert.ok(normal.body);
  let bytes = 0;
  for await (const chunk of normal.body) bytes += chunk.length;
  assert.equal(bytes, 400000 - 10 + 1);
  let checks = 0;
  const restricted = await request(false, () => { if (++checks > 2) throw new Error('grant revoked'); });
  assert.equal(restricted.status, 206);
  let delivered = 0;
  await assert.rejects(async () => {
    for await (const chunk of restricted.body!) delivered += chunk.length;
  }, /grant revoked/);
  assert.ok(delivered < bytes);
  assert.equal((await request(true, () => assert.fail('already disconnected'))).body, null);
  assert.equal(opened.length, 3);
  for (const handle of opened) {
    if (handle.fd !== -1) {
      assert.ok(handle instanceof EventEmitter);
      await new Promise<void>(resolve => handle.once('close', resolve));
    }
    assert.equal(handle.fd, -1);
  }
});
