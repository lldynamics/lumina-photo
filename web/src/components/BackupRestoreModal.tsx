import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArchiveRestore, CheckCircle2, DatabaseBackup, Download, HardDrive, Plus, Trash2, Upload } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { api } from '../lib/api';
import { formatBytes, formatFullDateTime } from '../lib/format';
import { galleryReadUrl } from '../lib/gallerySession';
import type { BackupProgress, BackupRestoreResult, BackupSummaryResponse } from '../lib/types';
import { ModalShell } from './shared/ModalShell';
import { EmptyState, Notice } from './shared/ui';

export const BackupRestoreModal: React.FC<{
  open: boolean;
  onClose: () => void;
  onRestored: () => void;
  onNotify: (msg: string) => void;
  embedded?: boolean;
}> = ({ open, onClose, onRestored, onNotify, embedded = false }) => {
  const [summary, setSummary] = useState<BackupSummaryResponse | null>(null);
  const [coverage, setCoverage] = useState<{ identified: number; unverified: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [backupProgress, setBackupProgress] = useState<BackupProgress | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [restoringTarget, setRestoringTarget] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<string | null>(null);
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResult | null>(null);
  const act = useAsyncAction('操作失败');
  const fileRef = useRef<HTMLInputElement>(null);
  const backupWasActive = useRef(false);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    const res = await act.run(() => api.getBackupSummary());
    if (res) setSummary(res);
    setLoading(false);
  }, [act.run]);

  useEffect(() => {
    if (!open) return;
    setRestoreResult(null); setCoverage(null); setConfirmTarget(null);
    void loadSummary();
  }, [open, loadSummary]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const poll = () => void api.getBackupProgress().then((v) => {
      if (!alive) return;
      if (backupWasActive.current && !v.active) void loadSummary();
      if (!v.active) setCancelling(false);
      backupWasActive.current = v.active;
      setBackupProgress(v);
    }).catch(() => {});
    poll();
    const timer = window.setInterval(poll, 800);
    return () => { alive = false; window.clearInterval(timer); };
  }, [open, loadSummary]);

  if (!open) return null;

  const handleCreate = async () => {
    setCreating(true); setCoverage(null); act.clearError();
    try {
      const res = await api.createBackup();
      setSummary(res.summary); setCoverage(res.backup.identityCoverage ?? null);
      onNotify(`已创建备份 ${res.backup.filename}`);
    } catch (err) {
      if ((err as Error).message === '已取消备份') onNotify('已取消整理数据备份');
      else act.setError((err as Error).message);
    } finally { setCreating(false); setBackupProgress(null); setCancelling(false); }
  };

  const applyRestore = async (target: string, fn: () => Promise<BackupRestoreResult>, msg: string) => {
    setRestoringTarget(target); act.clearError();
    try {
      setRestoreResult(await fn()); setConfirmTarget(null); onRestored();
      await loadSummary(); onNotify(msg);
    } catch (err) { act.setError((err as Error).message); }
    finally { setRestoringTarget(null); }
  };

  const statCards = summary ? [
    { label: '核心数据库', val: formatBytes(summary.dbBytes), sub: `${summary.counts.totalMedia.toLocaleString()} 条索引` },
    { label: '整理与相册', val: `${summary.counts.favorites} 收藏 · ${summary.counts.rated} 评分`, sub: `${summary.counts.albums} 精选集 · ${summary.counts.tags} 标签` },
    { label: 'AI 与智能相册', val: `${summary.counts.people} 人物 · ${summary.counts.ocrWithText} OCR`, sub: `${summary.counts.smartAlbums} 智能规则` },
    { label: <span className="flex items-center gap-1"><HardDrive className="w-3 h-3" /> 缩略图与缓存</span>, val: formatBytes(summary.cacheBytes.total), sub: '预览图/人脸/AI模型' },
  ] : [];

  return (
    <ModalShell
      open={open} embedded={embedded} onClose={onClose}
      onEscape={() => { if (!creating && !restoringTarget) onClose(); }}
      ariaLabel="相册元数据备份与合并" title="相册元数据备份与合并"
      subtitle="备份数据库内的收藏、评分、标签、精选集、智能相册、人物命名与 OCR 索引"
      icon={<div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center"><DatabaseBackup className="w-5 h-5" /></div>}
    >
      <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
        {summary && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {statCards.map((c, idx) => (
              <div key={idx} className="rounded-xl bg-zinc-50 dark:bg-zinc-800/70 p-3 border border-zinc-200/70 dark:border-zinc-700/70">
                <div className="text-zinc-500">{c.label}</div>
                <div className="text-sm font-semibold mt-0.5 tabular-nums">{c.val}</div>
                <div className="text-[11px] text-zinc-400 mt-0.5">{c.sub}</div>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-500/30 p-3.5">
          <div>
            <div className="font-semibold text-emerald-900 dark:text-emerald-100">创建全量元数据快照 (.zip)</div>
            <div className="text-[11px] text-emerald-700 dark:text-emerald-300 mt-0.5">此备份只包含整理数据，不包含任何原始照片或视频。请另行备份原文件，并将此快照下载到独立位置。</div>
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={fileRef} type="file" accept=".zip" className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]; e.target.value = '';
                if (f && window.confirm(`确认合并备份「${f.name}」中的整理数据吗？匹配照片的评分、备注等会按备份更新，标签和精选集成员关系会追加。`)) {
                  void applyRestore('upload', () => api.restoreBackupFromFile(f), '已合并上传备份中的元数据');
                }
              }}
            />
            <button type="button" disabled={restoringTarget !== null} onClick={() => fileRef.current?.click()} className="px-3 py-2 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 flex items-center gap-1.5 font-medium">
              <Upload className="w-3.5 h-3.5 text-blue-500" />上传 .zip 合并
            </button>
            <button type="button" disabled={creating || backupProgress?.active} onClick={() => void handleCreate()} className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-medium flex items-center gap-1.5 disabled:opacity-50">
              <Plus className="w-3.5 h-3.5" />{creating || backupProgress?.active ? '正在创建整理数据备份...' : '创建整理数据备份'}
            </button>
            {(creating || backupProgress?.active) && (
              <button
                type="button" disabled={cancelling || !backupProgress?.active} className="px-3 py-2 rounded-xl border border-emerald-500 font-medium disabled:opacity-50"
                onClick={async () => { setCancelling(true); try { await api.cancelBackup(); } catch (err) { act.setError((err as Error).message); setCancelling(false); } }}
              >
                {cancelling ? '正在取消...' : '取消备份'}
              </button>
            )}
          </div>
          {(creating || backupProgress?.active) && (
            <div role="status" className="w-full text-emerald-800 dark:text-emerald-200">
              {backupProgress?.phase === 'fingerprinting' ? `校验原文件 ${backupProgress.done} / ${backupProgress.total}` : backupProgress?.phase === 'packing' ? '正在打包整理数据' : '正在准备数据库快照'}
            </div>
          )}
        </div>

        <p className="text-zinc-600 dark:text-zinc-300">
          合并会按备份更新匹配照片的评分、备注等字段，并追加标签和精选集成员关系。系统会先保存当前整理数据的快照，再次导入快照时也按同样规则合并。
        </p>

        {coverage && <p role="status">本次备份中，{coverage.identified} 条媒体记录已有可用于恢复的内容指纹，{coverage.unverified} 条无法确认身份。恢复时还会核对目标原片。</p>}

        {restoreResult && (
          <Notice tone="info">
            <div className="font-semibold flex items-center gap-1.5"><CheckCircle2 className="w-4 h-4 text-blue-500" />元数据已合并</div>
            <div>
              已合并 {restoreResult.restoredMediaMeta} 条照片整理记录、{restoreResult.restoredAlbums} 个精选集、{restoreResult.restoredTags} 个标签、{restoreResult.restoredSmartAlbums} 条智能相册。已恢复 {restoreResult.restoredFaces} 项人脸归属，跳过 {restoreResult.skippedFaces} 项。
              {restoreResult.albumConflicts > 0 && `有 ${restoreResult.albumConflicts} 个旧相册因名称冲突或父相册无法确定而跳过。`}
              跳过 {restoreResult.missingMedia} 条未匹配记录、{restoreResult.ambiguousMedia} 条有多个匹配的记录。
            </div>
            <div className="text-[11px] opacity-80">已保存合并前快照 {restoreResult.safetyBackupFilename}</div>
          </Notice>
        )}

        <Notice tone="error">{act.error}</Notice>

        <div className="space-y-2">
          <div className="font-medium text-zinc-600 dark:text-zinc-300">已保存的本地备份归档 ({summary?.backups.length ?? 0})</div>
          {loading && !summary ? (
            <div className="py-8 text-center text-zinc-400">加载备份列表...</div>
          ) : !summary || summary.backups.length === 0 ? (
            <EmptyState compact title="暂无本地备份包，点击「创建整理数据备份」生成第一个归档" className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800" />
          ) : (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
              {summary.backups.map((b) => (
                <div key={b.filename} className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 hover:bg-zinc-50 dark:hover:bg-zinc-800/40">
                  <div className="min-w-0">
                    <div className="font-medium font-mono truncate">{b.filename}</div>
                    <div className="text-[11px] text-zinc-400">{formatFullDateTime(b.createdAt)} · {formatBytes(b.sizeBytes)}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <a href={galleryReadUrl(b.downloadUrl)} download={b.filename} className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1">
                      <Download className="w-3 h-3 text-indigo-500" />下载
                    </a>
                    {confirmTarget === b.filename ? (
                      <div className="flex items-center gap-1">
                        <button type="button" disabled={restoringTarget !== null} onClick={() => void applyRestore(b.filename, () => api.restoreBackupByFilename(b.filename), '已合并元数据并保存合并前快照')} className="px-2.5 py-1 rounded-lg bg-amber-600 text-white font-medium">
                          {restoringTarget === b.filename ? '合并中...' : '确认合并'}
                        </button>
                        <button type="button" onClick={() => setConfirmTarget(null)} className="px-2 py-1 rounded-lg text-zinc-500">取消</button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setConfirmTarget(b.filename)} className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-amber-50 dark:hover:bg-amber-950/30 flex items-center gap-1 text-amber-700 dark:text-amber-300">
                        <ArchiveRestore className="w-3 h-3" />合并
                      </button>
                    )}
                    <button
                      type="button" title="删除此备份文件"
                      onClick={() => void act.run(async () => setSummary((await api.deleteBackup(b.filename)).summary), '删除备份文件失败')}
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </ModalShell>
  );
};
