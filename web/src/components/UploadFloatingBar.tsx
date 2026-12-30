import React from 'react';
import {
  AlertTriangle, CheckCircle2, HardDrive, Loader2, Maximize2, Pause, Play, StopCircle, X,
} from 'lucide-react';
import { useOverlay } from '../context/OverlayContext';
import { useUploadProgress, useUploadQueue } from '../context/UploadQueueContext';
import { formatBytes } from '../lib/format';

const narrowQuery = '(width < 30rem)';
function subscribeNarrow(notify: () => void) {
  const query = window.matchMedia(narrowQuery);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `约 ${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `约 ${m} 分 ${s} 秒` : `约 ${m} 分钟`;
}

export const UploadFloatingBar: React.FC = () => {
  const ov = useOverlay();
  const q = useUploadQueue();
  const progress = useUploadProgress();

  // Hide when ImportModal is visible
  const narrow = React.useSyncExternalStore(subscribeNarrow, () => window.matchMedia(narrowQuery).matches);
  if (ov.importModal && !ov.settingsTab) return null;

  const isLocalRunning = q.localJob?.status === 'running';
  const isPaused = !q.uploading && q.paused && q.pendingFiles.length > 0;
  const hasFailed = !q.uploading && !isPaused && !q.floatingDismissed && (
    q.failedItems.length > 0 || Boolean(q.lastOutcome?.fatalError)
  );
  const hasRecentDone = !q.uploading && !isPaused && !isLocalRunning && !q.floatingDismissed &&
    Boolean(q.lastOutcome && !q.lastOutcome.aborted && !q.lastOutcome.fatalError);

  const openModal = () => ov.openImport();

  if (narrow) {
    const badge = q.uploading && progress ? `上传 ${progress.percent}%`
      : isLocalRunning ? '正在导入' : !q.floatingDismissed && q.checkpoint ? '恢复上传'
      : isPaused ? '上传已暂停' : hasFailed ? '上传失败' : hasRecentDone ? '导入完成' : null;
    if (!badge) return null;
    const toneCls = hasFailed
      ? 'bg-rose-600 text-white'
      : isPaused
        ? 'bg-amber-600 text-white'
        : 'bg-[var(--lumina-accent)] text-white';
    return <div className={`upload-indicator lumina-popover-in flex items-center rounded-full shadow-lg text-xs ${toneCls}`}>
      <button type="button" onClick={openModal} className="min-h-11 px-3.5 font-medium" aria-label={`${badge}，展开导入详情`}>
        {badge}
      </button>
      {!q.uploading && !isLocalRunning && !isPaused && (
        <button type="button" onClick={() => q.setFloatingDismissed(true)} aria-label="关闭上传提示" className="size-11 grid place-items-center"><X className="size-4" /></button>
      )}
    </div>;
  }

  if (q.checkpoint && !q.uploading && !q.floatingDismissed && !isLocalRunning) {
    return (
      <div className="upload-indicator lumina-popover-in rounded-2xl bg-[var(--lumina-surface)]/95 backdrop-blur-xl shadow-xl border border-[var(--lumina-accent-border)] p-3 flex gap-3 items-center text-xs">
        <button type="button" className="text-[var(--lumina-accent-text)] font-medium hover:underline" onClick={openModal}>
          上次有 {q.checkpoint.keys.length} 个文件待传 · 重新选择并恢复
        </button>
        <button type="button" aria-label="关闭恢复提示" onClick={() => q.setFloatingDismissed(true)} className="size-8 grid place-items-center rounded-lg hover:bg-[var(--lumina-surface-muted)]"><X className="size-3.5" /></button>
      </div>
    );
  }

  if (q.uploading && progress) {
    const speed = progress.bytesPerSec > 1024 ? `${formatBytes(progress.bytesPerSec)}/s` : '';
    const eta = formatEta(progress.etaSeconds);
    return (
      <div
        role="status"
        aria-live="polite"
        className="upload-indicator lumina-popover-in w-84 rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)]/95 backdrop-blur-xl shadow-2xl p-3 space-y-2 text-xs"
      >
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={openModal} className="flex items-center gap-2 min-w-0 text-left flex-1">
            <Loader2 className="w-4 h-4 text-[var(--lumina-accent-text)] motion-safe:animate-spin shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">{progress.detail}</div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-2 tabular-nums flex-wrap">
                <span>{progress.percent}%</span>
                {speed && <span>{speed}</span>}
                {eta && <span>剩余 {eta}</span>}
                {q.queuedFiles.length > 0 && (
                  <span className="text-[var(--lumina-accent-text)]">+{q.queuedFiles.length} 排队</span>
                )}
              </div>
            </div>
          </button>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={q.pauseUpload}
              aria-label="暂停上传" title="暂停上传（保留已传分片，可随时续传）"
              className="size-9 sm:size-7 grid place-items-center rounded-lg hover:bg-amber-50 dark:hover:bg-amber-950/40 text-zinc-500 hover:text-amber-600"
            >
              <Pause className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={openModal}
              aria-label="展开导入详情" title="展开导入详情"
              className="size-9 sm:size-7 grid place-items-center rounded-lg hover:bg-[var(--lumina-surface-muted)] text-zinc-500"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={q.cancelUpload}
              aria-label="停止上传并清理临时分片" title="停止上传并清理临时分片"
              className="size-9 sm:size-7 grid place-items-center rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/40 text-zinc-400 hover:text-rose-600"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
        <div className="h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-[var(--lumina-accent)] to-teal-400 transition-all duration-200"
            style={{ width: `${progress.percent}%` }}
          />
        </div>
      </div>
    );
  }

  if (isPaused) {
    return (
      <div
        role="status"
        className="upload-indicator lumina-popover-in w-80 rounded-2xl border border-[var(--lumina-accent-border)] bg-[var(--lumina-surface)]/95 backdrop-blur-xl shadow-2xl p-3 flex items-center justify-between gap-2 text-xs"
      >
        <button type="button" onClick={openModal} className="flex items-center gap-2 min-w-0 text-left flex-1">
          <Pause className="w-4 h-4 text-[var(--lumina-accent-text)] shrink-0" />
          <div className="min-w-0">
            <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
              上传已暂停 · 剩余 {q.pendingFiles.length} 项
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {q.heldFiles.size === q.pendingFiles.length ? '点击展开，选择要恢复的文件' : '继续时将核对已上传的分片'}
            </div>
          </div>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => { if (q.heldFiles.size === q.pendingFiles.length) openModal(); else void q.resumeUpload(); }}
            aria-label="继续断点续传" title="继续断点续传"
            className="px-2.5 py-1 rounded-lg bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white font-medium inline-flex items-center gap-1 transition-colors"
          >
            <Play className="w-3 h-3" />继续
          </button>
          <button
            type="button"
            onClick={q.clearPending}
            aria-label="清空队列" title="清空队列"
            className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400 hover:text-rose-500"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  if (isLocalRunning && q.localJob) {
    const pct = q.localJob.total > 0 ? Math.min(99, Math.round((q.localJob.processed / q.localJob.total) * 100)) : 5;
    return (
      <div
        role="status"
        aria-live="polite"
        className="upload-indicator lumina-popover-in w-80 rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)]/95 backdrop-blur-xl shadow-2xl p-3 space-y-2 text-xs"
      >
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={openModal} className="flex items-center gap-2 min-w-0 text-left flex-1">
            <HardDrive className="w-4 h-4 text-[var(--lumina-accent-text)] animate-pulse shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
                {q.localCancelling
                  ? '正在停止本地导入…'
                  : q.localJob.phase === 'discovering'
                    ? '正在扫描本地导入目录…'
                    : `本地导入中 (${q.localJob.processed}/${q.localJob.total})`}
              </div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                {q.localReconnecting ? '暂时无法获取进度，正在重新连接…' :
                  q.localJob.currentFile || `新增 ${q.localJob.importedCount} · 重复 ${q.localJob.duplicateCount}`}
              </div>
            </div>
            <span className="tabular-nums font-medium text-[var(--lumina-accent-text)]">{pct}%</span>
          </button>
          <button
            type="button"
            disabled={q.localCancelling}
            onClick={() => void q.cancelLocalImportJob()}
            aria-label="停止本地导入" title="停止本地导入"
            className="p-1.5 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/40 text-zinc-400 hover:text-rose-600 disabled:opacity-40 shrink-0"
          >
            <StopCircle className="w-3.5 h-3.5" />
          </button>
        </div>
        <div className="h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
          <div className="h-full bg-gradient-to-r from-[var(--lumina-accent)] to-teal-400 transition-all duration-200" style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  }

  if (hasFailed) {
    return (
      <div
        role="status"
        className="upload-indicator w-80 rounded-2xl border border-amber-300 dark:border-amber-500/40 bg-amber-50/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-2xl p-3 flex items-center justify-between gap-2 text-xs"
      >
        <button type="button" onClick={openModal} className="flex items-center gap-2 min-w-0 text-left flex-1">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
          <div className="min-w-0">
            <div className="font-medium text-amber-950 dark:text-amber-200 truncate">
              {q.lastOutcome?.fatalError || `有 ${q.failedItems.length} 项上传失败`}
            </div>
            <div className="text-[11px] text-amber-700 dark:text-amber-300/80">点击展开查看详情</div>
          </div>
        </button>
        <button
          type="button"
          onClick={() => q.setFloatingDismissed(true)}
          aria-label="关闭提示"
          className="p-1 rounded-lg hover:bg-amber-200/50 dark:hover:bg-zinc-800 text-amber-700 dark:text-zinc-400"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  if (hasRecentDone && q.lastOutcome) {
    const r = q.lastOutcome.result;
    return (
      <div
        role="status"
        className="upload-indicator w-80 rounded-2xl border border-emerald-200 dark:border-emerald-500/40 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-2xl p-3 flex items-center justify-between gap-2 text-xs"
      >
        <button type="button" onClick={openModal} className="flex items-center gap-2 min-w-0 text-left flex-1">
          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
          <div className="min-w-0">
            <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
              导入完成：新增 {r.importedCount} 项
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
              {r.duplicateCount > 0 ? `已跳过重复 ${r.duplicateCount} 项` : `共 ${formatBytes(r.importedBytes)}`} · 点击查看详情
            </div>
          </div>
        </button>
        <button
          type="button"
          onClick={() => q.setFloatingDismissed(true)}
          aria-label="关闭提示"
          className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  return null;
};
