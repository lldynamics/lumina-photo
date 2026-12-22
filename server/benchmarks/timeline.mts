import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { seedCatalog, size } from './catalog.mjs';
import { clearMonthlySummaries, getTimelineBuckets, getTimelineSkeleton } from '../src/db/timelineQueries.js';
import { encodeTimelineSkeletonBinary } from '../src/timelineBinary.js';

const root = mkdtempSync(path.join(tmpdir(), 'lumina-timeline-'));
const db = openDatabase(path.join(root, 'bench.db'));

function measure(name: string, run: () => void, reset?: () => void) {
  run();
  const samples = Array.from({ length: 21 }, () => {
    reset?.();
    const usage = process.resourceUsage();
    const cpu = threadClock();
    const start = performance.now();
    run();
    const wallMs = performance.now() - start;
    const end = cpu && threadClock(cpu);
    const after = process.resourceUsage();
    return { wallMs, cpuMs: end && (end.user + end.system) / 1000,
      preemptions: after.involuntaryContextSwitches - usage.involuntaryContextSwitches,
      majorFaults: after.majorPageFault - usage.majorPageFault };
  }).sort((a, b) => a.wallMs - b.wallMs);
  const cpu = samples.flatMap(s => s.cpuMs === undefined ? [] : [s.cpuMs]).sort((a, b) => a - b);
  const max = samples.at(-1)!;
  const round = (ms?: number) => ms === undefined ? null : Number(ms.toFixed(3));
  console.log(JSON.stringify({ name, samples: samples.length, load1: round(loadavg()[0]),
    p50Ms: round(samples[10].wallMs), p95Ms: round(samples[19].wallMs), maxMs: round(max.wallMs),
    threadCpuP50Ms: cpu.length === samples.length ? round(cpu[10]) : null, slowestThreadCpuMs: round(max.cpuMs),
    slowestPreemptions: max.preemptions, slowestMajorFaults: max.majorFaults }));
}

function threadClock(previous?: NodeJS.CpuUsage) {
  try { return process.threadCpuUsage?.(previous); } catch { return undefined; }
}

try {
  initSchema(db);
  await seedCatalog(db, root);
  const months = () => {
    const result = getTimelineBuckets(db);
    assert.equal(result.totalCount, size);
    assert.equal(result.buckets.length, 120);
  };
  // Retain a full SQL scan on every sample. Only the second series reuses results.
  measure('monthly buckets', months, () => clearMonthlySummaries(db));
  measure('repeated monthly buckets', months);
  for (const [group, search, expected] of [
    ['month', '', size], ['day', '', size], ['month', '没有', 0],
    ['month', '京都', 10], ['month', '旅', size - 10], ['month', '旅行', size - 10],
  ] as const) {
    measure('encode ' + (search || group), () => {
      const result = getTimelineSkeleton(db, search ? { search } : {}, size, group);
      assert.equal(result.header.totalCount, expected);
      assert.equal(result.header.mode, 'full');
      encodeTimelineSkeletonBinary(result.header, result.ids, result.ratios);
    });
  }
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
