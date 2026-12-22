import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { createConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { exiftool } from '../src/media/metadata.js';
import { ScanManager } from '../src/media/scanner.js';
import { LanDiscoveryService } from '../src/services/lanDiscovery.js';
import { mergeTimings, threadCpu, type Timings } from '../src/services/performanceMonitor.js';
import { timelineReaderTimings } from '../src/db/skeletonReader.js';
import { getTimelineSkeleton } from '../src/db/timelineQueries.js';
import { decodeTimelineSkeletonBinary, encodeTimelineSkeletonBinary } from '../src/timelineBinary.js';
import { buildApp } from '../tests/fixtures/ownerApp.js';
import { seedCatalog, size } from './catalog.mjs';

const rounds = Number(process.env.BENCH_ROUNDS ?? 24);
assert(Number.isSafeInteger(rounds) && rounds > 0);
const trace = process.env.BENCH_TRACE === '1';
const distinct = process.env.BENCH_DISTINCT === '1';
if (distinct) assert(rounds < size - 10, 'Each threshold must exclude one more matching file');
const withScan = process.env.BENCH_SCAN !== '0';
const photos = withScan ? 256 : 0;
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

// Only paired searches use the reader in this fixture. Observe every job,
// including retries, without consuming the server's periodic measurements.
let phases: Timings = {};
const observe = (job: unknown) => mergeTimings(job as Timings, phases);
timelineReaderTimings.subscribe(observe);

function workerStats() {
  return {
    queue: phases.workerQueue, read: phases.workerRead, encode: phases.workerEncode,
    delivery: phases.workerReturn, fullHit: phases.fullHit, summaryHit: phases.summaryHit,
    matchBuild: phases.matchBuild, sizeProbe: phases.sizeProbe,
  };
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  const quantile = (q: number) => +samples[Math.ceil(samples.length * q) - 1].toFixed(2);
  return { count: samples.length, p50Ms: quantile(.5), p95Ms: quantile(.95), maxMs: quantile(1) };
}

try {
  await seedCatalog(db, catalog);
  db.exec("UPDATE media SET thumb_ready=1, phash='0000000000000000'");
  // IDs 1–10 are the non-matching Kyoto fixtures. In the distinct workload,
  // threshold i removes exactly i-1 hits, so a previous response is never valid.
  if (distinct) db.prepare('UPDATE media SET file_size=id-10 WHERE id BETWEEN 11 AND ?').run(10 + rounds);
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
  const coldWorker = workerStats();
  assert.equal(warm.statusCode, 200);
  const raw = warm.rawPayload;
  const data = decodeTimelineSkeletonBinary(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length) as ArrayBuffer);
  assert.equal(data.ids.length, size - 10);
  const probes: number[] = [];
  const searches: number[] = [];
  const hashes: string[] = [];
  let firstPair: { pairMs: number } | undefined;
  let slowestPair: typeof firstPair;
  let slowestProbe: { ms: number; atMs: number; delayMs: number; serviceMs: number } | undefined;
  let reads = 0, fullHits = 0;
  let running = true;
  const rss = () => Math.round(process.memoryUsage.rss() / 1024 / 1024);
  const startMiB = rss();
  let peakMiB = startMiB;
  // Include time waiting for the event loop, even when the request itself is cheap.
  async function probe() {
    do {
      const scheduled = performance.now() + 10;
      await delay(10);
      const dispatch = performance.now();
      const response = await app.inject('/api/timeline/items?ids=1');
      const end = performance.now();
      probes.push(end - scheduled);
      if (!slowestProbe || end - scheduled > slowestProbe.ms) {
        slowestProbe = { ms: end - scheduled, atMs: scheduled - start, delayMs: dispatch - scheduled, serviceMs: end - dispatch };
      }
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().items[0].id, 1);
      peakMiB = Math.max(peakMiB, rss());
    } while (running);
  }
  const start = performance.now();
  let scanMs = 0;
  let readyMs = 0;
  const scan = !withScan ? Promise.resolve() : scanner.queueLibraryScan(2).then(async () => {
    scanMs = Math.round(performance.now() - start);
    // Scans enqueue thumbnails in the background. Keep probing until both finish.
    await scanner.processPendingThumbnails();
    readyMs = Math.round(performance.now() - start);
  });
  async function search() {
    for (let i = 2; i < rounds + 2; i++) {
      phases = {};
      const counters = process.resourceUsage();
      const thread = threadCpu();
      const before = performance.now();
      // The two requests in a pair must have identical ordered IDs and geometry.
      const pair = await Promise.all([app.inject(url(i)), app.inject(url(i))]);
      const finished = performance.now();
      const cpu = thread && threadCpu(thread);
      const after = process.resourceUsage();
      searches.push(finished - before);
      reads += phases.workerRead?.count ?? 0;
      fullHits += phases.fullHit?.count ?? 0;
      const sample = {
        event: 'search-pair', round: i - 1, photos, load1: +loadavg()[0].toFixed(2),
        atMs: +(before - start).toFixed(3), pairMs: +(finished - before).toFixed(3), scanMs, readyMs,
        mainCpuMs: cpu ? (cpu.user + cpu.system) / 1000 : null,
        involuntarySwitches: after.involuntaryContextSwitches - counters.involuntaryContextSwitches,
        majorFaults: after.majorPageFault - counters.majorPageFault,
        worker: workerStats(),
      };
      firstPair ??= sample;
      if (!slowestPair || sample.pairMs > slowestPair.pairMs) slowestPair = sample;
      if (trace) console.error(JSON.stringify(sample));
      for (const response of pair) assert.equal(response.statusCode, 200);
      assert(pair[0].rawPayload.equals(pair[1].rawPayload));
      if (distinct) hashes.push(digest(pair[0].rawPayload));
      else assert(pair[0].rawPayload.equals(raw));
      await delay(1);
    }
  }
  await Promise.all([probe(), Promise.all([scan, search()]).finally(() => { running = false; })]);
  const elapsedMs = Math.round(performance.now() - start);
  const endMiB = rss();
  const ready = db.prepare('SELECT count(*) AS n FROM media WHERE library_id=2 AND thumb_ready=1 AND thumbhash IS NOT NULL').get();
  assert.equal(ready?.n, photos);
  // Verify changing responses after the measurement using the independent
  // foreground SQL path. Keep only digests while the workload is running.
  if (distinct) {
    assert.equal(hashes.length, rounds);
    for (const [j, hash] of hashes.entries()) {
      const expected = getTimelineSkeleton(db, { search: '旅行', minFileSizeBytes: j + 2 });
      assert.equal(expected.ids.length, size - 10 - j - 1);
      assert.equal(digest(encodeTimelineSkeletonBinary(expected.header, expected.ids, expected.ratios)), hash);
    }
  }
  console.log(JSON.stringify({ size, photos, rounds, distinct, coldMs, coldWorker, scanMs, readyMs,
    firstPairMs: +searches[0].toFixed(2), elapsedMs, reads, fullHits, firstPair, slowestPair, slowestProbe,
    probe: stats(probes), searchPair: stats(searches), startMiB, peakMiB, endMiB,
    sha256: digest(raw), sequenceSha256: distinct ? digest(Buffer.from(hashes.join(''))) : undefined }));
} finally {
  timelineReaderTimings.unsubscribe(observe);
  await scanner.stopAll();
  lan.stop();
  await app.close();
  await exiftool.end();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
