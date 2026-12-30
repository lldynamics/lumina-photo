import { debugFallback } from './debug';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { HashWorkerRequest, HashWorkerResponse } from './hashWorker';

export const QUICK_HASH_CHUNK_BYTES = 64 * 1024;
export const COMPLETE_QUICK_HASH_MAX_BYTES = QUICK_HASH_CHUNK_BYTES * 2;
const FULL_HASH_SLICE_BYTES = 4 * 1024 * 1024;
const SUBTLE_SINGLE_SHOT_MAX_BYTES = 8 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

export async function fingerprintUpload(
  file: Blob,
  chunkSize: number,
  signal?: AbortSignal,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new RangeError('分片大小无效');
  const chunkHashes: string[] = [];
  const identity = sha256.create();
  let lastReport = 0;
  for (let start = 0; start < file.size; start += chunkSize) {
    signal?.throwIfAborted();
    const end = Math.min(file.size, start + chunkSize);
    const content = new Uint8Array(await file.slice(start, end).arrayBuffer());
    signal?.throwIfAborted();
    const digest = globalThis.crypto?.subtle
      ? new Uint8Array(await crypto.subtle.digest('SHA-256', content))
      : sha256(content);
    identity.update(digest);
    chunkHashes.push(bytesToHex(digest));
    if (onProgress) {
      const now = Date.now();
      if (now - lastReport >= 80 || end >= file.size) {
        lastReport = now;
        onProgress(end, file.size);
      }
    }
  }
  signal?.throwIfAborted();
  return { chunkHashes, fingerprint: bytesToHex(identity.digest()) };
}

/**
 * Matches server `computeQuickHash` in `server/src/media/hash.ts` byte-for-byte:
 * `${fileSize}:${sha256(`${fileSize}:` + fullBytes_or_head64k_plus_tail64k).slice(0, 32)}`
 */
export async function computeClientQuickHash(file: Blob, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const fileSize = file.size;
  const hasher = sha256.create();
  hasher.update(utf8Encoder.encode(`${fileSize}:`));
  if (fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES) {
    if (fileSize > 0) hasher.update(new Uint8Array(await file.arrayBuffer()));
  } else {
    const head = new Uint8Array(await file.slice(0, QUICK_HASH_CHUNK_BYTES).arrayBuffer());
    signal?.throwIfAborted();
    const tail = new Uint8Array(await file.slice(fileSize - QUICK_HASH_CHUNK_BYTES, fileSize).arrayBuffer());
    hasher.update(head);
    hasher.update(tail);
  }
  signal?.throwIfAborted();
  return `${fileSize}:${bytesToHex(hasher.digest()).slice(0, 32)}`;
}

export async function computeClientFullHash(
  file: Blob,
  signal?: AbortSignal,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<string> {
  signal?.throwIfAborted();
  if (file.size <= SUBTLE_SINGLE_SHOT_MAX_BYTES && globalThis.crypto?.subtle) {
    const buf = await file.arrayBuffer();
    signal?.throwIfAborted();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    onProgress?.(file.size, file.size);
    return bytesToHex(digest);
  }
  const hasher = sha256.create();
  let lastReport = 0;
  for (let start = 0; start < file.size; start += FULL_HASH_SLICE_BYTES) {
    signal?.throwIfAborted();
    const end = Math.min(file.size, start + FULL_HASH_SLICE_BYTES);
    const chunk = new Uint8Array(await file.slice(start, end).arrayBuffer());
    signal?.throwIfAborted();
    hasher.update(chunk);
    if (onProgress) {
      const now = Date.now();
      if (now - lastReport >= 80 || end >= file.size) {
        lastReport = now;
        onProgress(end, file.size);
      }
    }
  }
  signal?.throwIfAborted();
  return bytesToHex(hasher.digest());
}

export async function computeClientQuickAndFullHash(
  file: Blob,
  signal?: AbortSignal,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<{ quickHash: string; fullHash: string }> {
  signal?.throwIfAborted();
  const fileSize = file.size;
  if (fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES) {
    const bytes = fileSize > 0 ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(0);
    signal?.throwIfAborted();
    const qHasher = sha256.create();
    qHasher.update(utf8Encoder.encode(`${fileSize}:`));
    if (bytes.byteLength > 0) qHasher.update(bytes);
    const fullBytes = globalThis.crypto?.subtle
      ? new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      : sha256(bytes);
    onProgress?.(fileSize, fileSize);
    return {
      quickHash: `${fileSize}:${bytesToHex(qHasher.digest()).slice(0, 32)}`,
      fullHash: bytesToHex(fullBytes),
    };
  }
  const quickHash = await computeClientQuickHash(file, signal);
  const fullHash = await computeClientFullHash(file, signal, onProgress);
  return { quickHash, fullHash };
}

// --- Optional Web Worker pool (runs large hashes off the UI main thread in browsers) ---

interface PendingJob {
  worker: Worker;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (doneBytes: number, totalBytes: number) => void;
  cleanupAbort?: () => void;
}

type HashWorkerJobPayload =
  | { type: 'quickHash' | 'fullHash' | 'quickAndFullHash'; file: Blob }
  | { type: 'chunkManifest'; file: Blob; chunkSize: number };

class HashWorkerPool {
  private workers: Array<{ worker: Worker; active: number }> = [];
  private jobs = new Map<number, PendingJob>();
  private nextId = 1;
  private failures = 0;
  private retryAfter = 0;
  private readonly maxWorkers = 2;

  private failed(worker?: Worker): void {
    if (worker) {
      const index = this.workers.findIndex(slot => slot.worker === worker);
      if (index < 0) return;
      this.workers.splice(index, 1);
      worker.terminate();
      for (const [id, job] of this.jobs) {
        if (job.worker !== worker) continue;
        this.jobs.delete(id);
        job.cleanupAbort?.();
        job.reject(new Error('WORKER_UNAVAILABLE'));
      }
    }
    if (++this.failures >= 3) this.retryAfter = Date.now() + 30_000;
  }

  private ensureWorker(): { worker: Worker; active: number } | null {
    if (typeof Worker === 'undefined' || typeof window === 'undefined') return null;
    if (Date.now() < this.retryAfter && !this.workers.length) return null;
    if (this.workers.length < this.maxWorkers && Date.now() >= this.retryAfter) {
      const idle = this.workers.find((w) => w.active === 0);
      if (idle) return idle;
      try {
        const worker = new Worker(new URL('./hashWorker.ts', import.meta.url), { type: 'module' });
        const slot = { worker, active: 0 };
        worker.addEventListener('message', (ev: MessageEvent<HashWorkerResponse>) => {
          const msg = ev.data;
          if (!msg) return;
          const job = this.jobs.get(msg.id);
          if (!job) return;
          if (msg.type === 'progress') {
            job.onProgress?.(msg.doneBytes, msg.totalBytes);
            return;
          }
          this.jobs.delete(msg.id);
          slot.active = Math.max(0, slot.active - 1);
          job.cleanupAbort?.();
          if (msg.type === 'result') {
            this.failures = 0;
            job.resolve(msg.result);
          } else {
            const err = new Error(msg.message || '哈希计算失败');
            if (msg.aborted) err.name = 'AbortError';
            job.reject(err);
          }
        });
        this.workers.push(slot);
        worker.addEventListener('error', () => this.failed(worker));
        worker.addEventListener('messageerror', () => this.failed(worker));
        return slot;
      } catch {
        this.failed();
        return this.workers[0] ?? null;
      }
    }
    return this.workers.reduce((best, cur) => (cur.active < best.active ? cur : best), this.workers[0]);
  }

  run<T>(
    payload: HashWorkerJobPayload,
    signal?: AbortSignal,
    onProgress?: (doneBytes: number, totalBytes: number) => void,
  ): Promise<T> | null {
    const slot = this.ensureWorker();
    if (!slot) return null;
    if (signal?.aborted) {
      const err = new Error('已取消哈希计算');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    const id = this.nextId++;
    slot.active++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!this.jobs.has(id)) return;
        this.jobs.delete(id);
        slot.active = Math.max(0, slot.active - 1);
        try { slot.worker.postMessage({ id, type: 'cancel' } satisfies HashWorkerRequest); } catch { debugFallback('uploadFingerprint.abortFingerprint'); }
        const err = new Error('已取消哈希计算');
        err.name = 'AbortError';
        reject(err);
      };
      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      this.jobs.set(id, {
        worker: slot.worker,
        resolve: resolve as (v: unknown) => void,
        reject,
        onProgress,
        cleanupAbort,
      });
      try {
        slot.worker.postMessage({ ...payload, id } as HashWorkerRequest);
      } catch {
        this.failed(slot.worker);
      }
    });
  }
}

const workerPool = new HashWorkerPool();

async function withWorkerFallback<T>(
  workerCall: () => Promise<T> | null,
  fallbackCall: () => Promise<T>,
): Promise<T> {
  const pending = workerCall();
  if (!pending) return fallbackCall();
  try {
    return await pending;
  } catch (err) {
    if ((err as Error)?.message === 'WORKER_UNAVAILABLE') {
      return fallbackCall();
    }
    throw err;
  }
}

export function computeClientQuickHashOffThread(file: Blob, signal?: AbortSignal): Promise<string> {
  return withWorkerFallback(
    () => workerPool.run<string>({ type: 'quickHash', file }, signal),
    () => computeClientQuickHash(file, signal),
  );
}

export function computeClientFullHashOffThread(
  file: Blob,
  signal?: AbortSignal,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<string> {
  return withWorkerFallback(
    () => workerPool.run<string>({ type: 'fullHash', file }, signal, onProgress),
    () => computeClientFullHash(file, signal, onProgress),
  );
}

export function computeClientQuickAndFullHashOffThread(
  file: Blob,
  signal?: AbortSignal,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<{ quickHash: string; fullHash: string }> {
  return withWorkerFallback(
    () => workerPool.run<{ quickHash: string; fullHash: string }>({ type: 'quickAndFullHash', file }, signal, onProgress),
    () => computeClientQuickAndFullHash(file, signal, onProgress),
  );
}

export function fingerprintUploadOffThread(
  file: Blob,
  chunkSize: number,
  signal?: AbortSignal,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<{ chunkHashes: string[]; fingerprint: string }> {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) return Promise.reject(new RangeError('分片大小无效'));
  return withWorkerFallback(
    () => workerPool.run<{ chunkHashes: string[]; fingerprint: string }>({ type: 'chunkManifest', file, chunkSize }, signal, onProgress),
    () => fingerprintUpload(file, chunkSize, signal, onProgress),
  );
}
