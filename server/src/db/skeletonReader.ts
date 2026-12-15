import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { MediaFilterParams, TimelineGroupBy } from '../types.js';
import { mergeTimings, profiling, type Timings } from '../services/performanceMonitor.js';
import { prepareMatchReceiver, type TimelineMatchData } from './timelineMatches.js';
import { buildWhereClause } from './queryFilters.js';

// A single reader per app bounds CPU and SQLite page-cache use. Small galleries
// and non-shareable databases keep the synchronous path without starting a thread.
export class SkeletonReader {
  private worker?: Worker;
  private disabled = false;
  private idle?: NodeJS.Timeout;
  private readonly pending = new Map<string, {
    receive?: (data: TimelineMatchData) => void;
    promise: Promise<Buffer | null>;
    resolve: (value: Buffer | null) => void;
  }>();

  constructor(private readonly db: DatabaseSync) {}

  read(key: string, filter: MediaFilterParams, maxItems: number, groupBy: TimelineGroupBy): Promise<Buffer | null> | null {
    if (this.disabled || this.db.isTransaction) return null;
    const shared = this.pending.get(key);
    if (shared) return shared.promise;
    // Apply backpressure before cloning another query into the worker mailbox.
    if (this.pending.size >= 8) {
      const oldest = this.pending.values().next().value!;
      return oldest.promise.then(() => this.read(key, filter, maxItems, groupBy));
    }
    if (!this.worker) {
      if (!this.db.prepare('SELECT 1 FROM media WHERE id >= 20000 LIMIT 1').get()) return null;
      const path = this.db.prepare('PRAGMA database_list').get()?.file;
      if (!path || this.db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') return null;
      const worker = new Worker(new URL('./skeletonWorker.mjs', import.meta.url), {
        workerData: { path, source: import.meta.url.endsWith('.ts') },
      });
      this.worker = worker;
      worker.on('message', ({ key, bytes, matches, timings }: { key: string; bytes: Uint8Array; matches?: TimelineMatchData; timings?: Timings }) => {
        if (timings) mergeTimings(timings);
        const job = this.pending.get(key);
        if (matches && !this.disabled) job?.receive?.(matches);
        job?.resolve(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        this.pending.delete(key);
        if (!this.pending.size) {
          worker.unref();
          this.idle = setTimeout(() => {
            this.worker = undefined;
            void worker.terminate();
          }, 60_000).unref();
        }
      });
      worker.on('error', error => console.warn('[timeline] Falling back to synchronous reads', error));
      worker.on('exit', () => {
        if (worker !== this.worker) return;
        clearTimeout(this.idle);
        this.disabled = true;
        for (const job of this.pending.values()) job.resolve(null);
        this.pending.clear();
        this.worker = undefined;
      });
      worker.unref();
    }
    // Resolve permissions, short-search readiness and tokenizer choice on the app connection.
    // The worker chooses a size index plan inside its own read transaction.
    const { minFileSizeBytes, maxFileSizeBytes } = filter;
    const size = !filter.trashedOnly && (minFileSizeBytes || maxFileSizeBytes)
      ? { minFileSizeBytes, maxFileSizeBytes } : undefined;
    const where = buildWhereClause(this.db, size
      ? { ...filter, minFileSizeBytes: undefined, maxFileSizeBytes: undefined }
      : filter);
    const receive = prepareMatchReceiver(this.db, where);
    let resolve!: (value: Buffer | null) => void;
    const promise = new Promise<Buffer | null>(done => { resolve = done; });
    clearTimeout(this.idle);
    this.worker.ref();
    this.worker.postMessage({ key, where, size, maxItems, groupBy, queuedAt: profiling ? performance.now() : undefined, wantMatches: !!receive });
    this.pending.set(key, { promise, resolve, receive });
    return promise;
  }

  async close() {
    this.disabled = true;
    clearTimeout(this.idle);
    await this.worker?.terminate();
  }
}
