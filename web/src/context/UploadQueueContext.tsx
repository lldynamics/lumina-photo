import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { sourceKey } from '../lib/fileDrop';
import { extractRelativeDir, filterAndDedupeFiles } from '../lib/mediaFormats';
import type { ActiveFolderSelection, ImportResult, IngestStructureMode, LocalImportProgress } from '../lib/types';
import {
  runUploadQueue,
  type UploadFailedItem,
  type UploadProgressState,
  type UploadRunOutcome,
} from '../lib/uploadEngine';
import { useCatalog } from './CatalogContext';
import { createAppContext } from './createAppContext';

const UPLOAD_PREFS_KEY = 'lumina.uploadPrefs.v1';

interface StoredUploadPrefs {
  structureMode: IngestStructureMode;
  skipDuplicates: boolean;
  autoIndexAi: boolean;
}

function loadUploadPrefs(): StoredUploadPrefs {
  try {
    if (typeof localStorage === 'undefined') {
      return { structureMode: 'flat', skipDuplicates: true, autoIndexAi: false };
    }
    const raw = localStorage.getItem(UPLOAD_PREFS_KEY);
    if (!raw) return { structureMode: 'flat', skipDuplicates: true, autoIndexAi: false };
    const parsed = JSON.parse(raw) as Partial<StoredUploadPrefs> | null;
    const mode = parsed?.structureMode;
    return {
      structureMode: mode === 'flat' || mode === 'preserve' || mode === 'by_month' ? mode : 'flat',
      skipDuplicates: parsed?.skipDuplicates !== false,
      autoIndexAi: parsed?.autoIndexAi === true,
    };
  } catch {
    return { structureMode: 'flat', skipDuplicates: true, autoIndexAi: false };
  }
}

function saveUploadPrefs(prefs: StoredUploadPrefs): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(UPLOAD_PREFS_KEY, JSON.stringify(prefs));
    }
  } catch { /* ignore */ }
}

function mergeOutcomes(prev: UploadRunOutcome | null, next: UploadRunOutcome): UploadRunOutcome {
  if (!prev) return next;
  const r1 = prev.result;
  const r2 = next.result;
  const mergedResult: ImportResult = {
    totalScanned: r1.totalScanned + r2.totalScanned,
    importedCount: r1.importedCount + r2.importedCount,
    duplicateCount: r1.duplicateCount + r2.duplicateCount,
    skippedUnsupported: r1.skippedUnsupported + r2.skippedUnsupported,
    unsupportedFiles: [...r1.unsupportedFiles, ...r2.unsupportedFiles].slice(0, 100),
    errorCount: r1.errorCount + r2.errorCount,
    importedBytes: r1.importedBytes + r2.importedBytes,
    duplicates: [...r1.duplicates, ...r2.duplicates],
    errors: [...r1.errors, ...r2.errors],
  };
  return {
    result: mergedResult,
    failedItems: [...prev.failedItems, ...next.failedItems],
    succeededFiles: [...prev.succeededFiles, ...next.succeededFiles],
    precheckSavedBytes: prev.precheckSavedBytes + next.precheckSavedBytes,
    precheckSkippedCount: prev.precheckSkippedCount + next.precheckSkippedCount,
    aborted: next.aborted,
    fatalError: next.fatalError,
  };
}

export interface StartLocalImportParams {
  sourcePath: string;
  targetLibraryId: number;
  targetFolderPath: string;
  structureMode: IngestStructureMode;
  transferMode: 'copy' | 'move';
  skipDuplicates: boolean;
  albumId?: number | null;
  tagPaths?: string[];
  autoIndexAi?: boolean;
}

function useUploadQueueController() {
  const catalog = useCatalog();
  const initialPrefs = useMemo(() => loadUploadPrefs(), []);

  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [skippedUnsupported, setSkippedUnsupported] = useState<string[]>([]);
  const [chosenTargetKey, setChosenTargetKey] = useState('');
  const [lastTarget, setLastTarget] = useState<ActiveFolderSelection | null>(null);

  const [structureMode, setStructureModeState] = useState<IngestStructureMode>(initialPrefs.structureMode);
  const [skipDuplicates, setSkipDuplicatesState] = useState<boolean>(initialPrefs.skipDuplicates);
  const [autoIndexAi, setAutoIndexAiState] = useState<boolean>(initialPrefs.autoIndexAi);
  const [assignAlbumId, setAssignAlbumId] = useState<number | null>(null);
  const [assignTagPaths, setAssignTagPaths] = useState<string[]>([]);

  const [uploading, setUploading] = useState(false);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState<UploadProgressState | null>(null);
  const [lastOutcome, setLastOutcome] = useState<UploadRunOutcome | null>(null);
  const [failedItems, setFailedItems] = useState<UploadFailedItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selectionHint, setSelectionHint] = useState<string | null>(null);
  const [floatingDismissed, setFloatingDismissed] = useState(false);

  const [localJob, setLocalJob] = useState<LocalImportProgress | null>(null);
  const [localTarget, setLocalTarget] = useState<ActiveFolderSelection | null>(null);
  const [localCancelling, setLocalCancelling] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const uploadAbortRef = useRef<AbortController | null>(null);
  const abortIntentRef = useRef<'cancel' | 'pause'>('cancel');
  const localPollAbortRef = useRef<AbortController | null>(null);
  const latestCatalogRef = useRef(catalog);
  latestCatalogRef.current = catalog;
  const pendingFilesRef = useRef(pendingFiles);
  pendingFilesRef.current = pendingFiles;
  const queuedFilesRef = useRef(queuedFiles);
  queuedFilesRef.current = queuedFiles;
  const skippedRef = useRef(skippedUnsupported);
  skippedRef.current = skippedUnsupported;
  const failedItemsRef = useRef(failedItems);
  failedItemsRef.current = failedItems;
  const lastTargetRef = useRef(lastTarget);
  lastTargetRef.current = lastTarget;
  const prefsRef = useRef<StoredUploadPrefs>({ structureMode, skipDuplicates, autoIndexAi });
  prefsRef.current = { structureMode, skipDuplicates, autoIndexAi };
  const assignRef = useRef({ albumId: assignAlbumId, tagPaths: assignTagPaths });
  assignRef.current = { albumId: assignAlbumId, tagPaths: assignTagPaths };

  const setStructureMode = useCallback((mode: IngestStructureMode) => {
    setStructureModeState(mode);
    saveUploadPrefs({ ...prefsRef.current, structureMode: mode });
  }, []);

  const setSkipDuplicates = useCallback((next: boolean) => {
    setSkipDuplicatesState(next);
    saveUploadPrefs({ ...prefsRef.current, skipDuplicates: next });
  }, []);

  const setAutoIndexAi = useCallback((next: boolean) => {
    setAutoIndexAiState(next);
    saveUploadPrefs({ ...prefsRef.current, autoIndexAi: next });
  }, []);

  const hasSubdirectoriesInPending = useMemo(
    () => pendingFiles.some((f) => Boolean(extractRelativeDir(sourceKey(f)))),
    [pendingFiles],
  );

  // Keep mobile screens awake during active uploads
  useEffect(() => {
    if (!uploading) return;
    const wl = (navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    if (!wl?.request) return;
    let active = true;
    let sentinel: { release: () => Promise<void> } | null = null;
    const acquire = () => {
      if (!active || document.visibilityState !== 'visible') return;
      void wl.request('screen').then((s) => {
        if (!active) void s.release().catch(() => {});
        else sentinel = s;
      }).catch(() => {});
    };
    acquire();
    const onVisibility = () => { if (document.visibilityState === 'visible') acquire(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      void sentinel?.release().catch(() => {});
    };
  }, [uploading]);

  // Warn before accidentally closing tab during active upload
  useEffect(() => {
    if (!uploading) return;
    const onBeforeUnload = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [uploading]);

  // Abort and clear upload queue if account loses edit rights or switches user
  useEffect(() => {
    if (!catalog.canEdit) {
      abortIntentRef.current = 'cancel';
      uploadAbortRef.current?.abort();
      localPollAbortRef.current?.abort();
      setPendingFiles([]);
      setQueuedFiles([]);
      setSkippedUnsupported([]);
      setFailedItems([]);
      setLastOutcome(null);
      setProgress(null);
      setPaused(false);
      setError(null);
      setLocalJob(null);
    }
  }, [catalog.canEdit, catalog.authStatus?.currentUser?.id]);

  useEffect(() => () => {
    abortIntentRef.current = 'pause';
    uploadAbortRef.current?.abort();
    localPollAbortRef.current?.abort();
  }, []);

  const addFiles = useCallback((incoming: readonly File[], opts?: { replace?: boolean; extraSkipped?: readonly string[] }) => {
    setError(null);
    setFloatingDismissed(false);

    // Mid-upload dynamic queue appending: stage incoming files into queuedFiles to auto-run next
    if (uploadAbortRef.current) {
      const existingAll = [...pendingFilesRef.current, ...queuedFilesRef.current];
      const { files, skippedUnsupported: unsupported, skippedDuplicatesInSelection } = filterAndDedupeFiles(existingAll, incoming);
      const addedFiles = files.slice(existingAll.length);
      if (addedFiles.length > 0) {
        setQueuedFiles((prev) => [...prev, ...addedFiles]);
      }
      if (unsupported.length > 0 || opts?.extraSkipped?.length) {
        setSkippedUnsupported((prev) => [...prev, ...(opts?.extraSkipped ?? []), ...unsupported]);
      }
      const hints: string[] = [];
      if (addedFiles.length > 0) hints.push(`已加入排队队列 +${addedFiles.length} 项（当前批次完成后自动续传）`);
      if (skippedDuplicatesInSelection > 0) hints.push(`跳过 ${skippedDuplicatesInSelection} 个重复文件`);
      if (unsupported.length > 0) hints.push(`忽略 ${unsupported.length} 个不支持文件`);
      setSelectionHint(hints.length > 0 ? hints.join('，') : null);
      return { addedCount: addedFiles.length, totalCount: existingAll.length + addedFiles.length, skippedUnsupportedCount: unsupported.length };
    }

    setLastOutcome(null);
    if (opts?.replace) {
      setFailedItems([]);
      setPaused(false);
    }

    const base = opts?.replace ? [] : pendingFilesRef.current;
    const { files, skippedUnsupported: unsupported, skippedDuplicatesInSelection } = filterAndDedupeFiles(base, incoming);
    setPendingFiles(files);
    const mergedSkipped = opts?.replace
      ? [...(opts.extraSkipped ?? []), ...unsupported]
      : [...skippedRef.current, ...(opts?.extraSkipped ?? []), ...unsupported];
    setSkippedUnsupported(mergedSkipped);

    const hints: string[] = [];
    if (skippedDuplicatesInSelection > 0) hints.push(`已自动去重 ${skippedDuplicatesInSelection} 个重复选择的待传文件`);
    if (unsupported.length > 0) hints.push(`已跳过 ${unsupported.length} 个不支持的非媒体文件`);
    setSelectionHint(hints.length > 0 ? hints.join('，') : null);
    return { addedCount: files.length - base.length, totalCount: files.length, skippedUnsupportedCount: unsupported.length };
  }, []);

  const removePendingFile = useCallback((idx: number) => {
    setPendingFiles((prev) => prev.filter((_, i) => i !== idx));
  }, []);

  const removeQueuedFile = useCallback((idx: number) => {
    setQueuedFiles((prev) => prev.filter((_, i) => i !== idx));
  }, []);

  const clearQueuedFiles = useCallback(() => {
    setQueuedFiles([]);
  }, []);

  const clearPending = useCallback(() => {
    if (uploadAbortRef.current) return;
    setPendingFiles([]);
    setQueuedFiles([]);
    setSkippedUnsupported([]);
    setFailedItems([]);
    setLastOutcome(null);
    setPaused(false);
    setError(null);
    setSelectionHint(null);
  }, []);

  const executeUpload = useCallback(async (
    initialFilesToRun: readonly File[],
    target: ActiveFolderSelection,
    opts: { initialSkipped?: readonly string[]; isRetry?: boolean },
  ) => {
    if (uploadAbortRef.current || initialFilesToRun.length === 0) return;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    abortIntentRef.current = 'cancel';
    setLastTarget(target);
    setUploading(true);
    setPaused(false);
    setError(null);
    setSelectionHint(null);
    setLastOutcome(null);
    setFloatingDismissed(false);

    let activeFiles = [...initialFilesToRun];
    let activeSkipped = [...(opts.initialSkipped ?? [])];
    let cumulativeOutcome: UploadRunOutcome | null = null;
    let committedAny = false;

    try {
      while (activeFiles.length > 0) {
        const curPrefs = prefsRef.current;
        const curAssign = assignRef.current;
        const allowAi = latestCatalogRef.current.isAdmin && curPrefs.autoIndexAi;

        setProgress({
          percent: 1,
          phase: curPrefs.skipDuplicates ? 'precheck' : 'uploading',
          detail: curPrefs.skipDuplicates ? '正在准备本地指纹预检…' : '正在准备上传…',
          currentStep: 0,
          totalSteps: Math.max(1, activeFiles.length),
          uploadedBytes: 0,
          totalBytes: Math.max(1, activeFiles.reduce((s, f) => s + f.size, 0)),
          bytesPerSec: 0,
          etaSeconds: null,
          skippedPrecheckCount: 0,
          skippedPrecheckBytes: 0,
          succeededCount: 0,
          failedCount: 0,
        });

        const outcome = await runUploadQueue({
          files: activeFiles,
          initialSkippedUnsupported: activeSkipped,
          libraryId: target.libraryId,
          targetFolderPath: target.folderPath,
          structureMode: curPrefs.structureMode,
          skipDuplicates: curPrefs.skipDuplicates,
          albumId: curAssign.albumId,
          tagPaths: curAssign.tagPaths,
          autoIndexAi: allowAi,
          signal: controller.signal,
          shouldCleanupServerSessions: () => abortIntentRef.current === 'cancel',
          onProgress: (next) => setProgress(next),
          onBatchCommitted: () => {
            committedAny = true;
          },
        });

        cumulativeOutcome = mergeOutcomes(cumulativeOutcome, outcome);
        const succeededSet = new Set(outcome.succeededFiles);

        if (outcome.aborted || outcome.fatalError) {
          const isPaused = outcome.aborted && (abortIntentRef.current as 'cancel' | 'pause') === 'pause';
          const remainingActive = activeFiles.filter((f) => !succeededSet.has(f));
          const waitingQueued = queuedFilesRef.current;
          setQueuedFiles([]);
          if (isPaused) {
            setPaused(true);
            setPendingFiles([...remainingActive, ...waitingQueued]);
            setFailedItems(cumulativeOutcome.failedItems);
            setError(null);
            latestCatalogRef.current.showToast('上传已暂停，已传分片已保留，可随时一键续传');
          } else if (outcome.aborted) {
            setPaused(false);
            setPendingFiles(remainingActive);
            setFailedItems(cumulativeOutcome.failedItems);
            setError('已停止上传，未完成的分片会话已清理');
          } else {
            setPaused(false);
            setPendingFiles([...remainingActive, ...waitingQueued]);
            setFailedItems(cumulativeOutcome.failedItems);
            setError(outcome.fatalError);
          }
          setLastOutcome(cumulativeOutcome);
          break;
        }

        // Remove succeeded files from pending list before checking mid-upload queued files
        setPendingFiles((prev) => prev.filter((f) => !succeededSet.has(f)));
        setFailedItems(cumulativeOutcome.failedItems);

        // Seamlessly drain any files queued while this round was running!
        if (queuedFilesRef.current.length > 0) {
          const nextRound = queuedFilesRef.current;
          setQueuedFiles([]);
          setPendingFiles(nextRound);
          activeFiles = nextRound;
          activeSkipped = [];
          continue;
        }

        // All rounds finished!
        setPendingFiles(cumulativeOutcome.failedItems.flatMap((it) => it.files));
        setSkippedUnsupported([]);
        setLastOutcome(cumulativeOutcome);
        break;
      }

      if (committedAny || (cumulativeOutcome?.result.importedCount ?? 0) > 0) {
        latestCatalogRef.current.refreshCatalog('all');
      }

      if (cumulativeOutcome && !cumulativeOutcome.aborted && !cumulativeOutcome.fatalError) {
        const { importedCount, duplicateCount } = cumulativeOutcome.result;
        if (cumulativeOutcome.failedItems.length > 0) {
          latestCatalogRef.current.showToast(
            `导入结束：新增 ${importedCount} 项，${cumulativeOutcome.failedItems.length} 项失败可单独重试`,
          );
        } else if (importedCount > 0) {
          latestCatalogRef.current.showToast(
            duplicateCount > 0
              ? `导入完成：新增 ${importedCount} 项，跳过重复 ${duplicateCount} 项`
              : `导入完成：新增 ${importedCount} 项`,
          );
        } else if (duplicateCount > 0) {
          latestCatalogRef.current.showToast(`全部 ${duplicateCount} 项已存在图库，已免传跳过`);
        }
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
        setUploading(false);
      }
    }
  }, []);

  const startUpload = useCallback(async (target: ActiveFolderSelection) => {
    await executeUpload(pendingFilesRef.current, target, {
      initialSkipped: skippedRef.current,
      isRetry: false,
    });
  }, [executeUpload]);

  const resumeUpload = useCallback(async (fallbackTarget?: ActiveFolderSelection | null) => {
    const target = fallbackTarget ?? lastTargetRef.current;
    if (!target || pendingFilesRef.current.length === 0) return;
    await executeUpload(pendingFilesRef.current, target, {
      initialSkipped: skippedRef.current,
      isRetry: false,
    });
  }, [executeUpload]);

  const retryFailed = useCallback(async (target: ActiveFolderSelection) => {
    const retryFiles = failedItemsRef.current.flatMap((it) => it.files);
    if (retryFiles.length === 0) return;
    await executeUpload(retryFiles, target, {
      initialSkipped: [],
      isRetry: true,
    });
  }, [executeUpload]);

  const pauseUpload = useCallback(() => {
    if (!uploadAbortRef.current) return;
    abortIntentRef.current = 'pause';
    uploadAbortRef.current.abort();
  }, []);

  const cancelUpload = useCallback(() => {
    if (!uploadAbortRef.current) {
      setPaused(false);
      setQueuedFiles([]);
      return;
    }
    abortIntentRef.current = 'cancel';
    uploadAbortRef.current.abort();
  }, []);

  const startLocalImportJob = useCallback(async (params: StartLocalImportParams) => {
    localPollAbortRef.current?.abort();
    const pollController = new AbortController();
    localPollAbortRef.current = pollController;
    setLocalError(null);
    setLocalCancelling(false);
    setLocalTarget({ libraryId: params.targetLibraryId, folderPath: params.targetFolderPath });
    setFloatingDismissed(false);

    try {
      const initial = await api.startLocalImport(params);
      setLocalJob(initial);

      while (!pollController.signal.aborted) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 500);
          pollController.signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
        const next = await api.getLocalImportJob(initial.jobId, pollController.signal);
        setLocalJob(next);
        if (next.status === 'completed' || next.status === 'cancelled') {
          setLocalCancelling(false);
          if ((next.result?.importedCount ?? 0) > 0) {
            latestCatalogRef.current.refreshCatalog('all');
          }
          if (next.status === 'cancelled') {
            latestCatalogRef.current.showToast(
              `本地导入已停止（已完成 ${next.importedCount} 项）`,
            );
          } else if (next.result) {
            latestCatalogRef.current.showToast(
              `本地导入完成：新增 ${next.result.importedCount} 项，跳过重复 ${next.result.duplicateCount} 项`,
            );
          }
          break;
        }
        if (next.status === 'failed') {
          setLocalCancelling(false);
          setLocalError(next.error || '本地导入失败');
          break;
        }
      }
    } catch (err) {
      setLocalCancelling(false);
      if ((err as Error).name !== 'AbortError') {
        setLocalError((err as Error).message || '本地导入失败');
      }
    } finally {
      if (localPollAbortRef.current === pollController) {
        localPollAbortRef.current = null;
      }
    }
  }, []);

  const cancelLocalImportJob = useCallback(async () => {
    if (!localJob || localJob.status !== 'running') return;
    setLocalCancelling(true);
    try {
      await api.cancelLocalImportJob(localJob.jobId);
    } catch (err) {
      setLocalCancelling(false);
      setLocalError((err as Error).message || '取消本地导入失败');
    }
  }, [localJob]);

  const clearLocalJob = useCallback(() => {
    if (localJob?.status === 'running') return;
    setLocalJob(null);
    setLocalError(null);
    setLocalCancelling(false);
  }, [localJob?.status]);

  return useMemo(() => ({
    pendingFiles,
    queuedFiles,
    skippedUnsupported,
    hasSubdirectoriesInPending,
    chosenTargetKey,
    setChosenTargetKey,
    lastTarget,
    structureMode,
    setStructureMode,
    skipDuplicates,
    setSkipDuplicates,
    autoIndexAi,
    setAutoIndexAi,
    assignAlbumId,
    setAssignAlbumId,
    assignTagPaths,
    setAssignTagPaths,
    uploading,
    paused,
    progress,
    lastOutcome,
    failedItems,
    error,
    setError,
    selectionHint,
    floatingDismissed,
    setFloatingDismissed,
    localJob,
    localTarget,
    localCancelling,
    localError,
    setLocalError,
    addFiles,
    removePendingFile,
    removeQueuedFile,
    clearQueuedFiles,
    clearPending,
    startUpload,
    pauseUpload,
    resumeUpload,
    retryFailed,
    cancelUpload,
    startLocalImportJob,
    cancelLocalImportJob,
    clearLocalJob,
  }), [
    pendingFiles, queuedFiles, skippedUnsupported, hasSubdirectoriesInPending,
    chosenTargetKey, lastTarget, structureMode, setStructureMode,
    skipDuplicates, setSkipDuplicates, autoIndexAi, setAutoIndexAi,
    assignAlbumId, assignTagPaths, uploading, paused, progress, lastOutcome,
    failedItems, error, selectionHint, floatingDismissed, localJob, localTarget,
    localCancelling, localError, addFiles, removePendingFile, removeQueuedFile,
    clearQueuedFiles, clearPending, startUpload, pauseUpload, resumeUpload,
    retryFailed, cancelUpload, startLocalImportJob, cancelLocalImportJob, clearLocalJob,
  ]);
}

const [UploadQueueCtx, useUploadQueue] = createAppContext<ReturnType<typeof useUploadQueueController>>('useUploadQueue');
export { useUploadQueue };

export const UploadQueueProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <UploadQueueCtx.Provider value={useUploadQueueController()}>{children}</UploadQueueCtx.Provider>
);
