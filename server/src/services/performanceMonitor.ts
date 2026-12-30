import { debugFallback } from './logger.js';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { readFile, stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { cpus, loadavg } from 'node:os';
import { workerData } from 'node:worker_threads';

type Phase = 'matchBuild' | 'summarySql' | 'summaryHit' | 'fullHit' | 'pageSql' | 'transaction' | 'workerRead' | 'workerQueue' | 'workerEncode' | 'workerReturn' | 'sizeProbe';
type Timing = { count: number; ms: number; maxMs: number; cpuMs: number | null };
export type Timings = Partial<Record<Phase, Timing>>;

const interval = Number(process.env.LUMINA_PERF_INTERVAL_MS);
const periodic = Number.isInteger(interval) && interval >= 1000 && interval <= 60_000;
export const profiling = periodic || workerData?.profileTimeline === true;
let windowTimings: Timings = {};

export function drainTimings(): Timings {
  const completed = windowTimings;
  windowTimings = {};
  return completed;
}

// Only fixed labels and aggregate numbers cross the worker boundary.
export function mergeTimings(incoming: Timings, target = windowTimings) {
  for (const phase of Object.keys(incoming) as Phase[]) {
    const next = incoming[phase]!;
    const current = target[phase];
    if (!current) {
      target[phase] = { ...next };
      continue;
    }
    current.count += next.count;
    current.ms += next.ms;
    current.maxMs = Math.max(current.maxMs, next.maxMs);
    if (current.cpuMs !== null && next.cpuMs !== null) current.cpuMs += next.cpuMs;
    else current.cpuMs = null;
  }
}

export function threadCpu(previous?: NodeJS.CpuUsage) {
  // Older Node releases and some platforms lack per-thread accounting.
  try { return process.threadCpuUsage?.(previous); } catch { return undefined; }
}

export function timed<T>(phase: Phase, fn: () => T): T {
  if (!profiling) return fn();
  const cpu = threadCpu();
  const start = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - start;
    const delta = cpu && threadCpu(cpu);
    const cpuMs = delta ? (delta.user + delta.system) / 1000 : null;
    mergeTimings({ [phase]: { count: 1, ms, maxMs: ms, cpuMs } });
  }
}

async function diskBytes() {
  if (process.platform !== 'linux') return null;
  const io = await readFile('/proc/self/io', 'utf8').catch(() => '');
  const read = /^read_bytes:\s*(\d+)/m.exec(io);
  const written = /^write_bytes:\s*(\d+)/m.exec(io);
  return read && written ? { readBytes: Number(read[1]), writtenBytes: Number(written[1]) } : null;
}

function hostUsage() {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.sys + times.nice + times.irq;
  }
  return { idle, total };
}

// One server per process. Never log SQL, search text, filesystem paths or access context.
export function startPerformanceMonitor(dbPath: string) {
  if (!periodic) return () => {};
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let previous = process.resourceUsage(), host = hostUsage(), last = performance.now();
  let loop = performance.eventLoopUtilization();
  let stopped = false, pending = false;
  async function sample() {
    if (pending || stopped) return;
    pending = true;
    try {
      const now = performance.now(), current = process.resourceUsage(), machine = hostUsage();
      const elapsedMs = now - last;
      const cpuMs = (current.userCPUTime + current.systemCPUTime - previous.userCPUTime - previous.systemCPUTime) / 1000;
      const nextLoop = performance.eventLoopUtilization();
      const metrics = {
        at: Date.now(), elapsedMs, cpuMs, cpuPct: cpuMs * 100 / elapsedMs,
        hostCpuPct: machine.total > host.total ? 100 * (1 - (machine.idle - host.idle) / (machine.total - host.total)) : null,
        load1: loadavg()[0], loopUtil: performance.eventLoopUtilization(nextLoop, loop).utilization,
        loopP99Ms: delay.percentile(99) / 1e6, loopMaxMs: delay.max / 1e6,
        fsReadOps: current.fsRead - previous.fsRead, fsWriteOps: current.fsWrite - previous.fsWrite,
        majorFaults: current.majorPageFault - previous.majorPageFault,
        involuntarySwitches: current.involuntaryContextSwitches - previous.involuntaryContextSwitches,
        memory: process.memoryUsage(), phases: drainTimings(),
      };
      previous = current; last = now; host = machine; loop = nextLoop;
      delay.reset();
      const [volume, wal, io] = await Promise.all([
        statfs(dirname(dbPath)).catch(() => null),
        stat(dbPath + '-wal').catch(() => null),
        diskBytes(),
      ]);
      if (!stopped && !process.stderr.writableNeedDrain) {
        process.stderr.write(JSON.stringify({ event: 'lumina-perf', ...metrics, io,
          freeBytes: volume && volume.bavail * volume.bsize, walBytes: wal?.size ?? null }) + '\n');
      }
    } finally {
      pending = false;
    }
  }
  const timer = setInterval(() => void sample().catch(() => debugFallback('performanceMonitor.sample')), interval);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    delay.disable();
    drainTimings();
  };
}
