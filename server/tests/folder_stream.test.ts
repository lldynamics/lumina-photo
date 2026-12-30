import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import Fastify from 'fastify';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { createAccessGuardTransform, type MediaAccessGuard } from '../src/media/accessGuard.js';
import { rootIdentity } from '../src/media/libraryRoots.js';
import { sharedFolderIdentity } from '../src/media/osTrash.js';
import { ShareStorage } from '../src/media/shareStorage.js';
import { registerShareRoutes } from '../src/routes/shares.js';
import type { LanDiscoveryService } from '../src/services/lanDiscovery.js';

test('slow storage checks hold back the first byte and a denied chunk is never emitted', async () => {
  let finish!: (error: Error) => void;
  const guard: MediaAccessGuard = () => assert.fail('stream must use its asynchronous verifier');
  guard.checkStream = () =>
    new Promise<void>((_, reject) => {
      finish = reject;
    });
  let aborted = false;
  const stream = createAccessGuardTransform(guard, () => {
    aborted = true;
  });
  const chunks: Buffer[] = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  const failed = once(stream, 'error');
  stream.write(Buffer.from('data'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(chunks.length, 0);
  finish(new Error('revoked'));
  const [error] = await failed;
  assert.equal(error.message, 'revoked');
  assert.equal(aborted, true);
  assert.equal(chunks.length, 0);
});

test('folder verifier checks the mounted volume, replacement and intermediate links without synchronous HTTP-thread stats', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-folder-check-'));
  const storage = new ShareStorage();
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const folder = 'trips/2026';
  await mkdir(path.join(root, folder), { recursive: true });
  const check = {
    root,
    rootIdentity: rootIdentity(root),
    folder,
    folderIdentity: sharedFolderIdentity(root, folder),
  };
  assert.ok(check.folderIdentity);
  assert.ok(check.rootIdentity);
  const original = fs.lstatSync;
  let pathChecks = 0;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof original>) => {
    if (String(args[0]).startsWith(root)) pathChecks++;
    return original(...args);
  });
  assert.equal(await storage.verify(check), true);
  assert.equal(await storage.verify({ ...check, rootIdentity: 'detached' }), false);
  await rename(path.join(root, 'trips'), path.join(root, 'previous'));
  await mkdir(path.join(root, folder), { recursive: true });
  assert.equal(await storage.verify(check), false);
  await rename(path.join(root, 'trips'), path.join(root, 'replacement'));
  // This resolves to the original inode, but an intermediate symlink is still forbidden.
  await symlink(path.join(root, 'previous'), path.join(root, 'trips'), 'junction');
  assert.equal(await storage.verify(check), false);
  assert.equal(pathChecks, 0);
  await storage.close();
  assert.equal(await storage.verify(check), false);
});

test('folder video rechecks same-connection and external revocation during a pending range read', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-share-range-'));
  const library = path.join(root, 'library');
  await mkdir(path.join(library, 'trips'), { recursive: true });
  const bytes = Buffer.from('private-fixture-content');
  await writeFile(path.join(library, 'trips', 'movie.mp4'), bytes);
  const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, allowedRoots: [root] });
  ensureDataDirs(cfg);
  const db = openDatabase(cfg.dbPath);
  initSchema(db);
  const external = openDatabase(cfg.dbPath);
  const app = Fastify();
  t.after(async () => {
    await app.close();
    external.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  db.prepare(
    "INSERT INTO libraries(id,name,root_path,root_identity,created_at) VALUES(1,'Demo',?,?,'')",
  ).run(library, rootIdentity(library));
  db.prepare(
    `INSERT INTO media(id,library_id,rel_path,folder_path,filename,ext,media_type,mime_type,file_size,mtime_ms,
    duration_ms,taken_at,taken_at_ts,month_bucket,day_bucket,created_at,updated_at)
    VALUES(1,1,'trips/movie.mp4','trips','movie.mp4','mp4','video','video/mp4',?,1,1000,'',1,'2026-01','2026-01-01','','')`,
  ).run(bytes.length);
  db.prepare(
    `INSERT INTO shares(id,token,title,share_type,library_id,folder_path,folder_identity,allow_download,strip_exif,created_at)
    VALUES(1,'example-token','Demo','folder',1,'trips',?,1,0,'')`,
  ).run(sharedFolderIdentity(library, 'trips'));
  registerShareRoutes(app, cfg, db, {} as LanDiscoveryService, () => true);
  const verify = ShareStorage.prototype.verify;
  let revoke: (() => void) | undefined;
  let checked = 0;
  t.mock.method(
    ShareStorage.prototype,
    'verify',
    async function (this: ShareStorage, check: Parameters<typeof verify>[0]) {
      checked++;
      const valid = await verify.call(this, check);
      revoke?.();
      return valid;
    },
  );
  const request = () =>
    app.inject({
      url: '/api/public/shares/example-token/media/1/video',
      headers: { range: 'bytes=0-6' },
    });
  const success = await request();
  assert.equal(success.statusCode, 206, success.body);
  assert.equal(success.body, 'private');
  assert.equal(checked, 1);
  for (const writer of [db, external]) {
    const before: number = checked;
    revoke = () => {
      writer.exec('UPDATE shares SET allow_download=0');
    };
    const response = await request();
    assert.equal(checked, before + 1);
    assert.equal(response.statusCode, 404);
    assert.ok(!response.body.includes('private'));
    db.exec('UPDATE shares SET allow_download=1');
  }
});
