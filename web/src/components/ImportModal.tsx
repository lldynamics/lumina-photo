import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Album, AlertTriangle, ArrowRight, ArrowUpToLine, Camera, CheckCircle2, CopyCheck, Cpu, FileUp, Film, FolderOpen,
  HardDrive, History, Image as ImageIcon, Inbox, Loader2, Minimize2, Pause, Play, Plus, RotateCcw,
  SearchCheck, Sparkles, StopCircle, Tag, Upload, X,
} from 'lucide-react';
import { useUploadQueue } from '../context/UploadQueueContext';
import { useHostDirBrowser } from '../hooks/useAsync';
import { api } from '../lib/api';
import { captureFileDrop, isFileDrag, readFileDrop, sourceKey, type FileDrop } from '../lib/fileDrop';
import { flattenAlbumOptions, flattenFolderTrees, formatFolderKey, parseFolderKey } from '../lib/folderTree';
import { formatBytes } from '../lib/format';
import {
  classifyClientMedia, extractRelativeDir, IMPORT_FILE_ACCEPT, isPreviewableImageFile,
} from '../lib/mediaFormats';
import type {
  ActiveFolderSelection,
  AlbumNode,
  ImportResult,
  IngestDuplicateAction,
  IngestStructureMode,
  LibraryFolderTree,
  LocalImportPreview,
  SourceCleanupPreview,
  SourceCleanupResult,
  TagItem,
} from '../lib/types';
import { type CleanupSelection } from '../lib/backupCleanup';
import { planUploadItems, summarizeUploadFiles, type UploadPhase } from '../lib/uploadEngine';
import { HostDirBrowser } from './shared/HostDirBrowser';
import { ModalShell } from './shared/ModalShell';
import { SourceCleanupPanel } from './SourceCleanupPanel';
import TransferHistoryPanel from './TransferHistoryPanel';
import { AddDuplicatesToAlbum, UploadReview } from './UploadReview';
import {
  BTN_PRIMARY, BTN_SECONDARY, EmptyState, Field, FolderSelect, INPUT_CLS, Notice, UnderlineTabs,
} from './shared/ui';

const PHASE_LABELS: Record<UploadPhase, string> = {
  precheck: '本地查重',
  hashing: '校验指纹',
  uploading: '并发上传',
  processing: '入库处理',
};

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `约 ${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `约 ${m} 分 ${s} 秒` : `约 ${m} 分钟`;
}

function UploadPage<T>({ items, children }: {
  items: readonly T[];
  children: (items: readonly T[], offset: number) => React.ReactNode;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(items.length / 50);
  const current = Math.max(0, Math.min(page, pages - 1));
  const offset = current * 50;
  return (
    <>
      {children(items.slice(offset, offset + 50), offset)}
      {pages > 1 && (
        <div className="mt-2 flex items-center justify-end gap-3 text-xs tabular-nums">
          <button type="button" className="disabled:opacity-40" disabled={!current} onClick={() => setPage(current - 1)}>上一页</button>
          <span>{current + 1} / {pages}</span>
          <button type="button" className="disabled:opacity-40" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>下一页</button>
        </div>
      )}
    </>
  );
}

const PendingFileThumb: React.FC<{ file: File; previewAllowed: boolean }> = React.memo(({ file, previewAllowed }) => {
  const [url, setUrl] = useState<string | null>(null);
  const mediaType = classifyClientMedia(file.name);

  useEffect(() => {
    if (!previewAllowed || !isPreviewableImageFile(file)) {
      setUrl(null);
      return;
    }
    const objUrl = URL.createObjectURL(file);
    setUrl(objUrl);
    return () => URL.revokeObjectURL(objUrl);
  }, [file, previewAllowed]);

  if (url) {
    return (
      <img
        src={url}
        alt=""
        className="w-8 h-8 rounded-lg object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
      />
    );
  }
  return (
    <div className="w-8 h-8 rounded-lg bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500 flex items-center justify-center shrink-0">
      {mediaType === 'video' ? <Film className="w-4 h-4 text-indigo-500" /> : <ImageIcon className="w-4 h-4" />}
    </div>
  );
});
PendingFileThumb.displayName = 'PendingFileThumb';

export const ImportModal: React.FC<{
  open: boolean;
  folderTrees: LibraryFolderTree[];
  albums?: AlbumNode[];
  tags?: TagItem[];
  defaultTarget?: ActiveFolderSelection | null;
  initialDrop?: FileDrop;
  initialFiles?: File[];
  onClose: () => void;
  onImported: () => void;
  onOpenSetup: () => void;
  onBackgroundMinimize?: () => void;
  onNavigateFolder?: (libraryId: number, folderPath: string) => void;
  onNavigateInbox?: () => void;
  isAdmin?: boolean;
}> = ({
  open, folderTrees, albums = [], tags = [], defaultTarget, initialDrop, initialFiles,
  onClose, onImported, onOpenSetup, onBackgroundMinimize, onNavigateFolder, onNavigateInbox, isAdmin = true,
}) => {
  const q = useUploadQueue();
  const [tab, setTab] = useState<'upload' | 'local' | 'history'>('upload');
  const flatOptions = useMemo(() => flattenFolderTrees(folderTrees), [folderTrees]);
  const flatAlbums = useMemo(() => flattenAlbumOptions(albums), [albums]);
  const firstUnlocked = flatOptions.find((o) => !o.isLockedSealed);
  const targetKey = q.chosenTargetKey || (defaultTarget
    ? formatFolderKey(defaultTarget.libraryId, defaultTarget.folderPath)
    : firstUnlocked ? formatFolderKey(firstUnlocked.libraryId, firstUnlocked.folderPath) : '');
  const targetOption = flatOptions.find((o) => !o.isLockedSealed && formatFolderKey(o.libraryId, o.folderPath) === targetKey);
  const validTarget = !!targetOption;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const appendInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  const [pendingDrop, setPendingDrop] = useState<FileDrop | undefined>(initialDrop);
  const [dragOver, setDragOver] = useState(false);
  const [showAllDups, setShowAllDups] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const consumedInitialFilesRef = useRef<File[] | undefined>(undefined);

  const { browse, browsing, path: sourcePath, setPath: setSourcePath, loadDir } = useHostDirBrowser(q.setLocalError);
  const isLocalRunning = q.localStarting || q.localJob?.status === 'running';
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
  useEffect(() => () => {
    previewRequest.current?.abort();
    localCleanupAbort.current?.abort();
  }, []);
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
  React.useLayoutEffect(() => {
    clearLocalCleanup();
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

  useEffect(() => {
    const el = folderInputRef.current;
    if (!el) return;
    el.setAttribute('webkitdirectory', '');
    el.setAttribute('directory', '');
  }, [open, tab]);

  useEffect(() => {
    if (!open) return;
    setShowAllDups(false);
    if (defaultTarget && !isLocalRunning && !q.paused && !q.uploading && !q.failedItems.length) {
      q.setChosenTargetKey(formatFolderKey(defaultTarget.libraryId, defaultTarget.folderPath));
    }
    if (!isAdmin || initialDrop || initialFiles?.length || q.uploading || q.paused) setTab('upload');
    else if (isLocalRunning) setTab('local');
    if (isAdmin) {
      if (isLocalRunning) setSourcePath(q.localSource);
      else void loadDir();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isAdmin]);

  useEffect(() => {
    if (initialDrop) setPendingDrop(initialDrop);
  }, [initialDrop]);

  const { addFiles, setError } = q;

  useEffect(() => {
    if (!open || !initialFiles?.length || consumedInitialFilesRef.current === initialFiles) return;
    consumedInitialFilesRef.current = initialFiles;
    addFiles(initialFiles);
  }, [open, initialFiles, addFiles]);

  useEffect(() => {
    if (!pendingDrop || !open || !folderTrees.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readFileDrop(pendingDrop, signal).then(async ({ files, skipped }) => {
      if (signal.aborted) return;
      await addFiles(files, { extraSkipped: skipped });
      if (!signal.aborted && !files.length) {
        setError('没有可读取的文件，请检查文件夹内容或重新选择文件。');
      }
    }).catch((err) => {
      if (!signal.aborted) setError((err as Error).message);
    }).finally(() => {
      if (!signal.aborted) setPendingDrop(undefined);
    });
    return () => controller.abort();
  }, [pendingDrop, open, folderTrees.length, addFiles, setError]);

  // Support clipboard paste (Ctrl/Cmd+V) even while uploading (queues to next round!)
  useEffect(() => {
    if (!open || tab !== 'upload' || !!pendingDrop) return;
    const onPaste = (ev: ClipboardEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      if (targetEl && (targetEl.tagName === 'INPUT' || targetEl.tagName === 'TEXTAREA' || targetEl.isContentEditable)) {
        return;
      }
      const items = ev.clipboardData?.items;
      if (!items?.length) return;
      const pasted: File[] = [];
      let idx = 0;
      for (const item of Array.from(items)) {
        if (item.kind !== 'file') continue;
        const raw = item.getAsFile();
        if (!raw) continue;
        idx++;
        const ext = raw.type.split('/')[1]?.replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'png';
        const named = raw.name && raw.name !== 'image.png'
          ? raw
          : new File([raw], `paste_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}_${idx}.${ext}`, {
              type: raw.type || 'image/png',
              lastModified: Date.now(),
            });
        pasted.push(named);
      }
      if (pasted.length > 0) {
        ev.preventDefault();
        addFiles(pasted);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open, tab, addFiles, pendingDrop]);

  const pendingSummary = useMemo(() => summarizeUploadFiles(q.pendingFiles), [q.pendingFiles]);

  const liveFiles = useMemo(() => new Set(planUploadItems(q.pendingFiles).chunkUnits
    .filter(unit => unit.kind === 'live').flatMap(unit => unit.files)), [q.pendingFiles]);
  const activeCount = q.pendingFiles.length - q.heldFiles.size;

  const blockDismiss = localCleanupExecuting || q.localStarting;
  const handleClose = () => {
    if (blockDismiss) return;
    if (q.uploading || isLocalRunning) {
      onBackgroundMinimize?.();
    } else {
      // User already saw the finished result inside the modal; don't pop up a stale floating pill on close.
      q.setFloatingDismissed(true);
    }
    onClose();
  };

  if (!open) return null;

  const commitTagDraft = (rawInput: string) => {
    const parts = rawInput
      .split(/[,，\n]+/)
      .map((s) => s.trim().replace(/^\/+|\/+$/g, ''))
      .filter(Boolean);
    if (!parts.length) return;
    q.setAssignTagPaths((prev) => Array.from(new Set([...prev, ...parts])).slice(0, 20));
    setTagDraft('');
  };

  const handleUploadSubmit = () => {
    const target = parseFolderKey(targetKey);
    if (!target || !validTarget || pendingDrop || q.pendingFiles.length === 0 || q.uploading) return;
    void q.startUpload(target);
  };

  const handleResumeUpload = () => {
    const target = parseFolderKey(targetKey);
    if (q.uploading || !validTarget || !target) return;
    void q.resumeUpload(target);
  };

  const handleRetryFailed = () => {
    const target = parseFolderKey(targetKey);
    if (!target || !validTarget || q.uploading || q.failedItems.length === 0) return;
    void q.retryFailed(target);
  };

  const skippedFiles = (count: number, names: string[] = []) => count > 0 && (
    <details className="text-amber-700 dark:text-amber-300 text-[11px]">
      <summary className="cursor-pointer select-none">
        跳过 {count} 个不支持的文件或目录{count > names.length && names.length > 0 ? `（列出前 ${names.length} 个）` : ''}
      </summary>
      <ul className="mt-1 max-h-32 overflow-y-auto pl-3 list-disc space-y-0.5">
        {names.map((name, i) => <li key={i} className="truncate">{name}</li>)}
      </ul>
    </details>
  );

  const renderResultCard = (res: ImportResult, savedBytes = 0, navTarget?: ActiveFolderSelection | null, cancelled = false) => (
    <Notice tone={cancelled || res.errorCount ? 'warn' : 'success'} className="rounded-2xl p-4 space-y-2.5">
      <div className="flex items-center gap-2 font-semibold">
        {cancelled || res.errorCount ? <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" /> : <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />}
        {cancelled ? '导入已提前停止' : res.errorCount ? '导入已完成（存在异常项）' : '导入完成'}，新增 {res.importedCount} 项（{formatBytes(res.importedBytes)}），自动跳过重复 {res.duplicateCount} 项
      </div>
      {tab === 'upload' && savedBytes > 0 && (
        <div className="text-[11px] text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 shrink-0" />
          本地指纹预检已免传跳过重复文件，节省上传流量 {formatBytes(savedBytes)}
        </div>
      )}
      {res.importedCount > 0 && (onNavigateFolder || onNavigateInbox) && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {navTarget && onNavigateFolder && (
            <button
              type="button"
              onClick={() => { q.setFloatingDismissed(true); onNavigateFolder(navTarget.libraryId, navTarget.folderPath); }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-white dark:bg-zinc-900 border border-emerald-300 dark:border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 inline-flex items-center gap-1"
            >
              <FolderOpen className="w-3 h-3" />查看目标相册<ArrowRight className="w-3 h-3" />
            </button>
          )}
          {onNavigateInbox && (
            <button
              type="button"
              onClick={() => { q.setFloatingDismissed(true); onNavigateInbox(); }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1"
            >
              <Inbox className="w-3 h-3" />去待整理挑片
            </button>
          )}
        </div>
      )}
      {skippedFiles(res.skippedUnsupported, res.unsupportedFiles)}
      {res.duplicates.length > 0 && (
        <div className="space-y-1">
          <button type="button" onClick={() => setShowAllDups((v) => !v)} className="text-[11px] text-emerald-700 dark:text-emerald-300 underline">
            {showAllDups ? '收起已跳过重复文件列表' : `查看已跳过的 ${res.duplicates.length} 个重复文件位置`}
          </button>
          {showAllDups && (
            <UploadPage items={res.duplicates}>{(duplicates) => (
              <div className="max-h-36 overflow-y-auto rounded-xl bg-white/80 dark:bg-zinc-900/70 p-2 space-y-1 text-[11px]">
                {duplicates.map((d, i) => (
                  <div key={i} className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{d.filename}</span>
                    <span className="text-zinc-500 truncate">已存在于 [{d.existingLibrary}] {d.existingPath}</span>
                  </div>
                ))}
              </div>
            )}</UploadPage>
          )}
        </div>
      )}
      <AddDuplicatesToAlbum result={res} albums={flatAlbums} />
      {res.errors.length > 0 && (
        <UploadPage items={res.errors}>{(errors) => (
          <div className="text-[11px] text-rose-600 dark:text-rose-400 space-y-0.5 max-h-28 overflow-y-auto">
            {errors.map((m, i) => <div key={i}>{m}</div>)}
          </div>
        )}</UploadPage>
      )}
    </Notice>
  );

  const renderPostAssignPanel = (disabled: boolean) => (
    <details className="rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/40 px-3 py-2 text-xs">
      <summary className="cursor-pointer select-none font-medium text-zinc-700 dark:text-zinc-300 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5">
          <Tag className="w-3.5 h-3.5 text-indigo-500" />
          导入后自动归档与 AI 联动（可选）
          {(q.assignAlbumId || q.assignTagPaths.length > 0 || (isAdmin && q.autoIndexAi)) && (
            <span className="px-1.5 py-0.2 rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300 text-[10px]">
              已配置
            </span>
          )}
        </span>
      </summary>
      <div className="mt-3 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="同时加入虚拟精选集">
            <div className="flex items-center gap-1.5">
              <Album className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <select
                value={q.assignAlbumId ?? ''}
                disabled={disabled}
                onChange={(e) => q.setAssignAlbumId(e.target.value ? Number(e.target.value) : null)}
                className={INPUT_CLS}
              >
                <option value="">不加入精选集</option>
                {flatAlbums.map((a) => (
                  <option key={a.id} value={a.id}>{a.label}</option>
                ))}
              </select>
            </div>
          </Field>
          <Field label="同时打标签（回车或逗号添加）">
            <div className="flex gap-1.5">
              <input
                value={tagDraft}
                disabled={disabled}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ',') {
                    e.preventDefault();
                    commitTagDraft(tagDraft);
                  }
                }}
                onBlur={() => { if (tagDraft.trim()) commitTagDraft(tagDraft); }}
                placeholder="如 旅行/京都、家庭"
                className={INPUT_CLS}
              />
              {tagDraft.trim() && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => commitTagDraft(tagDraft)}
                  className="px-2.5 rounded-xl bg-indigo-600 text-white text-[11px] font-medium shrink-0"
                >
                  添加
                </button>
              )}
            </div>
          </Field>
        </div>

        {(q.assignTagPaths.length > 0 || tags.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {q.assignTagPaths.map((tp) => (
              <span
                key={tp}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-200 text-[11px]"
              >
                #{tp}
                {!disabled && (
                  <button
                    type="button"
                    aria-label={`移除标签 ${tp}`}
                    onClick={() => q.setAssignTagPaths((prev) => prev.filter((x) => x !== tp))}
                    className="hover:text-rose-600"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </span>
            ))}
            {!disabled && tags
              .filter((t) => !q.assignTagPaths.includes(t.path))
              .slice(0, 8)
              .map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => q.setAssignTagPaths((prev) => (prev.includes(t.path) ? prev : [...prev, t.path].slice(0, 20)))}
                  className="px-2 py-0.5 rounded-full border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:border-indigo-400 hover:text-indigo-600 dark:hover:text-indigo-300 text-[11px]"
                >
                  + {t.path}
                </button>
              ))}
          </div>
        )}

        {isAdmin && (
          <label className="flex items-center gap-2 cursor-pointer text-zinc-600 dark:text-zinc-300">
            <input
              type="checkbox"
              disabled={disabled}
              checked={q.autoIndexAi}
              onChange={(e) => q.setAutoIndexAi(e.target.checked)}
              className="accent-indigo-600"
            />
            <Cpu className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
            <span>导入完成后自动触发离线 AI 索引（OCR / 人脸 / 已缓存语义模型，遵循静默时段）</span>
          </label>
        )}
      </div>
    </details>
  );

  return (
    <ModalShell
      open={open}
      onClose={handleClose}
      onEscape={handleClose}
      disableClose={blockDismiss}
      ariaLabel="导入照片"
      title="上传与导入助手（自动精确查重）"
      subtitle="可先查重、预览归档路径，再开始上传。保持本页打开可在浏览相册时继续上传。"
      icon={<CopyCheck className="w-5 h-5 text-blue-500" />}
    >
      {folderTrees.length === 0 ? (
        <EmptyState
          className="p-8"
          icon={<HardDrive className="w-10 h-10" />}
          title="尚未设置本地图库根目录"
          subtitle={initialDrop ? '请先添加图库目录，关闭设置后可继续导入刚才拖入的文件。' : '请先添加一个图库目录用于存放导入的照片和相册文件夹'}
          action={isAdmin && <button type="button" onClick={() => { if (blockDismiss) return; if (!initialDrop) onClose(); onOpenSetup(); }} className={BTN_PRIMARY}>去添加图库目录</button>}
        />
      ) : (
        <>
          <UnderlineTabs
            value={tab}
            onChange={next => { if (!blockDismiss) setTab(next); }}
            tabs={[
              { id: 'upload', label: '上传文件', icon: <Upload className="w-3.5 h-3.5" /> },
              { id: 'local', label: '本地 / SD 卡', icon: <HardDrive className="w-3.5 h-3.5" />, hidden: !isAdmin },
              { id: 'history', label: '上传历史', icon: <History className="w-3.5 h-3.5" /> },
            ]}
          />

          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {tab !== 'history' && <fieldset disabled={q.uploading || isLocalRunning || localCleanupExecuting}>
              <Field label="导入到目标相册文件夹">
                {!validTarget && <Notice tone="warn">目标文件夹不可用，请选择其他文件夹或先解锁。</Notice>}
                <FolderSelect
                  options={flatOptions}
                  value={targetKey}
                  onChange={q.setChosenTargetKey}
                  onCreateSubfolder={async (sub) => {
                    const target = parseFolderKey(targetKey);
                    if (!target) return;
                    const setTabError = tab === 'local' ? q.setLocalError : q.setError;
                    setTabError(null);
                    try {
                      const res = await api.createFolderAlbum(target.libraryId, target.folderPath, sub);
                      q.setChosenTargetKey(formatFolderKey(res.libraryId, res.folderPath));
                      onImported();
                    } catch (err) {
                      setTabError((err as Error).message || '创建子相册失败');
                      throw err;
                    }
                  }}
                />
              </Field>
            </fieldset>}

            {tab === 'history' ? <TransferHistoryPanel isAdmin={isAdmin} /> : tab === 'upload' ? (
              <div className="space-y-4">
                {q.checkpoint && (
                  <Notice tone="info" className="space-y-2 text-xs">
                    <div>上次任务还有 {q.checkpoint.keys.length} 个文件。请重新选择原文件或文件夹，再恢复列表。浏览器仅保存最近一次任务的清单和设置，最长 24 小时。</div>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={BTN_SECONDARY} disabled={q.selecting || !q.pendingFiles.length} onClick={q.restoreSelection}>
                        匹配并恢复上次任务
                      </button>
                      <button type="button" className={BTN_SECONDARY} onClick={q.discardRecovery}>忽略上次任务</button>
                    </div>
                  </Notice>
                )}
                {q.checkpointError && <Notice tone="warn">浏览器暂时无法保存上传清单，请保持本页打开。</Notice>}
                <div
                  onDragOver={(e) => {
                    if (!isFileDrag(e.dataTransfer)) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = pendingDrop ? 'none' : 'copy';
                    setDragOver(!pendingDrop);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    if (pendingDrop || !isFileDrag(e.dataTransfer)) return;
                    q.setError(null);
                    setPendingDrop(captureFileDrop(e.dataTransfer));
                  }}
                  onClick={() => {
                    if (pendingDrop) return;
                    if (q.uploading || q.pendingFiles.length > 0) appendInputRef.current?.click();
                    else fileInputRef.current?.click();
                  }}
                  className={`rounded-2xl border-2 border-dashed p-5 sm:p-6 text-center transition-colors ${pendingDrop ? 'cursor-wait opacity-75' : 'cursor-pointer'} ${
                    dragOver ? 'border-blue-500 bg-blue-50/70 dark:bg-blue-950/30' : 'border-zinc-300 dark:border-zinc-700 hover:border-blue-400'
                  }`}
                >
                  <input
                    ref={fileInputRef}
                    disabled={!!pendingDrop || q.uploading}
                    type="file"
                    multiple
                    accept={IMPORT_FILE_ACCEPT}
                    className="hidden"
                    onChange={(e) => {
                      if (!e.target.files?.length) return;
                      q.addFiles(Array.from(e.target.files), { replace: true });
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={appendInputRef}
                    disabled={!!pendingDrop}
                    type="file"
                    multiple
                    accept={IMPORT_FILE_ACCEPT}
                    className="hidden"
                    onChange={(e) => {
                      if (!e.target.files?.length) return;
                      q.addFiles(Array.from(e.target.files));
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={folderInputRef}
                    disabled={!!pendingDrop}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (!e.target.files?.length) return;
                      q.addFiles(Array.from(e.target.files));
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={cameraInputRef}
                    disabled={!!pendingDrop}
                    type="file"
                    accept="image/*,video/*"
                    capture="environment"
                    className="hidden"
                    onChange={(e) => {
                      if (!e.target.files?.length) return;
                      q.addFiles(Array.from(e.target.files));
                      e.target.value = '';
                    }}
                  />
                  <FileUp className="w-7 h-7 text-blue-500 mx-auto mb-1.5" />
                  <div className="text-sm font-medium" role="status">
                    {pendingDrop
                      ? '正在读取拖入的文件…'
                      : q.uploading
                        ? '正在上传中 — 仍可点击、拖入或粘贴文件追加到后续队列'
                        : q.pendingFiles.length > 0
                          ? `待上传 ${q.pendingFiles.length} 个媒体文件（共 ${formatBytes(pendingSummary.totalBytes)}）`
                          : '点击选择照片/视频，拖入整个文件夹，或直接 Ctrl/⌘+V 粘贴截图'}
                  </div>
                  <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                    {q.uploading
                      ? '新追加的文件会在当前批次完成后自动衔接上传'
                      : q.pendingFiles.length > 0
                        ? '继续点击或拖入可追加文件（自动过滤重复与非媒体文件）'
                        : '支持实况照片配对预检、大视频并发续传、暂停恢复与后台运行'}
                  </div>
                </div>

                {!pendingDrop && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => folderInputRef.current?.click()}
                      className="hidden sm:inline-flex px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-medium items-center gap-1.5"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-blue-500" />
                      {q.uploading ? '追加整个文件夹到队列' : '选择整个文件夹'}
                    </button>
                    <button
                      type="button"
                      onClick={() => cameraInputRef.current?.click()}
                      className="sm:hidden px-3 py-1.5 rounded-xl border border-blue-200 dark:border-blue-500/40 bg-blue-50/70 dark:bg-blue-500/10 text-blue-700 dark:text-blue-300 font-medium inline-flex items-center gap-1.5"
                    >
                      <Camera className="w-3.5 h-3.5" />拍照 / 录像直传
                    </button>
                    {(q.uploading || q.pendingFiles.length > 0) && (
                      <button
                        type="button"
                        onClick={() => appendInputRef.current?.click()}
                        className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-medium inline-flex items-center gap-1"
                      >
                        <Plus className="w-3.5 h-3.5" />{q.uploading ? '追加到后续队列' : '追加文件'}
                      </button>
                    )}
                    {!q.uploading && q.pendingFiles.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
                        >
                          重新选择
                        </button>
                        <button
                          type="button"
                          onClick={q.clearPending}
                          className="px-2.5 py-1.5 rounded-xl text-zinc-500 hover:text-rose-600 dark:hover:text-rose-400"
                        >
                          清空列表
                        </button>
                      </>
                    )}
                  </div>
                )}

                {q.queuedFiles.length > 0 && (
                  <div className="rounded-xl border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/70 dark:bg-indigo-950/25 px-3 py-2 text-xs flex items-center justify-between gap-2">
                    <span className="text-indigo-800 dark:text-indigo-200 font-medium">
                      后续排队中：{q.queuedFiles.length} 个文件（{formatBytes(q.queuedFiles.reduce((s, f) => s + f.size, 0))}），当前上传完成后自动衔接
                    </span>
                    <button
                      type="button"
                      onClick={q.clearQueuedFiles}
                      className="text-[11px] text-indigo-600 dark:text-indigo-300 hover:text-rose-600 shrink-0"
                    >
                      清空排队
                    </button>
                  </div>
                )}

                {q.queuedFiles.length > 0 && (
                  <details className="text-xs">
                    <summary className="cursor-pointer">管理追加文件</summary>
                    <UploadPage items={q.queuedFiles}>{(waiting) => (
                      <ul className="mt-2 max-h-36 overflow-auto space-y-2">
                        {waiting.map((file, i) => (
                          <li key={i} className="flex gap-2">
                            <span className="flex-1 truncate">{sourceKey(file)}</span>
                            <button type="button" onClick={() => q.manageFile(file, 'first')}>置顶</button>
                            <button type="button" onClick={() => q.manageFile(file, 'remove')}>移除</button>
                          </li>
                        ))}
                      </ul>
                    )}</UploadPage>
                  </details>
                )}
                {q.selecting && <div className="text-xs text-zinc-500" role="status">正在核对同名文件的内容…</div>}
                {q.selectionHint && (
                  <div className="text-[11px] text-blue-700 dark:text-blue-300 bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/70 dark:border-blue-500/30 rounded-xl px-3 py-1.5">
                    {q.selectionHint}
                  </div>
                )}

                {q.pendingFiles.length > 0 && !q.uploading && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {pendingSummary.photoCount > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 tabular-nums">
                          照片 {pendingSummary.photoCount}
                        </span>
                      )}
                      {pendingSummary.livePairCount > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 tabular-nums">
                          实况 {pendingSummary.livePairCount} 对
                        </span>
                      )}
                      {pendingSummary.videoCount > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 tabular-nums">
                          视频 {pendingSummary.videoCount}
                        </span>
                      )}
                      {pendingSummary.rawCount > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-300 tabular-nums">
                          RAW {pendingSummary.rawCount}
                        </span>
                      )}
                    </div>

                    <details className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 px-3 py-2 text-xs" open={q.pendingFiles.length <= 10}>
                      <summary className="cursor-pointer font-medium text-zinc-700 dark:text-zinc-300 select-none">
                        待传列表（{q.pendingFiles.length} 项）
                      </summary>
                      <UploadPage items={q.pendingFiles}>{(visiblePending, offset) => (
                        <ul className="mt-2 max-h-44 overflow-y-auto divide-y divide-zinc-200/70 dark:divide-zinc-800">
                          {visiblePending.map((f, idx) => {
                            const key = sourceKey(f);
                            const isLive = liveFiles.has(f);
                            const held = q.heldFiles.has(f);
                            const relDir = extractRelativeDir(key);
                            return (
                              <li key={`${key}-${f.size}-${offset + idx}`} className="py-1.5 flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  <PendingFileThumb file={f} previewAllowed={idx < 24} />
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span className="truncate text-zinc-700 dark:text-zinc-200 font-medium">{f.name}</span>
                                      {held && <span className="text-amber-600 shrink-0">已暂停</span>}
                                      {isLive && (
                                        <span className="px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px] shrink-0">
                                          实况
                                        </span>
                                      )}
                                    </div>
                                    {relDir && <div className="text-[10px] text-zinc-400 truncate font-mono">{relDir}/</div>}
                                    {relDir === null && q.structureMode === 'preserve' && (
                                      <div className="text-[11px] text-amber-600">目录名称无效或超过 16 层，将保留在失败列表</div>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  <span className="text-[11px] text-zinc-400 tabular-nums">{formatBytes(f.size)}</span>
                                  <button type="button" title="优先上传" aria-label={`置顶 ${f.name}`}
                                    disabled={offset + idx === 0 || q.selecting} onClick={() => q.manageFile(f, 'first')} className="p-1 disabled:opacity-30">
                                    <ArrowUpToLine className="size-3.5" />
                                  </button>
                                  <button type="button" title={held ? '恢复此项' : '暂停此项'} aria-label={`${held ? '恢复' : '暂停'} ${f.name}`}
                                    disabled={q.selecting} onClick={() => q.manageFile(f, 'hold')} className="p-1">
                                    {held ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={q.selecting}
                                    aria-label={`移除 ${f.name}`}
                                    onClick={() => q.manageFile(f, 'remove')}
                                    className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-400 hover:text-rose-500"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}</UploadPage>
                    </details>
                  </div>
                )}

                {!q.lastOutcome && skippedFiles(q.skippedUnsupported.length, q.skippedUnsupported.slice(0, 100))}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <Field label="导入后的文件夹整理方式（自动记忆）">
                    <select
                      value={q.structureMode}
                      disabled={q.uploading}
                      onChange={(e) => q.setStructureMode(e.target.value as IngestStructureMode)}
                      className={INPUT_CLS}
                    >
                      <option value="flat">直接放入所选相册文件夹</option>
                      <option value="preserve">
                        保留拖入/所选文件夹的子目录层级{q.hasSubdirectoriesInPending ? '（检测到子目录）' : ''}
                      </option>
                      <option value="by_month">按拍摄年月自动建子目录 (YYYY/YYYY-MM)</option>
                    </select>
                  </Field>
                  <div className="flex items-end pb-1.5">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={q.uploading}
                        checked={q.skipDuplicates}
                        onChange={(e) => q.setSkipDuplicates(e.target.checked)}
                      />
                      <span>自动查重并免传跳过重复文件（含实况，推荐）</span>
                    </label>
                  </div>
                </div>

                <Field label="目标已有同名文件时">
                  <select className={INPUT_CLS} disabled={q.uploading} value={q.holdNameConflicts ? 'hold' : 'rename'}
                    onChange={e => q.setHoldNameConflicts(e.target.value === 'hold')}>
                    <option value="rename">自动改名，保留两份</option>
                    <option value="hold">保留原文件，新文件留在失败列表待处理</option>
                  </select>
                </Field>
                {renderPostAssignPanel(q.uploading)}
                {!q.uploading && targetOption && q.pendingFiles.length > 0 && <UploadReview folder={targetOption} albums={flatAlbums} />}

                {q.paused && !q.uploading && activeCount > 0 && (
                  <Notice tone="info" className="rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Pause className="w-4 h-4 text-blue-600 shrink-0" />
                      <span>上传已暂停。继续时将核对服务器保留的分片，已过期的部分需要重新上传。</span>
                    </div>
                    <button
                      type="button"
                      disabled={!validTarget || q.selecting || !activeCount}
                      onClick={handleResumeUpload}
                      className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1"
                    >
                      <Play className="w-3.5 h-3.5" />继续断点续传
                    </button>
                  </Notice>
                )}

                {q.uploading && q.progress && (
                  <div className="rounded-2xl border border-blue-200 dark:border-blue-500/30 bg-blue-50/50 dark:bg-blue-950/20 p-3.5 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2 text-blue-700 dark:text-blue-300 font-medium">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="px-1.5 py-0.5 rounded-md bg-blue-600 text-white text-[10px] shrink-0">
                          {PHASE_LABELS[q.progress.phase]}
                        </span>
                        <span className="truncate">{q.progress.detail}</span>
                      </div>
                      <span className="tabular-nums shrink-0">{q.progress.percent}%</span>
                    </div>
                    <div className="h-2 rounded-full bg-blue-200/70 dark:bg-zinc-800 overflow-hidden">
                      <div
                        className="h-full bg-blue-600 transition-all duration-200"
                        style={{ width: `${q.progress.percent}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                      <div className="flex items-center gap-3">
                        {q.progress.bytesPerSec > 1024 && <span>{formatBytes(q.progress.bytesPerSec)}/s</span>}
                        {q.progress.etaSeconds !== null && <span>剩余 {formatEta(q.progress.etaSeconds)}</span>}
                        {q.progress.skippedPrecheckCount > 0 && (
                          <span className="text-emerald-600 dark:text-emerald-400">
                            免传 {q.progress.skippedPrecheckCount} 项（省 {formatBytes(q.progress.skippedPrecheckBytes)}）
                          </span>
                        )}
                      </div>
                      {q.progress.failedCount > 0 && (
                        <span className="text-amber-600 dark:text-amber-400">已跳过异常 {q.progress.failedCount} 项</span>
                      )}
                    </div>
                  </div>
                )}

                {q.lastOutcome && !q.uploading && !q.paused && renderResultCard(q.lastOutcome.result, q.lastOutcome.precheckSavedBytes, q.lastTarget, q.lastOutcome.aborted || !!q.lastOutcome.fatalError)}

                {!q.uploading && q.failedItems.length > 0 && (
                  <div className="rounded-2xl border border-amber-300 dark:border-amber-500/40 bg-amber-50/70 dark:bg-amber-950/20 p-3.5 space-y-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                        有 {q.failedItems.length} 项失败或缺少回执
                      </div>
                      <button
                        type="button"
                        disabled={!validTarget || q.selecting}
                        onClick={handleRetryFailed}
                        className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-medium inline-flex items-center gap-1"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />仅重试失败的 {q.failedItems.length} 项
                      </button>
                    </div>
                    <UploadPage items={q.failedItems}>{(failures) => (
                      <ul className="max-h-32 overflow-y-auto space-y-1 text-[11px] text-amber-800 dark:text-amber-300">
                        {failures.map((it, i) => (
                          <li key={`${it.id}-${i}`} className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium">{it.label}</span>
                            <span className="text-rose-600 dark:text-rose-400 truncate" title={it.error}>{it.error}</span>
                            <button type="button" disabled={!targetOption || q.selecting || it.files.some(file => q.heldFiles.has(file))}
                              className="shrink-0 text-blue-600 dark:text-blue-400 disabled:opacity-40"
                              onClick={() => { if (targetOption) void q.retryFailed({ libraryId: targetOption.libraryId, folderPath: targetOption.folderPath }, it); }}>
                              单项重试
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}</UploadPage>
                  </div>
                )}

                <Notice tone="error">{q.error}</Notice>

                <div className="flex flex-wrap justify-end gap-2">
                  {q.uploading ? (
                    <>
                      {q.chunkTask && (
                        <button type="button" onClick={q.chunkTask.pause} title={`暂停 ${q.chunkTask.label}`} className={BTN_SECONDARY}>
                          仅暂停当前项
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={q.pauseUpload}
                        className="px-3.5 py-2 rounded-xl text-xs font-medium border border-amber-300 dark:border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 inline-flex items-center gap-1.5"
                      >
                        <Pause className="w-3.5 h-3.5" />暂停（保留断点）
                      </button>
                      <button
                        type="button"
                        onClick={q.cancelUpload}
                        className="px-3.5 py-2 rounded-xl text-xs font-medium border border-rose-300 dark:border-rose-500/40 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 inline-flex items-center gap-1.5"
                      >
                        <StopCircle className="w-3.5 h-3.5" />停止并清理
                      </button>
                      <button
                        type="button"
                        onClick={handleClose}
                        className={`${BTN_PRIMARY} px-4 inline-flex items-center gap-1.5`}
                      >
                        <Minimize2 className="w-3.5 h-3.5" />最小化到后台
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" disabled={blockDismiss} onClick={handleClose} className={BTN_SECONDARY}>关闭</button>
                      {q.paused && q.pendingFiles.length > 0 ? (
                        <button
                          type="button"
                          disabled={!!pendingDrop || !validTarget || q.selecting || !activeCount}
                          onClick={handleResumeUpload}
                          className={`${BTN_PRIMARY} px-5 inline-flex items-center gap-1.5`}
                        >
                          <Play className="w-3.5 h-3.5" />继续上传 ({activeCount})
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!!pendingDrop || !validTarget || q.selecting || !activeCount}
                          onClick={handleUploadSubmit}
                          className={`${BTN_PRIMARY} px-5`}
                        >
                          {q.skipDuplicates ? '查重并导入' : '开始导入'}{activeCount ? ` (${activeCount})` : ''}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <fieldset disabled={isLocalRunning || localCleanupExecuting}>
                  <Field label="选择要导入的来源文件夹（如 SD 卡、微信导出目录、旧硬盘）">
                    <HostDirBrowser
                      browse={browse}
                      onNavigate={(p) => { clearPreview(); void loadDir(p); }}
                      pathValue={sourcePath}
                      onPathChange={(next) => { clearPreview(); setSourcePath(next); }}
                      folderIconClass="w-3.5 h-3.5 text-blue-500"
                      listMaxHeightClass="max-h-36"
                    />
                  </Field>
                </fieldset>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <Field label="导入后的文件夹整理方式">
                    <select
                      value={localStructureMode}
                      disabled={isLocalRunning}
                      onChange={(e) => setLocalStructureMode(e.target.value as IngestStructureMode)}
                      className={INPUT_CLS}
                    >
                      <option value="flat">直接放入所选相册文件夹</option>
                      <option value="preserve">保留源目录的子文件夹层级</option>
                      <option value="by_month">按拍摄年月自动分目录 (YYYY/YYYY-MM)</option>
                    </select>
                  </Field>
                  <Field label="文件传输方式">
                    <select
                      value={transferMode}
                      disabled={isLocalRunning}
                      onChange={(e) => setTransferMode(e.target.value as 'copy' | 'move')}
                      className={INPUT_CLS}
                    >
                      <option value="copy">复制导入（保留源文件，安全）</option>
                      <option value="move">移动导入（从源目录移入相册）</option>
                    </select>
                  </Field>
                </div>

                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isLocalRunning}
                    checked={q.skipDuplicates}
                    onChange={(e) => q.setSkipDuplicates(e.target.checked)}
                  />
                  导入时自动跳过已重复的文件
                </label>

                {transferMode === 'move' && q.skipDuplicates && (
                  <Field label="移动导入遇到重复文件时">
                    <select
                      value={localDuplicateAction}
                      disabled={isLocalRunning}
                      onChange={(e) => setLocalDuplicateAction(e.target.value as IngestDuplicateAction)}
                      className={INPUT_CLS}
                    >
                      <option value="keep">保留在源目录（稍后可手动核验清理）</option>
                      <option value="trash">核验图库副本后移入系统废纸篓</option>
                    </select>
                  </Field>
                )}

                {renderPostAssignPanel(isLocalRunning)}

                {preview && (
                  <Notice tone="info" className="rounded-2xl p-4 space-y-2">
                    <div className="font-semibold text-blue-950 dark:text-blue-200">查重扫描结果：共发现 {preview.totalFiles} 个媒体文件</div>
                    <div className="flex flex-wrap gap-4">
                      <span className="text-emerald-700 dark:text-emerald-300 font-medium">全新文件：{preview.newFilesCount} 项（{formatBytes(preview.newFilesBytes)}）</span>
                      <span className="text-amber-700 dark:text-amber-300 font-medium">已重复文件：{preview.duplicateCount} 项（可省 {formatBytes(preview.duplicateBytes)}）</span>
                    </div>
                    {skippedFiles(preview.unsupportedCount, preview.unsupportedFiles)}
                    {!!preview.errors?.length && <div className="text-rose-600">来源未读取完整{preview.errors.map((m, i) => <div key={i}>{m}</div>)}</div>}
                    {preview.duplicates.length > 0 && (
                      <div className="max-h-32 overflow-y-auto rounded-xl bg-white/80 dark:bg-zinc-900/70 p-2 space-y-1 text-[11px]">
                        {preview.duplicates.map((d, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium">{d.sourcePath || d.filename}</span>
                            <span className="text-zinc-500 truncate">重复 → [{d.existingLibrary}] {d.existingPath}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </Notice>
                )}

                {q.localStarting && <p role="status" className="text-xs">正在启动本地导入…</p>}
                {q.localReconnecting && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">暂时无法获取进度，正在重新连接…</p>}
                {q.localJob && q.localJob.status === 'running' && (
                  <div className="rounded-2xl border border-blue-200 dark:border-blue-500/30 bg-blue-50/50 dark:bg-blue-950/20 p-3.5 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2 text-blue-700 dark:text-blue-300 font-medium">
                      <span className="flex items-center gap-1.5 truncate">
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                        {q.localCancelling
                          ? '正在安全停止（等待当前文件写入完成）…'
                          : q.localJob.phase === 'discovering'
                            ? '正在扫描目录并识别实况照片…'
                            : `正在本地查重导入 (${q.localJob.processed}/${q.localJob.total})`}
                      </span>
                      <span className="tabular-nums shrink-0">
                        {q.localJob.total > 0 ? Math.min(99, Math.round((q.localJob.processed / q.localJob.total) * 100)) : 5}%
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-blue-200/70 dark:bg-zinc-800 overflow-hidden">
                      <div
                        className="h-full bg-blue-600 transition-all duration-200"
                        style={{
                          width: `${q.localJob.total > 0 ? Math.min(99, Math.round((q.localJob.processed / q.localJob.total) * 100)) : 5}%`,
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span className="truncate">{q.localJob.currentFile || '准备中…'}</span>
                      <span className="tabular-nums shrink-0">
                        新增 {q.localJob.importedCount} · 重复 {q.localJob.duplicateCount}
                        {q.localJob.importedBytes > 0 ? ` · ${formatBytes(q.localJob.importedBytes)}` : ''}
                      </span>
                    </div>
                  </div>
                )}

                {(q.localJob?.status === 'completed' || q.localJob?.status === 'cancelled') && q.localJob.result &&
                  renderResultCard(q.localJob.result, 0, q.localTarget, q.localJob.status === 'cancelled')}
                {localCleanupOpen && !isLocalRunning && (
                  <SourceCleanupPanel
                    title="源目录备份后安全核验与清理"
                    preview={localCleanupPreview}
                    loading={localCleanupLoading}
                    executing={localCleanupExecuting}
                    error={localCleanupError}
                    result={localCleanupResult}
                    onInspect={() => void inspectLocalCleanup()}
                    onExecute={(opts) => void runLocalCleanup(opts)}
                    onClose={clearLocalCleanup}
                  />
                )}
                <Notice tone="error">{q.localError}</Notice>

                <div className="flex flex-wrap justify-end gap-2">
                  {q.localJob?.status === 'running' ? (
                    <>
                      <button
                        type="button"
                        disabled={q.localCancelling}
                        onClick={() => void q.cancelLocalImportJob()}
                        className="px-3.5 py-2 rounded-xl text-xs font-medium border border-rose-300 dark:border-rose-500/40 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50 inline-flex items-center gap-1.5"
                      >
                        <StopCircle className="w-3.5 h-3.5" />{q.localCancelling ? '正在停止…' : '停止导入'}
                      </button>
                      <button type="button" onClick={handleClose} className={`${BTN_PRIMARY} px-4 inline-flex items-center gap-1.5`}>
                        <Minimize2 className="w-3.5 h-3.5" />最小化到后台
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" disabled={blockDismiss} onClick={handleClose} className={BTN_SECONDARY}>关闭</button>
                      <button
                        type="button"
                        disabled={q.localStarting || browsing || previewing || localCleanupExecuting || !sourcePath.trim()}
                        onClick={() => {
                          if (localCleanupOpen) clearLocalCleanup();
                          else void inspectLocalCleanup();
                        }}
                        className="px-3.5 py-2 rounded-xl text-xs font-medium border border-emerald-500 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 disabled:opacity-50 flex items-center gap-1.5"
                      >
                        <Sparkles className="w-3.5 h-3.5" />核验并清理源目录
                      </button>
                      <button
                        type="button"
                        disabled={q.localStarting || browsing || previewing || localCleanupExecuting || !sourcePath.trim()}
                        onClick={async () => {
                          if (!sourcePath.trim()) return;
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
                        }}
                        className="px-4 py-2 rounded-xl text-xs font-medium border border-blue-500 text-blue-600 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/40 flex items-center gap-1.5"
                      >
                        <SearchCheck className="w-3.5 h-3.5" />{previewing ? '正在扫描查重...' : '第 1 步：扫描并查重'}
                      </button>
                      <button
                        type="button"
                        disabled={q.localStarting || browsing || previewing || localCleanupExecuting || !validTarget || !sourcePath.trim()}
                        onClick={() => {
                          const target = parseFolderKey(targetKey);
                          if (!target || !validTarget || !sourcePath.trim()) return;
                          clearLocalCleanup();
                          void q.startLocalImportJob({
                            sourcePath: sourcePath.trim(),
                            targetLibraryId: target.libraryId,
                            targetFolderPath: target.folderPath,
                            structureMode: localStructureMode,
                            transferMode,
                            skipDuplicates: q.skipDuplicates,
                            duplicateAction: transferMode === 'move' ? localDuplicateAction : 'keep',
                            albumId: q.assignAlbumId,
                            tagPaths: q.assignTagPaths,
                            autoIndexAi: isAdmin && q.autoIndexAi,
                          });
                        }}
                        className={`${BTN_PRIMARY} px-5`}
                      >
                        第 2 步：确认导入
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </ModalShell>
  );
};
