import { AiManager } from '../src/ai/aiManager.js';
import { extractZipEntryToFile } from '../src/routes/backup.js';
import { folderMoveJournal } from '../src/media/folderMoveRecovery.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { backupPlan, buildApp } from './fixtures/ownerApp.js';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { dropCatalogArtifacts } from '../src/db/catalogArtifacts.mjs';
import { initSchema } from '../src/db/schema.js';
import { getOnThisDayMemoriesWithFallback, syncMediaFtsBatch } from '../src/db/queries.js';
import { computeQuickHash } from '../src/media/hash.js';
import { matchBackupMedia } from '../src/db/restoreIdentity.js';
import { exiftool, isLikelyLivePhotoPair } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { getLargeThumbPath, getSmallThumbPath } from '../src/media/imagePipeline.js';
import { moveFilesToOsTrash } from '../src/media/osTrash.js';
import { transferMediaFiles } from '../src/media/fileTransfer.js';
import { atomicFileOps } from '../src/media/atomicFile.js';
import { FFMPEG_BIN, probeVideo } from '../src/media/videoPipeline.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';

describe('Originals, curation, shares and paging', () => {
  let root: string;
  let db: DatabaseSync;
  let app: FastifyInstance;
  let scanner: ScanManager;
  let oldTrash: string | undefined;
  const mark = 'Lumina private fixture';
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-repair-'));
    oldTrash = process.env.LUMINA_TRASH_DIR;
    process.env.LUMINA_TRASH_DIR = path.join(root, 'os-trash');
    const cfg = createConfig({ dataDir: path.join(root, 'data'), host: '127.0.0.1', allowedRoots: [root], adminPasscodeEnv: null });
    ensureDataDirs(cfg);
    db = openDatabase(cfg.dbPath);
    initSchema(db);
    scanner = new ScanManager(db, cfg);
    app = await buildApp(cfg, db, scanner, new LanDiscoveryService());
  });
  afterEach(async () => {
    await app.close();
    await scanner.stopAll();
    db.close();
    if (oldTrash === undefined) delete process.env.LUMINA_TRASH_DIR;
    else process.env.LUMINA_TRASH_DIR = oldTrash;
    await fs.rm(root, { recursive: true, force: true });
  });
  after(async () => { await exiftool.end(); });

  async function photo(file: string, color = 'red') {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await sharp({ create: { width: 48, height: 32, channels: 3, background: color } })
      .withMetadata({ exif: { IFD0: { Artist: mark } } }).jpeg().toFile(file);
  }
  function video(file: string, color: string) {
    execFileSync(FFMPEG_BIN, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=48x32:d=0.3',
      '-metadata', 'title=' + mark, '-metadata', 'location=+12.3400+056.7800/', '-c:v', 'libx264', file]);
  }
  async function register(dir: string) {
    const response = await app.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: dir } });
    assert.equal(response.statusCode, 201, response.body);
    const id = response.json().library.id;
    await scanner.queueLibraryScan(id);
    await scanner.unwatchLibrary(id);
    return id;
  }
  function media(lib: number, rel: string) {
    return Number(db.prepare('SELECT id FROM media WHERE library_id = ? AND rel_path = ?').get(lib, rel)!.id);
  }
  async function post(url: string, payload: Record<string, unknown>, cookie?: string) {
    if (url === '/api/backup/restore' && payload.confirm && !payload.planId) {
      payload = {...payload,planId:await backupPlan(app,String(payload.filename))};
    }
    const response = await app.inject({ method: 'POST', url, payload, headers: cookie ? { cookie } : {} });
    assert.ok(response.statusCode < 300, response.body);
    return response.json();
  }
  async function loginMember(name: string, ids: number[]) {
    const user = (await post('/api/users', { username: name, displayName: name, role: 'member', passcode: 'fixture-code', allowedLibraryIds: ids })).user;
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, passcode: 'fixture-code' } });
    assert.equal(res.statusCode, 200);
    return { id: user.id, cookie: res.cookies.map(c => c.name + '=' + c.value).join('; ') };
  }

  it('redacts unattributed scan counters and messages after a restricted session connects', async () => {
    const dir = path.join(root, 'permitted');
    await photo(path.join(dir, 'public.jpg'));
    const { cookie } = await loginMember('limited-scan', [await register(dir)]);
    const previous = scanner.getState();
    scanner.getState = () => ({ ...previous, status: 'idle', libraryId: null, libraryName: null,
      currentFile: null, scannedFiles: 35, removedFiles: 15, message: 'private scan summary' });
    const { scan } = (await app.inject({ url: '/api/system/info', headers: { cookie } })).json();
    assert.equal(scan.scannedFiles, 0);
    assert.equal(scan.removedFiles, 0);
    assert.equal(scan.message, undefined);
    assert.equal((await app.inject('/api/system/info')).json().scan.scannedFiles, 35);
  });

  it('keeps an estimated capture period, scan day and original file timestamp independent', async () => {
    const dir = path.join(root,'history'), file = path.join(dir,'print.jpg');
    await photo(file);
    const originalBytes = await fs.readFile(file);
    const timestamp = new Date('2020-06-03T12:00:00');
    await fs.utimes(file, timestamp, timestamp);
    const lib = await register(dir), id = media(lib,'print.jpg');
    const detail = async () => (await app.inject('/api/media/'+id)).json();
    const original = await detail();
    const period = { startYear:1984, endYear:1988, season:'winter' };
    const basis = '祖母说搬家之前';
    const annotate = await app.inject({method:'PATCH',url:'/api/media/'+id,
      payload:{ estimatedDate:{...period,basis},scanDate:'2020-06-04' }});
    assert.equal(annotate.statusCode,200,annotate.body);
    const result = annotate.json();
    assert.deepEqual(result.estimatedDate, period);
    assert.equal(result.takenAt,original.takenAt);
    assert.equal(result.timeSource,original.timeSource);
    assert.equal(result.scanDate,'2020-06-04');
    const bucket = result.monthBucket;
    const buckets = async (query='') => (await app.inject('/api/timeline/buckets'+query)).json();
    assert.deepEqual((await buckets()).buckets.map((b: { bucket: string }) => b.bucket), [bucket]);
    assert.equal((await buckets('?dateFrom=1986-06-01&dateTo=1986-06-30')).totalCount,1);
    assert.equal((await buckets('?dateFrom=1989-01-01')).totalCount,0);
    assert.equal((await buckets('?dateTo=1983-12-31')).totalCount,0);
    assert.deepEqual((await app.inject('/api/timeline/bucket/'+bucket+'?idsOnly=1')).json().ids,[id]);
    assert.deepEqual(getOnThisDayMemoriesWithFallback(db,new Date(2022,5,3)).memories,[]);
    const share=(await post('/api/shares',{shareType:'selection',mediaIds:[id]})).share;
    const publicPage=await app.inject('/api/public/shares/'+share.token);
    assert.deepEqual(publicPage.json().items[0].estimatedDate,period);
    assert.ok(!publicPage.body.includes(basis));
    assert.ok(!publicPage.body.includes('2020-06-04'));
    await scanner.queueLibraryScan(lib);
    assert.equal((await detail()).estimateBasis,basis);
    const archive=(await post('/api/backup/create',{})).backup;
    assert.equal(archive.identityCoverage.identified,1);
    await post('/api/media/batch-date',{mediaIds:[id],mode:'keep',estimatedDate:null,scanDate:null});
    assert.equal((await detail()).monthBucket,original.monthBucket);
    await post('/api/backup/restore',{filename:archive.filename,confirm:true});
    assert.deepEqual((await detail()).estimatedDate,period);
    assert.equal((await detail()).estimateBasis,basis);
    assert.equal((await detail()).scanDate,'2020-06-04');
    await post('/api/media/move-to-folder',{mediaIds:[id],mode:'copy',targetLibraryId:lib,targetFolderPath:'copies'});
    const copy=(await app.inject('/api/media/'+media(lib,'copies/print.jpg'))).json();
    assert.deepEqual([copy.estimatedDate,copy.estimateBasis,copy.scanDate],[period,basis,'2020-06-04']);
    const edited=(await post('/api/media/'+id+'/transform',{flipH:true,saveMode:'copy'})).media;
    assert.deepEqual([edited.estimatedDate,edited.estimateBasis,edited.scanDate],[period,basis,'2020-06-04']);
    assert.deepEqual(await fs.readFile(file),originalBytes);
  });

  it('validates date estimates atomically and paginates season-only batches without assigning a year', async () => {
    const dir=path.join(root,'history');
    await photo(path.join(dir,'one.jpg')); await photo(path.join(dir,'two.jpg'),'green');
    const lib=await register(dir), ids=[media(lib,'one.jpg'),media(lib,'two.jpg')];
    const batch=(patch: Record<string,unknown>)=>app.inject({method:'POST',url:'/api/media/batch-date',
      payload:{mediaIds:ids,mode:'keep',...patch}});
    const season={startYear:null,endYear:null,season:'winter'};
    const saved=await batch({estimatedDate:season,scanDate:'2024-02-29'});
    assert.equal(saved.json().affected,2,saved.body);
    for (const invalid of [{estimatedDate:{...season,season:null}}, {estimatedDate:{...season,startYear:1989,endYear:1980}},
        {scanDate:'2023-02-29',estimatedDate:null}, {estimatedDate:{...season,basis:'x'.repeat(1001)}}]) {
      assert.equal((await batch(invalid)).statusCode,400);
    }
    const timeline=(await app.inject('/api/timeline/buckets')).json();
    assert.equal(timeline.buckets.length,1);
    const url='/api/timeline/bucket/'+timeline.buckets[0].bucket+'?limit=1';
    const first=(await app.inject(url)).json();
    const next=(await app.inject(url+'&cursor='+first.nextCursor)).json();
    assert.deepEqual(first.items[0].estimatedDate,season);
    assert.deepEqual(next.items[0].estimatedDate,season);
    assert.notEqual(first.items[0].id,next.items[0].id);
    const dated=(await app.inject('/api/timeline/buckets?dateTo=2026-12-01')).json();
    assert.equal(dated.totalCount,0);
    await post('/api/media/batch-date',{mediaIds:ids,mode:'set',takenAt:'1991-03-04T12:00:00Z'});
    for (const id of ids) {
      const row=(await app.inject('/api/media/'+id)).json();
      assert.equal(row.estimatedDate,null);
      assert.equal(row.scanDate,'2024-02-29');
      assert.equal(row.monthBucket,'1991-03');
    }
  });

  it('keeps curation on a renamed original when equal-sized files reuse its path and sampled bytes', async () => {
    const dir = path.join(root, 'photos'), original = path.join(dir, 'A.jpg');
    await photo(original);
    await fs.appendFile(original, Buffer.alloc(200000));
    const lib = await register(dir), id = media(lib, 'A.jpg');
    db.prepare("UPDATE media SET rating=5,notes='original' WHERE id=?").run(id);
    const moved = path.join(dir, 'B.jpg');
    await fs.rename(original, moved);
    const replacement = await fs.readFile(moved);
    replacement[100000] = 42;
    await fs.writeFile(original, replacement);
    const indexedTime = (await fs.stat(moved)).mtime;
    await fs.utimes(original, indexedTime, indexedTime);
    await scanner.queueLibraryScan(lib);
    assert.equal(media(lib, 'B.jpg'), id);
    const newId = media(lib, 'A.jpg');
    assert.notEqual(newId, id);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(id)?.notes, 'original');
    assert.equal(db.prepare('SELECT rating FROM media WHERE id=?').get(newId)?.rating, 0);
    const archive = (await post('/api/backup/create', {})).backup;
    assert.equal(archive.identityCoverage.unverified, 0);
  });

  it('restores the identity of a moved large original and a deliberately cleared location', async () => {
    const dir = path.join(root, 'photos'), file = path.join(dir, 'big.jpg');
    await photo(file);
    await fs.appendFile(file, Buffer.alloc(200000));
    const lib = await register(dir), id = media(lib, 'big.jpg');
    db.prepare("UPDATE media SET notes='curated' WHERE id=?").run(id);
    await post('/api/media/batch-date', { mediaIds: [id], mode: 'keep', locationName: null });
    const moved = await post('/api/media/move-to-folder', { mediaIds: [id], mode: 'move', targetLibraryId: lib, targetFolderPath: 'archive' });
    assert.equal(moved.movedCount, 1, JSON.stringify(moved));
    assert.equal(media(lib, 'archive/big.jpg'), id);
    const archive = (await post('/api/backup/create', {})).backup;
    assert.deepEqual(archive.identityCoverage, { identified: 1, unverified: 0 });
    db.prepare("UPDATE media SET location_name='other',manual_location=0,notes=NULL WHERE id=?").run(id);
    const result = await post('/api/backup/restore', { filename: archive.filename, confirm: true });
    assert.equal(result.restoredMediaMeta, 1);
    const row = db.prepare('SELECT notes,location_name,manual_location FROM media WHERE id=?').get(id)!;
    assert.deepEqual([row.notes,row.location_name,row.manual_location], ['curated',null,1]);
  });

  it('keeps same-named regular and smart albums independent across repeated restores', async () => {
    const add = db.prepare("INSERT INTO albums(name,description,created_at,updated_at) VALUES('旅程',?,'now','now')");
    add.run('甲'); add.run('乙');
    const smart = db.prepare("INSERT INTO smart_albums(name,icon,filter_json,created_at,updated_at) VALUES('旅程','star',?,'now','now')");
    smart.run('{"minRating":3}'); smart.run('{"minRating":5}');
    const archive = (await post('/api/backup/create', {})).backup.filename;
    db.exec("DELETE FROM albums; DELETE FROM smart_albums WHERE name='旅程'");
    for (let i = 0; i < 2; i++) {
      const result = await post('/api/backup/restore', { filename: archive, confirm: true });
      assert.equal(result.albumConflicts, 0);
      assert.deepEqual(db.prepare("SELECT description FROM albums WHERE name='旅程' ORDER BY description").all().map(r => r.description), ['乙','甲']);
      assert.deepEqual(db.prepare("SELECT filter_json FROM smart_albums WHERE name='旅程' ORDER BY filter_json").all().map(r => r.filter_json), ['{"minRating":3}','{"minRating":5}']);
      assert.equal(db.prepare('SELECT count(*) n FROM smart_albums').get()?.n, 5);
    }
  });

  it('rejects a same-stem motion track when both files identify different Live Photos', async t => {
    const dir = path.join(root,'photos'), photoPath = path.join(dir,'pair.jpg'), movie = path.join(dir,'pair.mov');
    await photo(photoPath);
    execFileSync(FFMPEG_BIN,['-loglevel','error','-f','lavfi','-i','color=c=blue:s=48x32:d=0.3',
      '-c:v','libx264','-movflags','use_metadata_tags','-metadata','com.apple.quicktime.content.identifier=example-movie',movie]);
    assert.equal((await probeVideo(movie)).contentIdentifier,'example-movie');
    let photoIdentifier = 'other-photo';
    const read = exiftool.read.bind(exiftool);
    t.mock.method(exiftool,'read',async (file: string) => {
      const tags = await read(file);
      return path.basename(file) === 'pair.jpg' ? { ...tags, ContentIdentifier:photoIdentifier } : tags;
    });
    assert.equal(await isLikelyLivePhotoPair(photoPath,movie),false);
    const lib = await register(dir);
    assert.notEqual(media(lib,'pair.jpg'),media(lib,'pair.mov'));
    photoIdentifier = 'EXAMPLE-MOVIE';
    assert.equal(await isLikelyLivePhotoPair(photoPath,movie),true);
  });

  it('keeps split live components independent after a rescan and a file move', async () => {
    const dir = path.join(root, 'photos');
    await photo(path.join(dir, 'pair.jpg'));
    video(path.join(dir, 'pair.mov'), 'blue');
    const lib = await register(dir), id = media(lib, 'pair.jpg');
    const bytes = await fs.readFile(path.join(dir, 'pair.mov'));
    const split = await post(`/api/media/${id}/split-live`, {});
    assert.equal(split.videoIndexed, true);
    assert.equal(split.media.hasLivePhoto, false);
    const motionId = media(lib, 'pair.mov');
    await scanner.queueLibraryScan(lib);
    await post('/api/media/move-to-folder', { mediaIds: [id], mode: 'move', targetLibraryId: lib, targetFolderPath: 'archive' });
    assert.equal(media(lib, 'archive/pair.jpg'), id);
    assert.equal(media(lib, 'pair.mov'), motionId);
    assert.deepEqual(await fs.readFile(path.join(dir, 'pair.mov')), bytes);
  });

  it('refreshes a same-size TIFF edit and restores its notes after reindexing', async () => {
    const dir = path.join(root, 'large');
    await fs.mkdir(dir);
    const file = path.join(dir, 'original.tiff');
    const pixels = Buffer.alloc(320 * 320 * 3, 90);
    const encode = () => sharp(pixels, { raw: { width: 320, height: 320, channels: 3 } })
      .tiff({ compression: 'none', predictor: 'none' }).toBuffer();
    const original = await encode();
    await fs.writeFile(file, original);
    const library = await register(dir);
    const id = media(library, 'original.tiff');
    const thumb = '/api/media/' + id + '/thumb/sm';
    const preview = (await app.inject(thumb)).rawPayload;
    const sampled = await computeQuickHash(file, original.length);
    pixels.fill(230, 101000, 175000);
    const edited = await encode();
    assert.equal(edited.length, original.length);
    await fs.writeFile(file, edited);
    assert.equal(await computeQuickHash(file, edited.length), sampled);
    await scanner.queueLibraryScan(library);
    assert.equal(media(library, 'original.tiff'), id);
    assert.notDeepEqual((await app.inject(thumb)).rawPayload, preview);

    db.prepare('UPDATE media SET notes=? WHERE id=?').run('saved edit', id);
    const { backup } = await post('/api/backup/create', {});
    assert.equal(backup.identityCoverage.identified, 1);
    db.prepare('UPDATE media SET notes=NULL WHERE id=?').run(id);
    const result = await post('/api/backup/restore', { filename: backup.filename, confirm: true });
    assert.equal(result.restoredMediaMeta, 1);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(id)?.notes, 'saved edit');
    assert.deepEqual(await fs.readFile(file), edited);
  });

  it('pairs an uncurated motion track when its still arrives later', async () => {
    const dir = path.join(root, 'later-still');
    await fs.mkdir(dir);
    video(path.join(dir, 'event.mov'), 'blue');
    const library = await register(dir);
    const previousMovie = media(library, 'event.mov');
    await photo(path.join(dir, 'event.jpg'));
    await scanner.queueLibraryScan(library);
    const still = db.prepare('SELECT live_photo_rel_path FROM media WHERE id=?').get(media(library, 'event.jpg'));
    assert.equal(still?.live_photo_rel_path, 'event.mov');
    assert.equal(db.prepare('SELECT 1 FROM media WHERE id=?').get(previousMovie), undefined);
    assert.ok((await fs.stat(path.join(dir, 'event.mov'))).isFile());
  });

  it('skips both sides of an ambiguous Live Photo split and restores independent items', async () => {
    const dir = path.join(root, 'photos');
    await photo(path.join(dir, 'event.jpg'));
    await fs.copyFile(path.join(dir, 'event.jpg'), path.join(dir, 'duplicate.jpg'));
    await photo(path.join(dir, 'independent.jpg'), 'blue');
    video(path.join(dir, 'event.mov'), 'red');
    const lib = await register(dir);
    await post(`/api/media/${media(lib, 'event.jpg')}/split-live`, {});
    db.exec("UPDATE media SET notes = 'saved'");
    const backup = (await post('/api/backup/create', {})).backup;
    db.prepare('DELETE FROM media WHERE library_id=?').run(lib);
    await fs.unlink(path.join(dir, 'duplicate.jpg'));
    await scanner.queueLibraryScan(lib);
    const payload = { filename: backup.filename, confirm: true };
    const restored = await post('/api/backup/restore', payload);
    assert.equal(restored.ambiguousMedia, 3);
    assert.equal(restored.restoredMediaMeta, 1);
    assert.equal(db.prepare("SELECT notes FROM media WHERE rel_path='independent.jpg'").get()?.notes, 'saved');
    const live = db.prepare("SELECT live_photo_rel_path, notes FROM media WHERE rel_path='event.jpg'").get();
    assert.equal(live?.live_photo_rel_path, 'event.mov');
    assert.equal(live?.notes, null);
    assert.equal(db.prepare("SELECT 1 FROM media WHERE rel_path='event.mov'").get(), undefined);
  });

  it('restores a verified split and the separate movie notes after rebuilding the catalog', async () => {
    const dir = path.join(root, 'photos');
    await photo(path.join(dir,'event.jpg'));
    video(path.join(dir,'event.mov'),'red');
    const lib = await register(dir);
    await post(`/api/media/${media(lib,'event.jpg')}/split-live`,{});
    db.prepare("UPDATE media SET notes='separate movie' WHERE id=?").run(media(lib,'event.mov'));
    const backup = (await post('/api/backup/create',{})).backup;
    assert.equal(backup.identityCoverage.identified,2);
    db.prepare('DELETE FROM media WHERE library_id=?').run(lib);
    await scanner.queueLibraryScan(lib);
    assert.equal(db.prepare('SELECT count(*) n FROM media WHERE live_photo_rel_path IS NOT NULL').get()?.n,1);
    db.exec(`CREATE TEMP TRIGGER fail_metadata_merge BEFORE UPDATE OF notes ON media
      BEGIN SELECT RAISE(ABORT, 'fixture metadata failure'); END`);
    const failed = await app.inject({ method: 'POST', url: '/api/backup/restore',
      payload: { filename: backup.filename, confirm: true, planId:await backupPlan(app,backup.filename) } });
    assert.equal(failed.statusCode, 400);
    assert.equal(db.prepare('SELECT count(*) n FROM media WHERE live_photo_rel_path IS NOT NULL').get()?.n, 1);
    assert.equal(db.prepare('SELECT 1 FROM media WHERE rel_path=?').get('event.mov'), undefined);
    db.exec('DROP TRIGGER fail_metadata_merge');
    const restored = await post('/api/backup/restore',{filename:backup.filename,confirm:true});
    assert.equal(restored.restoredMediaMeta,2);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(media(lib,'event.mov'))?.notes,'separate movie');
    const indexed = db.prepare('SELECT indexed_file_key,indexed_file_revision FROM media WHERE id=?').get(media(lib,'event.mov'));
    assert.ok(indexed?.indexed_file_key && indexed.indexed_file_revision);
    assert.equal(db.prepare('SELECT live_split FROM media WHERE id=?').get(media(lib,'event.jpg'))?.live_split,1);
  });

  it('indexes a 1965 EXIF date, repairs a legacy date and leaves a manual date intact', async () => {
    const dir = path.join(root, 'photos'), file = path.join(dir, 'portrait.jpg');
    await photo(file);
    await exiftool.write(file, { DateTimeOriginal: '1965:03:07 14:00:00' }, ['-overwrite_original']);
    const lib = await register(dir), id = media(lib, 'portrait.jpg');
    const read = () => db.prepare('SELECT day_bucket,time_source FROM media WHERE id=?').get(id)!;
    assert.equal(read().day_bucket, '1965-03-07');
    db.prepare("UPDATE media SET time_source='mtime', day_bucket='2026-01-01', legacy_date_check=1 WHERE id=?").run(id);
    await scanner.queueLibraryScan(lib);
    assert.deepEqual([read().day_bucket,read().time_source], ['1965-03-07','exif']);
    await post('/api/media/batch-date', { mediaIds:[id], mode:'set', takenAt:'1984-04-05T12:00:00', locationName:'家' });
    await fs.appendFile(file, Buffer.from([1]));
    await scanner.queueLibraryScan(lib);
    assert.deepEqual([read().day_bucket,read().time_source], ['1984-04-05','manual']);
    assert.equal(db.prepare('SELECT location_name FROM media WHERE id=?').get(id)?.location_name,'家');
  });

  it('counts every prior-year memory before limiting previews and reports similar search coverage', async () => {
    const dir = path.join(root, 'photos');
    await photo(path.join(dir,'template.jpg'));
    const lib = await register(dir);
    const insert = db.prepare(`INSERT INTO media(library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
      taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at,phash)
      VALUES(?,?,'memory.jpg','jpg','photo','image/jpeg',100,0,?,0,?,?, 'now','now','0000000000000000')`);
    for (const [year, count] of [[2025,240],[2024,37],[1965,2]]) {
      const month = year + '-03', day = month + '-07';
      for (let n = 0; n < count; n++) insert.run(lib,year + '-' + n + '.jpg',day,month,day);
    }
    const result = getOnThisDayMemoriesWithFallback(db,new Date(2025,2,7));
    assert.deepEqual(result.memories.map(g => [g.year,g.count,g.items.length]), [[2024,37,18],[1965,2,2]]);
    assert.equal(result.isNearbyFallback,false);
    const nearby = getOnThisDayMemoriesWithFallback(db,new Date(2025,2,8));
    assert.equal(nearby.isNearbyFallback,true);
    assert.deepEqual(nearby.memories.map(g => g.count),[37,2]);
    const similar = (await app.inject('/api/timeline/similar?limit=2')).json();
    assert.ok(similar.coverage.eligible >= 279);
    assert.equal(similar.coverage.neighbors,249);
    assert.equal(similar.coverage.groupLimit,2);
    const empty = (await app.inject('/api/timeline/buckets?matchNone=1')).json();
    assert.deepEqual(empty.buckets,[]);
  });

  it('retains each named face when detector order changes and when a later scan misses a face', async () => {
    const dir = path.join(root, 'photos');
    await photo(path.join(dir, 'family.jpg'));
    const id = media(await register(dir), 'family.jpg');
    const vector = (x: number, y: number) => new Float32Array([x,y]);
    const face = (boxX: number, embedding: Float32Array) => ({ boxX, boxY:0.1, boxW:0.1, boxH:0.1, confidence:1, embedding });
    let detections = [face(0.2,vector(0,1)), face(0.6,vector(1,0))];
    const names = db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES(?,'now','now')");
    const boxes = db.prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,?,?,0.1,0.1,0.1,?,'now')");
    for (const [name,x,embedding] of [['甲',0.2,vector(1,0)],['乙',0.6,vector(0,1)]] as const) {
      boxes.run(id,names.run(name).lastInsertRowid,x,Buffer.from(embedding.buffer));
    }
    const cfg = createConfig({dataDir:path.join(root,'data')});
    const ai = new AiManager(db,cfg,{faceEngine:{
      isLoaded: () => true, dispose: async () => {}, detectFaces: async () => detections,
    }});
    const read = () => db.prepare('SELECT name,box_x FROM media_faces JOIN people ON people.id=media_faces.person_id WHERE media_id=? ORDER BY box_x').all(id).map(r => [r.name,r.box_x]);
    try {
      for (let pass=0; pass<2; pass++) {
        await ai.startTask('face',{reindex:true});
        const deadline = Date.now()+5000;
        while (ai.getStatus().tasks.face.running && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
        assert.equal(ai.getStatus().tasks.face.running,false);
        assert.equal(ai.getStatus().tasks.face.lastError,null);
        assert.deepEqual(read(),[['乙',0.2],['甲',0.6]]);
        detections = detections.slice(0,1);
      }
    } finally { await ai.stopAll(); }
  });

  it('rediscovers a library that was offline when watchers started', async () => {
    const dir = path.join(root, 'originals'), parked = path.join(root, 'unmounted');
    await photo(path.join(dir, 'first.jpg'));
    const lib = await register(dir);
    const first = media(lib, 'first.jpg');
    db.prepare("UPDATE media SET notes='keep on reconnect' WHERE id=?").run(first);
    await fs.rename(dir, parked);
    scanner.startWatchers();
    await photo(path.join(parked, 'second.jpg'), 'blue');
    await fs.rename(parked, dir);
    const discovered = db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?');
    const deadline = Date.now() + 12000;
    while (!discovered.get(lib, 'second.jpg') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(discovered.get(lib, 'second.jpg'));
    assert.equal(media(lib, 'first.jpg'), first);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(first)!.notes, 'keep on reconnect');
  });

  it('preserves unrelated sidecars and trashes filesystem metadata under a volume root', async () => {
    const dir = path.join(root, 'originals'), album = path.join(dir, 'album');
    await fs.mkdir(album, { recursive: true });
    await fs.writeFile(path.join(album, 'Thumbs.db'), 'fixture');
    await fs.writeFile(path.join(album, '._Thumbs.db'), Buffer.from([0, 5, 22, 7]));
    await fs.writeFile(path.join(album, '._notes'), 'user notes');
    const libraryId = await register(dir);
    const remove = () => post('/api/folder-albums/delete', { libraryId, folderPath: 'album', mode: 'empty_only' });
    assert.equal((await remove()).removedDir, false);
    const notes = path.join(album, '._notes');
    const moved = await moveFilesToOsTrash([notes], [path.parse(dir).root]);
    assert.deepEqual(moved.errors, []);
    assert.deepEqual(moved.trashed, [notes]);
    assert.equal((await remove()).removedDir, true);
    assert.equal(await fs.readFile(path.join(root, 'os-trash', '._notes'), 'utf8'), 'user notes');
    assert.equal(await fs.readFile(path.join(root, 'os-trash', 'album', 'Thumbs.db'), 'utf8'), 'fixture');
  });

  it('retains both Live Photo sources when either track disappears from the destination', async () => {
    const image = path.join(root, 'pair.jpg'), movie = path.join(root, 'pair.mov');
    const destination = path.join(root, 'destination');
    await fs.mkdir(destination);
    await photo(image);
    await fs.writeFile(movie, 'motion fixture');
    const original = await fs.readFile(image);
    await assert.rejects(transferMediaFiles(image, movie, destination, 'pair.jpg', 'move', async () => {
      await fs.rename(path.join(destination, 'pair.mov'), path.join(root, 'disconnected.mov'));
    }));
    assert.deepEqual(await fs.readFile(image), original);
    assert.equal(await fs.readFile(movie, 'utf8'), 'motion fixture');
  });

  it('retains both concurrent originals and rolls back both destinations when recording a pair fails', async () => {
    const dir = path.join(root, 'originals');
    const paths = ['A/image.jpg', 'B/image.jpg'];
    await photo(path.join(dir, paths[0]));
    await photo(path.join(dir, paths[1]), 'blue');
    const original = await Promise.all(paths.map(rel => fs.readFile(path.join(dir, rel))));
    const lib = await register(dir);
    const ids = paths.map(rel => media(lib, rel));
    const move = (id: number, folder: string) => post('/api/media/move-to-folder', {
      mediaIds: [id], targetLibraryId: lib, targetFolderPath: folder, mode: 'move',
    });
    const results = await Promise.all(ids.map(id => move(id, 'destination')));
    assert.deepEqual(results.map(r => r.movedCount), [1, 1]);
    for (const [i, id] of ids.entries()) {
      const row = db.prepare('SELECT rel_path FROM media WHERE id = ?').get(id)!;
      assert.deepEqual(await fs.readFile(path.join(dir, String(row.rel_path))), original[i]);
    }
    await photo(path.join(dir, 'P.jpg'));
    video(path.join(dir, 'P.mov'), 'blue');
    await scanner.queueLibraryScan(lib);
    db.exec("CREATE TRIGGER fail_move BEFORE UPDATE OF rel_path ON media BEGIN SELECT RAISE(ABORT,'rollback fixture'); END");
    const failed = await move(media(lib, 'P.jpg'), 'rollback');
    assert.equal(failed.movedCount, 0);
    assert.equal(failed.errors.length, 1);
    const recovery = await fs.readdir(path.join(dir, 'rollback'));
    assert.equal(recovery.length, 2);
    assert.ok(recovery.every(name => name.startsWith('.lumina-transfer-recovery-')));
    const recoveredFiles = (await Promise.all(recovery.map(name => fs.readdir(path.join(dir, 'rollback', name))))).flat().sort();
    assert.deepEqual(recoveredFiles, ['P.jpg', 'P.mov']);
    await Promise.all(['P.jpg', 'P.mov'].map(file => fs.access(path.join(dir, file))));
  });

  it('rejects nested and aliased roots and keeps shared originals when purging legacy overlapping indexes', async () => {
    const parent = path.join(root, 'parent'), child = path.join(parent, 'child');
    const file = path.join(child, 'one.jpg');
    await photo(file);
    const lib = await register(parent);
    const alias = path.join(root, 'alias');
    await fs.symlink(parent, alias);
    for (const dir of [child, alias, root]) {
      const res = await app.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath: dir } });
      assert.equal(res.statusCode, 409);
    }
    const legacy = Number(db.prepare('INSERT INTO libraries(name,root_path,created_at) VALUES (?,?,?)').run('legacy', child, 'now').lastInsertRowid);
    await scanner.queueLibraryScan(legacy);
    assert.equal((await app.inject('/api/timeline/duplicates')).json().groups.length, 0);
    const other = media(legacy, 'one.jpg');
    await post('/api/media/batch', { action: 'trash', mediaIds: [other] });
    const result = await post('/api/media/purge', { confirm: true, mediaIds: [other] });
    assert.equal(result.purgedCount, 1);
    assert.equal(result.freedBytes, 0);
    await fs.access(file);
    const keeper = media(lib, 'child/one.jpg');
    await post('/api/media/batch', { action: 'trash', mediaIds: [keeper] });
    await fs.rename(parent, path.join(root, 'offline'));
    const offline = await post('/api/media/purge', { confirm: true, mediaIds: [keeper] });
    assert.equal(offline.purgedCount, 0);
    assert.ok(offline.errors.length);
    assert.equal(media(lib, 'child/one.jpg'), keeper);
  });

  it('retains annotations across a partial scan and an empty replacement mount, including small libraries', async () => {
    const dir = path.join(root, 'library'), parked = path.join(root, 'parked');
    await photo(path.join(dir, 'A.jpg'));
    await photo(path.join(dir, 'B.jpg'), 'blue');
    const lib = await register(dir);
    const id = media(lib, 'B.jpg');
    db.prepare("UPDATE media SET notes='my notes', is_favorite=1 WHERE id=?").run(id);
    await fs.rename(path.join(dir, 'B.jpg'), path.join(root, 'held.jpg'));
    await scanner.queueLibraryScan(lib);
    assert.ok(db.prepare('SELECT missing_since FROM media WHERE id=?').get(id)?.missing_since);
    await fs.rename(dir, parked);
    await fs.mkdir(dir);
    await scanner.queueLibraryScan(lib, { forcePrune: true });
    assert.equal(db.prepare('SELECT count(*) AS n FROM media').get()!.n, 2);
    await fs.rmdir(dir);
    await fs.rename(parked, dir);
    await fs.rename(path.join(root, 'held.jpg'), path.join(dir, 'B.jpg'));
    await scanner.queueLibraryScan(lib);
    const row = db.prepare('SELECT * FROM media WHERE id=?').get(id)!;
    assert.equal(row.missing_since, null);
    assert.equal(row.notes, 'my notes');
    assert.equal(row.is_favorite, 1);
  });

  it('distinguishes a plain still and different Live Photo movies in previews and exact groups', async () => {
    const dir = path.join(root, 'library');
    const a = path.join(dir, 'A'), b = path.join(dir, 'B');
    await photo(path.join(a, 'P.jpg'));
    await fs.mkdir(b);
    await fs.copyFile(path.join(a, 'P.jpg'), path.join(b, 'P.jpg'));
    video(path.join(a, 'P.mov'), 'red');
    video(path.join(b, 'P.mov'), 'blue');
    await register(dir);
    assert.deepEqual((await app.inject('/api/timeline/duplicates')).json().groups, []);
    const src = path.join(root, 'source');
    await fs.mkdir(src);
    await fs.copyFile(path.join(a, 'P.jpg'), path.join(src, 'Q.jpg'));
    const preview = () => post('/api/import/local/preview', { sourcePath: src });
    assert.equal((await preview()).duplicateCount, 0);
    await fs.copyFile(path.join(a, 'P.mov'), path.join(src, 'Q.mov'));
    assert.equal((await preview()).duplicateCount, 1);
    await fs.unlink(path.join(a, 'P.mov'));
    assert.equal((await preview()).duplicateCount, 0);
  });

  it('restores same relative paths to their own libraries and skips reused IDs and ambiguous content', async () => {
    const dirs = ['one', 'two'].map(name => path.join(root, name));
    await photo(path.join(dirs[0], 'IMG.jpg'));
    await photo(path.join(dirs[1], 'IMG.jpg'), 'blue');
    const libs = [await register(dirs[0]), await register(dirs[1])];
    const ids = libs.map(lib => media(lib, 'IMG.jpg'));
    for (const [i,id] of ids.entries()) db.prepare('UPDATE media SET notes=? WHERE id=?').run('note-' + i,id);
    const archive = (await post('/api/backup/create', {})).backup.filename;
    db.exec("UPDATE media SET notes='after backup'");
    const restored = await post('/api/backup/restore', { filename: archive, confirm: true });
    assert.equal(restored.restoredMediaMeta, 2);
    assert.deepEqual(ids.map(id => db.prepare('SELECT notes FROM media WHERE id=?').get(id)!.notes), ['note-0', 'note-1']);
    const legacy = db.prepare('SELECT id,root_path FROM libraries').all();
    const old = db.prepare('SELECT * FROM media WHERE id=?').get(ids[0])!;
    assert.equal((await matchBackupMedia(db, legacy, [old])).mediaMap.get(ids[0]), ids[0]);
    assert.equal((await matchBackupMedia(db, legacy, [{ ...old, rel_path: 'other.jpg', filename: 'IMG.jpg' }])).missing, 1);
    const bytes = await fs.readFile(path.join(dirs[0], 'IMG.jpg'));
    await fs.writeFile(path.join(dirs[1], 'IMG.jpg'), bytes);
    db.prepare('UPDATE media SET file_size=?').run(bytes.length);
    const ambiguous = { ...old, library_id: 987, full_hash: createHash('sha256').update(bytes).digest('hex') };
    assert.equal((await matchBackupMedia(db, [], [ambiguous])).ambiguous, 1);
  });

  it('reads a pre-migration backup ZIP and maps a library by its old root after re-registration', async () => {
    const dir = path.join(root, 'restored');
    await photo(path.join(dir, 'old.jpg'));
    const first = await register(dir);
    db.prepare("UPDATE media SET notes='legacy note' WHERE library_id=?").run(first);
    const source = path.join(root, 'prior.db');
    db.prepare('VACUUM INTO ?').run(source);
    const legacy = openDatabase(source);
    dropCatalogArtifacts(legacy);
    legacy.exec(`DROP TRIGGER tag_account_created; DROP TABLE tag_accounts;
      DELETE FROM app_settings WHERE key='tag_catalog_uid';
      DROP TABLE tags;
      CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, color TEXT, created_at TEXT NOT NULL);
      PRAGMA user_version=0`);
    legacy.exec(`DROP TRIGGER set_library_stable; DROP INDEX idx_library_stable; DROP INDEX idx_media_reconnect;
      ALTER TABLE libraries DROP COLUMN stable_id; ALTER TABLE libraries DROP COLUMN root_identity;
      ALTER TABLE media DROP COLUMN missing_since; ALTER TABLE shares DROP COLUMN creator_user_id`);
    for (const table of ['albums','smart_albums']) {
      legacy.exec(`DROP TRIGGER set_${table}_stable; DROP INDEX idx_${table}_stable; ALTER TABLE ${table} DROP COLUMN stable_id`);
    }
    legacy.exec(`DROP INDEX idx_media_period_cover;
      DROP INDEX idx_media_wall_capture;
      DROP INDEX idx_media_wall_modified;
      DROP INDEX idx_media_wall_added;
      ALTER TABLE media DROP COLUMN estimated_period; ALTER TABLE media DROP COLUMN estimate_basis;
      ALTER TABLE media DROP COLUMN scan_date; ALTER TABLE media DROP COLUMN manual_location;
      ALTER TABLE media DROP COLUMN legacy_date_check; ALTER TABLE media DROP COLUMN live_split;
      INSERT INTO albums(name,description,created_at,updated_at) VALUES('旧同名','甲','now','now'),('旧同名','乙','now','now');
      INSERT INTO smart_albums(name,icon,filter_json,created_at,updated_at) VALUES('旧智能','star','{}','now','now'),('旧智能','star','{}','now','now')`);
    legacy.close();
    const out = createWriteStream(path.join(root, 'data', 'backups', 'legacy.zip'));
    const done = finished(out);
    const zip = new ZipArchive();
    zip.pipe(out);
    zip.file(source, { name: 'lumina.db' });
    await zip.finalize();
    await done;
    await app.inject({ method: 'DELETE', url: '/api/libraries/' + first });
    const current = await register(dir);
    assert.notEqual(current, first);
    await post('/api/media/batch-date', { mediaIds:[media(current,'old.jpg')], mode:'keep',
      estimatedDate:{startYear:1986,endYear:1986,season:null,basis:'旧相册题字'} });
    const result = await post('/api/backup/restore', { filename: 'legacy.zip', confirm: true });
    assert.equal(result.restoredMediaMeta, 1);
    assert.equal(db.prepare('SELECT notes FROM media WHERE library_id=?').get(current)?.notes, 'legacy note');
    assert.equal(db.prepare('SELECT estimate_basis FROM media WHERE library_id=?').get(current)?.estimate_basis,'旧相册题字');
    assert.equal(result.albumConflicts,4);
    assert.equal(db.prepare("SELECT count(*) n FROM albums WHERE name='旧同名'").get()?.n,0);
    assert.equal(db.prepare("SELECT count(*) n FROM smart_albums WHERE name='旧智能'").get()?.n,0);
  });

  it('resumes an old upload and indexes the completed still and movie as one asset', async () => {
    const dir = path.join(root, 'destination');
    await fs.mkdir(dir);
    const libraryId = await register(dir);
    await photo(path.join(root, 'motion.jpg'));
    video(path.join(root, 'motion.mov'), 'blue');
    const init = async (name: string, legacy: boolean) => {
      const file = await fs.readFile(path.join(root, name)), chunkSize = 1024, mtimeMs = 1701;
      if (legacy) {
        const id = createHash('sha256').update(['admin',name,file.length,mtimeMs,libraryId,'',0,1].join('|')).digest('hex').slice(0,24);
        const chunkDir = path.join(root, 'data', 'tmp','chunks',id);
        await fs.mkdir(chunkDir,{ recursive:true });
        await fs.writeFile(path.join(chunkDir,'meta.json'), JSON.stringify({ uploadId:id, filename:name, fileSize:file.length,
          mtimeMs, libraryId, targetFolderPath:'', organizeByMonth:false, skipDuplicates:true, chunkSize, totalChunks:Math.ceil(file.length/chunkSize) }));
        await fs.writeFile(path.join(chunkDir,'chunk_0.part'),file.subarray(0,chunkSize));
      }
      const start = await post('/api/import/chunked/init',{ filename:name, sourceKey:name, fileSize:file.length,
        mtimeMs, libraryId, chunkSize, chunkHashes: Array.from({length: Math.ceil(file.length/chunkSize)}, (_,i) =>
          createHash('sha256').update(file.subarray(i*chunkSize,(i+1)*chunkSize)).digest('hex')) });
      if (legacy) assert.deepEqual(start.uploadedChunks,[0]);
      for (let i=legacy?1:0;i<start.totalChunks;i++) {
        const res = await app.inject({ method:'PUT', url:`/api/import/chunked/${start.uploadId}/${i}`,
          headers: {'content-type':'application/octet-stream'}, payload:file.subarray(i*chunkSize,(i+1)*chunkSize) });
        assert.equal(res.statusCode,200);
      }
      return start.uploadId;
    };
    const primary = await init('motion.jpg',true), companion = await init('motion.mov',false);
    const finish = { companionId: companion, operationId: '1234567890abcdef1234567890abcdef' };
    const result = await post(`/api/import/chunked/${primary}/complete`, finish);
    assert.deepEqual(await post(`/api/import/chunked/${primary}/complete`, finish), result);
    assert.equal(result.importedCount,1);
    const rows = db.prepare('SELECT live_photo_rel_path FROM media').all();
    assert.equal(rows.length,1);
    assert.equal(rows[0].live_photo_rel_path,'motion.mov');
  });

  it('requires remote login and limits share management to the current owner and library scope', async () => {
    const remote = await app.inject({ method: 'GET', url: '/api/libraries', remoteAddress: '192.168.1.31' });
    assert.equal(remote.statusCode, 401);
    const net = (await app.inject('/api/system/network')).json();
    const dir = path.join(root, 'shared');
    await photo(path.join(dir, 'pic.jpg'));
    const lib = await register(dir);
    assert.deepEqual(net.lanAddresses, []);
    const artist = await loginMember('artist', [lib]), editor = await loginMember('editor', [lib]);
    const adminShare = (await post('/api/shares', { shareType: 'selection', mediaIds: [media(lib, 'pic.jpg')] })).share;
    const own = (await post('/api/shares', { shareType: 'folder', libraryId: lib }, artist.cookie)).share;
    const list = async (cookie?: string) => (await app.inject({ method: 'GET', url: '/api/shares', headers: cookie ? { cookie } : {} })).json().shares;
    assert.deepEqual((await list(artist.cookie)).map((s: {id: number}) => s.id), [own.id]);
    assert.deepEqual(await list(editor.cookie), []);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/shares/' + adminShare.id, headers: { cookie: artist.cookie } })).statusCode, 404);
    assert.equal((await app.inject('/api/public/shares/' + own.token)).json().itemCount, 1);
    db.prepare("UPDATE users SET allowed_library_ids='[]' WHERE id=?").run(artist.id);
    assert.deepEqual(await list(artist.cookie), []);
    assert.equal((await app.inject('/api/public/shares/' + own.token)).statusCode, 404);
    assert.equal((await list()).length, 2);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/shares/' + own.id })).statusCode, 200);
  });

  it('delivers clean playable media, Live Photo companions and ZIPs under the same sharing policy', async () => {
    const dir = path.join(root, 'shared');
    await photo(path.join(dir, 'pair.jpg'));
    video(path.join(dir, 'pair.mov'), 'red');
    video(path.join(dir, 'clip.mp4'), 'blue');
    const lib = await register(dir);
    const still = media(lib, 'pair.jpg'), clip = media(lib, 'clip.mp4');
    const share = async (download: boolean, strip: boolean) => '/api/public/shares/' + (await post('/api/shares',
      { shareType: 'selection', mediaIds: [still, clip], allowDownload: download, stripExif: strip })).share.token;
    const safe = await share(true, true);
    const viewing = await share(false, false);
    const original = await fs.readFile(path.join(dir, 'clip.mp4'));
    assert.ok(original.includes(mark));
    const controls = await share(true, false);
    assert.deepEqual((await app.inject(controls + '/media/' + clip + '/original')).rawPayload, original);
    for (const [i, url] of [safe + '/media/' + clip + '/original', safe + '/media/' + clip + '/video',
      safe + '/media/' + still + '/live-video', viewing + '/media/' + clip + '/video',
      viewing + '/media/' + clip + '/video?transcode=1', viewing + '/media/' + still + '/live-video?transcode=1'].entries()) {
      const res = await app.inject(url);
      assert.equal(res.statusCode, 200, res.statusMessage);
      assert.equal(res.headers['content-type'], 'video/mp4');
      const file = path.join(root, i + '.mp4');
      await fs.writeFile(file, res.rawPayload);
      const probe = await probeVideo(file);
      assert.equal(probe.videoCodec, 'h264');
      const tags = await exiftool.readRaw(file, ['-n']);
      assert.ok(!JSON.stringify(tags).includes(mark));
      assert.ok(!Object.keys(tags).some(k => /GPS|location/i.test(k)));
      execFileSync(FFMPEG_BIN, ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'null', '-']);
    }
    const zip = await app.inject(safe + '/download-zip');
    assert.equal(zip.statusCode, 200);
    assert.ok(zip.rawPayload.includes('clip.mp4') && zip.rawPayload.includes('pair.mp4'));
    assert.ok(!zip.rawPayload.includes(mark));
    assert.equal((await app.inject(viewing + '/media/' + still + '/original')).statusCode, 403);
    assert.equal((await app.inject(viewing + '/media/' + still + '/video')).statusCode, 404);
    assert.equal((await app.inject(viewing + '/download-zip')).statusCode, 403);
    assert.equal((await app.inject(viewing + '/media/' + still + '/live-video?transcode=1&download=1')).statusCode, 403);
    const range = await app.inject({ method: 'GET', url: safe + '/media/' + clip + '/video', headers: { range: 'bytes=0-15' } });
    assert.equal(range.statusCode, 206);
    assert.equal(range.rawPayload.length, 16);
  });

  it('paginates tied timestamps in both directions and rebuilds legacy FTS row identities', async () => {
    db.prepare('INSERT INTO libraries(name, root_path, created_at) VALUES (?,?,?)').run('pages',root,'now');
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<601)
      INSERT INTO media(library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
      SELECT 1, i||'.jpg', 'pic'||i, 'jpg','photo','image/jpeg',1,9,'now',9,'2026-11','2026-11-21','now','now' FROM n`);
    const base = '/api/timeline/bucket/2026-11';
    const first = (await app.inject(base)).json();
    assert.equal(first.items.length, 128);
    const second = (await app.inject(base + '?cursor=' + first.nextCursor)).json();
    assert.equal(second.items[0].id, first.items.at(-1).id - 1);
    const reverse = (await app.inject(base + '?direction=prev&cursor=9:' + second.items[0].id)).json();
    assert.deepEqual(reverse.items, first.items);
    const ids = (await app.inject(base + '?idsOnly=1&limit=10000')).json();
    assert.equal(ids.ids.length, 512);
    const tail = (await app.inject(base + '?idsOnly=1&cursor=' + ids.nextCursor)).json();
    assert.equal(new Set([...ids.ids, ...tail.ids]).size, 601);
    db.exec("INSERT INTO media_fts(rowid,media_id,filename) VALUES(999,1,'stale'); UPDATE app_settings SET value='3' WHERE key='fts_version'");
    initSchema(db);
    assert.equal(db.prepare('SELECT count(*) n FROM media_fts WHERE rowid != media_id').get()!.n, 0);
    db.prepare("UPDATE media SET filename='renamed.jpg' WHERE id=43").run();
    syncMediaFtsBatch(db,[43]);
    assert.equal(db.prepare("SELECT rowid FROM media_fts WHERE media_fts MATCH 'renamed'").get()!.rowid, 43);
  });

  it('rejects application storage, its ancestors, and cache aliases as library roots', async () => {
    const cache = path.join(root, 'data', 'thumbs', 'sm');
    const alias = path.join(root, 'cache-alias');
    await fs.symlink(cache, alias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const rootPath of [cache, path.join(root, 'data'), root, alias]) {
      const res = await app.inject({ method: 'POST', url: '/api/libraries', payload: { rootPath } });
      assert.equal(res.statusCode, 409, res.body);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM libraries').get()!.n, 0);
  });

  it('binds folder deletion to the confirmed subtree, versions and session, even when the count stays the same', async () => {
    const dir = path.join(root, 'library'), folderPath = 'Trip';
    const file = path.join(dir, folderPath, 'nested', 'one.jpg');
    await photo(file);
    const libraryId = await register(dir);
    const target = { libraryId, folderPath };
    const preview = () => post('/api/folder-albums/delete/preview', target);
    const commit = (planId: string, cookie?: string) => app.inject({
      method: 'POST', url: '/api/folder-albums/delete/checked',
      payload: { ...target, mode: 'trash_contents', planId }, headers: cookie ? {cookie} : {},
    });
    const legacy = await app.inject({
      method: 'POST', url: '/api/folder-albums/delete', payload: { ...target, mode: 'trash_contents' },
    });
    assert.equal(legacy.statusCode, 409, 'a legacy, unconfirmed request must not trash a whole tree');
    const first = await preview();
    assert.equal(first.count, 1);
    await photo(path.join(dir, folderPath, 'nested', 'two.jpg'), 'blue');
    await scanner.queueLibraryScan(libraryId);
    assert.equal((await commit(first.planId)).statusCode, 409);
    const second = await preview();
    assert.equal(second.count, 2);
    await photo(file, 'green');
    assert.equal((await commit(second.planId)).statusCode, 409, 'the bytes changed before the scanner ran');
    await scanner.queueLibraryScan(libraryId);
    const third = await preview();
    assert.equal(third.count, 2);
    db.prepare("UPDATE media SET source_epoch=':next' WHERE id=?").run(media(libraryId, 'Trip/nested/one.jpg'));
    assert.equal((await commit(third.planId)).statusCode, 409, 'same count and paths, different indexed version');
    const member = await loginMember('folder_member', [libraryId]);
    assert.equal((await commit((await preview()).planId, member.cookie)).statusCode, 409);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM media WHERE deleted_at IS NOT NULL').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM deleted_folders').get()?.n, 0);
    const fresh = await preview();
    const done = await commit(fresh.planId);
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().trashedMediaCount, 2);
    assert.equal(done.json().removedDir, false);
    assert.equal((await commit(fresh.planId)).statusCode, 409);
  });

  it('cancels folder trash on client disconnect before committing the catalog', async () => {
    app.addHook('preHandler', (req, _reply, done) => {
      if (req.url === '/api/folder-albums/delete/checked') {
        queueMicrotask(() => Object.defineProperty(req.raw, 'aborted', {value: true}));
      }
      done();
    });
    const dir = path.join(root, 'library');
    await photo(path.join(dir, 'trip', 'one.jpg'));
    const target = {libraryId: await register(dir), folderPath:'trip'};
    const {planId} = await post('/api/folder-albums/delete/preview', target);
    const result = await app.inject({method:'POST', url:'/api/folder-albums/delete/checked',
      payload:{...target, mode:'trash_contents', planId}});
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM media WHERE deleted_at IS NOT NULL').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM deleted_folders').get()?.n, 0);
  });

  it('requires a fresh empty folder preview and preserves an unindexed file with an accurate receipt', async () => {
    const dir = path.join(root, 'library'), folder = path.join(dir, 'Empty');
    await fs.mkdir(folder, {recursive:true});
    const target = {libraryId: await register(dir), folderPath: 'Empty'};
    const preview = () => post('/api/folder-albums/delete/preview', target);
    const commit = (planId: string) => app.inject({ method:'POST', url:'/api/folder-albums/delete/checked',
      payload: {...target, mode:'empty_only', planId} });
    const first = await preview();
    assert.equal(first.count, 0);
    await fs.rename(folder, path.join(dir, 'Parked'));
    await fs.mkdir(folder);
    assert.equal((await commit(first.planId)).statusCode, 409);
    await fs.writeFile(path.join(folder, 'notes.txt'), 'keep');
    const plan = await preview();
    const result = await commit(plan.planId);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().removedDir, false);
    assert.equal(result.json().trashedMediaCount, 0);
    assert.equal(await fs.readFile(path.join(folder,'notes.txt'), 'utf8'), 'keep');
    assert.equal((await commit(plan.planId)).statusCode, 409, 'preview is one-use even if nothing changed');
  });

  it('retires exact and nested folder shares on immediate and deferred deletion', async () => {
    const dir = path.join(root, 'library');
    await fs.mkdir(path.join(dir, 'Empty', 'nested'), { recursive: true });
    await photo(path.join(dir, 'Deferred', 'nested', 'pic.jpg'));
    const libId = await register(dir);
    const share = async (folderPath: string) => (await post('/api/shares',
      { shareType: 'folder', libraryId: libId, folderPath })).share.token as string;
    const rootToken = await share('');
    for (const folder of ['Empty', 'Deferred']) {
      const tokens = [await share(folder), await share(folder + '/nested')];
      const plan = await post('/api/folder-albums/delete/preview', { libraryId: libId, folderPath: folder });
      assert.equal(plan.count, folder === 'Empty' ? 0 : 1);
      await post('/api/folder-albums/delete/checked', {
        planId: plan.planId,
        libraryId: libId, folderPath: folder, mode: folder === 'Empty' ? 'empty_only' : 'trash_contents',
      });
      if (folder === 'Deferred') {
        const id = media(libId, 'Deferred/nested/pic.jpg');
        await post('/api/media/purge', { confirm: true, mediaIds: [id] });
      }
      await fs.mkdir(path.join(dir, folder, 'nested'), { recursive: true });
      for (const token of tokens) {
        assert.equal(db.prepare('SELECT id FROM shares WHERE token=?').get(token), undefined);
        assert.equal((await app.inject('/api/public/shares/' + token)).statusCode, 404);
      }
    }
    assert.equal((await app.inject('/api/public/shares/' + rootToken)).statusCode, 200);
    await fs.rename(dir, path.join(root, 'parked'));
    await fs.mkdir(dir);
    assert.equal((await app.inject('/api/public/shares/' + rootToken)).statusCode, 404);
  });

  it('restores the entire folder after a failed database transaction and moves its cover, share and FTS together', async () => {
    const from = path.join(root, 'from'), to = path.join(root, 'to');
    await photo(path.join(from, '旅行', 'sub', 'pic.jpg'));
    await fs.writeFile(path.join(from, '旅行', 'original.txt'), 'unindexed original');
    await fs.mkdir(to);
    const source = await register(from), target = await register(to), id = media(source, '旅行/sub/pic.jpg');
    await post('/api/folder-albums/cover', { libraryId: source, folderPath: '旅行', coverMediaId: id });
    const share = (await post('/api/shares', { shareType: 'folder', libraryId: source, folderPath: '旅行' })).share;
    db.exec("CREATE TRIGGER fail_folder BEFORE UPDATE OF rel_path ON media BEGIN SELECT RAISE(ABORT,'rollback'); END");
    const failed = await app.inject({ method: 'POST', url: '/api/folder-albums/rename',
      payload: { libraryId: source, folderPath: '旅行', newName: 'renamed' } });
    assert.ok(failed.statusCode >= 400);
    assert.deepEqual(await fs.readdir(from), ['旅行']);
    assert.equal(await fs.readFile(path.join(from, '旅行', 'original.txt'), 'utf8'), 'unindexed original');
    assert.equal(media(source, '旅行/sub/pic.jpg'), id);
    db.exec('DROP TRIGGER fail_folder');
    await post('/api/folder-albums/move-folder', { libraryId: source, folderPath: '旅行', targetLibraryId: target, targetParentPath: 'archive' });
    assert.equal(media(target, 'archive/旅行/sub/pic.jpg'), id);
    assert.equal(await fs.readFile(path.join(to, 'archive/旅行/original.txt'), 'utf8'), 'unindexed original');
    assert.equal(db.prepare('SELECT folder_path FROM media_fts WHERE rowid=?').get(id)!.folder_path, 'archive/旅行/sub');
    assert.equal(db.prepare('SELECT cover_media_id FROM folder_covers WHERE library_id=? AND folder_path=?').get(target, 'archive/旅行')!.cover_media_id, id);
    assert.equal((await app.inject('/api/public/shares/' + share.token)).json().itemCount, 1);
  });

  it('reserves offline catalog filenames and directory names before moving new originals', async () => {
    const dir = path.join(root, 'library');
    await photo(path.join(dir, 'dest', 'image.jpg'));
    await photo(path.join(dir, 'source', 'image.jpg'), 'blue');
    const libraryId = await register(dir), original = media(libraryId, 'dest/image.jpg');
    await fs.rename(path.join(dir, 'dest'), path.join(root, 'parked'));
    const denied = await app.inject({ method: 'POST', url: '/api/folder-albums/rename',
      payload: { libraryId, folderPath: 'source', newName: 'dest' } });
    assert.equal(denied.statusCode, 409);
    const res = await post('/api/media/move-to-folder', { mediaIds: [media(libraryId, 'source/image.jpg')], targetLibraryId: libraryId,
      targetFolderPath: 'dest', mode: 'move' });
    assert.equal(res.movedCount, 1);
    assert.deepEqual(await fs.readdir(path.join(dir, 'dest')), ['image (1).jpg']);
    assert.equal(media(libraryId, 'dest/image.jpg'), original);
  });

  it('keeps a shared original when one of the two selected trash records has an offline motion track', async () => {
    const dir = path.join(root, 'library'), inner = path.join(dir, 'child');
    await photo(path.join(inner, 'pic.jpg'));
    const libraryId = await register(dir);
    const legacy = Number(db.prepare('INSERT INTO libraries(name,root_path,created_at) VALUES (?,?,?)').run('nested',inner,'now').lastInsertRowid);
    await scanner.queueLibraryScan(legacy);
    const keeper = media(libraryId, 'child/pic.jpg'), alias = media(legacy, 'pic.jpg');
    db.prepare("UPDATE media SET live_photo_rel_path='child/pic.mov', live_photo_size=5 WHERE id=?").run(keeper);
    await post('/api/media/batch', { action: 'trash', mediaIds: [keeper, alias] });
    const cleared = await post('/api/media/purge', { confirm: true, mediaIds: [keeper, alias] });
    assert.equal(cleared.purgedCount, 1);
    assert.equal(cleared.freedBytes, 0);
    assert.ok(cleared.errors.length);
    assert.equal(media(libraryId, 'child/pic.jpg'), keeper);
    await fs.access(path.join(inner, 'pic.jpg'));
  });

  it('preserves named faces and OCR when only the motion track or photo timestamp changes', async () => {
    const dir = path.join(root, 'library');
    const still = path.join(dir, 'pair.jpg'), motion = path.join(dir, 'pair.mov');
    await photo(still);
    const lib = await register(dir), id = media(lib, 'pair.jpg');
    db.prepare('INSERT INTO media_ai_state(media_id,ocr_done,ocr_text,updated_at) VALUES (?,1,?,?)').run(id,'文字','now');
    const person = db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES('Alice','now','now')").run().lastInsertRowid;
    db.prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES (?,?,0,0,1,1,X'01','now')").run(id,person);
    video(motion, 'blue');
    await scanner.queueLibraryScan(lib);
    assert.equal(db.prepare('SELECT live_photo_rel_path FROM media WHERE id=?').get(id)?.live_photo_rel_path, 'pair.mov');
    await fs.rename(motion, path.join(root, 'offline.mov'));
    await fs.utimes(still, new Date(), new Date(Date.now() + 60000));
    await scanner.queueLibraryScan(lib);
    assert.equal(db.prepare('SELECT live_photo_rel_path FROM media WHERE id=?').get(id)?.live_photo_rel_path, 'pair.mov');
    assert.equal(db.prepare('SELECT person_id FROM media_faces WHERE media_id=?').get(id)?.person_id, person);
    assert.equal(db.prepare('SELECT ocr_text FROM media_ai_state WHERE media_id=?').get(id)?.ocr_text, '文字');
  });

  it('retains annotations when a replacement disk shares a single matching sample, and can reconnect an empty library', async () => {
    const dir = path.join(root,'disk');
    await photo(path.join(dir,'a.jpg')); await photo(path.join(dir,'b.jpg'),'blue');
    const lib = await register(dir);
    const old = db.prepare('SELECT root_identity FROM libraries WHERE id=?').get(lib)!.root_identity;
    await fs.rename(dir, path.join(root,'original'));
    await fs.mkdir(dir);
    await fs.copyFile(path.join(root,'original/a.jpg'), path.join(dir,'a.jpg'));
    await photo(path.join(dir,'b.jpg'),'green');
    await scanner.queueLibraryScan(lib, { forcePrune: true });
    assert.equal(db.prepare('SELECT root_identity FROM libraries WHERE id=?').get(lib)!.root_identity, old);
    const empty = path.join(root,'empty');
    await fs.mkdir(empty);
    const emptyId = await register(empty);
    await fs.rename(empty,path.join(root,'old-empty'));
    await photo(path.join(empty,'first.jpg'));
    await scanner.queueLibraryScan(emptyId);
    assert.ok(media(emptyId,'first.jpg'));
  });

  it('serializes simultaneous duplicate-skipping imports and keeps two intentional copies', async () => {
    const to = path.join(root,'to'), a = path.join(root,'a'), b = path.join(root,'b');
    await fs.mkdir(to);
    const targetLibraryId = await register(to);
    await photo(path.join(a,'pic.jpg'));
    await fs.mkdir(b);
    await fs.copyFile(path.join(a,'pic.jpg'),path.join(b,'pic.jpg'));
    const run = (sourcePath: string, skipDuplicates: boolean) => post('/api/import/local/execute', {
      sourcePath, targetLibraryId, transferMode:'copy', skipDuplicates,
    });
    const batch = await Promise.all([run(a,true),run(b,true)]);
    assert.equal(batch.reduce((v,r) => v+r.importedCount,0),1);
    assert.equal(batch.reduce((v,r) => v+r.duplicateCount,0),1);
    assert.equal((await run(a,false)).importedCount,1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM media').get()!.n,2);
  });

  it('rechecks an entire selection after a scope change and enforces folder case and disk identity on public files', async () => {
    const a = path.join(root,'one'), b = path.join(root,'two');
    await photo(path.join(a,'Album','pic.jpg'));
    await photo(path.join(b,'pic.jpg'),'blue');
    const first=await register(a), second=await register(b), id=media(first,'Album/pic.jpg');
    const member=await loginMember('owner',[first,second]);
    const selected=(await post('/api/shares',{ shareType:'selection',mediaIds:[id,media(second,'pic.jpg')] }, member.cookie)).share;
    const link='/api/public/shares/'+ selected.token;
    assert.equal((await app.inject(link)).json().itemCount,2);
    db.prepare('UPDATE users SET allowed_library_ids=? WHERE id=?').run(JSON.stringify([first]),member.id);
    assert.equal((await app.inject(link)).statusCode,404);
    assert.equal((await app.inject(link+'/media/'+id+'/original')).statusCode,404);
    const folder=(await post('/api/shares',{ shareType:'folder', libraryId:first, folderPath:'Album' })).share;
    const folderLink='/api/public/shares/'+folder.token;
    db.prepare("UPDATE media SET folder_path='album/sub' WHERE id=?").run(id);
    assert.equal((await app.inject(folderLink)).json().itemCount,0);
    db.prepare("UPDATE media SET folder_path='Album' WHERE id=?").run(id);
    const live=await app.inject(folderLink+'/media/'+id+'/original');
    assert.equal(live.statusCode,200);
    assert.match(String(live.headers['cache-control']),/no-store/);
    await fs.rename(a,path.join(root,'parked'));
    await photo(path.join(a,'Album','pic.jpg'),'green');
    assert.equal((await app.inject(folderLink+'/media/'+id+'/original')).statusCode,404);
    assert.equal((await app.inject(folderLink+'/media/'+id+'/thumb/sm')).statusCode,404);
    assert.equal((await app.inject(folderLink+'/download-zip')).statusCode,404);
    db.prepare("UPDATE users SET role='admin' WHERE id=?").run(member.id);
    const account=await app.inject({ url:'/api/users', headers:{cookie:member.cookie} });
    assert.equal(account.statusCode,403);
    assert.equal((await app.inject('/api/users')).statusCode,200);
  });

  it('keeps edit history attached to a moved photo when its former filename is reused', async () => {
    const dir = path.join(root, 'originals');
    const first = path.join(dir, 'family.jpg');
    await photo(first);
    const original = await fs.readFile(first);
    await fs.mkdir(path.join(dir, 'archive'));
    const lib = await register(dir);
    const id = media(lib, 'family.jpg');
    await post(`/api/media/${id}/transform`, { rotate: 90, saveMode: 'replace' });
    await post('/api/media/move-to-folder', { mediaIds: [id], mode: 'move', targetLibraryId: lib, targetFolderPath: 'archive' });
    await photo(first, 'blue');
    await scanner.queueLibraryScan(lib);
    const other = media(lib, 'family.jpg');
    assert.notEqual(other, id);
    assert.equal((await app.inject(`/api/media/${other}`)).json().hasOriginalBackup, false);
    assert.equal((await app.inject({method: 'POST', url: `/api/media/${other}/revert-original`})).statusCode, 404);
    const moved = path.join(dir, 'archive', 'family.jpg');
    const edited = await fs.readFile(moved);
    const blue = await fs.readFile(first);
    await fs.writeFile(moved, blue);
    assert.equal((await app.inject({method: 'POST', url: `/api/media/${id}/revert-original`})).statusCode, 409);
    assert.deepEqual(await fs.readFile(moved), blue);
    await fs.writeFile(moved, edited);
    await post(`/api/media/${id}/revert-original`, {});
    assert.deepEqual(await fs.readFile(moved), original);
    assert.deepEqual(await fs.readFile(first), blue);
  });

  it('publishes an edited copy while its thumbnail cache is unavailable', async () => {
    const dir = path.join(root, 'originals');
    await photo(path.join(dir, 'family.jpg'));
    const lib = await register(dir);
    const id = media(lib, 'family.jpg');
    const cache = path.join(root, 'data', 'thumbs', 'sm');
    await fs.rename(cache, cache + '-saved');
    await fs.writeFile(cache, 'test fixture');
    const { media: copy } = await post(`/api/media/${id}/transform`, { flipH: true, saveMode: 'copy' });
    assert.ok((await fs.stat(path.join(dir, copy.filename))).isFile());
    const original = await fs.readFile(path.join(dir, 'family.jpg'));
    await post(`/api/media/${id}/rotate`, { angle: 90 });
    await post(`/api/media/${id}/transform`, { flipH: true, saveMode: 'replace' });
    await post(`/api/media/${id}/revert-original`, {});
    assert.deepEqual(await fs.readFile(path.join(dir, 'family.jpg')), original);
    assert.equal(db.prepare('SELECT thumb_ready FROM media WHERE id=?').get(id)?.thumb_ready, 0);
    await fs.unlink(cache);
    await fs.rename(cache + '-saved', cache);
    assert.equal((await app.inject(`/api/media/${copy.id}/thumb/sm`)).statusCode, 200);
    assert.equal((await app.inject(`/api/media/${id}/thumb/sm`)).statusCode, 200);
    assert.equal(db.prepare('SELECT thumb_ready FROM media WHERE id=?').get(id)?.thumb_ready, 1);
  });

  it('restores both people in a group photo and keeps repeated restores idempotent', async () => {
    const dir = path.join(root, 'originals');
    await photo(path.join(dir, 'family.jpg'));
    const id = media(await register(dir), 'family.jpg');
    for (const [name, x] of [['Alice', 0.1], ['Bob', 0.7]] as const) {
      const person = db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES(?,'now','now')").run(name).lastInsertRowid;
      db.prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,?,?,0.2,0.1,0.1,?,'now')")
        .run(id, person, x, Buffer.from(new Float32Array([1, 0]).buffer));
    }
    const { backup } = await post('/api/backup/create', {});
    assert.equal(backup.identityCoverage.identified, 1, 'the group photo must have a verified archive identity');
    const archive = backup.filename;
    db.exec('DELETE FROM media_faces; DELETE FROM people');
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await post('/api/backup/restore', { filename: archive, confirm: true });
      assert.equal(result.restoredFaces, 2);
      assert.equal(result.skippedFaces, 0);
      assert.deepEqual(db.prepare('SELECT p.name FROM people p JOIN media_faces f ON p.id=f.person_id WHERE f.media_id=? ORDER BY p.name')
        .all(id).map(row => row.name), ['Alice', 'Bob']);
    }
    const [a, b] = db.prepare('SELECT id FROM people ORDER BY name').all().map(p => Number(p.id));
    await post('/api/people/merge', { sourcePersonIds: [b], targetPersonId: a });
    const payload = { filename: archive, confirm: true };
    const preview = await post('/api/backup/restore', { filename: archive, preview: true });
    assert.equal(preview.personConflicts, 1);
    assert.equal(preview.safetyBackupFilename, '');
    const keep = await post('/api/backup/restore', payload);
    assert.equal(keep.skippedFaces, 2);
    assert.equal(keep.matchedFaces, 2);
    assert.equal(keep.preservedFaces, 2);
    assert.equal(db.prepare('SELECT COUNT(DISTINCT person_id) n FROM media_faces').get()?.n, 1);
    const split = await post('/api/backup/restore', { ...payload, splitPeople: true });
    assert.equal(split.restoredFaces, 2);
    assert.equal(split.preservedFaces, 0);
    assert.deepEqual(db.prepare('SELECT name FROM people ORDER BY name').all().map(p => p.name), ['Alice', 'Bob']);
  });

  it('keeps prior AI curation pending when a reindex cannot read the photo', async () => {
    const dir = path.join(root, 'originals');
    const filename = 'Screenshot-family.jpg';
    await photo(path.join(dir, filename));
    const id = media(await register(dir), filename);
    // Scanning schedules thumbnail generation without waiting for it. Drain it
    // before removing the inputs, or a late preview can make reindexing succeed.
    await scanner.processPendingThumbnails();
    const config = createConfig({ dataDir: path.join(root, 'data') });
    db.prepare('UPDATE media SET is_screenshot=1 WHERE id=?').run(id);
    db.prepare("INSERT INTO media_ai_state(media_id,ocr_done,face_done,ocr_text,updated_at) VALUES (?,1,1,'旧文字','now')").run(id);
    const person = db.prepare("INSERT INTO people(name,created_at,updated_at) VALUES('Alice','now','now')").run().lastInsertRowid;
    db.prepare("INSERT INTO media_faces(media_id,person_id,box_x,box_y,box_w,box_h,embedding,created_at) VALUES(?,?,0,0,1,1,?,'now')")
      .run(id, person, Buffer.from(new Float32Array([1, 0]).buffer));
    await fs.rename(path.join(dir, filename), path.join(root, filename));
    for (const cachePath of [getSmallThumbPath(config, id), getLargeThumbPath(config, id)]) {
      await fs.rm(cachePath, { force: true });
      await assert.rejects(fs.stat(cachePath), { code: 'ENOENT' });
    }
    for (const task of ['face', 'ocr']) {
      await post('/api/ai/start', {task, reindex: true});
      let status = (await app.inject('/api/ai/status')).json().tasks[task];
      const deadline = Date.now() + 5000;
      while (status.running && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        status = (await app.inject('/api/ai/status')).json().tasks[task];
      }
      assert.equal(status.running, false);
      assert.equal(status.pending, 1);
      assert.ok(status.lastError);
    }
    const ai = db.prepare('SELECT ocr_done,face_done,ocr_text FROM media_ai_state WHERE media_id=?').get(id)!;
    assert.deepEqual([ai.face_done, ai.ocr_done, ai.ocr_text], [0, 0, '旧文字']);
    assert.equal(db.prepare('SELECT person_id FROM media_faces WHERE media_id=?').get(id)?.person_id, person);
  });

  it('uses the source modification date for both browser upload modes', async () => {
    const dir = path.join(root, 'collection');
    await fs.mkdir(dir);
    const libraryId = await register(dir);
    const mtimeMs = Date.UTC(2010, 7, 8, 12);
    const pixels = await sharp({ create: {width: 32, height: 48, channels: 3, background: 'red'} }).png().toBuffer();
    const form = new FormData();
    form.append('libraryId', String(libraryId));
    form.append('organizeByMonth', '1');
    form.append('mtimeMs', String(mtimeMs));
    form.append('files', new Blob([pixels]), 'multipart.png');
    const request = new Response(form);
    const uploaded = await app.inject({ method: 'POST', url: '/api/import/upload',
      headers: {'content-type': request.headers.get('content-type')!}, payload: Buffer.from(await request.arrayBuffer()) });
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    const { uploadId } = await post('/api/import/chunked/init', {filename: 'chunk.png', fileSize: pixels.length,
      libraryId, mtimeMs, organizeByMonth: true, skipDuplicates: false, chunkSize: 1024,
      chunkHashes: [createHash('sha256').update(pixels).digest('hex')]});
    const part = await app.inject({method: 'PUT', url: `/api/import/chunked/${uploadId}/0`,
      headers: {'content-type':'application/octet-stream'}, payload: pixels});
    assert.equal(part.statusCode, 200);
    await post(`/api/import/chunked/${uploadId}/complete`, {});
    assert.deepEqual(db.prepare('SELECT rel_path, month_bucket FROM media ORDER BY filename').all()
      .map(r => [r.rel_path, r.month_bucket]), [
      ['2010/2010-08/chunk.png', '2010-08'], ['2010/2010-08/multipart.png', '2010-08'],
    ]);
  });

  it('accepts 40,000 selected IDs through export, scoped shares and folder operations', async () => {
    const dir=path.join(root,'library');
    await fs.mkdir(dir);
    const lib=await register(dir);
    db.prepare(`WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM s WHERE i<40000)
      INSERT INTO media(library_id,rel_path,filename,ext,media_type,mime_type,file_size,mtime_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
      SELECT ?,i||'.jpg',i||'.jpg','jpg','photo','image/jpeg',1,1,'now',1,'2026-11','2026-11-21','now','now' FROM s`).run(lib);
    const member=await loginMember('bulk',[lib]);
    const ids=Array.from({length:40000},(_,i)=>i+1);
    const job=await post('/api/export/prepare',{scope:'selection',mediaIds:ids},member.cookie);
    assert.equal(job.count,ids.length);
    const share=(await post('/api/shares',{shareType:'selection',mediaIds:ids},member.cookie)).share;
    assert.equal(db.prepare('SELECT count(*) AS n FROM share_media WHERE share_id=?').get(share.id)!.n,ids.length);
    const firstPage = (await app.inject('/api/public/shares/' + share.token)).json();
    const secondPage = (await app.inject('/api/public/shares/' + share.token + '?page=2')).json();
    assert.equal(firstPage.itemCount, 40000);
    assert.equal(firstPage.items.length, 120);
    assert.ok(secondPage.items[0].id < firstPage.items.at(-1).id);
    const moved=await post('/api/media/move-to-folder', { mediaIds:ids,targetFolderPath:'',targetLibraryId:lib,mode:'move' },member.cookie);
    assert.equal(moved.skippedCount,ids.length);
  });

  it('rolls back a cross-volume copy and keeps side files when a later cross-volume move succeeds', async (t) => {
    const a = path.join(root, 'a'), b = path.join(root, 'b'), src = path.join(a, '原相册');
    await photo(path.join(src, 'image.jpg'));
    await fs.appendFile(path.join(src,'image.jpg'),Buffer.alloc(200000));
    await fs.writeFile(path.join(src, '调色.xmp'), 'original edits');
    await fs.mkdir(b);
    const source = await register(a), target = await register(b);
    const id = media(source,'原相册/image.jpg');
    db.prepare("UPDATE media SET notes='跨盘保留' WHERE id=?").run(id);
    const rename = atomicFileOps.renameNoReplace;
    const canonicalSrc = await fs.realpath(src), canonicalDest = path.join(await fs.realpath(b), '原相册');
    let crossVolumeAttempts = 0;
    t.mock.method(atomicFileOps, 'renameNoReplace', async (from: string, to: string) => {
      if (from === canonicalSrc && to === canonicalDest) {
        crossVolumeAttempts++;
        throw Object.assign(new Error('cross-device fixture'), { code:'EXDEV' });
      }
      return rename(from,to);
    });
    const payload = { libraryId:source, targetLibraryId:target, folderPath:'原相册' };
    db.exec("CREATE TRIGGER rollback_cross BEFORE UPDATE OF library_id ON media BEGIN SELECT RAISE(ABORT,'fixture'); END");
    assert.ok((await app.inject({method:'POST',url:'/api/folder-albums/move-folder',payload})).statusCode >= 400);
    assert.equal(await fs.readFile(path.join(src,'调色.xmp'),'utf8'),'original edits');
    assert.ok((await fs.readdir(b)).every(name => name.startsWith('.lumina-transfer-recovery-folder-')));
    db.exec('DROP TRIGGER rollback_cross');
    assert.equal((await post('/api/folder-albums/move-folder',payload)).libraryId,target);
    assert.equal(crossVolumeAttempts,2);
    assert.equal(media(target,'原相册/image.jpg'),id);
    const archive = (await post('/api/backup/create',{})).backup;
    assert.deepEqual(archive.identityCoverage,{identified:1,unverified:0});
    db.prepare('UPDATE media SET notes=NULL WHERE id=?').run(id);
    await post('/api/backup/restore',{filename:archive.filename,confirm:true});
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(id)?.notes,'跨盘保留');
    const retained = (await fs.readdir(a)).find(name => name.startsWith('.lumina-retained-folder-'));
    assert.ok(retained);
    assert.equal(await fs.readFile(path.join(a,retained!,'original','调色.xmp'),'utf8'),'original edits');
    assert.equal(await fs.readFile(path.join(b,'原相册/调色.xmp'),'utf8'),'original edits');
    assert.ok(media(target,'原相册/image.jpg'));
  });

  it('matches a curated photo by its archived bytes after a fresh scan on another path', async () => {
    const old = path.join(root,'old'), next = path.join(root,'new');
    await photo(path.join(old,'first.jpg'));
    const lib = await register(old);
    db.prepare("UPDATE media SET notes='migration note' WHERE library_id=?").run(lib);
    const archive=(await post('/api/backup/create',{})).backup.filename;
    await fs.mkdir(next);
    await fs.copyFile(path.join(old,'first.jpg'),path.join(next,'renamed.jpg'));
    db.prepare('DELETE FROM libraries WHERE id=?').run(lib);
    const replacement = await register(next);
    const id=media(replacement,'renamed.jpg');
    assert.equal(db.prepare('SELECT full_hash FROM media WHERE id=?').get(id)!.full_hash,null);
    const result=await post('/api/backup/restore',{ filename:archive,confirm:true });
    assert.equal(result.restoredMediaMeta,1);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(id)!.notes,'migration note');
  });

  it('does not reassign annotations when a renamed Live Photo has a different equal-length movie', async () => {
    const dir=path.join(root,'library');
    await photo(path.join(dir,'A.jpg'));
    video(path.join(dir,'A.mov'),'red');
    const lib=await register(dir), old=media(lib,'A.jpg');
    db.prepare("UPDATE media SET notes='original note' WHERE id=?").run(old);
    await fs.rename(path.join(dir,'A.jpg'),path.join(dir,'B.jpg'));
    const bytes=await fs.readFile(path.join(dir,'A.mov'));
    // An MP4 free box is valid padding. Its data changes without changing playback or length.
    const free=Buffer.from([0,0,0,9,102,114,101,101,0]);
    await fs.writeFile(path.join(dir,'A.mov'),Buffer.concat([bytes,free]));
    await fs.rename(path.join(dir,'B.jpg'),path.join(dir,'A.jpg'));
    await scanner.queueLibraryScan(lib);
    await fs.rename(path.join(dir,'A.jpg'),path.join(dir,'B.jpg'));
    await fs.rename(path.join(dir,'A.mov'),path.join(dir,'B.mov'));
    free[8]=1;
    await fs.writeFile(path.join(dir,'B.mov'),Buffer.concat([bytes,free]));
    await scanner.queueLibraryScan(lib);
    const replacement=media(lib,'B.jpg');
    assert.notEqual(replacement,old);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(replacement)!.notes,null);
    assert.ok(db.prepare('SELECT missing_since FROM media WHERE id=?').get(old)!.missing_since);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(old)!.notes,'original note');
  });

  it('finds verified duplicates behind higher-scoring false candidates and distinguishes hard-linked stills with separate motion', async () => {
    const dir=path.join(root,'library');
    await photo(path.join(dir,'one/x.jpg'));
    await fs.mkdir(path.join(dir,'two'));
    await fs.link(path.join(dir,'one/x.jpg'),path.join(dir,'two/x.jpg'));
    video(path.join(dir,'one/x.mov'),'red');
    await fs.copyFile(path.join(dir,'one/x.mov'),path.join(dir,'two/x.mov'));
    await photo(path.join(dir,'bad/a.jpg'),'green');
    await photo(path.join(dir,'bad/b.jpg'),'blue');
    const lib=await register(dir);
    // Larger stale candidate signatures are unverified until the bytes are read.
    for (let i=0;i<3;i++) {
      const first = path.join(dir,'bad','first'+i+'.jpg'), second=path.join(dir,'bad','second'+i+'.jpg');
      await fs.copyFile(path.join(dir,'bad/a.jpg'),first);
      await fs.copyFile(path.join(dir,'bad/b.jpg'),second);
    }
    await scanner.queueLibraryScan(lib);
    for(let i=0;i<3;i++) db.prepare('UPDATE media SET quick_hash=?,file_size=10000 WHERE library_id=? AND rel_path IN (?,?)')
      .run('stale'+i,lib,'bad/first'+i+'.jpg','bad/second'+i+'.jpg');
    const groups=(await app.inject('/api/timeline/duplicates?limit=1')).json().groups;
    assert.equal(groups.length,1);
    assert.deepEqual(groups[0].items.map((item:{ id:number })=>item.id).sort((a:number,b:number)=>a-b),
      [media(lib,'one/x.jpg'),media(lib,'two/x.jpg')].sort((a,b)=>a-b));
  });

  it('keeps ambiguous stems and already curated independent movies separate during scanning', async () => {
    const dir=path.join(root,'library');
    await fs.mkdir(dir);
    video(path.join(dir,'solo.mov'),'red');
    const lib=await register(dir), old=media(lib,'solo.mov');
    db.prepare("UPDATE media SET notes='standalone movie' WHERE id=?").run(old);
    await photo(path.join(dir,'solo.jpg'));
    await photo(path.join(dir,'amb.jpg'));
    await fs.copyFile(path.join(dir,'amb.jpg'),path.join(dir,'amb.jpeg'));
    video(path.join(dir,'amb.mov'),'blue');
    await scanner.queueLibraryScan(lib);
    assert.equal(db.prepare('SELECT count(*) n FROM media WHERE live_photo_rel_path IS NOT NULL').get()!.n,0);
    assert.equal(db.prepare('SELECT count(*) n FROM media WHERE missing_since IS NULL').get()!.n,5);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(old)!.notes,'standalone movie');
  });

  it('rechecks a prepared private export against its current owner and library grant', async () => {
    const dir=path.join(root,'library');
    await photo(path.join(dir,'pic.jpg'));
    const lib=await register(dir), uploader=await loginMember('uploader',[lib]);
    const second=await loginMember('second',[lib]);
    const prepared=await post('/api/export/prepare',{scope:'selection',mediaIds:[media(lib,'pic.jpg')]},uploader.cookie);
    const download=(cookie:string)=>app.inject({url:prepared.downloadUrl,headers:{cookie}});
    assert.equal((await download(uploader.cookie)).statusCode,200);
    assert.equal((await download(second.cookie)).statusCode,404);
    db.prepare("UPDATE users SET allowed_library_ids='[]' WHERE id=?").run(uploader.id);
    assert.equal((await download(uploader.cookie)).statusCode,404);
  });

  it('binds an unmigrated library only after verification and resumes thumbnail work for other online libraries', async () => {
    const a=path.join(root,'legacy'), b=path.join(root,'online');
    await photo(path.join(a,'pic.jpg')); await photo(path.join(b,'online.jpg'),'blue');
    for (let i=0;i<12;i++) await fs.copyFile(path.join(a,'pic.jpg'),path.join(a,'offline'+i+'.jpg'));
    const first=await register(a), second=await register(b);
    const who=media(first,'pic.jpg'), live=media(second,'online.jpg');
    const share=(await post('/api/shares',{ shareType:'selection',mediaIds:[who] })).share;
    const url='/api/public/shares/'+share.token+'/media/'+who+'/original';
    db.prepare('UPDATE libraries SET root_identity=NULL WHERE id=?').run(first);
    assert.equal((await app.inject(url)).statusCode,404);
    db.prepare('UPDATE media SET thumb_ready=0,taken_at_ts=CASE WHEN library_id=? THEN 9 ELSE 1 END').run(first);
    await scanner.processPendingThumbnails();
    assert.equal(db.prepare('SELECT thumb_ready FROM media WHERE id=?').get(who)?.thumb_ready,0);
    assert.equal(db.prepare('SELECT thumb_ready FROM media WHERE id=?').get(live)?.thumb_ready,1);
    await scanner.queueLibraryScan(first);
    assert.ok(db.prepare('SELECT root_identity FROM libraries WHERE id=?').get(first)?.root_identity);
    assert.equal((await app.inject(url)).statusCode,200);
  });

  it('reserves both export filenames when an existing independent motion file has the destination name', async () => {
    const dir=path.join(root,'library'), target=path.join(root,'export');
    await photo(path.join(dir,'pair.jpg')); video(path.join(dir,'pair.mov'),'red');
    const lib=await register(dir);
    await fs.mkdir(target);
    await fs.writeFile(path.join(target,'pair.mov'),'existing unrelated video');
    const payload={ scope:'selection', mediaIds:[media(lib,'pair.jpg')], destPath:target, includeLiveVideo:true, quality:'original' };
    const skipped=await post('/api/export/local',{...payload,skipExisting:true});
    assert.equal(skipped.skippedExistingCount,1);
    assert.deepEqual(await fs.readdir(target),['pair.mov']);
    const result=await post('/api/export/local',{...payload,skipExisting:false});
    assert.equal(result.exportedCount,1);
    assert.deepEqual(await fs.readFile(path.join(target,'pair (1).mov')),await fs.readFile(path.join(dir,'pair.mov')));
    assert.deepEqual(await fs.readFile(path.join(target,'pair (1).jpg')),await fs.readFile(path.join(dir,'pair.jpg')));
    assert.equal(await fs.readFile(path.join(target,'pair.mov'),'utf8'),'existing unrelated video');
  });

  it('restores a partially purged item only after its original returns and clears the stale receipt', async () => {
    const dir=path.join(root,'library'), original=path.join(dir,'photo.jpg'), parked=path.join(root,'fixture-bin.jpg');
    await photo(original);
    const lib=await register(dir), id=media(lib,'photo.jpg');
    await post('/api/media/batch',{ action:'trash',mediaIds:[id] });
    await fs.rename(original,parked);
    db.prepare('INSERT INTO purge_receipts VALUES(?,?)').run(id,original);
    const restore=(ids:number[] | string)=>app.inject({method:'POST',url:'/api/media/batch',payload:{action:'restore',mediaIds:ids}});
    assert.equal((await restore([id])).statusCode,409);
    assert.equal((await restore('all_trashed')).statusCode,409);
    assert.ok(db.prepare('SELECT deleted_at FROM media WHERE id=?').get(id)!.deleted_at);
    await fs.rename(parked,original);
    assert.equal((await restore([id])).statusCode,200);
    assert.equal(db.prepare('SELECT deleted_at FROM media WHERE id=?').get(id)!.deleted_at,null);
    assert.equal(db.prepare('SELECT 1 FROM purge_receipts WHERE media_id=?').get(id),undefined);
  });

  it('returns per-item issues for a checked restore without relaxing version checks', async () => {
    const dir = path.join(root, 'mixed');
    await photo(path.join(dir, 'ok.jpg'));
    await photo(path.join(dir, 'missing.jpg'), 'blue');
    const lib = await register(dir);
    const mediaIds = [media(lib, 'ok.jpg'), media(lib, 'missing.jpg')];
    await post('/api/media/batch', { action: 'trash', mediaIds });
    const { items } = (await app.inject('/api/timeline/items?trashed=1&contentKey=1&ids=' + mediaIds.join(','))).json();
    await fs.unlink(path.join(dir, 'missing.jpg'));
    const restore = (expected: unknown[]) => app.inject({ method: 'POST', url: '/api/media/batch',
      payload: { action: 'restoreChecked', mediaIds, expected } });
    assert.equal((await restore([items[0], { ...items[1], deletedAt: 'stale' }])).statusCode, 409);
    assert.equal(db.prepare('SELECT count(*) n FROM media WHERE deleted_at IS NOT NULL').get()?.n, 2);
    const partial = await restore(items);
    assert.equal(partial.statusCode, 200, partial.body);
    assert.deepEqual(partial.json().restoredIds, [mediaIds[0]]);
    assert.deepEqual(partial.json().restoreIssues, [{ mediaId: mediaIds[1], reason: 'missing' }]);
  });

  it('restores only available items, preserving the trash records for missing originals and offline disks', async () => {
    const online = path.join(root, 'online');
    const offline = path.join(root, 'offline');
    const missing = path.join(online, 'missing.jpg');
    await photo(path.join(online, 'ready.jpg'), 'blue');
    await photo(missing, 'red');
    await photo(path.join(offline, 'offline.jpg'), 'green');
    const onlineId = await register(online);
    const offlineId = await register(offline);
    const readyId = media(onlineId, 'ready.jpg');
    const missingId = media(onlineId, 'missing.jpg');
    const parkedId = media(offlineId, 'offline.jpg');
    await app.inject({ method: 'PATCH', url: '/api/media/' + missingId, payload: { notes: '保留整理记录' } });
    await post('/api/media/batch', { action: 'trash', mediaIds: [readyId, missingId, parkedId] });
    // Legacy trash entries may have no trash_fingerprints row.
    db.prepare('DELETE FROM trash_fingerprints WHERE media_id=?').run(missingId);
    const parkedFile = path.join(root, 'parked.jpg');
    const parkedRoot = path.join(root, 'parked-root');
    await fs.rename(missing, parkedFile);
    await fs.rename(offline, parkedRoot);

    const blocked = await app.inject({ method: 'POST', url: '/api/media/batch',
      payload: { action: 'restore', mediaIds: [missingId] } });
    assert.equal(blocked.statusCode, 409);
    assert.deepEqual(blocked.json().restoreIssues, [{ mediaId: missingId, reason: 'missing' }]);

    const partial = await post('/api/media/batch', { action: 'restore', mediaIds: 'all_trashed' });
    assert.equal(partial.affected, 1);
    assert.deepEqual(partial.restoredIds, [readyId]);
    assert.deepEqual(
      partial.restoreIssues.sort((a: { mediaId: number }, b: { mediaId: number }) => a.mediaId - b.mediaId),
      [
      { mediaId: missingId, reason: 'missing' },
      { mediaId: parkedId, reason: 'offline' },
    ].sort((a, b) => a.mediaId - b.mediaId));
    assert.equal((await app.inject('/api/media/' + readyId + '/original')).statusCode, 200);
    for (const pendingId of [missingId, parkedId]) {
      assert.ok(db.prepare('SELECT deleted_at FROM media WHERE id=?').get(pendingId)!.deleted_at);
    }

    await fs.rename(parkedFile, missing);
    await fs.rename(parkedRoot, offline);
    const retry = await post('/api/media/batch', { action: 'restore', mediaIds: 'all_trashed' });
    assert.equal(retry.affected, 2);
    assert.deepEqual(retry.restoreIssues, []);
    assert.equal(db.prepare('SELECT notes FROM media WHERE id=?').get(missingId)!.notes, '保留整理记录');
    assert.equal((await app.inject('/api/media/' + missingId + '/original')).statusCode, 200);
  });

  it('keeps a Live Photo in trash until its original motion track is available again', async () => {
    const dir = path.join(root, 'library');
    await photo(path.join(dir, 'pair.jpg'));
    const motion = path.join(dir, 'pair.mov');
    const parkedMotion = path.join(root, 'parked.mov');
    video(motion, 'red');
    const libraryId = await register(dir);
    const id = media(libraryId, 'pair.jpg');
    assert.equal(db.prepare('SELECT live_photo_rel_path FROM media WHERE id=?').get(id)!.live_photo_rel_path, 'pair.mov');
    await post('/api/media/batch', { action: 'trash', mediaIds: [id] });
    await fs.rename(motion, parkedMotion);
    const blocked = await app.inject({ method: 'POST', url: '/api/media/batch',
      payload: { action: 'restore', mediaIds: [id] } });
    assert.equal(blocked.statusCode, 409);
    assert.deepEqual(blocked.json().restoreIssues, [{ mediaId: id, reason: 'missing' }]);
    assert.ok(db.prepare('SELECT deleted_at FROM media WHERE id=?').get(id)!.deleted_at);
    await fs.rename(parkedMotion, motion);
    assert.equal((await post('/api/media/batch', { action: 'restore', mediaIds: [id] })).affected, 1);
  });

  it('keeps every original frame or page and saves a byte-exact copy before single-image rotation', async () => {
    const lib = path.join(root, 'photos');
    await photo(path.join(lib, 'still.jpg'));
    const original = await fs.readFile(path.join(lib, 'still.jpg'));
    const frames = await Promise.all(['red','green','blue'].map(background =>
      sharp({ create: { width: 48, height: 32, channels: 3, background } }).png().toBuffer()));
    await sharp(frames, {join:{animated:true}}).webp({delay:[100,100,100]}).toFile(path.join(lib,'animated.webp'));
    await sharp(frames, {join:{animated:true}}).tiff().toFile(path.join(lib,'pages.tiff'));
    const libraryId = await register(lib);
    for (const name of ['animated.webp', 'pages.tiff']) {
      const file = path.join(lib,name);
      const before = await fs.readFile(file);
      assert.equal((await sharp(before, {animated:true}).metadata()).pages,3);
      const res = await app.inject({method:'POST',url:'/api/media/'+media(libraryId,name)+'/rotate',payload:{angle:90}});
      assert.equal(res.statusCode,409);
      assert.deepEqual(await fs.readFile(file), before);
    }
    const rotated = await post('/api/media/'+media(libraryId,'still.jpg')+'/rotate', {angle:90});
    assert.equal(rotated.media.width,32);
    assert.deepEqual(await fs.readFile(path.join(lib,rotated.originalBackup)), original);
    await scanner.queueLibraryScan(libraryId);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n,3);
  });

  it('preserves both images of a compound JPEG when asked to rotate it', async () => {
    const dir = path.join(root, 'compound'), file = path.join(dir, 'stack.jpg');
    await photo(file);
    const first = await fs.readFile(file);
    const second = await sharp(first).negate().jpeg().toBuffer();
    const contents = Buffer.concat([first, second]);
    await fs.writeFile(file, contents);
    const lib = await register(dir);
    const result = await app.inject({method:'POST', url:'/api/media/'+media(lib,'stack.jpg')+'/rotate', payload:{angle:90}});
    assert.equal(result.statusCode,409);
    assert.deepEqual(await fs.readFile(file),contents);
  });

  it('ties upload resumption and completion to the content of every selected part', async () => {
    const dir = path.join(root,'upload');
    await fs.mkdir(dir);
    const libraryId = await register(dir);
    const input = (background: string) => sharp({create:{width:100,height:80,channels:3,background}})
      .tiff({compression:'none'}).toBuffer();
    const a = await input('red'), b = await input('blue'), chunkSize = 8192;
    assert.equal(a.length,b.length);
    const fields = {filename:'same.tiff',sourceKey:'same.tiff',libraryId,fileSize:a.length,mtimeMs:10,chunkSize};
    const split = (buf: Buffer) => Array.from({length:Math.ceil(buf.length/chunkSize)},(_,i)=>buf.subarray(i*chunkSize,(i+1)*chunkSize));
    const manifest = (parts: Buffer[]) => parts.map(part=>createHash('sha256').update(part).digest('hex'));
    const aa=split(a), bb=split(b);
    const start = (parts: Buffer[]) => post('/api/import/chunked/init', {...fields,chunkHashes:manifest(parts)});
    const put = (id: string,i: number,data: Buffer) => app.inject({method:'PUT',url:'/api/import/chunked/'+id+'/'+i,
      headers:{'content-type':'application/octet-stream'},payload:data});
    const first=await start(aa);
    assert.equal((await put(first.uploadId,0,aa[0])).statusCode,200);
    assert.deepEqual((await start(aa)).uploadedChunks,[0]);
    const second=await start(bb);
    assert.notEqual(second.uploadId,first.uploadId);
    assert.deepEqual(second.uploadedChunks,[]);
    assert.equal((await put(second.uploadId,0,aa[0])).statusCode,409);
    for (const [i,part] of bb.entries()) assert.equal((await put(second.uploadId,i,part)).statusCode,200);
    await fs.writeFile(path.join(root,'data','tmp','chunks',second.uploadId,'chunk_0.part'),aa[0]);
    const complete = '/api/import/chunked/'+second.uploadId+'/complete';
    assert.equal((await app.inject({method:'POST',url:complete,payload:{}})).statusCode,409);
    assert.deepEqual(await fs.readdir(dir),[]);
    assert.ok(!(await start(bb)).uploadedChunks.includes(0));
    assert.equal((await put(second.uploadId,0,bb[0])).statusCode,200);
    assert.equal((await post(complete,{})).importedCount,1);
    assert.deepEqual(await fs.readFile(path.join(dir,'same.tiff')),b);
    assert.notEqual((await post('/api/import/chunked/init',fields)).uploadId,(await post('/api/import/chunked/init',fields)).uploadId);
  });

  it('protects replacement originals before and after rescanning, including folder trash and legacy records', async () => {
    const dir=path.join(root,'lib'), rel='album/IMG.jpg', file=path.join(dir,rel);
    await photo(file);
    const lib=await register(dir), old=media(lib,rel);
    const plan = await post('/api/folder-albums/delete/preview', { libraryId: lib, folderPath:'album' });
    assert.equal(plan.count, 1);
    await post('/api/folder-albums/delete/checked',{libraryId:lib,folderPath:'album',mode:'trash_contents',planId:plan.planId});
    await fs.rename(file,path.join(root,'original.jpg'));
    await photo(file,'blue');
    const replacement=await fs.readFile(file);
    const purge = (id:number) => post('/api/media/purge',{confirm:true,mediaIds:[id]});
    assert.equal((await purge(old)).purgedCount,0);
    assert.equal((await app.inject({method:'POST',url:'/api/media/batch',payload:{action:'restore',mediaIds:[old]}})).statusCode,409);
    assert.deepEqual(await fs.readFile(file),replacement);
    await scanner.queueLibraryScan(lib);
    const fresh=media(lib,rel);
    assert.notEqual(fresh,old);
    assert.equal(db.prepare('SELECT deleted_at FROM media WHERE id=?').get(fresh)?.deleted_at,null);
    assert.equal((await purge(old)).freedBytes,0);
    assert.deepEqual(await fs.readFile(file),replacement);
    db.prepare("UPDATE media SET deleted_at='legacy' WHERE id=?").run(fresh);
    const legacy=await purge(fresh);
    assert.equal(legacy.purgedCount,0);
    assert.ok(legacy.errors.length);
    assert.deepEqual(await fs.readFile(file),replacement);
  });

  it('checks the content of the motion track before purging either half of a Live Photo', async () => {
    const dir=path.join(root,'live'), still=path.join(dir,'P.jpg'), motion=path.join(dir,'P.mov');
    await photo(still); video(motion,'red');
    const lib=await register(dir), id=media(lib,'P.jpg');
    const stillBefore = await fs.readFile(still);
    const rotate = await app.inject({method:'POST',url:'/api/media/'+id+'/rotate',payload:{angle:90}});
    assert.equal(rotate.statusCode,409);
    assert.deepEqual(await fs.readFile(still),stillBefore);
    await post('/api/media/batch',{action:'trash',mediaIds:[id]});
    const changed=await fs.readFile(motion);
    changed[changed.length-1]^=1;
    await fs.writeFile(motion,changed);
    const result=await post('/api/media/purge',{confirm:true,mediaIds:[id]});
    assert.equal(result.purgedCount,0);
    assert.ok(result.errors.length);
    await fs.access(still);
    assert.deepEqual(await fs.readFile(motion),changed);
  });

  it('reports inaccessible source directories and skipped sidecars in preview and import', async t => {
    const card=path.join(root,'card'), target=path.join(root,'library'), partial=path.join(card,'private');
    await photo(path.join(card,'good.jpg'));
    await photo(path.join(partial,'unseen.jpg'),'blue');
    await fs.writeFile(path.join(card,'good.xmp'),'fixture');
    await fs.mkdir(target);
    const libraryId=await register(target);
    const readdir=fs.readdir.bind(fs);
    const directory=await fs.stat(partial, { bigint: true });
    t.mock.method(fs,'readdir',async (...args: Parameters<typeof fs.readdir>) => {
      const current = await fs.stat(args[0], { bigint: true }).catch(() => null);
      if (current?.dev === directory.dev && current.ino === directory.ino) throw Object.assign(new Error('unreadable'),{code:'EACCES'});
      return readdir(...args);
    });
    const preview=await post('/api/import/local/preview',{sourcePath:card});
    assert.deepEqual(preview.unsupportedFiles,['good.xmp']);
    assert.match(preview.errors.join(' '),/private.*EACCES/);
    const fields={sourcePath:card,targetLibraryId:libraryId,structureMode:'preserve',skipDuplicates:false};
    const move=await app.inject({method:'POST',url:'/api/import/local/execute',payload:{...fields,transferMode:'move'}});
    assert.equal(move.statusCode,409);
    assert.deepEqual(await fs.readdir(target),[]);
    const copied=await post('/api/import/local/execute',{...fields,transferMode:'copy'});
    assert.equal(copied.importedCount,1);
    assert.equal(copied.errorCount,1);
    assert.deepEqual(copied.unsupportedFiles,['good.xmp']);
    assert.match(copied.errors[0],/private/);
  });

  it('warns about missing Live Photo companions both before and during ZIP download', async () => {
    const dir=path.join(root,'export'), still=path.join(dir,'P.jpg'), mov=path.join(dir,'P.mov');
    await photo(still); video(mov,'blue');
    const lib=await register(dir);
    const body={scope:'selection',mediaIds:[media(lib,'P.jpg')],quality:'original',includeLiveVideo:true,preserveFolders:true};
    const ready=await post('/api/export/prepare',body);
    assert.deepEqual(ready.warnings,[]);
    await fs.rename(mov,path.join(root,'saved.mov'));
    assert.match((await post('/api/export/prepare',body)).warnings.join(' '),/P\.mov/);
    const download=await app.inject(ready.downloadUrl);
    const zip=path.join(root,'export.zip'), out=path.join(root,'entry');
    await fs.writeFile(zip,download.rawPayload);
    assert.ok(await extractZipEntryToFile(zip,'_export_warnings.txt',out));
    assert.match(await fs.readFile(out,'utf8'),/预计 2 个文件，已写入 1 个[\s\S]*P\.mov/);
    assert.ok(await extractZipEntryToFile(zip,'P.jpg',out));
    assert.deepEqual(await fs.readFile(out),await fs.readFile(still));
  });

  it('recovers parked folder moves without overwriting files created while the service was down', async () => {
    const a=path.join(root,'source'), b=path.join(root,'target');
    const src=path.join(a,'album'), dst=path.join(b,'album');
    await photo(path.join(src,'P.jpg'));
    await fs.writeFile(path.join(src,'P.xmp'),'original');
    await fs.mkdir(b);
    const source=await register(a),target=await register(b);
    await fs.mkdir(dst);
    const staging=await fs.mkdtemp(path.join(a,'.lumina-move-')), targetStage=await fs.mkdtemp(path.join(b,'.lumina-copy-'));
    const journal=folderMoveJournal(db,src,dst,source,target);
    journal.start(staging,targetStage);
    await fs.rename(src,path.join(staging,'original'));
    await fs.mkdir(src);
    await fs.writeFile(path.join(src,'new.txt'),'new');
    journal.finish(false);
    await scanner.queueLibraryScan(source);
    assert.equal(await fs.readFile(path.join(src,'new.txt'),'utf8'),'new');
    assert.equal(await fs.readFile(path.join(a,'album (恢复 1)','P.xmp'),'utf8'),'original');
    const recovery = await fs.readdir(b);
    assert.equal(recovery.length, 1);
    assert.ok(recovery[0].startsWith('.lumina-transfer-recovery-folder-'));
    assert.deepEqual(await fs.readdir(path.join(b, recovery[0], 'reservation')), []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM folder_move_journal').get()?.n,0);
  });

  it('surfaces a pre-journal parked original and protects its catalog during forced cleanup', async () => {
    const dir = path.join(root,'legacy-lib'), album = path.join(dir,'album');
    await photo(path.join(album,'first.jpg'));
    const lib = await register(dir), id = media(lib,'album/first.jpg');
    const stage = await fs.mkdtemp(path.join(dir,'.lumina-move-'));
    await fs.rename(album,path.join(stage,'original'));
    await scanner.queueLibraryScan(lib, {forcePrune:true});
    await scanner.queueLibraryScan(lib, {forcePrune:true});
    assert.ok(db.prepare('SELECT 1 FROM media WHERE id=?').get(id));
    assert.ok(scanner.getState().message?.includes(path.basename(stage) + '/original'));
    await fs.access(path.join(stage,'original','first.jpg'));
  });
  it('keeps the source and external edits when an equal-size destination changes during a move or rollback', async () => {
    const src = path.join(root, 'original.jpg'), dest = path.join(root, 'target');
    const file = path.join(dest, 'original.jpg');
    await fs.mkdir(dest);
    await fs.writeFile(src, 'original');
    for (const failRecord of [false, true]) {
      await assert.rejects(transferMediaFiles(src, null, dest, 'original.jpg', 'move', async () => {
        await fs.writeFile(file, 'new edit');
        if (failRecord) throw new Error('catalog busy');
      }));
      assert.equal(await fs.readFile(src, 'utf8'), 'original');
      assert.equal(await fs.readFile(file, 'utf8'), 'new edit');
      await fs.unlink(file);
    }
  });

  it('preserves the source and retains its copy when the destination cannot flush to disk', async t => {
    const dir = path.join(root,'card'), source = path.join(root,'original.jpg');
    await fs.mkdir(dir); await photo(source);
    const original = await fs.readFile(source);
    await fs.utimes(source, new Date(2000,0,1), new Date(2000,0,1));
    const open = fs.open.bind(fs);
    t.mock.method(fs,'open',async (...args: Parameters<typeof fs.open>) => {
      const file = await open(...args);
      if (args[0] === path.join(dir,'original.jpg')) {
        t.mock.method(file,'sync',async () => { throw Object.assign(new Error('disk flush failed'),{code:'EIO'}); });
      }
      return file;
    });
    let recorded = false;
    await assert.rejects(transferMediaFiles(source,null,dir,'original.jpg','move',async () => { recorded=true; }),/disk flush failed/);
    assert.equal(recorded,false);
    assert.deepEqual(await fs.readFile(source),original);
    const recovery = await fs.readdir(dir);
    assert.equal(recovery.length, 1);
    assert.ok(recovery[0].startsWith('.lumina-transfer-recovery-'));
    assert.deepEqual(await fs.readFile(path.join(dir, recovery[0], 'original.jpg')), original);
  });

  it('stops a prepared ZIP if the selection has lost an item, and reports unreadable originals at preparation', async () => {
    const dir = path.join(root, 'photos');
    await photo(path.join(dir,'one.jpg')); await photo(path.join(dir,'two.jpg'), 'blue');
    const lib = await register(dir);
    const ids = ['one.jpg', 'two.jpg'].map(name => media(lib, name));
    const payload = {scope:'selection', mediaIds:ids, quality:'original'};
    const ready = await post('/api/export/prepare',payload);
    await post('/api/media/batch',{action:'trash',mediaIds:[ids[1]]});
    assert.equal((await app.inject(ready.downloadUrl)).statusCode,409);
    await fs.rename(path.join(dir,'one.jpg'),path.join(root,'saved.jpg'));
    const next = await post('/api/export/prepare',payload);
    assert.match(next.warnings.join(' '),/one\.jpg/);
    assert.match(next.warnings.join(' '),/1 项/);
  });

  it('reports a truncated original in local export and includes the omission in the ZIP', async () => {
    const dir = path.join(root,'photos'), target = path.join(root,'export');
    await photo(path.join(dir,'ok.jpg')); await photo(path.join(dir,'damaged.jpg'),'blue');
    const lib = await register(dir);
    await fs.truncate(path.join(dir,'damaged.jpg'),20);
    const scope = {scope:'folder', libraryId:lib, quality:'original'};
    const local = await post('/api/export/local',{...scope,destPath:target});
    assert.equal(local.exportedCount,1);
    assert.match(local.errors.join(' '),/damaged\.jpg/);
    assert.deepEqual(await fs.readdir(target),['ok.jpg']);
    const ready = await post('/api/export/prepare',scope);
    assert.match(ready.warnings.join(' '),/damaged\.jpg/);
    const data = await app.inject(ready.downloadUrl), zip = path.join(root,'file.zip'), entry = path.join(root,'report');
    await fs.writeFile(zip,data.rawPayload);
    assert.ok(await extractZipEntryToFile(zip,'_export_warnings.txt',entry));
    assert.match(await fs.readFile(entry,'utf8'),/预计 2 个文件，已写入 1 个[\s\S]*damaged\.jpg/);
  });

  it('keeps the same stem for both exported Live Photo tracks when another movie owns that name', async () => {
    const dir = path.join(root, 'photos');
    await photo(path.join(dir,'a','P.jpg'));
    video(path.join(dir,'a','P.mov'),'red');
    await fs.mkdir(path.join(dir,'b')); video(path.join(dir,'b','P.mov'),'blue');
    const lib = await register(dir), standalone = media(lib,'b/P.mov');
    db.prepare('UPDATE media SET taken_at_ts=4000000000000 WHERE id=?').run(standalone);
    const ids = [standalone,media(lib,'a/P.jpg')];
    const ready = await post('/api/export/prepare',{scope:'selection',mediaIds:ids,quality:'original',includeLiveVideo:true,preserveFolders:false});
    const share = (await post('/api/shares',{shareType:'selection',mediaIds:ids,allowDownload:true,stripExif:false})).share;
    for (const url of [ready.downloadUrl, '/api/public/shares/'+share.token+'/download-zip']) {
      const download = await app.inject(url);
      assert.equal(download.statusCode,200);
      const zip = path.join(root,'export.zip'), entry = path.join(root,'unpacked');
      await fs.writeFile(zip,download.rawPayload);
      for (const [name,source] of [['P.mov','b/P.mov'],['P (1).jpg','a/P.jpg'],['P (1).mov','a/P.mov']]) {
        assert.ok(await extractZipEntryToFile(zip,name,entry),name);
        assert.deepEqual(await fs.readFile(entry),await fs.readFile(path.join(dir,source)));
      }
    }
  });

  it('keeps an unverified staged folder visible when the parked source is missing at recovery', async () => {
    const a = path.join(root,'a'), b = path.join(root,'b');
    await fs.mkdir(a); await fs.mkdir(b);
    const source = await register(a), target = await register(b);
    const src = path.join(a,'album'), dest = path.join(b,'album');
    const stage = await fs.mkdtemp(path.join(a,'.lumina-move-')), copy = await fs.mkdtemp(path.join(b,'.lumina-copy-'));
    await fs.mkdir(dest);
    const journal = folderMoveJournal(db,src,dest,source,target);
    journal.start(stage,copy);
    await photo(path.join(copy,'copy','only.jpg'));
    const original = await fs.readFile(path.join(copy,'copy','only.jpg'));
    journal.finish(false);
    await scanner.queueLibraryScan(target);
    assert.deepEqual(await fs.readFile(path.join(b,'album (恢复暂存)','only.jpg')),original);
  });

  it('does not purge an item while its restore is inspecting the original', async t => {
    const dir = path.join(root,'lib'), file = path.join(dir,'img.jpg');
    await photo(file);
    const lib = await register(dir), id = media(lib,'img.jpg');
    await post('/api/media/batch',{action:'trash',mediaIds:[id]});
    const originalOpen = fs.open.bind(fs);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pause = true;
    t.mock.method(fs,'open',async (...args: Parameters<typeof fs.open>) => {
      if (pause && path.basename(String(args[0])) === 'img.jpg') {
        pause = false; entered(); await gate;
      }
      return originalOpen(...args);
    });
    const restoring = app.inject({method:'POST',url:'/api/media/batch',payload:{action:'restore',mediaIds:[id]}}).then(res => res.statusCode);
    await started;
    try {
      const purge = await app.inject({method:'POST',url:'/api/media/purge',payload:{confirm:true,mediaIds:[id]}});
      assert.equal(purge.statusCode,409);
    } finally { release(); await restoring; }
    assert.equal(await restoring,200);
    await fs.access(file);
    assert.equal(db.prepare('SELECT deleted_at FROM media WHERE id=?').get(id)?.deleted_at,null);
  });

});
