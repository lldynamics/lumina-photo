import { accumulateUploadResult, addDuplicate, addUploadError } from './uploadSummary';
import { debugFallback } from './debug';
import { planUploadItems, type UploadUnit } from './uploadPlan';
import { api, ApiHttpError } from './api';
import { sourceKey } from './fileDrop';
import { RECEIPT_PREFIX, loadUploadReceipt, saveUploadReceipt, removeUploadReceipt } from './uploadReceipts';
import { INVALID_UPLOAD_DIRECTORY } from './mediaFormats';
import type { ImportResult, IngestStructureMode } from './types';
import { fingerprintUploadOffThread } from './uploadFingerprint';
import { precheckUploads, PRECHECK_WEIGHT } from './uploadPrecheck';
import type { UploadProgressState, UploadProgressPatch } from './uploadExecution';
import { orderedUploadSteps, resolveBatchResults, type UploadFailedItem } from './uploadBatches';
import { isAbortError, isFatalQueueError, isRetryableUploadError, runPool, waitForRetry } from './uploadExecution';

export * from './uploadPlan';
export { clearAllUploadReceipts } from './uploadReceipts';
export type { UploadPhase, UploadProgressState } from './uploadExecution';
export * from './uploadBatches';
export { isFatalQueueError, isRetryableUploadError, pollLocalImport } from './uploadExecution';

export const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
export const CHUNK_UPLOAD_CONCURRENCY = 3;
export const PRECHECK_HASH_CONCURRENCY = 6;

export function uploadConcurrency(device?: {
  hardwareConcurrency?: number;
  deviceMemory?: number;
  connection?: { saveData?: boolean; effectiveType?: string };
}) {
  const limited = (device?.hardwareConcurrency ?? 8) <= 2 || (device?.deviceMemory ?? 8) <= 2;
  const slow = device?.connection?.saveData || /^(slow-)?2g$/.test(device?.connection?.effectiveType ?? '');
  return { hash: limited ? 2 : PRECHECK_HASH_CONCURRENCY, chunks: slow ? 1 : limited ? 2 : CHUNK_UPLOAD_CONCURRENCY };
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
  persistReceipts?: boolean | (() => boolean);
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

  const canPersist = () => typeof params.persistReceipts === 'function'
    ? params.persistReceipts() : params.persistReceipts !== false;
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

  const mergeResult = (res: ImportResult) => accumulateUploadResult(merged, res);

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
    addDuplicate(merged, {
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
      addUploadError(merged, `${label} — ${error}`);
    }
  };

  let lastProgressEmit = 0;
  let highestPercent = 0;
  let speedSampleBytes = 0;
  let speedSampleTs = Date.now();
  let smoothedBytesPerSec = 0;

  const emitProgress = (
    patch: UploadProgressPatch,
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

  const precheckWeight = skipDuplicates ? PRECHECK_WEIGHT : 0;
  const uploadScale = 99 - precheckWeight;

  try {
    if (structureMode === 'preserve') {
      const canPreserve = (unit: UploadUnit) => {
        if (unit.relativeDir !== null) return true;
        const label = sourceKey(unit.files[0]);
        failItem({ ...unit, label, error: INVALID_UPLOAD_DIRECTORY });
        merged.totalScanned++;
        merged.errorCount++;
        addUploadError(merged, `${label} — ${INVALID_UPLOAD_DIRECTORY}`);
        return false;
      };
      regularUnits = regularUnits.filter(canPreserve);
      chunkUnits = chunkUnits.filter(canPreserve);
    }
    // Stage 0: Zero-bandwidth client-side duplicate pre-check (single files + Live Photo pairs) + intra-batch dedup
    if (skipDuplicates) {
      const allUnits = [...regularUnits, ...chunkUnits].filter((u) => u.files.every((f) => f.size > 0));
      if (allUnits.length > 0) {
        const { byKey, confirmedDups, intraBatchDupUnits } = await precheckUploads(allUnits, {
          hashConcurrency: concurrency.hash, signal, libraryId, targetFolderPath, previewOnly, emitProgress,
        });
        signal.throwIfAborted();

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
          addDuplicate(merged, {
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
        addUploadError(merged, `批次 ${stepIdx}（${batchFiles.length} 项）— ${msg}`);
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
          for (const item of failed) addUploadError(merged, `${item.label} — ${item.error}`);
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
      const itemSignal = itemController.signal;
      let finalizing = false;
      const abortItem = () => itemController.abort();
      // A stale UI handler can fire while the server is already committing.
      const pause = () => { if (!finalizing) abortItem(); };
      signal.addEventListener('abort', abortItem, { once: true });
      params.onChunkTask?.({ label: unitLabel, pause });

      try {
        // Hash chunk manifests off-thread with live progress
        const manifests: Array<{ chunkHashes: string[]; fingerprint: string }> = [];
        let hashedBefore = 0;
        for (const file of group) {
          itemSignal.throwIfAborted();
          const manifest = await fingerprintUploadOffThread(file, CHUNK_SIZE_BYTES, itemSignal, (doneBytes, fileTotal) => {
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
        itemSignal.throwIfAborted();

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
        const previous = canPersist() ? loadUploadReceipt(receiptKey) : null;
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
            finalizing = true;
            params.onChunkTask?.(null);
            const done = await api.completeChunkedUpload(previous.sessions[0], previous.sessions[1], previous.operationId, itemSignal, completeOpts);
            recordCompletion(done);
            continue;
          } catch (err) {
            if (itemSignal.aborted || isAbortError(err) || isFatalQueueError(err)) throw err;
            if (!(err instanceof ApiHttpError) || ![400, 403, 404, 409].includes(err.status)) throw err;
          }
          finalizing = false;
          params.onChunkTask?.({ label: unitLabel, pause });
        }

        const operationId =
          previous?.operationId ??
          Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

        for (const [i, file] of group.entries()) {
          itemSignal.throwIfAborted();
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
            itemSignal,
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

          await runPool(missingChunks, concurrency.chunks, itemSignal, async (chunk, _index, workerSignal) => {
            const chunkBlob = file.slice(chunk.start, chunk.end);
            let lastErr: unknown = null;
            for (let attempt = 0; attempt < 4; attempt++) {
              workerSignal.throwIfAborted();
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
                  workerSignal,
                );
                inFlightChunkBytes.delete(chunk.index);
                fileCommittedBytes += chunk.size;
                emitChunkProgress();
                lastErr = null;
                break;
              } catch (err) {
                inFlightChunkBytes.delete(chunk.index);
                lastErr = err;
                if (workerSignal.aborted || isAbortError(err) || isFatalQueueError(err) || !isRetryableUploadError(err) || attempt >= 3) {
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
                await waitForRetry(attempt, workerSignal);
              }
            }
            if (lastErr) throw lastErr;
          });

          completedBytesBefore += file.size;
        }

        itemSignal.throwIfAborted();
        finalizing = true;
        params.onChunkTask?.(null);
        if (canPersist() && !itemSignal.aborted) saveUploadReceipt(receiptKey, { sessions: unitSessions, operationId });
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
        const res = await api.completeChunkedUpload(unitSessions[0], unitSessions[1], operationId, itemSignal, completeOpts);
        recordCompletion(res);
      } catch (err) {
        if (itemSignal.aborted && !signal.aborted) {
          for (const sid of unitSessions) activeUploadIds.delete(sid);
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
        addUploadError(merged, `${unitLabel} — ${msg}`);
        // Advance baseline so progress bar stays monotonic for remaining items
        completedBytesBefore = Math.min(totalBytesToUpload, groupStartBytes + groupBytes);
      } finally {
        signal.removeEventListener('abort', abortItem);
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
        void api.cancelChunkedUpload(sid).catch(() => debugFallback('uploadEngine.cancelUpload'));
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
