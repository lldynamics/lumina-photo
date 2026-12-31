import { api, ApiHttpError } from './api';
import type { UploadUnit } from './uploadPlan';
import {
  isAbortError,
  isFatalQueueError,
  runPool,
  type UploadProgressPatch,
} from './uploadExecution';
import type { ClientDuplicateCheckItem, ClientDuplicateMatch } from './types';
import {
  COMPLETE_QUICK_HASH_MAX_BYTES,
  computeClientFullHashOffThread,
  computeClientQuickAndFullHashOffThread,
  computeClientQuickHashOffThread,
} from './uploadFingerprint';

const PRECHECK_API_BATCH = 100;
export const PRECHECK_WEIGHT = 15;

interface PrecheckOptions {
  hashConcurrency: number;
  signal: AbortSignal;
  libraryId: number;
  targetFolderPath: string;
  previewOnly: boolean;
  emitProgress: (patch: UploadProgressPatch) => void;
}

export async function precheckUploads(
  allUnits: UploadUnit[],
  {
    hashConcurrency,
    signal,
    libraryId,
    targetFolderPath,
    previewOnly,
    emitProgress,
  }: PrecheckOptions,
) {
  const byKey = new Map(allUnits.map((u) => [u.id, u]));
  const quickInfoByKey = new Map<
    string,
    { quickHash: string; fullHash?: string; liveQuickHash?: string; liveFullHash?: string }
  >();
  const confirmedDups = new Map<string, ClientDuplicateMatch>();
  const intraBatchDupUnits = new Map<string, UploadUnit>();

  try {
    // 0a. Compute quick hashes concurrently
    let hashedCount = 0;
    await runPool(allUnits, hashConcurrency, signal, async (unit, _index, workerSignal) => {
      const primary = unit.files[0];
      const live = unit.kind === 'live' ? unit.files[1] : null;
      let quickHash: string;
      let fullHash: string | undefined;
      if (primary.size <= COMPLETE_QUICK_HASH_MAX_BYTES) {
        const pairHash = await computeClientQuickAndFullHashOffThread(primary, workerSignal);
        quickHash = pairHash.quickHash;
        fullHash = pairHash.fullHash;
      } else {
        quickHash = await computeClientQuickHashOffThread(primary, workerSignal);
      }
      let liveQuickHash: string | undefined;
      let liveFullHash: string | undefined;
      if (live) {
        if (live.size <= COMPLETE_QUICK_HASH_MAX_BYTES) {
          const pairHash = await computeClientQuickAndFullHashOffThread(live, workerSignal);
          liveQuickHash = pairHash.quickHash;
          liveFullHash = pairHash.fullHash;
        } else {
          liveQuickHash = await computeClientQuickHashOffThread(live, workerSignal);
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
      const sig =
        unit.kind === 'live'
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
        if (!info.fullHash)
          info.fullHash = await computeClientFullHashOffThread(unit.files[0], signal);
        if (unit.kind === 'live' && !info.liveFullHash) {
          info.liveFullHash = await computeClientFullHashOffThread(unit.files[1], signal);
        }
        const fullKey =
          unit.kind === 'live' ? `${info.fullHash}:${info.liveFullHash}` : info.fullHash;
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
      const res = await api.checkImportDuplicates(
        { libraryId, targetFolderPath, items: payloadItems },
        signal,
      );
      for (const dup of res.duplicates) confirmedDups.set(dup.key, dup);
      needFullKeys.push(...res.needFullHashKeys);
      emitProgress({
        percent: Math.min(
          11,
          8 + Math.round(((i + slice.length) / Math.max(1, probeUnits.length)) * 3),
        ),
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
        await runPool(keyBatch, 2, signal, async (key, _index, workerSignal) => {
          const unit = byKey.get(key);
          const info = quickInfoByKey.get(key);
          if (!unit || !info) return;
          if (!info.fullHash) {
            info.fullHash = await computeClientFullHashOffThread(
              unit.files[0],
              workerSignal,
              (done, total) => {
                emitProgress({
                  percent: Math.min(
                    PRECHECK_WEIGHT,
                    11 +
                      Math.round(
                        ((fullDone + (total > 0 ? done / total : 0)) / needFullKeys.length) * 4,
                      ),
                  ),
                  phase: 'precheck',
                  detail: `疑似重复，后台核验 SHA-256：${unit.files[0].name} (${fullDone + 1}/${needFullKeys.length})…`,
                  currentStep: fullDone + 1,
                  totalSteps: needFullKeys.length,
                  uploadedBytes: 0,
                  totalBytes: 1,
                });
              },
            );
          }
          if (unit.kind === 'live' && !info.liveFullHash) {
            info.liveFullHash = await computeClientFullHashOffThread(unit.files[1], workerSignal);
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
            percent: Math.min(
              PRECHECK_WEIGHT,
              11 + Math.round((fullDone / needFullKeys.length) * 4),
            ),
            phase: 'precheck',
            detail: `发现疑似重复，正在核验 SHA-256 (${fullDone}/${needFullKeys.length})…`,
            currentStep: fullDone,
            totalSteps: needFullKeys.length,
            uploadedBytes: 0,
            totalBytes: 1,
          });
        });
        if (fullItems.length > 0) {
          const res = await api.checkImportDuplicates(
            { libraryId, targetFolderPath, items: fullItems },
            signal,
          );
          for (const dup of res.duplicates) confirmedDups.set(dup.key, dup);
        }
      }
    }
  } catch (precheckErr) {
    if (previewOnly || signal.aborted || isAbortError(precheckErr)) throw precheckErr;
    if (
      isFatalQueueError(precheckErr) ||
      (precheckErr instanceof ApiHttpError && precheckErr.status === 404)
    ) {
      throw precheckErr;
    }
    // Non-auth pre-check failure: fall back safely to standard upload dedup
    confirmedDups.clear();
    intraBatchDupUnits.clear();
  }

  return { byKey, confirmedDups, intraBatchDupUnits };
}
