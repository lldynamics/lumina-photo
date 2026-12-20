import { localBatchDirectory, localExportDestination, selectionBatch } from '../../../server/src/exportSelection';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Download, FolderOutput, Package } from 'lucide-react';
import { useAsyncAction, useHostDirBrowser } from '../hooks/useAsync';
import { api } from '../lib/api';
import { formatBytes } from '../lib/format';
import { galleryReadUrl } from '../lib/gallerySession';
import type { ExportQuality, ExportRequest, LocalExportResult, MediaFilterParams } from '../lib/types';
import { HostDirBrowser } from './shared/HostDirBrowser';
import { ModalShell } from './shared/ModalShell';
import { BTN_SECONDARY, Field, INPUT_CLS, Notice, UnderlineTabs } from './shared/ui';

export interface ExportTarget {
  label: string;
  expectedCount?: number;
  scope: 'selection' | 'folder' | 'filter';
  mediaIds?: number[];
  libraryId?: number;
  folderPath?: string;
  includeSubfolders?: boolean;
  filter?: MediaFilterParams;
  defaultZipName: string;
}

const QUALITY_OPTIONS: ReadonlyArray<{ id: ExportQuality; title: string; sub: string }> = [
  { id: 'original', title: '原图无损', sub: '保留原始画质与格式' },
  { id: 'high', title: '高清 JPG', sub: '长边 2048px 通用格式' },
  { id: 'medium', title: '轻量 JPG', sub: '长边 1440px 省空间' },
];

export const ExportModal: React.FC<{
  open: boolean;
  target: ExportTarget | null;
  onClose: () => void;
  isAdmin?: boolean;
}> = ({ open, target, onClose, isAdmin = true }) => {
  const [batchIndex, setBatchIndex] = useState(0);
  const batch = useMemo(() => target?.scope === 'selection' && target.mediaIds
    ? selectionBatch(target.mediaIds, batchIndex) : null, [target, batchIndex]);
  const [tab, setTab] = useState<'zip' | 'local'>('zip');
  const [quality, setQuality] = useState<ExportQuality>('original');
  const [preserveFolders, setPreserveFolders] = useState(true);
  const [includeLiveVideo, setIncludeLiveVideo] = useState(true);
  const [zipName, setZipName] = useState('自己用的一个相册导出');
  const [subfolderName, setSubfolderName] = useState('');
  const [separateBatches, setSeparateBatches] = useState(true);
  const [skipExisting, setSkipExisting] = useState(true);
  const [localResult, setLocalResult] = useState<LocalExportResult | null>(null);

  const act = useAsyncAction('导出失败');
  const exportAbortRef = useRef<AbortController | null>(null);
  const { browse, browsing, path: destPath, setPath: setDestPath, loadDir } = useHostDirBrowser(act.setError);

  useEffect(() => () => { exportAbortRef.current?.abort(); }, []);

  useEffect(() => {
    if (!open || !target) return;
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    setBatchIndex(0);
    setSeparateBatches(true);
    setZipName(target.defaultZipName || '自己用的一个相册导出');
    act.clearError(); setLocalResult(null); setSubfolderName('');
    if (!isAdmin) setTab('zip');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, target, isAdmin]);

  useEffect(() => {
    if (open && isAdmin && tab === 'local' && !browse && !destPath) void loadDir();
  }, [open, isAdmin, tab, browse, destPath, loadDir]);

  useEffect(() => {
    setLocalResult(null);
  }, [quality, preserveFolders, includeLiveVideo, skipExisting, separateBatches, destPath, subfolderName]);

  if (!open || !target) return null;

  const handleClose = () => {
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    onClose();
  };

  const multiple = batch && batch.count > 1;
  const batchDirectory = localBatchDirectory(batch);
  const archiveName = (zipName.trim() || '自己用的一个相册导出') + (multiple ? `-${batch.index + 1}-of-${batch.count}` : '');
  const mediaIds = batch?.ids ?? target.mediaIds;
  const buildRequest = (extra: Partial<ExportRequest> = {}): ExportRequest => ({
    scope: target.scope, expectedCount: mediaIds?.length ?? target.expectedCount,
    mediaIds, libraryId: target.libraryId, folderPath: target.folderPath,
    includeSubfolders: target.includeSubfolders, filter: target.filter,
    quality, preserveFolders, includeLiveVideo, ...extra,
  });

  const handleDownloadZip = () => void act.run(async () => {
    exportAbortRef.current?.abort();
    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;
    try {
      const res = await api.prepareZipExport(buildRequest({ zipName: archiveName }), ctrl.signal);
      if (ctrl.signal.aborted) return;
      const a = document.createElement('a');
      a.href = galleryReadUrl(res.downloadUrl);
      a.download = `${archiveName}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      if (res.warnings?.length) act.setError('以下项目无法完整导出。' + res.warnings.join('、'));
      else if (!multiple) onClose();
    } catch (err) {
      if (ctrl.signal.aborted || (err as Error).name === 'AbortError') return;
      throw err;
    } finally {
      if (exportAbortRef.current === ctrl) exportAbortRef.current = null;
    }
  });

  const handleLocalExport = () => {
    const base = destPath.trim();
    if (act.busy || browsing || !base) return;
    setLocalResult(null);
    void act.run(async () => {
      const finalDest = localExportDestination(base, subfolderName, separateBatches ? batchDirectory : '');
      exportAbortRef.current?.abort();
      const ctrl = new AbortController();
      exportAbortRef.current = ctrl;
      try {
        const res = await api.executeLocalExport(buildRequest({ destPath: finalDest, skipExisting }), ctrl.signal);
        if (!ctrl.signal.aborted) setLocalResult(res);
      } catch (err) {
        if (ctrl.signal.aborted || (err as Error).name === 'AbortError') return;
        throw err;
      } finally {
        if (exportAbortRef.current === ctrl) exportAbortRef.current = null;
      }
    });
  };

  return (
    <ModalShell
      open={open && Boolean(target)} onClose={handleClose} onEscape={handleClose}
      ariaLabel="导出照片与视频" title="导出照片与视频"
      subtitle={<span className="block truncate max-w-sm">范围：{target.label}</span>}
      icon={<FolderOutput className="w-5 h-5 text-indigo-500" />} maxWidthClass="max-w-xl"
    >
      {multiple && (
        <label className="block mx-5 mt-3 text-sm">
          分批导出，每次只处理所选批次
          <select className={INPUT_CLS} disabled={act.busy} value={batch.index}
            onChange={event => { setBatchIndex(Number(event.target.value)); setLocalResult(null); act.clearError(); }}>
            {Array.from({ length: batch.count }, (_, index) => (
              <option key={index} value={index}>第 {index + 1} / {batch.count} 批</option>
            ))}
          </select>
          <span className="text-xs">本批为已选列表第 {batch.offset + 1} 至 {batch.offset + batch.ids.length} 项，请依次导出各批。</span>
        </label>
      )}
      <UnderlineTabs
        value={tab}
        disabled={act.busy}
        onChange={value => { setTab(value); act.clearError(); }}
        tabs={[
          { id: 'zip', label: '打包下载 ZIP（适合手机/跨设备）', icon: <Package className="w-3.5 h-3.5" />, activeClassName: 'border-indigo-600 text-indigo-600 dark:text-indigo-400' },
          { id: 'local', label: '导出到本地文件夹 / U 盘', icon: <FolderOutput className="w-3.5 h-3.5" />, activeClassName: 'border-indigo-600 text-indigo-600 dark:text-indigo-400', hidden: !isAdmin },
        ]}
      />

      <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
        <Field label="导出画质与格式">
          <div className="grid grid-cols-3 gap-2">
            {QUALITY_OPTIONS.map((q) => (
              <button
                key={q.id} type="button" disabled={act.busy} onClick={() => setQuality(q.id)}
                className={`p-2.5 rounded-xl border text-left transition-colors ${
                  quality === q.id
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-200'
                    : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                }`}
              >
                <div className="font-medium">{q.title}</div>
                <div className="text-[10px] text-zinc-500 mt-0.5">{q.sub}</div>
              </button>
            ))}
          </div>
        </Field>

        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" disabled={act.busy} checked={preserveFolders} onChange={(e) => setPreserveFolders(e.target.checked)} />保留相册树状文件夹结构
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" disabled={act.busy} checked={includeLiveVideo} onChange={(e) => setIncludeLiveVideo(e.target.checked)} />同时导出实况照片的视频 (.mov)
          </label>
        </div>

        {tab === 'zip' ? (
          <div className="space-y-4 pt-1">
            <Field label="压缩包文件名">
              <div className="flex items-center gap-1.5">
                <input disabled={act.busy} value={zipName} onChange={(e) => setZipName(e.target.value)} className={`${INPUT_CLS} flex-1`} />
                <span className="text-zinc-400">{multiple && `-${batch.index + 1}-of-${batch.count}`}.zip</span>
              </div>
            </Field>
            <Notice tone="error">{act.error}</Notice>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={handleClose} className={BTN_SECONDARY}>{act.busy ? '取消准备' : '取消'}</button>
              <button type="button" disabled={act.busy} onClick={handleDownloadZip} className="px-5 py-2 rounded-xl font-medium bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 flex items-center gap-1.5">
                <Download className="w-3.5 h-3.5" />{act.busy ? '准备中...' : '生成并下载 ZIP'}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 pt-1">
            <fieldset disabled={act.busy}>
              <Field label="选择导出目标文件夹" extra={browsing && <span role="status">正在读取目录…</span>}>
                <HostDirBrowser
                  browse={browse} onNavigate={(p) => { act.clearError(); setLocalResult(null); void loadDir(p); }}
                  pathValue={destPath} onPathChange={setDestPath}
                  folderIconClass="w-3.5 h-3.5 text-indigo-500" listMaxHeightClass="max-h-36"
                />
              </Field>
            </fieldset>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
              <input disabled={act.busy} value={subfolderName} onChange={(e) => setSubfolderName(e.target.value)} placeholder="可选：新建子目录名（如 精选导出）" className={INPUT_CLS} />
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" disabled={act.busy} checked={skipExisting} onChange={(e) => setSkipExisting(e.target.checked)} />目标已存在同名文件时跳过
              </label>
            </div>
            {batchDirectory && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={separateBatches} disabled={act.busy} onChange={e => setSeparateBatches(e.target.checked)} />
                <span>分批保存到独立子目录（本批为 {batchDirectory}）{!separateBatches && skipExisting && '。当前后续批次的同名文件将被跳过。'}</span>
              </label>
            )}
            {localResult && (
              <Notice tone={localResult.errors.length ? 'warn' : 'success'} role="status"
                icon={!localResult.errors.length && <CheckCircle2 className="w-4 h-4 text-emerald-500" />}>
                <div className="font-semibold">
                  {localResult.errors.length ? '导出有遗漏，已导出' : '已导出'} {localResult.exportedCount} 项（共 {formatBytes(localResult.totalBytes)}）
                  {localResult.skippedExistingCount > 0 && `，跳过已存在 ${localResult.skippedExistingCount} 项`}
                </div>
                <div className="text-[11px] font-mono mt-0.5 break-all">{localResult.destPath}</div>
                {localResult.errors.map((m, i) => <div key={i} className="text-red-600 break-all">{m}</div>)}
              </Notice>
            )}
            <Notice tone="error">{act.error}</Notice>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={handleClose} className={BTN_SECONDARY}>{act.busy ? '取消导出' : '关闭'}</button>
              <button type="button" disabled={act.busy || browsing || !destPath.trim()} onClick={handleLocalExport} className="px-5 py-2 rounded-xl font-medium bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
                {act.busy ? '正在导出...' : '立即导出到此目录'}
              </button>
            </div>
          </div>
        )}
      </div>
    </ModalShell>
  );
};
