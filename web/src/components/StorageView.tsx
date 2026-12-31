import { useSessionProofVersion } from '../hooks/useSessionProofVersion';
import { useConfirm } from './shared/Confirmation';
import React, { useEffect, useState } from 'react';
import { CheckSquare, Film, HardDrive, PieChart, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { formatBytes, formatCaptureDate, formatDuration, mediaThumbSmUrl } from '../lib/format';
import type { MediaItem, MediaType, StorageBreakdownResponse } from '../lib/types';
import { SegmentedControl } from './shared/ui';

type StorageTab = 'all' | 'videos' | 'gt100mb' | 'screenshots' | 'raw';

const TABS: ReadonlyArray<{ id: StorageTab; label: string }> = [
  { id: 'videos', label: '大视频排行' },
  { id: 'all', label: '全部大文件' },
  { id: 'gt100mb', label: '大于 100MB' },
  { id: 'screenshots', label: '手机截屏清理' },
  { id: 'raw', label: 'RAW 原图' },
];

export const StorageView: React.FC<{
  reloadToken: number;
  onTrashIds: (ids: number[], shown: MediaItem[]) => Promise<void>;
  onOpenLightbox: (item: MediaItem, list: MediaItem[]) => void;
  onExportIds: (ids: number[] | null) => void;
  onTotalCountChange?: (total: number) => void;
  readOnly?: boolean;
  isAdmin?: boolean;
  onNotify?: (msg: string) => void;
  onReloadRequest?: () => void;
}> = ({ reloadToken, onTrashIds, onOpenLightbox, onExportIds, onTotalCountChange, readOnly = false, isAdmin = false, onNotify, onReloadRequest }) => {
  useSessionProofVersion();
  const ask = useConfirm();
  const [tab, setTab] = useState<StorageTab>('videos');
  const [data, setData] = useState<StorageBreakdownResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [cleaningRetained, setCleaningRetained] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const retainedReloadTokenRef = React.useRef<number | null>(null);
  const retainedSnapshotRef = React.useRef<{ retainedPlanId?: string; retainedBytes?: number; retainedDirCount?: number; unverifiedOriginals?: string[] } | null>(null);

  const runTrashIds = async (ids: number[]) => {
    if (ids.length === 0 || trashing) return;
    setTrashing(true);
    try { await onTrashIds(ids, data?.largestItems ?? []); setSelectedIds(new Set()); }
    catch (err) { onNotify?.((err as Error).message || '移入回收站失败'); }
    finally { setTrashing(false); }
  };

  useEffect(() => {
    const ctrl = new AbortController();
    onExportIds(null);
    setLoading(true);
    setLoadError(null);
    setSelectedIds(new Set());
    const needRetained = retainedReloadTokenRef.current !== reloadToken || retainedSnapshotRef.current === null;
    const params: { type?: MediaType; minMb?: number; screenshots?: boolean; rawOnly?: boolean; limit?: number; skipRetained?: boolean } = {
      limit: 150,
      skipRetained: !needRetained,
    };
    if (tab === 'videos') params.type = 'video';
    else if (tab === 'gt100mb') params.minMb = 100;
    else if (tab === 'screenshots') params.screenshots = true;
    else if (tab === 'raw') params.rawOnly = true;

    api.getStorage(params, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        let merged = res;
        if (needRetained) {
          retainedReloadTokenRef.current = reloadToken;
          retainedSnapshotRef.current = {
            retainedPlanId: res.retainedPlanId,
            retainedBytes: res.retainedBytes,
            retainedDirCount: res.retainedDirCount,
            unverifiedOriginals: res.unverifiedOriginals,
          };
        } else if (retainedSnapshotRef.current) {
          merged = { ...res, ...retainedSnapshotRef.current };
        }
        setData(merged);
        onExportIds(merged.largestItems.map((i) => i.id));
        onTotalCountChange?.(merged.largestItems.length);
      })
      .catch((err) => {
        if (ctrl.signal.aborted || (err as Error).name === 'AbortError') return;
        setLoadError((err as Error).message || '加载存储分析失败，请重试');
      })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => { ctrl.abort(); onExportIds(null); };
  }, [tab, reloadToken, retrySeq, onExportIds, onTotalCountChange]);

  const toggleId = (id: number) =>
    setSelectedIds((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  const totalWithTrash = (data?.totalBytes ?? 0) + (data?.trashBytes ?? 0);
  const pct = (bytes: number) => (totalWithTrash > 0 ? Math.max(0, (bytes / totalWithTrash) * 100) : 0);

  const segments = data ? [
    { key: '照片', legend: '照片', bytes: data.photoBytes, cls: 'bg-teal-500' },
    { key: '视频', legend: '视频', bytes: data.videoBytes, cls: 'bg-indigo-500' },
    { key: '实况配对视频', legend: '实况视频', bytes: data.livePhotoBytes, cls: 'bg-amber-400' },
    { key: '回收站', legend: '回收站可释放', bytes: data.trashBytes, cls: 'bg-rose-500' },
  ] : [];

  return (
    <div data-scroll-container="true" className="@container flex-1 overflow-y-auto p-4 sm:p-6 pb-8 space-y-5">
      <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 sm:p-5 space-y-4 shadow-2xs">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--lumina-accent-soft)] text-[var(--lumina-accent-text)] flex items-center justify-center shrink-0">
            <PieChart className="w-5 h-5" />
          </div>
          <div>
            <div className="text-sm font-semibold">存储空间与大文件瘦身分析 · 活跃图库 {formatBytes(data?.totalBytes ?? 0)}</div>
            <div className="text-xs text-zinc-500 mt-0.5">
              照片 {data?.photoCount ?? 0} 项 ({formatBytes(data?.photoBytes ?? 0)}) · 视频 {data?.videoCount ?? 0} 项 ({formatBytes(data?.videoBytes ?? 0)}) · 回收站待清理 {formatBytes(data?.trashBytes ?? 0)}
            </div>
          </div>
        </div>

        {totalWithTrash > 0 && data && (
          <div className="space-y-2">
            <div className="h-3 w-full rounded-full overflow-hidden bg-zinc-200 dark:bg-zinc-800 flex">
              {segments.map((s) => <div key={s.key} style={{ width: `${pct(s.bytes)}%` }} className={`${s.cls} h-full`} title={`${s.key} ${formatBytes(s.bytes)}`} />)}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-[11px] text-zinc-600 dark:text-zinc-400">
              {segments.map((s) => (
                <span key={s.key} className="flex items-center gap-1.5">
                  <span className={`w-2.5 h-2.5 rounded-full ${s.cls}`} />{s.legend} ({formatBytes(s.bytes)})
                </span>
              ))}
              {data.rawCount > 0 && <span>含 RAW {data.rawCount} 项 ({formatBytes(data.rawBytes)})</span>}
              {data.screenshotCount > 0 && <span>含截屏 {data.screenshotCount} 项 ({formatBytes(data.screenshotBytes)})</span>}
            </div>
          </div>
        )}

        {data && data.byLibrary.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {data.byLibrary.map((lib) => (
              <div key={lib.libraryId} className="px-2.5 py-1.5 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-xs flex items-center gap-1.5">
                <HardDrive className="w-3.5 h-3.5 text-zinc-400" />
                <span className="font-medium">{lib.name}</span>
                <span className="text-zinc-400 tabular-nums">{formatBytes(lib.totalBytes)} · {lib.itemCount} 项</span>
              </div>
            ))}
          </div>
        )}

        {isAdmin && !!data?.unverifiedOriginals?.length && (
          <details className="rounded-xl border border-amber-400 p-3 text-xs">
            <summary className="cursor-pointer">待核对的留底 {data.unverifiedOriginals.length} 个，已排除在清理范围外</summary>
            <p className="my-2">请保留这些目录，检查图库副本是否在线且内容一致。编辑母版可尝试通过元数据备份恢复关联。</p>
            <ul className="max-h-48 overflow-auto">{data.unverifiedOriginals.map(dir => <li key={dir} className="break-all">{dir}</li>)}</ul>
          </details>
        )}
        {isAdmin && (data?.retainedBytes ?? 0) > 0 && (
          <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-950/30 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-amber-900 dark:text-amber-200">
              <span className="font-medium">可清理的移动与编辑留底 {formatBytes(data?.retainedBytes ?? 0)}</span>
              <span className="text-amber-700 dark:text-amber-300/80 ml-1.5">（共 {data?.retainedDirCount ?? 0} 个目录，用于「还原原图」的母版受保护）</span>
            </div>
            <button
              type="button" disabled={cleaningRetained || loading || !data?.retainedPlanId}
              onClick={async () => {
                if (!data?.retainedPlanId || !await ask(`将本次核验的 ${data.retainedDirCount} 个留底目录移入系统废纸篓吗？执行时会再次核对文件。`)) return;
                setCleaningRetained(true);
                try {
                  const res = await api.cleanRetainedBackups(data.retainedPlanId);
                  const summary = `已将 ${res.cleanedCount} 个留底目录移入系统废纸篓（${formatBytes(res.freedBytes)}）`;
                  onNotify?.(res.errors.length ? `${summary}，有 ${res.errors.length} 项清理失败` : summary);
                  onReloadRequest?.();
                } catch (err) { onNotify?.((err as Error).message || '清理留底失败'); }
                finally {
                  retainedSnapshotRef.current = null;
                  setRetrySeq(n => n+1);
                  setCleaningRetained(false);
                }
              }}
              className="px-3 py-1.5 rounded-xl text-xs font-medium bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50 flex items-center gap-1.5 shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />{cleaningRetained ? '正在移入系统废纸篓...' : '移入系统废纸篓'}
            </button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl size="sm" value={tab} onChange={setTab} options={TABS} className="flex-wrap bg-zinc-100 dark:bg-zinc-800/80 p-1" />
        {!readOnly && selectedIds.size > 0 && (
          <button type="button" disabled={trashing} onClick={() => void runTrashIds(Array.from(selectedIds))} className="px-3.5 py-1.5 rounded-xl text-xs font-medium bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 flex items-center gap-1.5">
            <Trash2 className="w-3.5 h-3.5" />将选中的 {selectedIds.size} 项移入回收站
          </button>
        )}
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs text-zinc-400">正在分析文件体积...</div>
      ) : loadError ? (
        <div className="py-14 text-center space-y-2.5 text-xs text-rose-600 dark:text-rose-400">
          <div>{loadError}</div>
          <button
            type="button"
            onClick={() => { retainedSnapshotRef.current = null; setRetrySeq((n) => n + 1); }}
            className="px-3.5 py-1.5 rounded-xl bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 font-medium"
          >
            重试
          </button>
        </div>
      ) : !data || data.largestItems.length === 0 ? (
        <div className="py-16 text-center text-xs text-zinc-500">当前分类下没有符合条件的大文件</div>
      ) : (
        <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] divide-y divide-[var(--lumina-border)] overflow-hidden shadow-2xs">
          {data.largestItems.map((item, idx) => {
            const totalItemBytes = item.fileSize + (item.livePhotoSize ?? 0);
            const checked = selectedIds.has(item.id);
            return (
              <div key={item.id} className={`p-2 @min-[26rem]:p-3 flex items-center gap-2 @min-[26rem]:gap-3 hover:bg-[var(--lumina-surface-muted)]/60 transition-colors ${checked ? 'bg-[var(--lumina-accent-soft)]' : ''}`}>
                {!readOnly && (
                  <button
                    type="button" onClick={() => toggleId(item.id)} aria-label="选择"
                    className={`w-5 h-5 rounded border flex items-center justify-center shrink-0 transition-colors ${checked ? 'bg-[var(--lumina-accent)] border-[var(--lumina-accent)] text-white' : 'border-zinc-300 dark:border-zinc-600'}`}
                  >
                    {checked && <CheckSquare className="w-3.5 h-3.5" />}
                  </button>
                )}
                <span className="hidden @min-[26rem]:block w-6 text-center text-[11px] text-zinc-400 tabular-nums shrink-0">#{idx + 1}</span>
                <button type="button" aria-label={'预览 ' + item.filename} onClick={() => onOpenLightbox(item, data.largestItems)} className="size-10 @min-[20rem]:size-14 rounded-lg overflow-hidden bg-zinc-200 dark:bg-zinc-800 shrink-0 cursor-pointer relative">
                  <img src={mediaThumbSmUrl(item.id, undefined, item.mtimeMs)} alt={item.filename} loading="lazy" className="w-full h-full object-cover" />
                  {item.mediaType === 'video' && (
                    <span className="absolute bottom-0.5 right-0.5 px-1 rounded bg-black/70 text-white text-[9px] tabular-nums flex items-center gap-0.5">
                      <Film className="w-2.5 h-2.5" />{formatDuration(item.durationMs)}
                    </span>
                  )}
                </button>
                <button type="button" aria-label={'预览 ' + item.filename} onClick={() => onOpenLightbox(item, data.largestItems)} className="flex-1 text-left min-w-0 cursor-pointer space-y-0.5">
                  <span className="block text-xs font-semibold truncate">{item.filename}</span>
                  <span className="block text-[11px] text-[var(--lumina-accent-text)] font-mono truncate">[{item.libraryName}] {item.relPath}</span>
                  <span className="block text-[10px] text-zinc-400 tabular-nums">{item.width}×{item.height} · {item.ext.toUpperCase()} · {formatCaptureDate(item)}</span>
                </button>
                <div className="text-right shrink-0 space-y-1">
                  <div className="text-xs font-bold tabular-nums text-zinc-900 dark:text-white">{formatBytes(totalItemBytes)}</div>
                  {!readOnly && (
                    <button type="button" disabled={trashing} onClick={() => void runTrashIds([item.id])} className="min-h-9 sm:min-h-7 px-2.5 py-1 rounded-lg text-[11px] bg-rose-50 text-rose-600 hover:bg-rose-100 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-900/60 disabled:opacity-50 flex items-center gap-1 ml-auto transition-colors">
                      <Trash2 className="w-3 h-3" />移入回收站
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
