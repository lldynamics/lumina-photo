import { useEffect, useMemo, useRef, useState } from 'react';
import { Album, SearchCheck } from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useUploadQueue } from '../context/UploadQueueContext';
import { api } from '../lib/api';
import { sourceKey } from '../lib/fileDrop';
import type { FlatAlbumOption, FlatFolderOption } from '../lib/folderTree';
import { formatBytes } from '../lib/format';
import { extractRelativeDir } from '../lib/mediaFormats';
import type { ImportResult, IngestStructureMode } from '../lib/types';
import { reviewUploadDestinations, runUploadQueue } from '../lib/uploadEngine';
import { BTN_SECONDARY, INPUT_CLS, Notice } from './shared/ui';

function previewPath(file: File, folder: FlatFolderOption, mode: IngestStructureMode) {
  const sub = mode === 'by_month' ? 'YYYY/YYYY-MM' : mode === 'preserve' ? extractRelativeDir(sourceKey(file)) : '';
  if (sub === null) return `无法保留原目录 · ${sourceKey(file)}`;
  return [folder.libraryName, folder.folderPath, sub, file.name].filter(Boolean).join('/');
}

type Review = {
  result: ImportResult;
  newCount: number;
  bytes: number;
  saved: number;
  freeBytes: number | null;
  reserveBytes: number;
  conflicts: string[] | null;
};

export function UploadReview({ folder, albums }: { folder: FlatFolderOption; albums: FlatAlbumOption[] }) {
  const { pendingFiles, heldFiles, structureMode, skipDuplicates, holdNameConflicts, selecting } = useUploadQueue();
  const files = useMemo(() => pendingFiles.filter(f => !heldFiles.has(f)), [pendingFiles, heldFiles]);
  const [review, setReview] = useState<Review | null>(null);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const { libraryId, folderPath: targetFolderPath } = folder;
  const bytes = useMemo(() => files.reduce((total, file) => total + file.size, 0), [files]);

  useEffect(() => {
    setReview(null);
    setProgress('');
    setError('');
    return () => { active.current?.abort(); active.current = null; };
  }, [files, libraryId, targetFolderPath, structureMode, skipDuplicates]);

  const inspect = async () => {
    const controller = new AbortController();
    active.current = controller;
    const signal = controller.signal;
    setProgress('正在预检…');
    setError('');
    setReview(null);
    try {
      const outcome = await runUploadQueue({
        files, libraryId, targetFolderPath, structureMode, skipDuplicates, previewOnly: true, signal,
        onProgress: state => { if (!signal.aborted) setProgress(state.detail); },
      });
      if (signal.aborted || outcome.aborted) return;
      if (outcome.fatalError) throw new Error(outcome.fatalError);
      if (outcome.failedItems.length) throw new Error(`${outcome.failedItems.length} 项无法上传，${outcome.failedItems[0].error}`);
      setProgress('核对目标路径和空间…');
      const skipped = new Set(outcome.succeededFiles);
      const pending = files.filter(file => !skipped.has(file));
      const capacity = await reviewUploadDestinations(pending, { libraryId, targetFolderPath }, structureMode, signal);
      if (signal.aborted) return;
      setReview({
        ...capacity, result: outcome.result, saved: outcome.precheckSavedBytes,
        newCount: pending.length,
        bytes: bytes - outcome.precheckSavedBytes,
      });
    } catch (err) {
      if (!signal.aborted) setError((err as Error).message || '预检失败');
    } finally {
      if (active.current === controller) {
        active.current = null;
        setProgress('');
      }
    }
  };

  if (!files.length) return <Notice tone="info">全部文件已单独暂停，请在待传列表中恢复。</Notice>;
  const lowSpace = review && review.freeBytes !== null && review.freeBytes < review.bytes + review.reserveBytes;
  const capacityPct = review && review.freeBytes !== null && review.freeBytes > 0
    ? Math.min(100, Math.round(((review.bytes + review.reserveBytes) / review.freeBytes) * 100))
    : 0;
  return (
    <section className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface-muted)]/75 p-3.5 text-xs space-y-2.5">
      <div className="flex flex-wrap items-center gap-2 justify-between">
        <div className="min-w-0">
          <div className="font-medium">预计上传 {files.length} 个文件 · {formatBytes(bytes)}</div>
          {heldFiles.size > 0 && <div className="text-zinc-500">另有 {heldFiles.size} 个文件已暂停</div>}
        </div>
        <button type="button" className={BTN_SECONDARY} disabled={selecting}
          onClick={() => { if (progress) active.current?.abort(); else void inspect(); }}>
          <SearchCheck className="size-3.5 inline mr-1" />{progress ? '取消预检' : '仅预检，不上传'}
        </button>
      </div>
      <details>
        <summary className="cursor-pointer break-all text-zinc-500 dark:text-zinc-400">路径预览 · {previewPath(files[0], folder, structureMode)}</summary>
        <div className="mt-1 space-y-1 break-all text-[11px]">
          {files.slice(1, 10).map((file, i) => <div key={i}>{previewPath(file, folder, structureMode)}</div>)}
          {files.length > 10 && <div>仅展示前 10 个文件</div>}
          <div>按拍摄年月归档时由服务端读取原片日期。最终名称可能因同名冲突而调整。</div>
        </div>
      </details>
      {progress && <div role="status">{progress}</div>}
      {error && <Notice tone="error">{error}</Notice>}
      {review && (
        <div className="space-y-2.5" role="status">
          <div className="grid grid-cols-2 gap-2 tabular-nums">
            <span>预检后待传 {review.newCount} 个文件</span>
            <span>预计流量 {formatBytes(review.bytes)}</span>
            <span>{skipDuplicates ? `重复 ${review.result.duplicateCount} 项（含队列内）` : '未启用查重'}</span>
            <span>节省 {formatBytes(review.saved)}</span>
            <span>目标盘剩余 {review.freeBytes === null ? '未知' : formatBytes(review.freeBytes)}</span>
            <span>需保留 {formatBytes(review.reserveBytes)}</span>
          </div>
          {review.freeBytes !== null && review.freeBytes > 0 && (
            <div className="space-y-1">
              <div className="h-1.5 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${lowSpace ? 'bg-amber-500' : 'bg-[var(--lumina-accent)]'}`}
                  style={{ width: `${Math.max(4, capacityPct)}%` }}
                />
              </div>
              <div className="flex justify-between text-[10px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                <span>本次占用 + 安全保留约占当前剩余空间的 {capacityPct}%</span>
                <span>剩余 {formatBytes(review.freeBytes)}</span>
              </div>
            </div>
          )}
          {lowSpace && <Notice tone="warn">预计目标磁盘空间不足，请减少本次选择或释放空间。</Notice>}
          {review.conflicts === null ? (
            <div>{structureMode === 'by_month' ? '按拍摄年月归档时，上传后才能核对同名文件。' : '当前服务端将在上传时核对同名文件。'}</div>
          ) : review.conflicts.length ? (
            <Notice tone="warn">
              预计有 {review.conflicts.length} 个同名冲突（含队列内）。{holdNameConflicts ? '冲突文件将留在失败列表。' : '冲突文件将自动改名。'}
              <ul className="break-all">{review.conflicts.slice(0, 5).map((name, i) => <li key={i}>{name}</li>)}</ul>
              {review.conflicts.length > 5 && <div>仅展示前 5 个冲突路径</div>}
            </Notice>
          ) : <div>未发现同名冲突</div>}
          <div className="text-zinc-500">预检只发送指纹与文件信息。上传时会重新核对目标路径和可用空间。</div>
          <AddDuplicatesToAlbum result={review.result} albums={albums} />
        </div>
      )}
    </section>
  );
}

export function AddDuplicatesToAlbum({ result, albums }: {
  result: ImportResult; albums: FlatAlbumOption[];
}) {
  const { assignAlbumId } = useUploadQueue();
  const { refreshCatalog } = useCatalog();
  const [albumId, setAlbumId] = useState(assignAlbumId);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const ids = useMemo(() => Array.from(new Set(result.duplicates.map(item => item.existingMediaId).filter(id => id > 0).concat(result.additionalDuplicateIds ?? []))), [result]);
  if (!ids.length || !albums.length) return null;
  const add = async () => {
    if (!albumId || busy) return;
    setBusy(true);
    let done = 0;
    try {
      for (let start = 0; start < ids.length; start += 200) {
        const batch = ids.slice(start, start + 200);
        await api.addAlbumMedia(albumId, batch);
        done += batch.length;
      }
      setMessage(`${done} 项已加入精选集`);
    } catch (err) {
      setMessage(`已处理 ${done} 项，${(err as Error).message}。可再次添加，已加入的项目会跳过。`);
    } finally {
      if (done) refreshCatalog('albums');
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap gap-2 items-center text-xs">
      <select aria-label="已存在照片的目标精选集" className={`${INPUT_CLS} flex-1 min-w-32`} value={albumId ?? ''} disabled={busy}
        onChange={e => { setAlbumId(Number(e.target.value) || null); setMessage(''); }}>
        <option value="">选择精选集</option>
        {albums.map(album => <option key={album.id} value={album.id}>{album.label}</option>)}
      </select>
      <button type="button" className={BTN_SECONDARY} disabled={busy || !albumId} onClick={() => void add()}>
        <Album className="size-3.5 mr-1 inline" />{busy ? '正在添加…' : `将图库已有的 ${ids.length} 项加入精选集`}
      </button>
      {message && <div className="w-full" role="status">{message}</div>}
    </div>
  );
}
