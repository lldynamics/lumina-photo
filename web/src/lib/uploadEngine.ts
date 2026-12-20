import { api, ApiHttpError } from './api';
import { sourceKey } from './fileDrop';
import { CHECKPOINT_KEY, UPLOAD_RESET_EVENT } from './uploadRecovery';
import { classifyClientMedia, extractRelativeDir, fileExtension, INVALID_UPLOAD_DIRECTORY, RAW_EXTS } from './mediaFormats';
import type {
  ClientDuplicateCheckItem,
  ClientDuplicateMatch,
  ImportResult,
  IngestStructureMode,
  LocalImportProgress,
} from './types';
import {
  COMPLETE_QUICK_HASH_MAX_BYTES,
  computeClientFullHashOffThread,
  computeClientQuickAndFullHashOffThread,
  computeClientQuickHashOffThread,
  fingerprintUploadOffThread,
} from './uploadFingerprint';

export const UPLOAD_BATCH_MAX_FILES = 40;
export const UPLOAD_BATCH_MAX_BYTES = 64 * 1024 * 1024;
export const CHUNK_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
export const CHUNK_UPLOAD_CONCURRENCY = 3;
export const PRECHECK_HASH_CONCURRENCY = 6;
const PRECHECK_API_BATCH = 100;
const RECEIPT_PREFIX = 'lumina.upload.v2.';
const RECEIPT_TTL_MS = 48 * 3600_000;

export function uploadConcurrency(device?: {
  hardwareConcurrency?: number;
  deviceMemory?: number;
  connection?: { saveData?: boolean; effectiveType?: string };
}) {
  const limited = (device?.hardwareConcurrency ?? 8) <= 2 || (device?.deviceMemory ?? 8) <= 2;
  const slow = device?.connection?.saveData || /^(slow-)?2g$/.test(device?.connection?.effectiveType ?? '');
  return { hash: limited ? 2 : PRECHECK_HASH_CONCURRENCY, chunks: slow ? 1 : limited ? 2 : CHUNK_UPLOAD_CONCURRENCY };
}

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

export interface UploadFailedItem {
  id: string;
  label: string;
  files: File[];
  totalBytes: number;
  error: string;
}

export interface UploadRunOutcome {
  result: ImportResult;
  failedItems: UploadFailedItem[];
  succeededFiles: File[];
  precheckSavedBytes: number;
  precheckSkippedCount: number;
  aborted: boolean;
  fatalError: string | null;
}

export interface UploadUnit {
  id: string;
  kind: 'regular' | 'chunked' | 'live';
  files: File[];
  totalBytes: number;
  relativeDir: string | null;
}

interface StoredUploadReceipt {
  sessions: string[];
  operationId: string;
  savedAt?: number;
}

function getReceiptStore(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch { /* ignore */ }
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch { /* ignore */ }
  return null;
}

function loadUploadReceipt(key: string): StoredUploadReceipt | null {
  const store = getReceiptStore();
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredUploadReceipt | null;
    if (!parsed || !Array.isArray(parsed.sessions) || typeof parsed.operationId !== 'string') return null;
    if (typeof parsed.savedAt === 'number' && Date.now() - parsed.savedAt > RECEIPT_TTL_MS) {
      store.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveUploadReceipt(key: string, receipt: StoredUploadReceipt): void {
  const store = getReceiptStore();
  if (!store) return;
  try {
    const now = Date.now();
    for (let i = store.length - 1; i >= 0; i--) {
      const k = store.key(i);
      if (!k?.startsWith(RECEIPT_PREFIX)) continue;
      try {
        const rec = JSON.parse(store.getItem(k) ?? 'null') as StoredUploadReceipt | null;
        if (rec?.savedAt && now - rec.savedAt > RECEIPT_TTL_MS) store.removeItem(k);
      } catch {
        store.removeItem(k);
      }
    }
    store.setItem(key, JSON.stringify({ ...receipt, savedAt: now }));
  } catch { /* Optional browser storage. */ }
}

function removeUploadReceipt(key: string): void {
  try { getReceiptStore()?.removeItem(key); } catch { /* ignore */ }
}

/** Wipe all persisted chunked-upload receipts (e.g. on logout, account switch, or folder relock). */
export function clearAllUploadReceipts(storage?: Storage | null): void {
  const targets: Storage[] = [];
  if (storage !== undefined) {
    if (storage) targets.push(storage);
  } else {
    try { if (typeof localStorage !== 'undefined') targets.push(localStorage); } catch { /* ignore */ }
    try { if (typeof sessionStorage !== 'undefined') targets.push(sessionStorage); } catch { /* ignore */ }
  }
  for (const store of targets) {
    try {
      for (let i = store.length - 1; i >= 0; i--) {
        const k = store.key(i);
        if (k && (k.startsWith(RECEIPT_PREFIX) || k === CHECKPOINT_KEY)) store.removeItem(k);
      }
    } catch { /* ignore */ }
  }
  if (storage === undefined && typeof window !== 'undefined') window.dispatchEvent(new Event(UPLOAD_RESET_EVENT));
}

export function isLargeOrVideoFile(f: File): boolean {
  return (
    f.size >= CHUNK_THRESHOLD_BYTES ||
    f.type.startsWith('video/') ||
    classifyClientMedia(f.name) === 'video'
  );
}

export function planUploadItems(
  files: readonly File[],
  keyFn: (f: File) => string = sourceKey,
): {
  regularUnits: UploadUnit[];
  chunkUnits: UploadUnit[];
  unsupportedFiles: string[];
} {
  const unsupportedFiles: string[] = [];
  const supported: File[] = [];
  for (const file of files) {
    if (!classifyClientMedia(file.name)) {
      unsupportedFiles.push(keyFn(file) || file.name);
      continue;
    }
    supported.push(file);
  }

  const byStem = new Map<string, File[]>();
  for (const file of supported) {
    const key = keyFn(file);
    const split = key.lastIndexOf('/') + 1;
    const stem = key.slice(0, split) + key.slice(split).replace(/\.[^./]+$/, '').toLowerCase();
    const group = byStem.get(stem) ?? [];
    group.push(file);
    byStem.set(stem, group);
  }

  const regularUnits: UploadUnit[] = [];
  const chunkUnits: UploadUnit[] = [];
  let seq = 0;

  for (const group of byStem.values()) {
    const photos = group.filter((f) => classifyClientMedia(f.name) === 'photo');
    const movies = group.filter((f) => /\.mov$/i.test(f.name));
    const pair = photos.length === 1 && movies.length === 1 ? [photos[0], movies[0]] : null;
    if (pair) {
      chunkUnits.push({
        id: `live-${++seq}`,
        kind: 'live',
        files: pair,
        totalBytes: pair[0].size + pair[1].size,
        relativeDir: extractRelativeDir(keyFn(pair[0])),
      });
    }
    for (const file of group) {
      if (pair && pair.includes(file)) continue;
      const relDir = extractRelativeDir(keyFn(file));
      if (isLargeOrVideoFile(file)) {
        chunkUnits.push({
          id: `chunk-${++seq}`,
          kind: 'chunked',
          files: [file],
          totalBytes: file.size,
          relativeDir: relDir,
        });
      } else {
        regularUnits.push({
          id: `reg-${++seq}`,
          kind: 'regular',
          files: [file],
          totalBytes: file.size,
          relativeDir: relDir,
        });
      }
    }
  }

  return { regularUnits, chunkUnits, unsupportedFiles };
}

// Adding a file (or removing an ambiguous third file) can form a new Live
// Photo. Apply a hold or retry to the whole pair without mutating React state.
export function withLiveCompanions(files: readonly File[], selected: Set<File>): Set<File> {
  if (!selected.size || selected.size === files.length) return selected;
  let result = selected;
  for (const unit of planUploadItems(files).chunkUnits) {
    if (unit.kind !== 'live') continue;
    const [photo, motion] = unit.files;
    if (selected.has(photo) === selected.has(motion)) continue;
    if (result === selected) result = new Set(selected);
    result.add(photo).add(motion);
  }
  return result;
}

/** Check only files that still need uploading after duplicate detection. */
export async function reviewUploadDestinations(
  files: readonly File[], target: { libraryId: number; targetFolderPath: string },
  mode: IngestStructureMode, signal: AbortSignal,
) {
  const seen = new Set<string>();
  const conflicts: string[] = [];
  const liveNames = new Map<File, string>();
  for (const unit of planUploadItems(files).chunkUnits) {
    if (unit.kind !== 'live') continue;
    const [photo, motion] = unit.files;
    liveNames.set(motion, photo.name.slice(0, photo.name.lastIndexOf('.')) + motion.name.slice(motion.name.lastIndexOf('.')));
  }
  // The capture date can only be read after upload. Never assume a month from the file's mtime.
  const check = mode === 'by_month' ? [] : files;
  let start = 0;
  while (true) {
    signal.throwIfAborted();
    const batch = check.slice(start, start + 100).map(file => {
      const relativeDir = mode === 'preserve' ? extractRelativeDir(sourceKey(file)) : '';
      if (relativeDir === null) throw new Error(`${sourceKey(file)} — ${INVALID_UPLOAD_DIRECTORY}`);
      return { filename: liveNames.get(file) ?? file.name, relativeDir };
    });
    const result = await api.getUploadCapacity({ ...target, files: batch }, signal);
    const { freeBytes, reserveBytes } = result;
    if (mode === 'by_month' || !Array.isArray(result.conflicts)) return { freeBytes, reserveBytes, conflicts: null };
    const occupied = new Set(result.conflicts);
    batch.forEach(({ relativeDir, filename }, index) => {
      const path = [relativeDir, filename.trim()].filter(Boolean).join('/');
      const key = result.caseInsensitive ? path.normalize('NFC').toLowerCase() : path;
      if (occupied.has(index) || seen.has(key)) conflicts.push(path);
      seen.add(key);
    });
    start += batch.length;
    if (start >= check.length) return { freeBytes, reserveBytes, conflicts };
  }
}

export function buildRegularBatches(
  units: readonly UploadUnit[],
  maxFiles = UPLOAD_BATCH_MAX_FILES,
  maxBytes = UPLOAD_BATCH_MAX_BYTES,
): UploadUnit[][] {
  const batches: UploadUnit[][] = [];
  let current: UploadUnit[] = [];
  let currentBytes = 0;

  for (const unit of units) {
    if (
      current.length > 0 &&
      (current.length >= maxFiles || currentBytes + unit.totalBytes > maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(unit);
    currentBytes += unit.totalBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Preserve explicit queue order without splitting a photo from its motion file. */
export function orderedUploadSteps(files: readonly File[], regular: UploadUnit[], chunked: UploadUnit[]) {
  const order = new Map(files.map((file, index) => [file, index]));
  const first = (unit: UploadUnit) => Math.min(...unit.files.map((file) => order.get(file)!));
  const units = [...regular, ...chunked].sort((a, b) => first(a) - first(b));
  const steps: Array<UploadUnit | UploadUnit[]> = [];
  let pending: UploadUnit[] = [];
  const flush = () => {
    for (const batch of buildRegularBatches(pending)) steps.push(batch);
    pending = [];
  };
  for (const unit of units) {
    if (unit.kind === 'regular') pending.push(unit);
    else {
      flush();
      steps.push(unit);
    }
  }
  flush();
  return steps;
}

/** Older receivers only reported a batch total. Never infer individual successes from a partial total. */
export function resolveBatchResults(files: File[], result: ImportResult, stepIdx: number) {
  const success: File[] = [];
  const failed: UploadFailedItem[] = [];
  const received = new Map(result.fileResults?.map((item) => [item.index, item]));
  const legacySuccess = !result.fileResults && !result.errorCount && !result.skippedUnsupported &&
    result.importedCount + result.duplicateCount === files.length;
  for (const [index, file] of files.entries()) {
    const item = received.get(index);
    if (legacySuccess || item?.status === 'imported' || item?.status === 'duplicate') {
      success.push(file);
    } else {
      failed.push({
        id: `batch-${stepIdx}-${index}`, label: sourceKey(file), files: [file], totalBytes: file.size,
        error: item?.error || (item?.status === 'unsupported'
          ? '接收端不支持此格式'
          : '缺少单项回执，请开启查重后重试'),
      });
    }
  }
  return { success, failed };
}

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
    return err.status === 408 || err.status === 429 || err.status >= 500 && err.status !== 507;
  }
  // Network/XHR interruption
  return true;
}

function isAbortError(err: unknown): boolean {
  return (err as Error | null)?.name === 'AbortError';
}

async function waitForRetry(attempt: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  // If browser reports offline, wait for online event first
  if (typeof navigator !== 'undefined' && navigator.onLine === false && typeof window !== 'undefined') {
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

async function runPool<T>(items: readonly T[], concurrency: number, signal: AbortSignal, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    try {
      while (!failed) {
        signal.throwIfAborted();
        const idx = nextIdx++;
        if (idx >= items.length) break;
        await fn(items[idx], idx);
      }
    } catch (error) {
      if (!failed) firstError = error;
      failed = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failed) throw firstError;
}

export interface UploadFileSummary {
  totalCount: number;
  totalBytes: number;
  photoCount: number;
  videoCount: number;
  rawCount: number;
  livePairCount: number;
}

export function summarizeUploadFiles(
  files: readonly File[],
  keyFn: (f: File) => string = sourceKey,
): UploadFileSummary {
  const { regularUnits, chunkUnits } = planUploadItems(files, keyFn);
  let totalBytes = 0;
  let photoCount = 0;
  let videoCount = 0;
  let rawCount = 0;
  let livePairCount = 0;

  for (const unit of [...regularUnits, ...chunkUnits]) {
    totalBytes += unit.totalBytes;
    if (unit.kind === 'live') {
      livePairCount++;
      photoCount++;
      if (RAW_EXTS.has(fileExtension(unit.files[0].name))) rawCount++;
      continue;
    }
    const f = unit.files[0];
    const kind = classifyClientMedia(f.name);
    if (kind === 'video') videoCount++;
    else if (kind === 'photo') {
      photoCount++;
      if (RAW_EXTS.has(fileExtension(f.name))) rawCount++;
    }
  }

  return {
    totalCount: files.length,
    totalBytes,
    photoCount,
    videoCount,
    rawCount,
    livePairCount,
  };
}

export interface RunUploadQueueParams {
  files: readonly File[];
  initialSkippedUnsupported?: readonly string[];
  libraryId: number;
  targetFolderPath: string;
  structureMode: IngestStructureMode;
  skipDuplicates: boolean;
  holdNameConflicts?: boolean;
  previewOnly?: boolean;
  onAcknowledged?: (files: readonly File[]) => void;
  onChunkTask?: (task: { label: string; pause: () => void } | null) => void;
  onDeferred?: (files: readonly File[]) => void;
  albumId?: number | null;
  tagPaths?: readonly string[];
  autoIndexAi?: boolean;
  signal: AbortSignal;
  cleanupServerSessionsOnAbort?: boolean;
  shouldCleanupServerSessions?: () => boolean;
  onProgress: (state: UploadProgressState) => void;
  onBatchCommitted?: () => void;
}

export async function runUploadQueue(params: RunUploadQueueParams): Promise<UploadRunOutcome> {
  const {
    files,
    initialSkippedUnsupported = [],
    libraryId,
    targetFolderPath,
    structureMode,
    skipDuplicates,
    holdNameConflicts = false,
    previewOnly = false,
    albumId = null,
    tagPaths = [],
    autoIndexAi = false,
    signal,
    cleanupServerSessionsOnAbort = true,
    shouldCleanupServerSessions,
    onProgress,
    onBatchCommitted,
  } = params;

  const organizeByMonth = structureMode === 'by_month';
  const concurrency = uploadConcurrency(typeof navigator === 'undefined' ? undefined : navigator);
  const planned = planUploadItems(files);
  let regularUnits = planned.regularUnits;
  let chunkUnits = planned.chunkUnits;

  const allUnsupported = [...initialSkippedUnsupported, ...planned.unsupportedFiles];
  const merged: ImportResult = {
    totalScanned: 0,
    importedCount: 0,
    duplicateCount: 0,
    skippedUnsupported: allUnsupported.length,
    unsupportedFiles: allUnsupported.slice(0, 100),
    errorCount: 0,
    importedBytes: 0,
    duplicates: [],
    errors: [],
  };

  const mergeResult = (res: ImportResult) => {
    merged.totalScanned += res.totalScanned;
    merged.importedCount += res.importedCount;
    merged.duplicateCount += res.duplicateCount;
    merged.skippedUnsupported += res.skippedUnsupported;
    merged.unsupportedFiles.push(...(res.unsupportedFiles ?? []).slice(0, Math.max(0, 100 - merged.unsupportedFiles.length)));
    merged.errorCount += res.errorCount;
    merged.importedBytes += res.importedBytes;
    merged.duplicates.push(...res.duplicates);
    merged.errors.push(...res.errors);
  };

  const failedItems: UploadFailedItem[] = [];
  const succeededFiles: File[] = [];
  const activeUploadIds = new Set<string>();
  let precheckSkippedCount = 0;
  let precheckSavedBytes = 0;
  // A matching selection is only a bandwidth optimization. Its first copy
  // can still fail, be deferred, or never reach the server.
  const pendingCopies = new Map<File, UploadUnit[]>();
  const creditCopy = (unit: UploadUnit, first: File) => {
    precheckSkippedCount++;
    precheckSavedBytes += unit.totalBytes;
    succeededFiles.push(...unit.files);
    merged.totalScanned++;
    merged.duplicateCount++;
    merged.duplicates.push({
      filename: unit.files[0].name, fileSize: unit.totalBytes,
      existingMediaId: 0, existingLibrary: '本次上传队列内重复', existingPath: sourceKey(first),
    });
  };
  const acknowledge = (completed: File[]) => {
    if (!completed.length) return;
    const start = succeededFiles.length;
    succeededFiles.push(...completed);
    for (const first of completed) {
      for (const copy of pendingCopies.get(first) ?? []) creditCopy(copy, first);
    }
    params.onAcknowledged?.(succeededFiles.slice(start));
  };
  const failItem = (item: UploadFailedItem) => {
    failedItems.push(item);
    for (const copy of pendingCopies.get(item.files[0]) ?? []) {
      const label = sourceKey(copy.files[0]);
      const error = '相同内容的文件未能入库，请重试';
      failedItems.push({ id: copy.id, label, error, files: copy.files, totalBytes: copy.totalBytes });
      merged.totalScanned++;
      merged.errorCount++;
      merged.errors.push(`${label} — ${error}`);
    }
  };

  let lastProgressEmit = 0;
  let highestPercent = 0;
  let speedSampleBytes = 0;
  let speedSampleTs = Date.now();
  let smoothedBytesPerSec = 0;

  const emitProgress = (
    patch: Omit<UploadProgressState, 'bytesPerSec' | 'etaSeconds' | 'skippedPrecheckCount' | 'skippedPrecheckBytes' | 'succeededCount' | 'failedCount'>,
    force = false,
  ) => {
    const now = Date.now();
    if (!force && now - lastProgressEmit < 90) return;
    lastProgressEmit = now;

    if (patch.phase === 'uploading') {
      const dtSec = (now - speedSampleTs) / 1000;
      if (dtSec >= 0.35) {
        const deltaBytes = Math.max(0, patch.uploadedBytes - speedSampleBytes);
        const instant = deltaBytes / dtSec;
        smoothedBytesPerSec = smoothedBytesPerSec > 0 ? smoothedBytesPerSec * 0.65 + instant * 0.35 : instant;
        speedSampleBytes = patch.uploadedBytes;
        speedSampleTs = now;
      }
    }

    const monotonicPct = Math.max(highestPercent, Math.min(100, patch.percent));
    highestPercent = monotonicPct;
    const remainingBytes = Math.max(0, patch.totalBytes - patch.uploadedBytes);
    const etaSeconds =
      patch.phase === 'uploading' && smoothedBytesPerSec > 1024 && remainingBytes > 0
        ? Math.ceil(remainingBytes / smoothedBytesPerSec)
        : null;

    onProgress({
      ...patch,
      percent: monotonicPct,
      bytesPerSec: patch.phase === 'uploading' ? smoothedBytesPerSec : 0,
      etaSeconds,
      skippedPrecheckCount: precheckSkippedCount,
      skippedPrecheckBytes: precheckSavedBytes,
      succeededCount: succeededFiles.length,
      failedCount: failedItems.length,
    });
  };

  const precheckWeight = skipDuplicates ? 15 : 0;
  const uploadScale = 99 - precheckWeight;

  try {
    if (structureMode === 'preserve') {
      const canPreserve = (unit: UploadUnit) => {
        if (unit.relativeDir !== null) return true;
        const label = sourceKey(unit.files[0]);
        failItem({ ...unit, label, error: INVALID_UPLOAD_DIRECTORY });
        merged.totalScanned++;
        merged.errorCount++;
        merged.errors.push(`${label} — ${INVALID_UPLOAD_DIRECTORY}`);
        return false;
      };
      regularUnits = regularUnits.filter(canPreserve);
      chunkUnits = chunkUnits.filter(canPreserve);
    }
    // Stage 0: Zero-bandwidth client-side duplicate pre-check (single files + Live Photo pairs) + intra-batch dedup
    if (skipDuplicates) {
      const allUnits = [...regularUnits, ...chunkUnits].filter((u) => u.files.every((f) => f.size > 0));
      if (allUnits.length > 0) {
        const byKey = new Map(allUnits.map((u) => [u.id, u]));
        const quickInfoByKey = new Map<
          string,
          { quickHash: string; fullHash?: string; liveQuickHash?: string; liveFullHash?: string }
        >();
        const confirmedDups = new Map<string, ClientDuplicateMatch>();
        const intraBatchDupUnits = new Map<string, UploadUnit>();

        try {
          // 0a. Compute quick hashes concurrently (6-way)
          let hashedCount = 0;
          await runPool(allUnits, concurrency.hash, signal, async (unit) => {
            const primary = unit.files[0];
            const live = unit.kind === 'live' ? unit.files[1] : null;
            let quickHash: string;
            let fullHash: string | undefined;
            if (primary.size <= COMPLETE_QUICK_HASH_MAX_BYTES) {
              const pairHash = await computeClientQuickAndFullHashOffThread(primary, signal);
              quickHash = pairHash.quickHash;
              fullHash = pairHash.fullHash;
            } else {
              quickHash = await computeClientQuickHashOffThread(primary, signal);
            }
            let liveQuickHash: string | undefined;
            let liveFullHash: string | undefined;
            if (live) {
              if (live.size <= COMPLETE_QUICK_HASH_MAX_BYTES) {
                const pairHash = await computeClientQuickAndFullHashOffThread(live, signal);
                liveQuickHash = pairHash.quickHash;
                liveFullHash = pairHash.fullHash;
              } else {
                liveQuickHash = await computeClientQuickHashOffThread(live, signal);
              }
            }
            quickInfoByKey.set(unit.id, { quickHash, fullHash, liveQuickHash, liveFullHash });
            hashedCount++;
            emitProgress({
              percent: Math.max(1, Math.round((hashedCount / allUnits.length) * 8)),
              phase: 'precheck',
              detail: `正在本地指纹预检查重 (${hashedCount}/${allUnits.length})…`,
              currentStep: hashedCount,
              totalSteps: allUnits.length,
              uploadedBytes: 0,
              totalBytes: 1,
            });
          });

          // 0b. Intra-batch duplicate detection (avoid uploading identical files picked twice in the same run)
          const byQuickSig = new Map<string, UploadUnit[]>();
          for (const unit of allUnits) {
            const info = quickInfoByKey.get(unit.id);
            if (!info) continue;
            const sig = unit.kind === 'live'
              ? `L:${unit.files[0].size}:${info.quickHash}:${unit.files[1].size}:${info.liveQuickHash}`
              : `S:${unit.files[0].size}:${info.quickHash}`;
            const list = byQuickSig.get(sig) ?? [];
            list.push(unit);
            byQuickSig.set(sig, list);
          }
          for (const group of byQuickSig.values()) {
            if (group.length <= 1) continue;
            const seenFull = new Map<string, UploadUnit>();
            for (const unit of group) {
              const info = quickInfoByKey.get(unit.id)!;
              if (!info.fullHash) info.fullHash = await computeClientFullHashOffThread(unit.files[0], signal);
              if (unit.kind === 'live' && !info.liveFullHash) {
                info.liveFullHash = await computeClientFullHashOffThread(unit.files[1], signal);
              }
              const fullKey = unit.kind === 'live' ? `${info.fullHash}:${info.liveFullHash}` : info.fullHash;
              const first = seenFull.get(fullKey);
              if (first) {
                intraBatchDupUnits.set(unit.id, first);
              } else {
                seenFull.set(fullKey, unit);
              }
            }
          }

          // 0c. Server Stage 1 probe
          const probeUnits = allUnits.filter((u) => !intraBatchDupUnits.has(u.id));
          const needFullKeys: string[] = [];
          for (let i = 0; i < probeUnits.length; i += PRECHECK_API_BATCH) {
            signal.throwIfAborted();
            const slice = probeUnits.slice(i, i + PRECHECK_API_BATCH);
            const payloadItems: ClientDuplicateCheckItem[] = [];
            for (const unit of slice) {
              const info = quickInfoByKey.get(unit.id);
              if (!info) continue;
              const item: ClientDuplicateCheckItem = {
                key: unit.id,
                filename: unit.files[0].name,
                fileSize: unit.files[0].size,
                quickHash: info.quickHash,
                ...(info.fullHash ? { fullHash: info.fullHash } : {}),
                ...(unit.kind === 'live'
                  ? {
                      liveFileSize: unit.files[1].size,
                      liveQuickHash: info.liveQuickHash,
                      ...(info.liveFullHash ? { liveFullHash: info.liveFullHash } : {}),
                    }
                  : {}),
              };
              payloadItems.push(item);
            }
            const res = await api.checkImportDuplicates({ libraryId, targetFolderPath, items: payloadItems }, signal);
            for (const dup of res.duplicates) confirmedDups.set(dup.key, dup);
            needFullKeys.push(...res.needFullHashKeys);
            emitProgress({
              percent: Math.min(11, 8 + Math.round(((i + slice.length) / Math.max(1, probeUnits.length)) * 3)),
              phase: 'precheck',
              detail: `正在比对图库指纹 (${Math.min(i + slice.length, probeUnits.length)}/${probeUnits.length})…`,
              currentStep: Math.min(i + slice.length, probeUnits.length),
              totalSteps: probeUnits.length,
              uploadedBytes: 0,
              totalBytes: 1,
            });
          }

          // 0d. Server Stage 2 full SHA-256 verification (off-thread in Worker!)
          if (needFullKeys.length > 0) {
            let fullDone = 0;
            for (let i = 0; i < needFullKeys.length; i += PRECHECK_API_BATCH) {
              signal.throwIfAborted();
              const keyBatch = needFullKeys.slice(i, i + PRECHECK_API_BATCH);
              const fullItems: ClientDuplicateCheckItem[] = [];
              await runPool(keyBatch, 2, signal, async (key) => {
                const unit = byKey.get(key);
                const info = quickInfoByKey.get(key);
                if (!unit || !info) return;
                if (!info.fullHash) {
                  info.fullHash = await computeClientFullHashOffThread(unit.files[0], signal, (done, total) => {
                    emitProgress({
                      percent: Math.min(precheckWeight, 11 + Math.round(((fullDone + (total > 0 ? done / total : 0)) / needFullKeys.length) * 4)),
                      phase: 'precheck',
                      detail: `疑似重复，后台核验 SHA-256：${unit.files[0].name} (${fullDone + 1}/${needFullKeys.length})…`,
                      currentStep: fullDone + 1,
                      totalSteps: needFullKeys.length,
                      uploadedBytes: 0,
                      totalBytes: 1,
                    });
                  });
                }
                if (unit.kind === 'live' && !info.liveFullHash) {
                  info.liveFullHash = await computeClientFullHashOffThread(unit.files[1], signal);
                }
                fullDone++;
                fullItems.push({
                  key,
                  filename: unit.files[0].name,
                  fileSize: unit.files[0].size,
                  quickHash: info.quickHash,
                  fullHash: info.fullHash,
                  ...(unit.kind === 'live'
                    ? {
                        liveFileSize: unit.files[1].size,
                        liveQuickHash: info.liveQuickHash,
                        liveFullHash: info.liveFullHash,
                      }
                    : {}),
                });
                emitProgress({
                  percent: Math.min(precheckWeight, 11 + Math.round((fullDone / needFullKeys.length) * 4)),
                  phase: 'precheck',
                  detail: `发现疑似重复，正在核验 SHA-256 (${fullDone}/${needFullKeys.length})…`,
                  currentStep: fullDone,
                  totalSteps: needFullKeys.length,
                  uploadedBytes: 0,
                  totalBytes: 1,
                });
              });
              if (fullItems.length > 0) {
                const res = await api.checkImportDuplicates({ libraryId, targetFolderPath, items: fullItems }, signal);
                for (const dup of res.duplicates) confirmedDups.set(dup.key, dup);
              }
            }
          }
        } catch (precheckErr) {
          if (previewOnly || signal.aborted || isAbortError(precheckErr)) throw precheckErr;
          if (isFatalQueueError(precheckErr) || (precheckErr instanceof ApiHttpError && precheckErr.status === 404)) {
            throw precheckErr;
          }
          // Non-auth pre-check failure: fall back safely to standard upload dedup
          confirmedDups.clear();
          intraBatchDupUnits.clear();
        }

        const skippedUnitIds = new Set<string>();
        for (const [key, dup] of confirmedDups.entries()) {
          const unit = byKey.get(key);
          if (!unit) continue;
          skippedUnitIds.add(key);
          precheckSkippedCount++;
          precheckSavedBytes += unit.totalBytes;
          succeededFiles.push(...unit.files);
          merged.totalScanned++;
          merged.duplicateCount++;
          merged.duplicates.push({
            filename: dup.filename,
            fileSize: unit.totalBytes,
            existingMediaId: dup.existingMediaId,
            existingLibrary: dup.existingLibrary,
            existingPath: dup.existingPath,
          });
        }
        for (const [key, first] of intraBatchDupUnits.entries()) {
          const unit = byKey.get(key);
          if (!unit || skippedUnitIds.has(key)) continue;
          skippedUnitIds.add(key);
          if (previewOnly || confirmedDups.has(first.id)) {
            creditCopy(unit, first.files[0]);
          } else {
            const copies = pendingCopies.get(first.files[0]) ?? [];
            copies.push(unit);
            pendingCopies.set(first.files[0], copies);
          }
        }

        if (skippedUnitIds.size > 0) {
          regularUnits = regularUnits.filter((u) => !skippedUnitIds.has(u.id));
          chunkUnits = chunkUnits.filter((u) => !skippedUnitIds.has(u.id));
        }
      }
    }

    if (previewOnly) {
      return { result: merged, failedItems, succeededFiles, precheckSavedBytes, precheckSkippedCount, aborted: false, fatalError: null };
    }
    if (succeededFiles.length) params.onAcknowledged?.(succeededFiles.slice());
    const steps = orderedUploadSteps(files, regularUnits, chunkUnits);
    const totalSteps = steps.length;
    const totalBytesToUpload = Math.max(
      1,
      regularUnits.reduce((acc, u) => acc + u.totalBytes, 0) +
        chunkUnits.reduce((acc, u) => acc + u.totalBytes, 0),
    );
    const skipHint = precheckSkippedCount > 0 ? `（已免传跳过 ${precheckSkippedCount} 项重复）` : '';

    let completedBytesBefore = 0;
    let stepIdx = 0;
    speedSampleBytes = 0;
    speedSampleTs = Date.now();

    const uploadPct = (bytesDone: number) =>
      Math.min(99, Math.round(precheckWeight + (Math.min(bytesDone, totalBytesToUpload) / totalBytesToUpload) * uploadScale));

    const sendRegular = async (batch: UploadUnit[]) => {
      const batchFiles = batch.flatMap((u) => u.files);
      const batchBytes = batch.reduce((acc, u) => acc + u.totalBytes, 0);

      const buildFormData = () => {
        const fd = new FormData();
        fd.append('libraryId', String(libraryId));
        fd.append('targetFolderPath', targetFolderPath);
        fd.append('structureMode', structureMode);
        fd.append('organizeByMonth', organizeByMonth ? '1' : '0');
        fd.append('skipDuplicates', skipDuplicates ? '1' : '0');
        if (holdNameConflicts) fd.append('holdNameConflicts', '1');
        if (albumId) fd.append('albumId', String(albumId));
        if (tagPaths.length > 0) fd.append('tagPaths', JSON.stringify(tagPaths));
        if (autoIndexAi) fd.append('autoIndexAi', '1');
        const meta = batch.flatMap((u) =>
          u.files.map((f) => ({
            mtimeMs: f.lastModified,
            ...(structureMode === 'preserve' && u.relativeDir ? { relativeDir: u.relativeDir } : {}),
          })),
        );
        fd.append('fileMeta', JSON.stringify(meta));
        for (const f of batchFiles) fd.append('files', f, f.name);
        return fd;
      };

      let lastErr: unknown = null;
      let batchResult: ImportResult | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted();
        try {
          batchResult = await api.uploadImportWithProgress(
            buildFormData(),
            (loaded, total) => {
              if (signal.aborted) return;
              const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
              const curBytes = completedBytesBefore + Math.round(batchBytes * ratio);
              const isProcessing = ratio >= 0.995;
              emitProgress({
                percent: uploadPct(curBytes),
                phase: isProcessing ? 'processing' : 'uploading',
                detail: isProcessing
                  ? `服务端正在查重并入库（批次 ${stepIdx}/${totalSteps}）${skipHint}…`
                  : `正在上传（批次 ${stepIdx}/${totalSteps}，${batchFiles.length} 个文件）${skipHint}…`,
                currentStep: stepIdx,
                totalSteps,
                uploadedBytes: curBytes,
                totalBytes: totalBytesToUpload,
              });
            },
            signal,
          );
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (!skipDuplicates || signal.aborted || isAbortError(err) || isFatalQueueError(err) || !isRetryableUploadError(err) || attempt >= 2) {
            break;
          }
          emitProgress({
            percent: uploadPct(completedBytesBefore),
            phase: 'uploading',
            detail: `网络波动，正在准备第 ${attempt + 2} 次重试（批次 ${stepIdx}/${totalSteps}）…`,
            currentStep: stepIdx,
            totalSteps,
            uploadedBytes: completedBytesBefore,
            totalBytes: totalBytesToUpload,
          }, true);
          await waitForRetry(attempt, signal);
        }
      }

      if (lastErr instanceof ApiHttpError && lastErr.partialResult) {
        batchResult = lastErr.partialResult;
      } else if (lastErr) {
        if (signal.aborted || isAbortError(lastErr) || isFatalQueueError(lastErr)) throw lastErr;
        const msg = (lastErr as Error).message || '批次上传失败';
        for (const [index, file] of batchFiles.entries()) {
          failItem({
            id: `batch-${stepIdx}-${index}`, label: sourceKey(file), files: [file], totalBytes: file.size, error: msg,
          });
        }
        merged.errorCount += batchFiles.length;
        merged.errors.push(`批次 ${stepIdx}（${batchFiles.length} 项）— ${msg}`);
        completedBytesBefore += batchBytes;
        return;
      }

      if (batchResult) {
        completedBytesBefore += batchBytes;
        mergeResult(batchResult);
        const { success, failed } = resolveBatchResults(batchFiles, batchResult, stepIdx);
        acknowledge(success);
        failed.forEach(failItem);
        if (failed.length && !batchResult.errorCount) {
          merged.errorCount += failed.length;
          merged.errors.push(...failed.map((item) => `${item.label} — ${item.error}`));
        }
        if (batchResult.importedCount > 0) onBatchCommitted?.();
      }
      if (lastErr) throw lastErr;
    };

    for (const unit of steps) {
      signal.throwIfAborted();
      stepIdx++;
      if (Array.isArray(unit)) {
        await sendRegular(unit);
        continue;
      }
      const group = unit.files;
      const groupBytes = unit.totalBytes;
      const groupStartBytes = completedBytesBefore;
      const unitLabel = unit.kind === 'live' ? `${group[0].name}（实况照片）` : group[0].name;
      const unitSessions: string[] = [];
      const itemController = new AbortController();
      const pause = () => itemController.abort();
      signal.addEventListener('abort', pause, { once: true });
      params.onChunkTask?.({ label: unitLabel, pause });

      try {
        const signal = itemController.signal;
        // Hash chunk manifests off-thread with live progress
        const manifests: Array<{ chunkHashes: string[]; fingerprint: string }> = [];
        let hashedBefore = 0;
        for (const file of group) {
          signal.throwIfAborted();
          const manifest = await fingerprintUploadOffThread(file, CHUNK_SIZE_BYTES, signal, (doneBytes, fileTotal) => {
            const pctWithin = fileTotal > 0 ? Math.round(((hashedBefore + doneBytes) / Math.max(1, groupBytes)) * 100) : 100;
            emitProgress({
              percent: uploadPct(completedBytesBefore),
              phase: 'hashing',
              detail: `正在后台校验分片指纹：${unitLabel}（${pctWithin}%）…`,
              currentStep: stepIdx,
              totalSteps,
              uploadedBytes: completedBytesBefore,
              totalBytes: totalBytesToUpload,
            });
          });
          manifests.push(manifest);
          hashedBefore += file.size;
        }
        signal.throwIfAborted();

        const receiptKey = RECEIPT_PREFIX + JSON.stringify([
          libraryId,
          targetFolderPath,
          structureMode,
          unit.relativeDir,
          skipDuplicates,
          albumId ?? null,
          tagPaths,
          group.map((file, i) => [sourceKey(file), file.size, file.lastModified, manifests[i].fingerprint]),
        ]);
        const previous = loadUploadReceipt(receiptKey);
        const forget = () => removeUploadReceipt(receiptKey);
        const completeOpts = { albumId, tagPaths, autoIndexAi, holdNameConflicts };

        const recordCompletion = (result: ImportResult) => {
          mergeResult(result);
          completedBytesBefore = Math.min(totalBytesToUpload, groupStartBytes + groupBytes);
          if (!result.errorCount && !result.skippedUnsupported && result.importedCount + result.duplicateCount > 0) {
            forget();
            for (const sid of unitSessions) activeUploadIds.delete(sid);
            acknowledge(group);
            if (result.importedCount > 0) onBatchCommitted?.();
          } else {
            failItem({
              id: unit.id, label: unitLabel, files: group, totalBytes: groupBytes,
              error: result.errors.join('；') || '合并入库异常',
            });
          }
        };

        if (previous) {
          try {
            params.onChunkTask?.(null);
            const done = await api.completeChunkedUpload(previous.sessions[0], previous.sessions[1], previous.operationId, signal, completeOpts);
            recordCompletion(done);
            continue;
          } catch (err) {
            if (signal.aborted || isAbortError(err) || isFatalQueueError(err)) throw err;
            if (!(err instanceof ApiHttpError) || ![400, 403, 404, 409].includes(err.status)) throw err;
          }
          params.onChunkTask?.({ label: unitLabel, pause });
        }

        const operationId =
          previous?.operationId ??
          Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

        for (const [i, file] of group.entries()) {
          signal.throwIfAborted();
          const init = await api.initChunkedUpload(
            {
              filename: file.name,
              sourceKey: sourceKey(file),
              fileSize: file.size,
              mtimeMs: file.lastModified,
              libraryId,
              targetFolderPath,
              organizeByMonth,
              structureMode,
              ...(structureMode === 'preserve' && unit.relativeDir ? { relativeDir: unit.relativeDir } : {}),
              skipDuplicates,
              chunkSize: CHUNK_SIZE_BYTES,
              chunkHashes: manifests[i].chunkHashes,
            },
            signal,
          );
          unitSessions.push(init.uploadId);
          activeUploadIds.add(init.uploadId);

          const uploadedSet = new Set(init.uploadedChunks);
          let fileCommittedBytes = 0;
          const missingChunks: Array<{ index: number; start: number; end: number; size: number }> = [];
          for (let ci = 0; ci < init.totalChunks; ci++) {
            const start = ci * init.chunkSize;
            const end = Math.min(file.size, start + init.chunkSize);
            const size = end - start;
            if (uploadedSet.has(ci)) fileCommittedBytes += size;
            else missingChunks.push({ index: ci, start, end, size });
          }

          const inFlightChunkBytes = new Map<number, number>();
          const emitChunkProgress = (force = false) => {
            let inFlight = 0;
            for (const b of inFlightChunkBytes.values()) inFlight += b;
            const totalDone = completedBytesBefore + Math.min(file.size, fileCommittedBytes + inFlight);
            emitProgress(
              {
                percent: uploadPct(totalDone),
                phase: 'uploading',
                detail: `正在分片上传：${unitLabel}（${stepIdx}/${totalSteps}）${skipHint}…`,
                currentStep: stepIdx,
                totalSteps,
                uploadedBytes: totalDone,
                totalBytes: totalBytesToUpload,
              },
              force,
            );
          };
          emitChunkProgress(true);

          await runPool(missingChunks, concurrency.chunks, signal, async (chunk) => {
            const chunkBlob = file.slice(chunk.start, chunk.end);
            let lastErr: unknown = null;
            for (let attempt = 0; attempt < 4; attempt++) {
              signal.throwIfAborted();
              try {
                inFlightChunkBytes.set(chunk.index, 0);
                await api.uploadChunk(
                  init.uploadId,
                  chunk.index,
                  chunkBlob,
                  (loaded) => {
                    inFlightChunkBytes.set(chunk.index, Math.min(chunk.size, loaded));
                    emitChunkProgress();
                  },
                  signal,
                );
                inFlightChunkBytes.delete(chunk.index);
                fileCommittedBytes += chunk.size;
                emitChunkProgress();
                lastErr = null;
                break;
              } catch (err) {
                inFlightChunkBytes.delete(chunk.index);
                lastErr = err;
                if (signal.aborted || isAbortError(err) || isFatalQueueError(err) || !isRetryableUploadError(err) || attempt >= 3) {
                  break;
                }
                emitProgress({
                  percent: uploadPct(completedBytesBefore + fileCommittedBytes),
                  phase: 'uploading',
                  detail: `网络波动，正在自动续传分片（${unitLabel}，第 ${attempt + 2} 次重试）…`,
                  currentStep: stepIdx,
                  totalSteps,
                  uploadedBytes: completedBytesBefore + fileCommittedBytes,
                  totalBytes: totalBytesToUpload,
                }, true);
                await waitForRetry(attempt, signal);
              }
            }
            if (lastErr) throw lastErr;
          });

          completedBytesBefore += file.size;
        }

        signal.throwIfAborted();
        params.onChunkTask?.(null);
        saveUploadReceipt(receiptKey, { sessions: unitSessions, operationId });
        emitProgress(
          {
            percent: uploadPct(completedBytesBefore),
            phase: 'processing',
            detail: `分片已传完，服务端正在合并并入库：${unitLabel}…`,
            currentStep: stepIdx,
            totalSteps,
            uploadedBytes: completedBytesBefore,
            totalBytes: totalBytesToUpload,
          },
          true,
        );
        const res = await api.completeChunkedUpload(unitSessions[0], unitSessions[1], operationId, signal, completeOpts);
        recordCompletion(res);
      } catch (err) {
        if (itemController.signal.aborted && !signal.aborted) {
          const deferred = [...group];
          for (const copy of pendingCopies.get(group[0]) ?? []) deferred.push(...copy.files);
          params.onDeferred?.(deferred);
          completedBytesBefore = Math.min(totalBytesToUpload, groupStartBytes + groupBytes);
          continue;
        }
        if (signal.aborted || isAbortError(err) || isFatalQueueError(err)) throw err;
        const msg = (err as Error).message || '分片上传失败';
        failItem({
          id: unit.id,
          label: unitLabel,
          files: group,
          totalBytes: groupBytes,
          error: msg,
        });
        merged.errorCount += group.length;
        merged.errors.push(`${unitLabel} — ${msg}`);
        // Advance baseline so progress bar stays monotonic for remaining items
        completedBytesBefore = Math.min(totalBytesToUpload, groupStartBytes + groupBytes);
      } finally {
        signal.removeEventListener('abort', pause);
        params.onChunkTask?.(null);
      }
    }

    signal.throwIfAborted();
    emitProgress(
      {
        percent: 100,
        phase: 'processing',
        detail: failedItems.length > 0 ? `上传完成，其中 ${failedItems.length} 项失败可单独重试` : '上传完成',
        currentStep: Math.max(1, totalSteps),
        totalSteps: Math.max(1, totalSteps),
        uploadedBytes: totalBytesToUpload,
        totalBytes: totalBytesToUpload,
      },
      true,
    );

    return {
      result: merged,
      failedItems,
      succeededFiles,
      precheckSavedBytes,
      precheckSkippedCount,
      aborted: false,
      fatalError: null,
    };
  } catch (err) {
    const aborted = signal.aborted || isAbortError(err);
    const shouldCleanup = shouldCleanupServerSessions ? shouldCleanupServerSessions() : cleanupServerSessionsOnAbort;
    if (aborted && shouldCleanup && activeUploadIds.size > 0) {
      // Best-effort cleanup of cancelled chunk sessions so temp space & quota are reclaimed immediately
      for (const sid of Array.from(activeUploadIds)) {
        void api.cancelChunkedUpload(sid).catch(() => {});
      }
    }
    return {
      result: merged,
      failedItems,
      succeededFiles,
      precheckSavedBytes,
      precheckSkippedCount,
      aborted,
      fatalError: aborted ? null : (err as Error).message || '上传失败',
    };
  }
}
