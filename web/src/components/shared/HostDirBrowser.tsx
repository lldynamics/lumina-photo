import React from 'react';
import { ArrowUp, Folder } from 'lucide-react';
import type { DirBrowseResponse } from '../../lib/types';

export interface HostDirBrowserProps {
  browse: DirBrowseResponse | null;
  onNavigate: (dirPath: string) => void;
  pathValue?: string;
  onPathChange?: (next: string) => void;
  highlightActiveRoot?: boolean;
  rootButtonTextClass?: string;
  folderIconClass?: string;
  listMaxHeightClass?: string;
  emptyMessage?: string;
  showUnreadableBadge?: boolean;
}

export const HostDirBrowser: React.FC<HostDirBrowserProps> = ({
  browse,
  onNavigate,
  pathValue,
  onPathChange,
  highlightActiveRoot = false,
  rootButtonTextClass = 'text-xs',
  folderIconClass = 'w-4 h-4 text-blue-500',
  listMaxHeightClass = 'max-h-40',
  emptyMessage,
  showUnreadableBadge = false,
}) => (
  <>
    {browse && browse.quickRoots.length > 0 && (
      <div className="flex flex-wrap gap-1.5">
        {browse.quickRoots.map((qr) => (
          <button
            key={qr.path}
            type="button"
            onClick={() => onNavigate(qr.path)}
            className={`px-2.5 py-1 rounded-lg ${rootButtonTextClass} border transition-colors ${
              highlightActiveRoot && browse.currentPath === qr.path
                ? 'bg-blue-50 border-blue-300 text-blue-700 dark:bg-blue-500/20 dark:border-blue-500/40 dark:text-blue-300'
                : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
          >
            {qr.name}
          </button>
        ))}
      </div>
    )}

    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-1.5 bg-zinc-50 dark:bg-zinc-800/70 border-b border-zinc-200 dark:border-zinc-800 text-xs">
        {browse?.parentPath && (
          <button
            type="button"
            onClick={() => onNavigate(browse.parentPath!)}
            className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700"
            aria-label="返回上一级" title="返回上一级"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>
        )}
        {onPathChange ? (
          <input
            value={pathValue ?? ''}
            aria-label="服务器目录路径"
            onChange={(e) => onPathChange(e.target.value)}
            className="flex-1 bg-transparent font-mono text-[11px] outline-none"
          />
        ) : (
          <span className="truncate font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
            {browse?.currentPath || '/'}
          </span>
        )}
      </div>

      <div
        className={`${listMaxHeightClass} overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800/60`}
      >
        {browse?.entries.length === 0 && emptyMessage ? (
          <div className="px-4 py-5 text-center text-xs text-zinc-400">
            {emptyMessage}
          </div>
        ) : (
          browse?.entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              disabled={!entry.isReadable}
              onClick={() => onNavigate(entry.path)}
              className="w-full flex items-center justify-between px-3 py-1.5 text-left text-xs hover:bg-zinc-50 dark:hover:bg-zinc-800/60 disabled:opacity-40"
            >
              <span className="flex items-center gap-2 truncate">
                <Folder className={`${folderIconClass} shrink-0`} />
                <span className="truncate">{entry.name}</span>
              </span>
              {showUnreadableBadge && !entry.isReadable && (
                <span className="text-[10px] text-zinc-400">无权限</span>
              )}
            </button>
          ))
        )}
      </div>
    </div>
    {browse && !browse.parentPath && (
      <details className="text-xs text-zinc-500 dark:text-zinc-400">
        <summary className="cursor-pointer">找不到外接磁盘或网络目录？</summary>
        <p className="mt-1 leading-relaxed">
          默认只能选择服务器用户主目录下的普通子目录。要访问其他位置，请在服务器的
          <code className="mx-1 break-all">LUMINA_ALLOWED_ROOTS</code>
          中列出所有需要的目录，重启服务后再试。
        </p>
      </details>
    )}
  </>
);
