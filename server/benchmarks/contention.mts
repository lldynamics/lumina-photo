import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { decodeTimelineSkeletonBinary } from '../src/timelineBinary.js';
import { buildApp } from '../tests/fixtures/ownerApp.js';
import { seedCatalog, size } from './catalog.mjs';

const rounds = Number(process.env.BENCH_ROUNDS ?? 24);
assert(Number.isSafeInteger(rounds) && rounds > 0);
const photos = 256;
const root = mkdtempSync(path.join(tmpdir(), 'lumina-contention-'));
const catalog = path.join(root, 'catalog');
const incoming = path.join(root, 'incoming');
mkdirSync(catalog);
mkdirSync(incoming);
const cfg = createConfig({ dataDir: path.join(root, 'data'), port: 0, scanConcurrency: 6, allowedRoots: [catalog, incoming] });
ensureDataDirs(cfg);
const db = openDatabase(cfg.dbPath);
initSchema(db);
const scanner = new ScanManager(db, cfg);
const lan = new LanDiscoveryService();
const app = await buildApp(cfg, db, scanner, lan);

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  const quantile = (q: number) => +samples[Math.ceil(samples.length * q) - 1].toFixed(2);
  return { count: samples.length, p50Ms: quantile(.5), p95Ms: quantile(.95), maxMs: quantile(1) };
}

try {
  await seedCatalog(db, catalog);
  db.exec("UPDATE media SET thumb_ready=1, phash='0000000000000000'");
  db.prepare('INSERT INTO libraries (name, root_path, created_at) VALUES (?, ?, ?)').run('Incoming', incoming, new Date().toISOString());
  const jpeg = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#1377be' } }).jpeg().toBuffer();
  for (let i = 0; i < photos; ++i) {
    const dir = path.join(incoming, String(i % 4), String(i % 16), String(i % 64));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, i + '.jpg'), jpeg);
  }
  const url = (i: number) => '/api/timeline/skeleton?search=旅行&minFileSizeBytes=' + i;
  const coldStart = performance.now();
  const warm = await app.inject(url(1));
  const coldMs = Math.round(performance.now() - coldStart);
  assert.equal(warm.statusCode, 200);
  const raw = warm.rawPayload;
  const data = decodeTimelineSkeletonBinary(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length) as ArrayBuffer);
  assert.equal(data.ids.length, size - 10);
  const probes: number[] = [];
  const searches: number[] = [];
  let running = true;
  const rss = () => Math.round(process.memoryUsage.rss() / 1024 / 1024);
  const startMiB = rss();
  let peakMiB = startMiB;
  // Include time waiting for the event loop, even when the request itself is cheap.
  async function probe() {
    do {
      const scheduled = performance.now() + 10;
      await delay(10);
      const response = await app.inject('/api/timeline/items?ids=1');
      probes.push(performance.now() - scheduled);
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().items[0].id, 1);
      peakMiB = Math.max(peakMiB, rss());
    } while (running);
  }
  const start = performance.now();
  let scanMs = 0;
  let readyMs = 0;
  const scan = scanner.queueLibraryScan(2).then(async () => {
    scanMs = Math.round(performance.now() - start);
    // Scans enqueue thumbnails in the background. Keep probing until both finish.
    await scanner.processPendingThumbnails();
    readyMs = Math.round(performance.now() - start);
  });
  async function search() {
    for (let i = 2; i < rounds + 2; i++) {
      const before = performance.now();
      // Each pair shares a fresh cache key and should return identical ordered IDs and geometry.
      const pair = await Promise.all([app.inject(url(i)), app.inject(url(i))]);
      searches.push(performance.now() - before);
      for (const response of pair) {
        assert.equal(response.statusCode, 200);
        assert(response.rawPayload.equals(raw));
      }
      await delay(1);
    }
  }
  await Promise.all([probe(), Promise.all([scan, search()]).finally(() => { running = false; })]);
  const ready = db.prepare('SELECT count(*) AS n FROM media WHERE library_id=2 AND thumb_ready=1 AND thumbhash IS NOT NULL').get();
  assert.equal(ready?.n, photos);
  console.log(JSON.stringify({ size, photos, rounds, coldMs, scanMs, readyMs, elapsedMs: Math.round(performance.now() - start),
    probe: stats(probes), searchPair: stats(searches), startMiB, peakMiB, endMiB: rss(),
    sha256: createHash('sha256').update(raw).digest('hex') }));
} finally {
  await scanner.stopAll();
  lan.stop();
  await app.close();
  await exiftool.end();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
