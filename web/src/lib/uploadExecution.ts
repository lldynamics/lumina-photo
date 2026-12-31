import { api, ApiHttpError } from './api';
import type { LocalImportProgress } from './types';

export type UploadPhase = 'precheck' | 'hashing' | 'uploading' | 'processing';

export interface UploadProgressState {
  percent: number;
  phase: UploadPhase;
  detail: string;
  currentStep: number;
  totalSteps: number;
  uploadedBytes: number;
  totalBytes: number;
  bytesPerSec: number;
  etaSeconds: number | null;
  skippedPrecheckCount: number;
  skippedPrecheckBytes: number;
  succeededCount: number;
  failedCount: number;
}

export type UploadProgressPatch = Omit<
  UploadProgressState,
  | 'bytesPerSec'
  | 'etaSeconds'
  | 'skippedPrecheckCount'
  | 'skippedPrecheckBytes'
  | 'succeededCount'
  | 'failedCount'
>;

export function isFatalQueueError(err: unknown): boolean {
  if (err instanceof ApiHttpError) {
    return err.status === 401 || err.status === 403 || err.status === 507;
  }
  return false;
}

export function isRetryableUploadError(err: unknown): boolean {
  if (!err) return false;
  if ((err as Error).name === 'AbortError') return false;
  if (err instanceof ApiHttpError) {
    return err.status === 408 || err.status === 429 || (err.status >= 500 && err.status !== 507);
  }
  // Network/XHR interruption
  return true;
}

export function isAbortError(err: unknown): boolean {
  return (err as Error | null)?.name === 'AbortError';
}

export async function waitForRetry(attempt: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  // If browser reports offline, wait for online event first
  if (
    typeof navigator !== 'undefined' &&
    navigator.onLine === false &&
    typeof window !== 'undefined'
  ) {
    await new Promise<void>((resolve, reject) => {
      const onOnline = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        window.removeEventListener('online', onOnline);
        const err = new Error('上传已取消');
        err.name = 'AbortError';
        reject(err);
      };
      window.addEventListener('online', onOnline, { once: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  await waitForDelay(Math.min(6000, 500 * Math.pow(2, attempt)), signal);
}

async function waitForDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('上传已取消');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Only retry the read. Replaying a start request can launch another copy/move job. */
export async function pollLocalImport(
  initial: LocalImportProgress,
  signal: AbortSignal,
  onProgress: (job: LocalImportProgress) => void,
  onReconnecting: (value: boolean) => void,
): Promise<LocalImportProgress> {
  signal.throwIfAborted();
  let job = initial;
  let delay = 500;
  while (job.status === 'running') {
    await waitForDelay(delay, signal);
    try {
      job = await api.getLocalImportJob(initial.jobId, signal);
    } catch (err) {
      signal.throwIfAborted();
      if (!isRetryableUploadError(err)) throw err;
      if (delay === 500) onReconnecting(true);
      delay = Math.min(8000, delay * 2);
      continue;
    }
    signal.throwIfAborted();
    if (delay > 500) onReconnecting(false);
    delay = 500;
    onProgress(job);
  }
  return job;
}

export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  fn: (item: T, index: number, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  signal.throwIfAborted();
  const pool = new AbortController();
  const abort = () => pool.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  let nextIdx = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    try {
      while (!failed) {
        pool.signal.throwIfAborted();
        const idx = nextIdx++;
        if (idx >= items.length) break;
        await fn(items[idx], idx, pool.signal);
      }
    } catch (error) {
      if (failed) return;
      firstError = error;
      failed = true;
      pool.abort();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    if (failed) throw firstError;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
