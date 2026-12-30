import React from 'react';
import { useUploadProgress } from '../context/UploadQueueContext';
import { formatBytes } from '../lib/format';
import { type UploadPhase } from '../lib/uploadEngine';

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

export const UploadProgressBanner: React.FC = () => {
  const progress = useUploadProgress();
  if (!progress) return null;
  return (
    <div className="rounded-2xl border border-[var(--lumina-accent-border)] bg-[var(--lumina-accent-soft)] p-3.5 space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2 text-[var(--lumina-accent-text)] font-medium">
        <div className="flex items-center gap-2 min-w-0">
          <span className="px-1.5 py-0.5 rounded-md bg-[var(--lumina-accent)] text-white text-[10px] shrink-0">
            {PHASE_LABELS[progress.phase]}
          </span>
          <span className="truncate">{progress.detail}</span>
        </div>
        <span className="tabular-nums shrink-0">{progress.percent}%</span>
      </div>
      <div className="h-2 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
        <div
          className="h-full bg-[var(--lumina-accent)] transition-all duration-200"
          style={{ width: `${progress.percent}%` }}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-600 dark:text-zinc-300 tabular-nums">
        <div className="flex items-center gap-3">
          {progress.bytesPerSec > 1024 && <span>{formatBytes(progress.bytesPerSec)}/s</span>}
          {progress.etaSeconds !== null && <span>剩余 {formatEta(progress.etaSeconds)}</span>}
          {progress.skippedPrecheckCount > 0 && (
            <span className="text-emerald-600 dark:text-emerald-400">
              免传 {progress.skippedPrecheckCount} 项（省{' '}
              {formatBytes(progress.skippedPrecheckBytes)}）
            </span>
          )}
        </div>
        {progress.failedCount > 0 && (
          <span className="text-amber-600 dark:text-amber-400">
            已跳过异常 {progress.failedCount} 项
          </span>
        )}
      </div>
    </div>
  );
};
