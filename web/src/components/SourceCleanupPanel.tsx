import { useConfirm } from './shared/Confirmation';
import React, { useEffect, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Loader2, RefreshCw, ShieldCheck, Trash2, X,
} from 'lucide-react';
import {
  formatCleanupResult, hasSelectedCleanupWork, summarizeCleanupPreview, type CleanupSelection,
} from '../lib/backupCleanup';
import { formatBytes } from '../lib/format';
import type { SourceCleanupPreview, SourceCleanupResult } from '../lib/types';
import { Notice } from './shared/ui';

export const SourceCleanupPanel: React.FC<{
  title?: string;
  preview: SourceCleanupPreview | null;
  loading: boolean;
  executing: boolean;
  error: string | null;
  result: SourceCleanupResult | null;
  onInspect: () => void;
  onExecute: (opts: CleanupSelection) => void;
  onClose: () => void;
}> = ({
  title = '备份后安全核验与清理',
  preview,
  loading,
  executing,
  error,
  result,
  onInspect,
  onExecute,
  onClose,
}) => {
  const ask = useConfirm(preview);
  const [opts, setOpts] = useState<CleanupSelection>({
    cleanDuplicates: true,
    cleanRetained: true,
    pruneEmptyDirs: true,
  });

  useEffect(() => {
    if (!preview) return;
    setOpts(summarizeCleanupPreview(preview).defaultOptions);
  }, [preview]);

  const summary = preview ? summarizeCleanupPreview(preview) : null;
  const canRun = Boolean(preview?.planId && !loading && !executing && hasSelectedCleanupWork(preview, opts));

  const handleConfirm = async () => {
    if (!preview || !canRun) return;
    const actions: string[] = [];
    if (opts.cleanDuplicates && preview.verifiedDuplicateCount > 0) {
      actions.push(`将 ${preview.verifiedDuplicateCount} 项已在图库 SHA-256 核验完整的原片（${formatBytes(preview.verifiedDuplicateBytes)}）移入系统废纸篓`);
    }
    if (opts.cleanRetained && preview.verifiedRetainedCount > 0) {
      actions.push(`永久删除 ${preview.verifiedRetainedCount} 项已核验的转移留底（${formatBytes(preview.verifiedRetainedBytes)}）`);
    }
    if (opts.pruneEmptyDirs && preview.emptyDirCount > 0) {
      actions.push(`移除 ${preview.emptyDirCount} 个空子目录`);
    }
    const msg =
      `确认执行源目录安全清理？\n\n` +
      actions.map((a) => `• ${a}`).join('\n') +
      `\n\n仅清理本次预览范围。预览 15 分钟内有效，执行前会再次核验正式图库原文件完整性。未入库的新照片、未核验留底与非媒体文件将全部保留。`;
    if (!await ask(msg)) return;
    onExecute(opts);
  };

  return (
    <div className="rounded-xl border border-emerald-200/90 dark:border-emerald-500/30 bg-white/95 dark:bg-zinc-900/90 p-3.5 space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5">
          <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>{title}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={loading || executing}
            onClick={onInspect}
            className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 inline-flex items-center gap-1 disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            {loading ? '正在核验…' : '重新核验'}
          </button>
          <button
            type="button"
            disabled={executing}
            onClick={onClose}
            aria-label="关闭清理面板"
            className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {loading && !preview && (
        <div className="py-4 text-center text-zinc-500 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-emerald-500" />
          正在逐项校验源目录与正式图库副本的 SHA-256 指纹…
        </div>
      )}

      {error && (
        <Notice tone="error" icon={<AlertTriangle className="w-4 h-4" />}>
          {error}
        </Notice>
      )}

      {result && (
        <Notice
          tone={result.errorCount > 0 || result.skippedDuplicateCount > 0 ? 'warn' : 'success'}
          icon={result.errorCount > 0 ? <AlertTriangle className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
          className="space-y-1.5"
        >
          <div className="font-medium">{formatCleanupResult(result)}</div>
          {result.errors.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5 text-[11px] max-h-28 overflow-y-auto">
              {result.errors.slice(0, 20).map((msg, idx) => (
                <li key={idx} className="break-all">{msg}</li>
              ))}
            </ul>
          )}
        </Notice>
      )}

      {preview && summary && (
        <div className="space-y-3">
          {preview.blockedByActiveTransfer && (
            <Notice tone="warn" icon={<AlertTriangle className="w-4 h-4" />}>
              {preview.activeTransferReason || '检测到传输中文件或待处理的手机回执，为避免影响备份已暂停清理，请等待传输完成后重新核验。'}
            </Notice>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <div className="rounded-lg bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/70 dark:border-emerald-500/25 p-2.5">
              <div className="text-[10px] text-emerald-700 dark:text-emerald-300">已核验可清理原片</div>
              <div className="text-sm font-semibold tabular-nums text-emerald-900 dark:text-emerald-100 mt-0.5">
                {preview.verifiedDuplicateCount} 项
              </div>
              <div className="text-[10px] text-emerald-700/80 dark:text-emerald-300/80 tabular-nums">
                {formatBytes(preview.verifiedDuplicateBytes)} · 移入系统废纸篓
              </div>
            </div>
            <div className="rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200/80 dark:border-zinc-700/70 p-2.5">
              <div className="text-[10px] text-zinc-500">已核验留底 / 空目录</div>
              <div className="text-sm font-semibold tabular-nums text-zinc-900 dark:text-zinc-100 mt-0.5">
                {preview.verifiedRetainedCount} 留底 · {preview.emptyDirCount} 空目录
              </div>
              <div className="text-[10px] text-zinc-500 tabular-nums">
                留底 {formatBytes(preview.verifiedRetainedBytes)}
              </div>
            </div>
            <div className="rounded-lg bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200/70 dark:border-amber-500/25 p-2.5 col-span-2 sm:col-span-1">
              <div className="text-[10px] text-amber-800 dark:text-amber-300">自动保留（不清理）</div>
              <div className="text-sm font-semibold tabular-nums text-amber-950 dark:text-amber-100 mt-0.5">
                {preview.unbackedMediaCount} 项未入库
              </div>
              <div className="text-[10px] text-amber-800/80 dark:text-amber-300/80 tabular-nums">
                {formatBytes(preview.unbackedMediaBytes)}
                {preview.otherFileCount > 0 ? ` · 另有 ${preview.otherFileCount} 个非媒体` : ''}
                {preview.youngFileCount > 0 ? ` · ${preview.youngFileCount} 个刚写入` : ''}
              </div>
            </div>
          </div>

          {preview.unverifiedRetainedCount > 0 && (
            <Notice tone="warn" className="text-[11px]">
              检测到 {preview.unverifiedRetainedCount} 项未核验的转移留底（{formatBytes(preview.unverifiedRetainedBytes)}），因正式图库中未找到匹配的在线完整副本，已排除在清理范围外并自动保留。
            </Notice>
          )}

          {preview.verifiedDuplicates.length > 0 && (
            <details className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/40 px-3 py-2">
              <summary className="cursor-pointer select-none font-medium text-zinc-700 dark:text-zinc-300">
                查看已核验可移入废纸篓的文件清单（{preview.verifiedDuplicateCount > preview.verifiedDuplicates.length
                  ? `前 ${preview.verifiedDuplicates.length} / ${preview.verifiedDuplicateCount} 项`
                  : `${preview.verifiedDuplicates.length} 项`}）
              </summary>
              <div className="mt-2 max-h-40 overflow-y-auto space-y-1 text-[11px] divide-y divide-zinc-200/60 dark:divide-zinc-800">
                {preview.verifiedDuplicates.map((item, idx) => (
                  <div key={`${item.relPath}-${idx}`} className="pt-1 first:pt-0 flex flex-wrap items-center justify-between gap-2">
                    <span className="truncate font-mono text-zinc-800 dark:text-zinc-200">
                      {item.relPath}
                      {item.isLivePhoto && (
                        <span className="ml-1 px-1 py-0.2 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px]">
                          实况套装
                        </span>
                      )}
                    </span>
                    <span className="text-zinc-500 truncate">
                      已核验于 [{item.existingLibrary}] {item.existingPath} · {formatBytes(item.fileSize)}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}

          {preview.errors.length > 0 && (
            <Notice tone="warn" className="text-[11px]">
              核验期间有 {preview.errors.length} 项未能读取，已自动保留：{preview.errors.slice(0, 3).join('；')}
            </Notice>
          )}

          {summary.hasAnythingToClean ? (
            <div className="space-y-2 pt-1 border-t border-zinc-200/70 dark:border-zinc-800">
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[11px] text-zinc-700 dark:text-zinc-300">
                <label className={`inline-flex items-center gap-1.5 ${preview.verifiedDuplicateCount === 0 ? 'opacity-45' : 'cursor-pointer'}`}>
                  <input
                    type="checkbox"
                    disabled={executing || preview.blockedByActiveTransfer || preview.verifiedDuplicateCount === 0}
                    checked={opts.cleanDuplicates}
                    onChange={(e) => setOpts((prev) => ({ ...prev, cleanDuplicates: e.target.checked }))}
                  />
                  移入废纸篓已核验原片 ({preview.verifiedDuplicateCount})
                </label>
                <label className={`inline-flex items-center gap-1.5 ${preview.verifiedRetainedCount === 0 ? 'opacity-45' : 'cursor-pointer'}`}>
                  <input
                    type="checkbox"
                    disabled={executing || preview.blockedByActiveTransfer || preview.verifiedRetainedCount === 0}
                    checked={opts.cleanRetained}
                    onChange={(e) => setOpts((prev) => ({ ...prev, cleanRetained: e.target.checked }))}
                  />
                  清理已核验留底 ({preview.verifiedRetainedCount})
                </label>
                <label className={`inline-flex items-center gap-1.5 ${preview.emptyDirCount === 0 ? 'opacity-45' : 'cursor-pointer'}`}>
                  <input
                    type="checkbox"
                    disabled={executing || preview.blockedByActiveTransfer || preview.emptyDirCount === 0}
                    checked={opts.pruneEmptyDirs}
                    onChange={(e) => setOpts((prev) => ({ ...prev, pruneEmptyDirs: e.target.checked }))}
                  />
                  移除空子目录 ({preview.emptyDirCount})
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-zinc-500">
                  清理时将再次校验图库副本 SHA-256，原片移入系统废纸篓可找回。
                </span>
                <button
                  type="button"
                  disabled={!canRun}
                  onClick={handleConfirm}
                  className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white font-medium inline-flex items-center gap-1.5"
                >
                  {executing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                  {executing ? '正在核验并清理…' : '确认安全清理'}
                </button>
              </div>
            </div>
          ) : (
            <div className="text-[11px] text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              当前没有可清理的已入库重复原片、已核验留底或空子目录。
            </div>
          )}
        </div>
      )}
    </div>
  );
};
