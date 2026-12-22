import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { drainTimings, mergeTimings, type Timings } from '../src/services/performanceMonitor.js';

test('worker timings are combined by phase, including unavailable CPU time, then reset', () => {
  const first = { count: 2, ms: 10, maxMs: 7, cpuMs: 6 };
  mergeTimings({ pageSql: first, workerRead: first });
  mergeTimings({ pageSql: { count: 1, ms: 9, maxMs: 9, cpuMs: null }, workerRead: first });
  assert.deepEqual(drainTimings(), {
    pageSql: { count: 3, ms: 19, maxMs: 9, cpuMs: null },
    workerRead: { count: 4, ms: 20, maxMs: 7, cpuMs: 12 },
  });
  assert.deepEqual(drainTimings(), {});
});

test('per-request timing can span periodic samples without draining or mixing their values', () => {
  const timing = { count: 1, ms: 2, maxMs: 2, cpuMs: 1 };
  const job = { fullHit: timing, workerReturn: { ...timing, cpuMs: null } };
  const pair: Timings = {};
  mergeTimings(job);
  mergeTimings(job, pair);
  assert.deepEqual(drainTimings(), job);
  mergeTimings(job, pair);
  assert.deepEqual(pair.fullHit, { count: 2, ms: 4, maxMs: 2, cpuMs: 2 });
  assert.deepEqual(pair.workerReturn, { count: 2, ms: 4, maxMs: 2, cpuMs: null });
  assert.deepEqual(drainTimings(), {});
});

function profile(interval?: string) {
  const env = { ...process.env };
  delete env.LUMINA_PERF_INTERVAL_MS;
  if (interval) env.LUMINA_PERF_INTERVAL_MS = interval;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { setTimeout as wait } from 'node:timers/promises';
    import { profiling, timed, drainTimings, startPerformanceMonitor } from './src/services/performanceMonitor.ts';
    const stop = startPerformanceMonitor('private-catalog.db');
    assert.throws(() => timed('transaction', () => { throw Error('private-error') }), /private-error/);
    assert.equal(timed('pageSql', () => 123), 123);
    if (profiling) {
      // Stop on the first report, then wait another interval to check teardown.
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = chunk => {
        if (String(chunk).includes('lumina-perf')) stop();
        return write(chunk);
      };
      await wait(2250);
    }
    assert.deepEqual(drainTimings(), {});
    stop();
  `], { env, cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stderr.split('\n').filter(line => line.startsWith('{"event":"lumina-perf"'));
}

test('performance monitoring defaults to off and rejects an unsafe sample interval', () => {
  assert.deepEqual(profile(), []);
  assert.deepEqual(profile('10'), []);
});

test('the monitor reports resource and SQLite timings without paths or error contents and stops cleanly', () => {
  const lines = profile('1000');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /private-/);
  const report = JSON.parse(lines[0]);
  for (const key of ['at', 'cpuPct', 'loopUtil', 'loopP99Ms', 'loopMaxMs', 'fsReadOps', 'fsWriteOps']) {
    assert.ok(Number.isFinite(report[key]) && report[key] >= 0, key);
  }
  assert.equal(report.phases.pageSql.count, 1);
  assert.equal(report.phases.transaction.count, 1);
  assert.ok(report.memory.rss > 0);
  assert.equal(report.walBytes, null);
});
