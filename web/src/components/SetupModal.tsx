import { useConfirm } from './shared/Confirmation';
import React, { useEffect, useState } from 'react';
import { FolderPlus, HardDrive, RefreshCw, Trash2 } from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useAsyncAction, useHostDirBrowser } from '../hooks/useAsync';
import { api } from '../lib/api';
import { formatBytes } from '../lib/format';
import type { Library } from '../lib/types';
import { HostDirBrowser } from './shared/HostDirBrowser';
import { ModalShell } from './shared/ModalShell';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, Notice } from './shared/ui';

export const SetupModal: React.FC<{
  open: boolean;
  libraries: Library[];
  onClose: () => void;
  onChanged: () => void;
  embedded?: boolean;
  onView?: (libraryId: number) => void;
}> = ({ open, libraries, onClose, onChanged, embedded = false, onView }) => {
  const ask = useConfirm(open);
  const { scan } = useCatalog();
  const [added, setAdded] = useState<Library | null>(null);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const current = libraries.find(lib => lib.id === added?.id) ?? added;
  const scanning = current && scan.libraryId === current.id && scan.status !== 'idle';
  const ready = Boolean(current && (current.itemCount > 0 || current.lastScanAt));
  useEffect(() => {
    if (onView && open) heading.current?.focus();
  }, [open, added?.id]);
  const [aliasName, setAliasName] = useState('');
  const act = useAsyncAction('操作失败');
  const { browse, browsing, path: selectedPath, setPath: setSelectedPath, loadDir } = useHostDirBrowser((m) => act.setError(m));

  useEffect(() => {
    if (open) { act.clearError(); void loadDir(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loadDir]);

  if (!open) return null;

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const target = selectedPath.trim();
    if (act.busy || browsing || !target) return;
    void act.run(async () => {
      const res = await api.addLibrary(target, aliasName.trim() || undefined);
      if (onView && res.library) setAdded(res.library);
      setAliasName('');
      onChanged();
    });
  };

  return (
    <ModalShell
      open={open} embedded={embedded} onClose={onClose} disableClose={act.busy} onEscape={onClose}
      ariaLabel={onView ? '添加已有照片目录' : '管理本地照片目录'}
      title={onView ? '添加已有照片目录' : '管理本地照片目录'}
      subtitle="扫描原位置，建立索引和缩略图，不复制或移动照片。"
      icon={<HardDrive className="w-5 h-5 text-blue-500" />}
    >
      <div className="flex-1 overflow-y-auto p-5 space-y-5">
        {onView && current ? <div role="status" className="space-y-4 text-sm">
          <h3 ref={heading} tabIndex={-1} className="text-lg font-medium break-words outline-none">已添加「{current.name}」</h3>
          <p className="break-all text-xs text-zinc-600 dark:text-zinc-300">{current.rootPath}</p>
          {scanning ? <div className="space-y-2">
            <p>{scan.status === 'scanning' ? `正在扫描，已检查 ${scan.scannedFiles.toLocaleString()} 个文件` : `正在生成缩略图 · ${scan.thumbnailsDone} / ${scan.thumbnailsTotal}`}</p>
            <progress aria-label="扫描进度" className="w-full" {...(scan.status === 'thumbnails' && scan.thumbnailsTotal ? { value: scan.thumbnailsDone, max: scan.thumbnailsTotal } : {})} />
          </div> : current.isOnline === false ? <Notice tone="warn">目录当前离线，请检查挂载状态。</Notice>
            : ready ? <p>{current.itemCount ? `已索引 ${current.itemCount.toLocaleString()} 项` : '扫描完成，这个目录暂时没有可显示的照片或视频。'}</p>
            : <p>正在等待扫描结果，可以关闭窗口，扫描会在后台继续。</p>}
          {scan.watchWarnings?.filter(w => w.libraryId === current.id).map(w => <Notice key={w.message} tone="warn">{w.message}</Notice>)}
          <Notice tone="error">{act.error}</Notice>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={BTN_SECONDARY} onClick={onClose}>关闭</button>
            {!scanning && !current.itemCount && <button type="button" disabled={act.busy} className={BTN_SECONDARY}
              onClick={() => void act.run(async () => { await api.scanLibrary(current.id); onChanged(); })}>重新扫描</button>}
            {(ready || (scanning && scan.scannedFiles > 0)) && <button type="button" className={BTN_PRIMARY}
              onClick={() => onView(current.id)}>{ready && current.itemCount === 0 ? '查看目录' : '查看照片'}</button>}
          </div>
        </div> : <>
        {!onView && libraries.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs font-semibold text-zinc-500">已挂载的图库目录</div>
            <div className="space-y-2">
              {libraries.map((lib) => (
                <div key={lib.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-800/40">
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate flex items-center gap-2">
                      <span>{lib.name}</span>
                      {lib.isOnline === false && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px]">磁盘未挂载</span>
                      )}
                    </div>
                    <div className="text-[11px] text-zinc-500 truncate">
                      {lib.rootPath} · {lib.itemCount.toLocaleString()} 项 · {formatBytes(lib.totalBytes)}
                      {Boolean(lib.missingCount) && ` · ${lib.missingCount} 项原文件缺失，整理记录已保留`}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {!!lib.missingCount && lib.isOnline && (
                      <button
                        type="button" disabled={act.busy} className="text-xs text-amber-700"
                        onClick={async () => {
                          if (await ask(`确认清理「${lib.name}」中仍缺失的原文件索引及其整理记录？请先确认硬盘已完整挂载。`)) {
                            void act.run(async () => { await api.scanLibrary(lib.id, true); onChanged(); }, '清理缺失索引失败');
                          }
                        }}
                      >
                        清理缺失索引
                      </button>
                    )}
                    <button type="button" disabled={act.busy || lib.isOnline === false}
                      className="text-xs text-blue-600 disabled:opacity-50"
                      onClick={async () => {
                        if (await ask(`核验「${lib.name}」的快速摘要并修正不一致的副本尺寸？会额外读取每个文件，大图库可能耗时较长。`)) {
                          void act.run(async () => { await api.verifyLibraryIndex(lib.id); onChanged(); }, '触发索引核验失败');
                        }
                      }}>核验索引</button>
                    <button type="button" disabled={act.busy || lib.isOnline === false} aria-label={`增量扫描「${lib.name}」`} title="增量扫描" onClick={() => void act.run(async () => { await api.scanLibrary(lib.id); onChanged(); }, '触发扫描失败')} className="p-2 rounded-lg hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300">
                      <RefreshCw className="w-4 h-4" />
                    </button>
                    <button
                      type="button" disabled={act.busy} aria-label={`移除「${lib.name}」的索引，保留磁盘文件`} title="仅移除索引（不删硬盘文件）"
                      onClick={async () => {
                        if (await ask(`确认移除图库「${lib.name}」？可见的 ${lib.itemCount} 条索引中有 ${lib.originalCount ?? 0} 条编辑母版关联。移除会清除该图库的整理记录和关联，磁盘文件保留。请先备份整理数据及原片。`)) {
                          void act.run(async () => { await api.deleteLibrary(lib.id); onChanged(); }, '移除图库失败');
                        }
                      }}
                      className="p-2 rounded-lg hover:bg-red-100 dark:hover:bg-red-950/60 text-zinc-400 hover:text-red-500"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="space-y-3">
          <h3 ref={heading} tabIndex={-1} className="text-sm font-semibold outline-none">{onView ? '选择照片所在目录' : '添加已有照片目录'}</h3>
          {!onView && <p className="text-xs text-zinc-600 dark:text-zinc-400">扫描原位置，不复制照片。</p>}
          <HostDirBrowser
            browse={browse} onNavigate={(dirPath) => { act.clearError(); void loadDir(dirPath); }}
            highlightActiveRoot listMaxHeightClass="max-h-52"
            emptyMessage="此目录下没有子文件夹，可直接下方点击「添加此目录」" showUnreadableBadge
          />
          <form onSubmit={handleAdd} className="space-y-2.5 pt-1">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input aria-label="照片目录路径" value={selectedPath} onChange={(e) => setSelectedPath(e.target.value)} placeholder="文件夹完整路径..." className={`${INPUT_CLS} sm:col-span-2 font-mono`} />
              <input value={aliasName} onChange={(e) => setAliasName(e.target.value)} placeholder="显示名称（可选）" className={INPUT_CLS} />
            </div>
            <Notice tone="error">{act.error}</Notice>
            <div className="flex items-center justify-end gap-2">
              {!embedded && <button type="button" disabled={act.busy} onClick={onClose} className={BTN_SECONDARY}>取消</button>}
              <button type="submit" disabled={act.busy || browsing || !selectedPath.trim()} className={`${BTN_PRIMARY} flex items-center gap-1.5`}>
                {act.busy ? '添加中...' : <><FolderPlus className="w-3.5 h-3.5" />添加此目录并开始扫描</>}
              </button>
            </div>
          </form>
        </div>
        </>}
      </div>
    </ModalShell>
  );
};
