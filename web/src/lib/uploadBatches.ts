import { api } from './api';
import { sourceKey } from './fileDrop';
import {
  classifyClientMedia,
  extractRelativeDir,
  fileExtension,
  INVALID_UPLOAD_DIRECTORY,
  RAW_EXTS,
} from './mediaFormats';
import type { ImportResult, IngestStructureMode } from './types';
import { planUploadItems, type UploadUnit } from './uploadPlan';

export const UPLOAD_BATCH_MAX_FILES = 40;
export const UPLOAD_BATCH_MAX_BYTES = 64 * 1024 * 1024;

export interface UploadFailedItem {
  id: string;
  label: string;
  files: File[];
  totalBytes: number;
  error: string;
}

/** Check only files that still need uploading after duplicate detection. */
export async function reviewUploadDestinations(
  files: readonly File[],
  target: { libraryId: number; targetFolderPath: string },
  mode: IngestStructureMode,
  signal: AbortSignal,
) {
  const seen = new Set<string>();
  const conflicts: string[] = [];
  const liveNames = new Map<File, string>();
  for (const unit of planUploadItems(files).chunkUnits) {
    if (unit.kind !== 'live') continue;
    const [photo, motion] = unit.files;
    liveNames.set(
      motion,
      photo.name.slice(0, photo.name.lastIndexOf('.')) +
        motion.name.slice(motion.name.lastIndexOf('.')),
    );
  }
  // The capture date can only be read after upload. Never assume a month from the file's mtime.
  const check = mode === 'by_month' ? [] : files;
  let start = 0;
  while (true) {
    signal.throwIfAborted();
    const batch = check.slice(start, start + 100).map((file) => {
      const relativeDir = mode === 'preserve' ? extractRelativeDir(sourceKey(file)) : '';
      if (relativeDir === null) throw new Error(`${sourceKey(file)} — ${INVALID_UPLOAD_DIRECTORY}`);
      return { filename: liveNames.get(file) ?? file.name, relativeDir };
    });
    const result = await api.getUploadCapacity({ ...target, files: batch }, signal);
    const { freeBytes, reserveBytes } = result;
    if (mode === 'by_month' || !Array.isArray(result.conflicts))
      return { freeBytes, reserveBytes, conflicts: null };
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
export function orderedUploadSteps(
  files: readonly File[],
  regular: UploadUnit[],
  chunked: UploadUnit[],
) {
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
  const legacySuccess =
    !result.fileResults &&
    !result.errorCount &&
    !result.skippedUnsupported &&
    result.importedCount + result.duplicateCount === files.length;
  for (const [index, file] of files.entries()) {
    const item = received.get(index);
    if (legacySuccess || item?.status === 'imported' || item?.status === 'duplicate') {
      success.push(file);
    } else {
      failed.push({
        id: `batch-${stepIdx}-${index}`,
        label: sourceKey(file),
        files: [file],
        totalBytes: file.size,
        error:
          item?.error ||
          (item?.status === 'unsupported'
            ? '接收端不支持此格式'
            : '缺少单项回执，请开启查重后重试'),
      });
    }
  }
  return { success, failed };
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
