import React, { useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, FolderOpen, Inbox, Sparkles } from 'lucide-react';
import { useUploadQueue } from '../context/UploadQueueContext';
import type { flattenAlbumOptions } from '../lib/folderTree';
import { formatBytes } from '../lib/format';
import type { ActiveFolderSelection, ImportResult } from '../lib/types';
import { AddDuplicatesToAlbum } from './UploadReview';
import { Notice } from './shared/ui';

export function UploadPage<T>({
  items,
  children,
}: {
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
          <button
            type="button"
            className="disabled:opacity-40"
            disabled={!current}
            onClick={() => setPage(current - 1)}
          >
            上一页
          </button>
          <span>
            {current + 1} / {pages}
          </span>
          <button
            type="button"
            className="disabled:opacity-40"
            disabled={current + 1 === pages}
            onClick={() => setPage(current + 1)}
          >
            下一页
          </button>
        </div>
      )}
    </>
  );
}

export const skippedFiles = (count: number, names: string[] = []) =>
  count > 0 && (
    <details className="text-amber-700 dark:text-amber-300 text-[11px]">
      <summary className="cursor-pointer select-none">
        跳过 {count} 个不支持的文件或目录
        {count > names.length && names.length > 0 ? `（列出前 ${names.length} 个）` : ''}
      </summary>
      <ul className="mt-1 max-h-32 overflow-y-auto pl-3 list-disc space-y-0.5">
        {names.map((name, i) => (
          <li key={i} className="truncate">
            {name}
          </li>
        ))}
      </ul>
    </details>
  );

export function ImportResults({
  res,
  savedBytes = 0,
  navTarget,
  cancelled,
  flatAlbums,
  onNavigateFolder,
  onNavigateInbox,
  showAllDups,
  setShowAllDups,
}: {
  res: ImportResult;
  savedBytes?: number;
  navTarget?: ActiveFolderSelection | null;
  cancelled: boolean;
  flatAlbums: ReturnType<typeof flattenAlbumOptions>;
  onNavigateFolder?: (libraryId: number, folderPath: string) => void;
  onNavigateInbox?: () => void;
  showAllDups: boolean;
  setShowAllDups: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const q = useUploadQueue();
  return (
    <Notice
      tone={cancelled || res.errorCount ? 'warn' : 'success'}
      className="rounded-2xl p-4 space-y-2.5"
    >
      <div className="flex items-center gap-2 font-semibold">
        {cancelled || res.errorCount ? (
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
        ) : (
          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
        )}
        {cancelled ? '导入已提前停止' : res.errorCount ? '导入已完成（存在异常项）' : '导入完成'}
        ，新增 {res.importedCount} 项（{formatBytes(res.importedBytes)}），自动跳过重复{' '}
        {res.duplicateCount} 项
      </div>
      {savedBytes > 0 && (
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
              onClick={() => {
                q.setFloatingDismissed(true);
                onNavigateFolder(navTarget.libraryId, navTarget.folderPath);
              }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-white dark:bg-zinc-900 border border-emerald-300 dark:border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 inline-flex items-center gap-1"
            >
              <FolderOpen className="w-3 h-3" />
              查看目标相册
              <ArrowRight className="w-3 h-3" />
            </button>
          )}
          {onNavigateInbox && (
            <button
              type="button"
              onClick={() => {
                q.setFloatingDismissed(true);
                onNavigateInbox();
              }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1"
            >
              <Inbox className="w-3 h-3" />
              去待整理挑片
            </button>
          )}
        </div>
      )}
      {skippedFiles(res.skippedUnsupported, res.unsupportedFiles)}
      {(res.duplicateCount > res.duplicates.length || res.errorCount > res.errors.length) && (
        <p className="text-xs">重复和异常明细仅展示部分记录，实际失败 {res.errorCount} 项。</p>
      )}
      {res.duplicates.length > 0 && (
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => setShowAllDups((v) => !v)}
            className="text-[11px] text-emerald-700 dark:text-emerald-300 underline"
          >
            {showAllDups
              ? '收起已跳过重复文件列表'
              : `查看已跳过的 ${res.duplicates.length} 个重复文件位置`}
          </button>
          {showAllDups && (
            <UploadPage items={res.duplicates}>
              {(duplicates) => (
                <div className="max-h-36 overflow-y-auto rounded-xl bg-white/80 dark:bg-zinc-900/70 p-2 space-y-1 text-[11px]">
                  {duplicates.map((d, i) => (
                    <div key={i} className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{d.filename}</span>
                      <span className="text-zinc-500 truncate">
                        已存在于 [{d.existingLibrary}] {d.existingPath}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </UploadPage>
          )}
        </div>
      )}
      <AddDuplicatesToAlbum result={res} albums={flatAlbums} />
      {res.errors.length > 0 && (
        <UploadPage items={res.errors}>
          {(errors) => (
            <div className="text-[11px] text-rose-600 dark:text-rose-400 space-y-0.5 max-h-28 overflow-y-auto">
              {errors.map((m, i) => (
                <div key={i}>{m}</div>
              ))}
            </div>
          )}
        </UploadPage>
      )}
    </Notice>
  );
}
