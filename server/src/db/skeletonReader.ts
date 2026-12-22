import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
import type { MediaFilterParams, TimelineGroupBy } from '../types.js';
import { mergeTimings, profiling, type Timings } from '../services/performanceMonitor.js';
import { prepareMatchReceiver, type TimelineMatchData } from './timelineMatches.js';
import { buildWhereClause } from './queryFilters.js';

// Per-job diagnostics contain only phase counters. A benchmark can observe
// them without draining, resetting or enabling the server's periodic monitor.
export const timelineReaderTimings = channel('lumina.timeline.reader');

// A single reader per app bounds CPU and SQLite page-cache use. Small galleries
// and non-shareable databases keep the synchronous path without starting a thread.
export class SkeletonReader {
  private worker?: Worker;
  private closed = false;
  private retryAt = 0;
  private retryDelay = 1000;
  private readonly stopping = new Set<Promise<void>>();
  private idle?: NodeJS.Timeout;
  private readonly pending = new Map<string, {
    receive?: (data: TimelineMatchData) => void;
    promise: Promise<Buffer | null>;
    resolve: (value: Buffer | null) => void;
  }>();

  constructor(private readonly db: DatabaseSync) {}

  read(key: string, filter: MediaFilterParams, maxItems: number, groupBy: TimelineGroupBy): Promise<Buffer | null> | null {
    if (this.closed || Date.now() < this.retryAt || this.db.isTransaction) return null;
    const shared = this.pending.get(key);
    if (shared) return shared.promise;
    // Apply backpressure before cloning another query into the worker mailbox.
    if (this.pending.size >= 8) {
      const oldest = this.pending.values().next().value!;
      return oldest.promise.then(() => this.read(key, filter, maxItems, groupBy));
    }
    let dbPath;
    if (!this.worker) {
      if (!this.db.prepare('SELECT 1 FROM media WHERE id >= 20000 LIMIT 1').get()) return null;
      const path = this.db.prepare('PRAGMA database_list').get()?.file;
      if (!path || this.db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') return null;
      dbPath = path;
    }
    // Resolve permissions and tokenizer readiness before acquiring a worker.
    const { minFileSizeBytes, maxFileSizeBytes } = filter;
    const size = !filter.trashedOnly && (minFileSizeBytes || maxFileSizeBytes)
      ? { minFileSizeBytes, maxFileSizeBytes } : undefined;
    const where = buildWhereClause(this.db, size
      ? { ...filter, minFileSizeBytes: undefined, maxFileSizeBytes: undefined }
      : filter);
    const receive = prepareMatchReceiver(this.db, where);
    if (!this.worker) {
      const worker = new Worker(new URL('./skeletonWorker.mjs', import.meta.url), {
        workerData: { path: dbPath, source: import.meta.url.endsWith('.ts'), profileTimeline: timelineReaderTimings.hasSubscribers },
      });
      this.worker = worker;
      worker.on('message', ({ key, bytes, matches, timings, sentAt }: {
        key: string; bytes: Uint8Array | null; matches?: TimelineMatchData; timings?: Timings; sentAt?: number;
      }) => {
        if (worker !== this.worker) return;
        this.retryDelay = 1000;
        if (timings) {
          if (sentAt !== undefined) {
            const ms = performance.now() - sentAt;
            timings.workerReturn = { count: 1, ms, maxMs: ms, cpuMs: null };
          }
          if (profiling) mergeTimings(timings);
          if (timelineReaderTimings.hasSubscribers) timelineReaderTimings.publish(timings);
        }
        const job = this.pending.get(key);
        if (matches && !this.closed) {
          // A stale or busy revision read must not strand a completed request.
          try { job?.receive?.(matches); } catch (error) { console.warn('[timeline] Skipping match cache update', error); }
        }
        job?.resolve(bytes ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null);
        this.pending.delete(key);
        if (!this.pending.size) {
          worker.unref();
          this.idle = setTimeout(() => this.stopWorker(), 60_000).unref();
        }
      });
      worker.on('error', error => console.warn('[timeline] Falling back to synchronous reads', error));
      worker.on('exit', () => {
        if (worker !== this.worker) return;
        clearTimeout(this.idle);
        this.retryAt = Date.now() + this.retryDelay;
        this.retryDelay = Math.min(60_000, this.retryDelay * 2);
        for (const job of this.pending.values()) job.resolve(null);
        this.pending.clear();
        this.worker = undefined;
      });
      worker.unref();
    }
    let resolve!: (value: Buffer | null) => void;
    const promise = new Promise<Buffer | null>(done => { resolve = done; });
    clearTimeout(this.idle);
    this.worker.ref();
    const queuedAt = profiling || timelineReaderTimings.hasSubscribers ? performance.now() : undefined;
    this.worker.postMessage({ key, where, size, maxItems, groupBy, queuedAt, wantMatches: !!receive });
    this.pending.set(key, { promise, resolve, receive });
    return promise;
  }

  private stopWorker() {
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    for (const job of this.pending.values()) job.resolve(null);
    this.pending.clear();
    worker.ref();
    const stopped = new Promise<void>(resolve => {
      const timer = setTimeout(() => { void worker.terminate(); }, 5000).unref();
      worker.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      worker.postMessage({ close: true });
    });
    this.stopping.add(stopped);
    void stopped.then(() => this.stopping.delete(stopped));
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idle);
    this.stopWorker();
    await Promise.all(this.stopping);
  }
}
