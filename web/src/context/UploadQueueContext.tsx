import { accumulateUploadResult } from '../lib/uploadSummary';
import { debugFallback } from '../lib/debug';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSignalStore, useSnapshot } from '../hooks/useSignalStore';
import { api, ApiHttpError } from '../lib/api';
import { sourceKey } from '../lib/fileDrop';
import { findAlbumById, flattenFolderTrees, formatFolderKey, hasUnlockedFolders, parseFolderKey } from '../lib/folderTree';
import {
  CHECKPOINT_KEY, UPLOAD_RESET_EVENT, matchUploadCheckpoint, prepareUploadRecovery, readUploadCheckpoint,
  saveUploadCheckpoint, type UploadCheckpoint, type UploadSettings,
} from '../lib/uploadRecovery';
import { extractRelativeDir, filterAndDedupeFiles } from '../lib/mediaFormats';
import type {
  ActiveFolderSelection, IngestDuplicateAction, IngestStructureMode, LocalImportProgress,
} from '../lib/types';
import { planUploadItems, withLiveCompanions } from '../lib/uploadPlan';
import {
  type UploadFailedItem,
  type UploadProgressState,
  type UploadRunOutcome,
} from '../lib/uploadEngine';
import { useCatalog } from './CatalogContext';
import { createAppContext } from './createAppContext';

const UPLOAD_PREFS_KEY = 'lumina.uploadPrefs.v1';

function existingAlbum(catalog: ReturnType<typeof useCatalog>, id?: number | null) {
  return id && findAlbumById(catalog.albums, id) ? id : null;
}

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
  } catch { debugFallback('UploadQueueContext.savePreferences'); }
}

function mergeOutcomes(prev: UploadRunOutcome | null, next: UploadRunOutcome): UploadRunOutcome {
  if (!prev) return next;
  // Only publish this local accumulator when the run stops or completes.
  accumulateUploadResult(prev.result, next.result);
  for (const failed of next.failedItems) prev.failedItems.push(failed);
  for (const file of next.succeededFiles) prev.succeededFiles.push(file);
  prev.precheckSavedBytes += next.precheckSavedBytes;
  prev.precheckSkippedCount += next.precheckSkippedCount;
  prev.aborted = next.aborted;
  prev.fatalError = next.fatalError;
  return prev;
}

export interface StartLocalImportParams {
  sourcePath: string;
  targetLibraryId: number;
  targetFolderPath: string;
  structureMode: IngestStructureMode;
  transferMode: 'copy' | 'move';
  skipDuplicates: boolean;
  duplicateAction?: IngestDuplicateAction;
  albumId?: number | null;
  tagPaths?: string[];
  autoIndexAi?: boolean;
}

function useUploadQueueController() {
  const catalog = useCatalog();
  const initialPrefs = useMemo(() => loadUploadPrefs(), []);

  const scope = catalog.authScope;
  const unlocked = useMemo(() => hasUnlockedFolders(catalog.folderTrees), [catalog.folderTrees]);
  const privateSession = !catalog.canEdit || catalog.folderScope !== scope || unlocked;
  const privateSessionRef = useRef(privateSession);
  privateSessionRef.current = privateSession;
  const [savedCheckpoint, setCheckpoint] = useState<UploadCheckpoint | null>(null);
  const checkpoint = !privateSession && savedCheckpoint?.scope === scope ? savedCheckpoint : null;
  const [checkpointError, setCheckpointError] = useState(false);
  const [heldFiles, setHeldFiles] = useState<Set<File>>(new Set());
  const [holdNameConflicts, setHoldNameConflicts] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [skippedUnsupported, setSkippedUnsupported] = useState<string[]>([]);
  const [chosenTargetKey, setChosenTargetKey] = useState('');
  const [lastTarget, setLastTarget] = useState<ActiveFolderSelection | null>(null);

  const [structureMode, setStructureModeState] = useState<IngestStructureMode>(initialPrefs.structureMode);
  const [skipDuplicates, setSkipDuplicatesState] = useState<boolean>(initialPrefs.skipDuplicates);
  const [autoIndexAi, setAutoIndexAiState] = useState<boolean>(initialPrefs.autoIndexAi);
  const [requestedAlbumId, setAssignAlbumId] = useState<number | null>(null);
  const assignAlbumId = existingAlbum(catalog, requestedAlbumId);
  const albumsReady = catalog.albumScope === scope;
  useEffect(() => {
    // A restored assignment may arrive before the initial album tree.
    if (albumsReady && requestedAlbumId !== null && assignAlbumId === null) setAssignAlbumId(null);
  }, [albumsReady, requestedAlbumId, assignAlbumId]);
  const [assignTagPaths, setAssignTagPaths] = useState<string[]>([]);

  const [uploading, setUploading] = useState(false);
  const [chunkTask, setChunkTask] = useState<{ label: string; pause: () => void } | null>(null);
  const [paused, setPaused] = useState(false);
  const progressStore = useSignalStore<UploadProgressState | null>(null);
  const setProgress = progressStore.set;
  const [lastOutcome, setLastOutcome] = useState<UploadRunOutcome | null>(null);
  const [failedItems, setFailedItems] = useState<UploadFailedItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selectionHint, setSelectionHint] = useState<string | null>(null);
  const [floatingDismissed, setFloatingDismissed] = useState(false);

  const [localJob, setLocalJob] = useState<LocalImportProgress | null>(null);
  const [localStarting, setLocalStarting] = useState(false);
  const [localReconnecting, setLocalReconnecting] = useState(false);
  const [localSource, setLocalSource] = useState('');
  const [localTarget, setLocalTarget] = useState<ActiveFolderSelection | null>(null);
  const [localCancelling, setLocalCancelling] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const uploadAbortRef = useRef<AbortController | null>(null);
  const abortIntentRef = useRef<'cancel' | 'pause'>('cancel');
  const localPollAbortRef = useRef<AbortController | null>(null);
  const latestCatalogRef = useRef(catalog);
  latestCatalogRef.current = catalog;
  const selectionController = useRef(new AbortController());
  const selectionChain = useRef(Promise.resolve());
  const persistActive = useRef<(() => void) | null>(null);
  const restorableScope = useRef<string | null>(null);
  const pendingFilesRef = useRef(pendingFiles);
  const queuedFilesRef = useRef(queuedFiles);
  const skippedRef = useRef(skippedUnsupported);
  skippedRef.current = skippedUnsupported;
  const failedItemsRef = useRef(failedItems);
  failedItemsRef.current = failedItems;
  const lastTargetRef = useRef(lastTarget);
  lastTargetRef.current = lastTarget;
  const chosenTargetKeyRef = useRef(chosenTargetKey);
  chosenTargetKeyRef.current = chosenTargetKey;
  const prefsRef = useRef<StoredUploadPrefs>({ structureMode, skipDuplicates, autoIndexAi });
  prefsRef.current = { structureMode, skipDuplicates, autoIndexAi };
  const assignRef = useRef({ albumId: assignAlbumId, tagPaths: assignTagPaths, holdNameConflicts });
  assignRef.current = { albumId: assignAlbumId, tagPaths: assignTagPaths, holdNameConflicts };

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
    () => pendingFiles.some((f) => extractRelativeDir(sourceKey(f)) !== ''),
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
        if (!active) void s.release().catch(() => debugFallback('UploadQueueContext.releaseWakeLock'));
        else sentinel = s;
      }).catch(() => debugFallback('UploadQueueContext.acquireWakeLock'));
    };
    acquire();
    const onVisibility = () => { if (document.visibilityState === 'visible') acquire(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      void sentinel?.release().catch(() => debugFallback('UploadQueueContext.releaseWakeLock'));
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

  const discardRecovery = useCallback(() => {
    restorableScope.current = null;
    try { localStorage.removeItem(CHECKPOINT_KEY); } catch { /* optional */ debugFallback('UploadQueueContext.discardCheckpoint'); }
    setCheckpoint(null);
    setCheckpointError(false);
  }, []);

  const resetSelections = useCallback(() => {
    restorableScope.current = null;
    selectionController.current.abort();
    selectionController.current = new AbortController();
    selectionChain.current = Promise.resolve();
    setSelecting(false);
    pendingFilesRef.current = [];
    queuedFilesRef.current = [];
    setPendingFiles([]);
    setQueuedFiles([]);
    setHeldFiles(new Set());
    setSkippedUnsupported([]);
    setFailedItems([]);
    setLastOutcome(null);
    setPaused(false);
    setError(null);
    setSelectionHint(null);
    setCheckpoint(null);
    setCheckpointError(false);
  }, []);

  useEffect(() => {
    const clear = () => {
      abortIntentRef.current = 'cancel';
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      persistActive.current = null;
      localPollAbortRef.current?.abort();
      localPollAbortRef.current = null;
      setLocalStarting(false);
      setLocalReconnecting(false);
      setLocalCancelling(false);
      setLocalSource('');
      setUploading(false);
      setChunkTask(null);
      setProgress(null);
      setLocalJob(null);
      setLocalError(null);
      setLocalTarget(null);
      setLastTarget(null);
      setChosenTargetKey('');
      setAssignAlbumId(null);
      setAssignTagPaths([]);
      resetSelections();
    };
    const storageChanged = (e: StorageEvent) => {
      if (e.key === null || e.key === CHECKPOINT_KEY) restorableScope.current = null;
      if (e.key === null || (e.key === CHECKPOINT_KEY && !e.newValue)) setCheckpoint(null);
    };
    if (!catalog.canEdit) clear();
    window.addEventListener(UPLOAD_RESET_EVENT, clear);
    window.addEventListener('storage', storageChanged);
    return () => {
      window.removeEventListener(UPLOAD_RESET_EVENT, clear);
      window.removeEventListener('storage', storageChanged);
    };
  }, [catalog.canEdit, resetSelections, setProgress]);

  useEffect(() => {
    if (privateSession) {
      if (restorableScope.current === scope) discardRecovery();
      else setCheckpoint(null);
    } else if (!uploadAbortRef.current && !restorableScope.current) {
      setCheckpoint(readUploadCheckpoint(scope));
    }
  }, [scope, privateSession, discardRecovery]);

  // Once a task has started or been restored, edits made while paused or after
  // partial failure must also be reflected in the next reload.
  useEffect(() => {
    if (privateSession || uploading || uploadAbortRef.current || restorableScope.current !== scope || !lastTarget || !pendingFiles.length ||
        (!albumsReady && requestedAlbumId !== null)) return;
    const settings = {
      target: parseFolderKey(chosenTargetKey) ?? lastTarget, structureMode, skipDuplicates,
      autoIndexAi, holdNameConflicts, albumId: assignAlbumId, tagPaths: assignTagPaths,
    };
    setCheckpointError(!saveUploadCheckpoint(scope, settings, pendingFiles, undefined, heldFiles));
  }, [scope, privateSession, uploading, lastTarget, chosenTargetKey, pendingFiles, heldFiles, structureMode,
    skipDuplicates, autoIndexAi, holdNameConflicts, albumsReady, requestedAlbumId, assignAlbumId, assignTagPaths]);

  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    const save = () => persistActive.current?.();
    window.addEventListener('pagehide', save);
    return () => {
      unmountedRef.current = true;
      window.removeEventListener('pagehide', save);
      abortIntentRef.current = 'cancel';
      const active = uploadAbortRef.current;
      uploadAbortRef.current = null;
      persistActive.current = null;
      active?.abort();
      localPollAbortRef.current?.abort();
      selectionController.current.abort();
      selectionController.current = new AbortController();
    };
  }, []);

  // Serialize new selections so a slow content check cannot replace a later drag or paste.
  const addFiles = useCallback((incoming: readonly File[], opts?: { replace?: boolean; extraSkipped?: readonly string[] }) => {
    const signal = selectionController.current.signal;
    setSelecting(true);
    const select = async () => {
      if (signal.aborted) return;
      setError(null);
      setFloatingDismissed(false);
      const replace = opts?.replace && !uploadAbortRef.current;
      const base = replace ? [] : [...pendingFilesRef.current, ...queuedFilesRef.current];
      const { files, skippedUnsupported: unsupported, skippedDuplicatesInSelection } =
        await filterAndDedupeFiles(base, incoming, sourceKey, signal);
      const added = files.slice(base.length);
      if (checkpoint?.hashes) await prepareUploadRecovery(checkpoint, added, signal);
      if (signal.aborted) return;
      const running = Boolean(uploadAbortRef.current);
      if (running) {
        queuedFilesRef.current = [...queuedFilesRef.current, ...added];
        setQueuedFiles(queuedFilesRef.current);
        persistActive.current?.();
      } else {
        setLastOutcome(null);
        if (replace) {
          if (restorableScope.current) discardRecovery();
          setFailedItems([]);
          setHeldFiles(new Set());
          setPaused(false);
        }
        const nextFiles = replace ? added : [...pendingFilesRef.current, ...added];
        if (!replace) setHeldFiles(prev => withLiveCompanions(nextFiles, prev));
        pendingFilesRef.current = nextFiles;
        setPendingFiles(nextFiles);
      }
      setSkippedUnsupported(prev => [...(replace ? [] : prev), ...(opts?.extraSkipped ?? []), ...unsupported]);
      const hints = [];
      if (running && added.length) hints.push(`新增 ${added.length} 项，当前批次完成后自动上传`);
      if (skippedDuplicatesInSelection) hints.push(`已核对内容，跳过 ${skippedDuplicatesInSelection} 个重复文件`);
      if (unsupported.length) hints.push(`忽略 ${unsupported.length} 个不支持文件`);
      setSelectionHint(hints.join('，') || null);
    };
    const job = selectionChain.current.then(select).catch((err) => {
      if (!signal.aborted) setError((err as Error).message || '读取所选文件失败');
    }).finally(() => {
      if (selectionChain.current === job) setSelecting(false);
    });
    selectionChain.current = job;
    return job;
  }, [checkpoint, discardRecovery]);

  const restoreSelection = useCallback(() => {
    const saved = privateSessionRef.current || latestCatalogRef.current.authScope !== scope ? null : readUploadCheckpoint(scope);
    if (!saved || uploadAbortRef.current) return;
    const match = matchUploadCheckpoint(saved, pendingFilesRef.current);
    if (match.ambiguous) {
      setError('有多份文件的名称、大小和修改时间相同，无法确定哪一份待传。请只选择需要继续上传的原文件。');
      return;
    }
    if (match.missing.length) {
      const names = match.missing.slice(0, 3).filter(Boolean).join('、');
      setError(`还缺 ${match.missing.length} 个文件，请补选原文件或原文件夹${names ? '（' + names + '）' : ''}`);
      return;
    }
    restorableScope.current = scope;
    setChosenTargetKey(formatFolderKey(saved.target.libraryId, saved.target.folderPath));
    setLastTarget(saved.target);
    setStructureModeState(saved.structureMode);
    setHoldNameConflicts(saved.holdNameConflicts);
    setAssignAlbumId(saved.albumId);
    setAssignTagPaths(saved.tagPaths);
    setAutoIndexAiState(saved.autoIndexAi);
    setSkipDuplicatesState(saved.skipDuplicates);
    setHeldFiles(withLiveCompanions(match.files, match.held));
    pendingFilesRef.current = match.files;
    setPendingFiles(match.files);
    setPaused(true);
    setFailedItems([]);
    setError(null);
    setCheckpoint(null);
    const hint = saved.skipDuplicates ? '继续时会重新查重并校验分片' : '此任务已关闭查重，如上次传输结果不明确，建议开启查重后继续';
    setSelectionHint(`已匹配 ${match.files.length} 个待传文件，略过 ${match.unrelated} 个无关文件。请核对目标和原文件，${hint}。`);
  }, [scope]);

  const manageFile = useCallback((file: File, action: 'remove' | 'hold' | 'first') => {
    const queued = !!uploadAbortRef.current;
    const ref = queued ? queuedFilesRef : pendingFilesRef;
    if (!ref.current.includes(file)) return;
    const { chunkUnits } = planUploadItems(ref.current);
    const group = chunkUnits.find(u => u.files.includes(file))?.files ?? [file];
    const rest = ref.current.filter(f => !group.includes(f));
    if (action === 'hold') {
      if (queued) return;
      setHeldFiles(prev => {
        const next = new Set(prev);
        for (const f of group) if (prev.has(file)) next.delete(f); else next.add(f);
        return next;
      });
      return;
    }
    if (action === 'remove') {
      if (!queued) setHeldFiles(prev => withLiveCompanions(rest, new Set([...prev].filter(f => !group.includes(f)))));
      setFailedItems(prev => prev.filter(item => !item.files.some(f => group.includes(f))));
    }
    ref.current = action === 'first' ? [...group, ...rest] : rest;
    if (queued) {
      setQueuedFiles(ref.current);
      persistActive.current?.();
    } else {
      setPendingFiles(ref.current);
      if (!ref.current.length) {
        setPaused(false);
        if (!checkpoint) discardRecovery();
      }
    }
  }, [checkpoint, discardRecovery]);

  const clearQueuedFiles = useCallback(() => {
    queuedFilesRef.current = [];
    setQueuedFiles([]);
    persistActive.current?.();
  }, []);

  const clearPending = useCallback(() => {
    if (uploadAbortRef.current) return;
    resetSelections();
    discardRecovery();
  }, [discardRecovery, resetSelections]);

  const executeUpload = useCallback(async (
    initialFilesToRun: readonly File[],
    target: ActiveFolderSelection,
    opts: { initialSkipped?: readonly string[] },
  ) => {
    if (uploadAbortRef.current || selecting || !initialFilesToRun.length) return;
    if (!albumsReady && requestedAlbumId !== null && !assignRef.current.albumId) {
      const message = '精选集列表尚未加载，暂时无法核对归档目标，请稍后重试。';
      setError(message);
      latestCatalogRef.current.showToast(message);
      return;
    }
    const active = initialFilesToRun.filter(f => !heldFiles.has(f));
    if (!active.length) {
      setError('所选文件均已单独暂停，请先恢复需要上传的项目。');
      return;
    }
    const activeSet = new Set(active);
    const priorFailures = failedItemsRef.current.filter(item => !item.files.some(f => activeSet.has(f)));
    const outstanding = new Set(pendingFilesRef.current);
    let runHeld = new Set(heldFiles);
    let settings: UploadSettings;
    const controller = new AbortController();
    const canPersist = () => uploadAbortRef.current === controller && restorableScope.current === scope &&
      !privateSessionRef.current && latestCatalogRef.current.authScope === scope;
    let lastSaved = 0;
    const persist = () => {
      if (!canPersist()) return;
      const files = [...outstanding, ...queuedFilesRef.current];
      setCheckpointError(!saveUploadCheckpoint(scope, settings, files, undefined, runHeld));
      lastSaved = Date.now();
    };
    persistActive.current = persist;
    restorableScope.current = privateSessionRef.current ? null : scope;
    setCheckpoint(null);
    uploadAbortRef.current = controller;
    abortIntentRef.current = 'cancel';
    setLastTarget(target);
    setChosenTargetKey(formatFolderKey(target.libraryId, target.folderPath));
    setUploading(true);
    setPaused(false);
    setError(null);
    setSelectionHint(null);
    setLastOutcome(null);
    setFloatingDismissed(false);

    let activeFiles = active;
    let activeSkipped = [...(opts.initialSkipped ?? [])];
    let cumulativeOutcome: UploadRunOutcome | null = null;
    let committedAny = false;

    try {
      while (activeFiles.length > 0) {
        const curPrefs = prefsRef.current;
        const curAssign = assignRef.current;
        const allowAi = latestCatalogRef.current.isAdmin && curPrefs.autoIndexAi;
        settings = { ...curPrefs, ...curAssign, target };
        persist();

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

        const { runUploadQueue } = await import('../lib/uploadEngine');
        controller.signal.throwIfAborted();
        const outcome = await runUploadQueue({
          persistReceipts: canPersist,
          files: activeFiles,
          initialSkippedUnsupported: activeSkipped,
          libraryId: target.libraryId,
          targetFolderPath: target.folderPath,
          structureMode: curPrefs.structureMode,
          skipDuplicates: curPrefs.skipDuplicates,
          holdNameConflicts: curAssign.holdNameConflicts,
          onChunkTask: task => { if (uploadAbortRef.current === controller) setChunkTask(task); },
          onDeferred: files => {
            if (uploadAbortRef.current !== controller) return;
            for (const file of files) runHeld.add(file);
            setHeldFiles(new Set(runHeld));
            persist();
          },
          onAcknowledged: (files) => {
            for (const file of files) outstanding.delete(file);
            if (Date.now() - lastSaved > 2000) persist();
          },
          albumId: existingAlbum(latestCatalogRef.current, curAssign.albumId),
          tagPaths: curAssign.tagPaths,
          autoIndexAi: allowAi,
          signal: controller.signal,
          shouldCleanupServerSessions: () => abortIntentRef.current === 'cancel',
          onProgress: (next) => { if (uploadAbortRef.current === controller) setProgress(next); },
          onBatchCommitted: () => {
            committedAny = true;
          },
        });

        // A selection already made during this batch can still be reading
        // file hashes. Drain it before handing off or ending the queue.
        while (!controller.signal.aborted && uploadAbortRef.current === controller) {
          const selection = selectionChain.current;
          await selection;
          if (selection === selectionChain.current) break;
        }
        if (uploadAbortRef.current !== controller) return;
        cumulativeOutcome = mergeOutcomes(cumulativeOutcome, outcome);
        const waiting = queuedFilesRef.current;
        queuedFilesRef.current = [];
        setQueuedFiles([]);
        // A new companion to a paused or failed file must wait for it. Adding
        // files to a running queue must not silently retry previous failures.
        const existing = waiting.length && outstanding.size ? new Set(outstanding) : null;
        for (const file of waiting) outstanding.add(file);
        pendingFilesRef.current = [...outstanding];
        setPendingFiles(pendingFilesRef.current);
        const held = withLiveCompanions(pendingFilesRef.current, runHeld);
        if (held !== runHeld) {
          runHeld = held;
          setHeldFiles(new Set(held));
        }
        setFailedItems([...priorFailures, ...cumulativeOutcome.failedItems]);
        if (outcome.aborted || controller.signal.aborted || outcome.fatalError) {
          const isPaused = (outcome.aborted || controller.signal.aborted) && (abortIntentRef.current as 'cancel' | 'pause') === 'pause';
          setPaused(isPaused);
          if (isPaused) {
            latestCatalogRef.current.showToast('上传已暂停，继续时会核对已传分片');
          } else if (outcome.aborted || controller.signal.aborted) {
            setError('已停止上传，已请求清理未完成的分片会话');
          } else {
            setError(outcome.fatalError);
          }
          setLastOutcome(cumulativeOutcome);
          break;
        }
        const excluded = existing && withLiveCompanions(pendingFilesRef.current, existing);
        activeFiles = excluded ? waiting.filter(file => !excluded.has(file)) : waiting;
        if (activeFiles.length) {
          activeSkipped = [];
          continue;
        }
        setSkippedUnsupported([]);
        if (runHeld.size && runHeld.size === outstanding.size) {
          setPaused(true);
          setSelectionHint(`还有 ${runHeld.size} 个文件单独暂停。请在待传列表里恢复后继续。`);
        }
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
    } catch (err) {
      if (unmountedRef.current || uploadAbortRef.current !== controller) return;
      for (const file of queuedFilesRef.current) outstanding.add(file);
      queuedFilesRef.current = [];
      setQueuedFiles([]);
      pendingFilesRef.current = [...outstanding];
      setPendingFiles(pendingFilesRef.current);
      runHeld = withLiveCompanions(pendingFilesRef.current, runHeld);
      setHeldFiles(new Set(runHeld));
      setChunkTask(null);
      setProgress(null);
      if (committedAny) latestCatalogRef.current.refreshCatalog('all');
      if (controller.signal.aborted) {
        const paused = (abortIntentRef.current as 'cancel' | 'pause') === 'pause';
        setPaused(paused);
        if (paused) latestCatalogRef.current.showToast('上传已暂停，继续时会核对已传分片');
        else setError('已停止上传');
      } else {
        const message = err instanceof Error && err.message ? err.message : '无法启动上传，请稍后重试';
        setError(message);
        latestCatalogRef.current.showToast(message);
      }
    } finally {
      if (!unmountedRef.current && uploadAbortRef.current === controller) {
        if (controller.signal.aborted && abortIntentRef.current === 'cancel') discardRecovery();
        else persist();
        if (!outstanding.size && !queuedFilesRef.current.length) restorableScope.current = null;
        persistActive.current = null;
        uploadAbortRef.current = null;
        setUploading(false);
      }
    }
  }, [scope, albumsReady, requestedAlbumId, heldFiles, selecting, discardRecovery, setProgress]);

  const startUpload = useCallback(async (target: ActiveFolderSelection) => {
    await executeUpload(pendingFilesRef.current, target, {
      initialSkipped: skippedRef.current,
    });
  }, [executeUpload]);

  const resumeUpload = useCallback(async (fallbackTarget?: ActiveFolderSelection | null) => {
    if (!pendingFilesRef.current.length) return;
    const key = chosenTargetKeyRef.current;
    const target = fallbackTarget ?? (key ? parseFolderKey(key) : lastTargetRef.current);
    const latest = latestCatalogRef.current;
    if (!target || (!fallbackTarget && (latest.folderScope !== latest.authScope ||
        !flattenFolderTrees(latest.folderTrees).some(option => !option.isLockedSealed &&
          option.libraryId === target.libraryId && option.folderPath === target.folderPath)))) {
      const message = '目标文件夹不可用，请展开导入详情重新选择。';
      setError(message);
      latest.showToast(message);
      return;
    }
    await executeUpload(pendingFilesRef.current, target, {
      initialSkipped: skippedRef.current,
    });
  }, [executeUpload]);

  const retryFailed = useCallback(async (target: ActiveFolderSelection, only?: UploadFailedItem) => {
    const retryFiles = failedItemsRef.current.filter(it => !only || it === only).flatMap((it) => it.files);
    if (retryFiles.length === 0) return;
    const retry = withLiveCompanions(pendingFilesRef.current, new Set(retryFiles));
    await executeUpload([...retry], target, {
      initialSkipped: [],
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
      queuedFilesRef.current = [];
      setQueuedFiles([]);
      discardRecovery();
      return;
    }
    abortIntentRef.current = 'cancel';
    uploadAbortRef.current.abort();
  }, [discardRecovery]);

  const startLocalImportJob = useCallback(async (params: StartLocalImportParams) => {
    if (localPollAbortRef.current) return;
    const pollController = new AbortController();
    const { signal } = pollController;
    localPollAbortRef.current = pollController;
    setLocalJob(null);
    setLocalSource(params.sourcePath);
    setLocalStarting(true);
    setLocalError(null);
    setLocalCancelling(false);
    setLocalTarget({ libraryId: params.targetLibraryId, folderPath: params.targetFolderPath });
    setChosenTargetKey(formatFolderKey(params.targetLibraryId, params.targetFolderPath));
    setFloatingDismissed(false);

    let started = false;
    try {
      const { pollLocalImport } = await import('../lib/uploadEngine');
      signal.throwIfAborted();
      const initial = await api.startLocalImport({
        ...params, albumId: existingAlbum(latestCatalogRef.current, params.albumId),
      }, signal);
      if (signal.aborted) return;
      started = true;
      setLocalStarting(false);
      setLocalJob(initial);
      const next = await pollLocalImport(initial, signal, setLocalJob, setLocalReconnecting);
      if (signal.aborted) return;
      if (next.importedCount > 0) latestCatalogRef.current.refreshCatalog('all');
      if (next.status === 'failed') {
        setLocalError(next.error || '本地导入失败');
        latestCatalogRef.current.showToast('本地导入失败，请查看导入详情');
      } else if (next.status === 'cancelled') {
        latestCatalogRef.current.showToast(`本地导入已停止（已完成 ${next.importedCount} 项）`);
      } else if (next.result) {
        const errors = next.errorCount ? `，失败 ${next.errorCount} 项` : '';
        latestCatalogRef.current.showToast(
          `本地导入完成：新增 ${next.result.importedCount} 项，跳过重复 ${next.result.duplicateCount} 项${errors}`,
        );
      }
    } catch (err) {
      if (signal.aborted) return;
      const uncertain = started || !(err instanceof ApiHttpError) || err.status >= 500;
      const message = (err as Error).message || '本地导入失败';
      setLocalJob(null);
      setLocalError(uncertain ? `${message}。无法确认导入结果，请先核对目标图库，再决定是否重试。` : message);
      if (uncertain) latestCatalogRef.current.refreshCatalog('all');
      latestCatalogRef.current.showToast(uncertain ? '无法确认本地导入结果，请核对目标图库' : message);
    } finally {
      if (localPollAbortRef.current === pollController) {
        localPollAbortRef.current = null;
        setLocalStarting(false);
        setLocalCancelling(false);
        setLocalReconnecting(false);
      }
    }
  }, []);

  const cancelLocalImportJob = useCallback(async () => {
    const active = localPollAbortRef.current;
    if (!active || localCancelling || !localJob || localJob.status !== 'running') return;
    setLocalCancelling(true);
    setLocalError(null);
    try {
      await api.cancelLocalImportJob(localJob.jobId);
    } catch (err) {
      if (active !== localPollAbortRef.current) return;
      setLocalCancelling(false);
      setLocalError((err as Error).message || '取消本地导入失败');
    }
  }, [localJob, localCancelling]);

  const clearLocalJob = useCallback(() => {
    if (localPollAbortRef.current) return;
    setLocalJob(null);
    setLocalSource('');
    setLocalError(null);
    setLocalCancelling(false);
  }, []);

  const state = useMemo(() => ({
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
    uploading, chunkTask,
    paused,
    lastOutcome,
    failedItems,
    error,
    setError,
    selectionHint,
    floatingDismissed,
    setFloatingDismissed,
    localJob,
    localStarting,
    localReconnecting,
    localSource,
    localTarget,
    localCancelling,
    localError,
    setLocalError,
    addFiles,
    manageFile, heldFiles, holdNameConflicts, setHoldNameConflicts,
    selecting, checkpoint, discardRecovery, restoreSelection, checkpointError,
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
    assignAlbumId, assignTagPaths, uploading, chunkTask, paused, lastOutcome,
    failedItems, error, selectionHint, floatingDismissed, localJob, localTarget,
    localStarting, localReconnecting, localSource, localCancelling, localError, addFiles, manageFile, heldFiles, holdNameConflicts, selecting, checkpoint,
    discardRecovery, restoreSelection, checkpointError,
    clearQueuedFiles, clearPending, startUpload, pauseUpload, resumeUpload,
    retryFailed, cancelUpload, startLocalImportJob, cancelLocalImportJob, clearLocalJob,
  ]);
  return { state, progressStore };
}

type UploadQueueController = ReturnType<typeof useUploadQueueController>;
const [UploadQueueCtx, useUploadQueue] = createAppContext<UploadQueueController['state']>('useUploadQueue');
const [UploadProgressCtx, useUploadProgressStore] = createAppContext<UploadQueueController['progressStore']>('useUploadProgress');
export { useUploadQueue };

export function useUploadProgress(): UploadProgressState | null {
  return useSnapshot(useUploadProgressStore());
}

export const UploadQueueProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { state, progressStore } = useUploadQueueController();
  return (
    <UploadProgressCtx.Provider value={progressStore}>
      <UploadQueueCtx.Provider value={state}>{children}</UploadQueueCtx.Provider>
    </UploadProgressCtx.Provider>
  );
};
