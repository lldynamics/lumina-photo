import React, { useEffect, useRef, useState } from 'react';
import type { useUploadQueue } from '../context/UploadQueueContext';
import { useHostDirBrowser } from '../hooks/useAsync';
import { api } from '../lib/api';
import type {
  IngestDuplicateAction,
  IngestStructureMode,
  LocalImportPreview,
  SourceCleanupPreview,
  SourceCleanupResult,
} from '../lib/types';
import type { CleanupSelection } from '../lib/backupCleanup';

export function useImportSource(
  q: Pick<ReturnType<typeof useUploadQueue>, 'clearLocalJob' | 'setLocalError'>,
  open: boolean,
  targetKey: string,
  tab: 'upload' | 'local' | 'history',
) {
  const {
    browse,
    browsing,
    path: sourcePath,
    setPath: setSourcePath,
    loadDir,
  } = useHostDirBrowser(q.setLocalError);
  const [preview, setPreview] = useState<LocalImportPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const previewRequest = useRef<AbortController | null>(null);
  const [localCleanupOpen, setLocalCleanupOpen] = useState(false);
  const [localCleanupPreview, setLocalCleanupPreview] = useState<SourceCleanupPreview | null>(null);
  const [localCleanupLoading, setLocalCleanupLoading] = useState(false);
  const [localCleanupExecuting, setLocalCleanupExecuting] = useState(false);
  const [localCleanupError, setLocalCleanupError] = useState<string | null>(null);
  const [localCleanupResult, setLocalCleanupResult] = useState<SourceCleanupResult | null>(null);
  const localCleanupAbort = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      previewRequest.current?.abort();
      localCleanupAbort.current?.abort();
    },
    [],
  );
  const clearLocalCleanup = () => {
    if (localCleanupExecuting) return;
    localCleanupAbort.current?.abort();
    localCleanupAbort.current = null;
    setLocalCleanupExecuting(false);
    setLocalCleanupOpen(false);
    setLocalCleanupPreview(null);
    setLocalCleanupLoading(false);
    setLocalCleanupError(null);
    setLocalCleanupResult(null);
  };
  const resetCleanupOnTargetChange = React.useEffectEvent(clearLocalCleanup);
  React.useLayoutEffect(() => {
    resetCleanupOnTargetChange();
    previewRequest.current?.abort();
    setPreviewing(false);
    setPreview(null);
  }, [open, sourcePath, targetKey, tab]);
  const clearPreview = () => {
    if (localCleanupExecuting) return;
    previewRequest.current?.abort();
    setPreviewing(false);
    setPreview(null);
    clearLocalCleanup();
    q.clearLocalJob();
  };
  const [localStructureMode, setLocalStructureMode] = useState<IngestStructureMode>('flat');
  const [transferMode, setTransferMode] = useState<'copy' | 'move'>('copy');
  const [localDuplicateAction, setLocalDuplicateAction] = useState<IngestDuplicateAction>('keep');

  const inspectLocalCleanup = async () => {
    const trimmed = sourcePath.trim();
    if (!trimmed) return;
    localCleanupAbort.current?.abort();
    const controller = new AbortController();
    localCleanupAbort.current = controller;
    setLocalCleanupOpen(true);
    setLocalCleanupLoading(true);
    setLocalCleanupError(null);
    setLocalCleanupResult(null);
    try {
      const res = await api.previewLocalCleanup(trimmed, controller.signal);
      if (!controller.signal.aborted) setLocalCleanupPreview(res);
    } catch (err) {
      if (!controller.signal.aborted) {
        setLocalCleanupPreview(null);
        setLocalCleanupError((err as Error).message || '核验源目录失败');
      }
    } finally {
      if (localCleanupAbort.current === controller) {
        localCleanupAbort.current = null;
        setLocalCleanupLoading(false);
      }
    }
  };

  const runLocalCleanup = async (opts: CleanupSelection) => {
    const trimmed = sourcePath.trim();
    if (!trimmed) return;
    if (localCleanupAbort.current) return;
    const controller = new AbortController();
    localCleanupAbort.current = controller;
    setLocalCleanupExecuting(true);
    setLocalCleanupError(null);
    try {
      const res = await api.executeLocalCleanup(trimmed, {
        confirm: true,
        planId: localCleanupPreview?.planId,
        cleanDuplicates: opts.cleanDuplicates,
        cleanRetained: opts.cleanRetained,
        pruneEmptyDirs: opts.pruneEmptyDirs,
      });
      if (controller.signal.aborted) return;
      setLocalCleanupResult(res);
      const fresh = await api.previewLocalCleanup(trimmed, controller.signal).catch(() => null);
      if (!controller.signal.aborted) setLocalCleanupPreview(fresh);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLocalCleanupPreview(null);
      setLocalCleanupError((err as Error).message || '执行源目录安全清理失败');
    } finally {
      if (localCleanupAbort.current === controller) {
        localCleanupAbort.current = null;
        setLocalCleanupExecuting(false);
      }
    }
  };

  const previewSource = async () => {
    if (localCleanupExecuting || !sourcePath.trim()) return;
    clearPreview();
    const controller = new AbortController();
    previewRequest.current = controller;
    setPreviewing(true);
    try {
      const result = await api.previewLocalImport(sourcePath.trim(), controller.signal);
      if (!controller.signal.aborted) setPreview(result);
    } catch (err) {
      if (!controller.signal.aborted) q.setLocalError((err as Error).message);
    } finally {
      if (!controller.signal.aborted) setPreviewing(false);
    }
  };

  return {
    browse,
    browsing,
    sourcePath,
    setSourcePath,
    loadDir,
    preview,
    previewing,
    clearPreview,
    previewSource,
    localCleanupOpen,
    localCleanupPreview,
    localCleanupLoading,
    localCleanupExecuting,
    localCleanupError,
    localCleanupResult,
    clearLocalCleanup,
    inspectLocalCleanup,
    runLocalCleanup,
    localStructureMode,
    setLocalStructureMode,
    transferMode,
    setTransferMode,
    localDuplicateAction,
    setLocalDuplicateAction,
  };
}
