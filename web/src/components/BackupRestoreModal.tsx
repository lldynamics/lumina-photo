import { debugFallback } from '../lib/debug';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArchiveRestore, CheckCircle2, DatabaseBackup, Download, HardDrive, Plus, Trash2, Upload } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { api } from '../lib/api';
import { formatBytes, formatFullDateTime } from '../lib/format';
import { confirmRemoval, deletionMessage, describeCoverage } from '../lib/backupReview';
import { galleryReadUrl, sessionProof } from '../lib/gallerySession';
import type { BackupProgress, BackupRestoreResult, BackupSummaryResponse } from '../lib/types';
import { ModalShell } from './shared/ModalShell';
import { DatabaseSnapshotsSection } from './DatabaseSnapshotsSection';
import { EmptyState, Notice } from './shared/ui';

function MergeWarnings({ result }: { result: BackupRestoreResult }) {
  return <>
    {result.legacyPrivacy && <p>旧版备份可能缺少文件夹锁和成员访问范围记录。请先核对目标图库的隐私设置。</p>}
    {!!result.skippedPrivateMedia && <p>有 {result.skippedPrivateMedia} 条照片的访问范围无法核实，已从合并清单中排除。</p>}
    {!!(result.skippedTags || result.skippedTagLinks) && <p>有 {result.skippedTags} 个标签、{result.skippedTagLinks} 条标签关联因身份、权限或照片无法核实而跳过。</p>}
    {!!(result.skippedPrivateMedia || result.skippedTags || result.skippedTagLinks) && <p>请保留原备份，核对账号、图库和文件夹保护设置。</p>}
  </>;
}

export const BackupRestoreModal: React.FC<{
  open: boolean;
  onClose: () => void;
  onRestored: () => void;
  onNotify: (msg: string) => void;
  embedded?: boolean;
}> = ({ open, onClose, onRestored, onNotify, embedded = false }) => {
  const [summary, setSummary] = useState<BackupSummaryResponse | null>(null);
  const [coverage, setCoverage] = useState<string | null>(null);
  const [review, setReview] = useState<{
    archive: BackupSummaryResponse['backups'][number]; session: string | null; ready: boolean; warning: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [backupProgress, setBackupProgress] = useState<BackupProgress | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [restoringTarget, setRestoringTarget] = useState<string | null>(null);
  const [pending, setPending] = useState<{ source: File | string; result: BackupRestoreResult } | null>(null);
  const [splitPeople, setSplitPeople] = useState(false);
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResult | null>(null);
  const act = useAsyncAction('操作失败');
  const fileRef = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const backupBusy = creating || restoringTarget !== null || act.busy;
  const localBusy = backupBusy || snapshotBusy;
  const busy = localBusy || Boolean(backupProgress?.active);
  const backupWasActive = useRef(false);

  const summaryRequest = useRef<AbortController | null>(null);
  const [summaryError, setSummaryError] = useState('');
  const loadSummary = useCallback(async () => {
    summaryRequest.current?.abort();
    const ctrl = summaryRequest.current = new AbortController();
    setLoading(true);
    setSummaryError('');
    try {
      const data = await api.getBackupSummary(ctrl.signal);
      if (!ctrl.signal.aborted) setSummary(data);
    } catch {
      if (!ctrl.signal.aborted) setSummaryError('无法读取备份列表。');
    } finally { if (!ctrl.signal.aborted) setLoading(false); }
  }, []);

  const applySummary = (data: BackupSummaryResponse) => {
    summaryRequest.current?.abort();
    setLoading(false);
    setSummaryError('');
    setSummary(data);
  };

  useEffect(() => {
    if (!open) return;
    setRestoreResult(null); setCoverage(null); setPending(null);
    void loadSummary();
    return () => summaryRequest.current?.abort();
  }, [open, loadSummary]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const v = await api.getBackupProgress();
        if (!alive) return;
        if (backupWasActive.current && !v.active) void loadSummary();
        if (!v.active) setCancelling(false);
        backupWasActive.current = v.active;
        setBackupProgress(v);
      } catch { /* retry on the next tick */ debugFallback('BackupRestoreModal.pollRestore'); }
      finally { inFlight = false; }
    };
    poll();
    const timer = window.setInterval(poll, 800);
    return () => { alive = false; window.clearInterval(timer); };
  }, [open, loadSummary]);

  // The timer only unlocks the confirmation button. It never issues a delete request.
  useEffect(() => {
    if (!review) return;
    if (!open || !summary?.backups.includes(review.archive) || creating || restoringTarget || backupProgress?.active) {
      setReview(null);
      return;
    }
    const cancel = () => setReview(null);
    window.addEventListener('storage', cancel);
    const timer = review.ready ? undefined : window.setTimeout(() => {
      setReview(current => current === review ? { ...review, ready: true } : current);
    }, 3000);
    return () => {
      window.removeEventListener('storage', cancel);
      window.clearTimeout(timer);
    };
  }, [review, open, summary, creating, restoringTarget, backupProgress?.active]);

  if (!open) return null;

  const handleCreate = async () => {
    if (busy || running.current) return;
    running.current = true;
    setCreating(true); setCoverage(null); act.clearError();
    try {
      const res = await api.createBackup();
      applySummary(res.summary); setCoverage(describeCoverage(res.backup));
      onNotify(`已创建备份 ${res.backup.filename}`);
    } catch (err) {
      if ((err as Error).message === '已取消备份') onNotify('已取消整理数据备份');
      else act.setError((err as Error).message);
    } finally { running.current = false; setCreating(false); setBackupProgress(null); setCancelling(false); }
  };

  const merge = async (source: File | string, preview: boolean) => {
    if (busy || running.current) return;
    running.current = true;
    const target = typeof source === 'string' ? source : source.name;
    setRestoringTarget(target);
    act.clearError();
    setRestoreResult(null);
    if (preview) { setPending(null); setSplitPeople(false); }
    try {
      const planId = !preview && pending?.source === source ? pending.result.planId : undefined;
      if (!preview && !planId) throw new Error('请重新预览备份后再确认合并');
      const result = typeof source === 'string'
        ? await api.restoreBackupByFilename(source, preview, !preview && splitPeople,planId)
        : await api.restoreBackupFromFile(source, preview, !preview && splitPeople,planId);
      if (preview) {
        setPending({ source, result });
      } else {
        setRestoreResult(result);
        setPending(null);
        onRestored();
        await loadSummary();
        onNotify('已合并元数据并保存合并前快照');
      }
    } catch (err) {
      setPending(null);
      if ((err as Error).message === '已取消恢复') onNotify('已取消备份恢复');
      else act.setError((err as Error).message);
    }
    finally { running.current = false; setRestoringTarget(null); setCancelling(false); }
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
      disableClose={localBusy} onEscape={onClose}
      ariaLabel="相册元数据备份与合并" title="备份健康与恢复"
      subtitle="检查原片、手机回执、整库快照与整理数据，定期演练恢复"
      icon={<div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center"><DatabaseBackup className="w-5 h-5" /></div>}
    >
      <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
        <DatabaseSnapshotsSection disabled={backupBusy || Boolean(backupProgress?.active)} onBusyChange={setSnapshotBusy} />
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
            <div className="font-semibold text-emerald-900 dark:text-emerald-100">创建整理数据备份 (.zip)</div>
            <div className="text-[11px] text-emerald-700 dark:text-emerald-300 mt-0.5">ZIP 只用于合并整理数据，不含原片、账号、家庭相册和评论、同步记录、上传历史或自动入库配置。整库请使用上方完整快照，照片和视频须另存。</div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef} type="file" accept=".zip" className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]; e.target.value = '';
                if (f) void merge(f, true);
              }}
            />
            <button type="button" disabled={busy} onClick={() => fileRef.current?.click()} className="px-3 py-2 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 flex items-center gap-1.5 font-medium transition-colors">
              <Upload className="w-3.5 h-3.5 text-[var(--lumina-accent-text)]" />上传 .zip 预览
            </button>
            <button type="button" disabled={busy} onClick={() => void handleCreate()} className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-medium flex items-center gap-1.5 disabled:opacity-50">
              <Plus className="w-3.5 h-3.5" />{creating || (backupProgress?.active && backupProgress.mode !== 'restore') ? '正在创建整理数据备份...' : '创建整理数据备份'}
            </button>
            {(creating || restoringTarget !== null || backupProgress?.active) && (
              <button
                type="button" disabled={cancelling || (!backupProgress?.active && !restoringTarget)} className="px-3 py-2 rounded-xl border border-emerald-500 font-medium disabled:opacity-50"
                onClick={async () => { setCancelling(true); try { await api.cancelBackup(); } catch (err) { act.setError((err as Error).message); setCancelling(false); } }}
              >
                {cancelling ? '正在取消...' : (restoringTarget || backupProgress?.mode === 'restore') ? '取消合并' : '取消备份'}
              </button>
            )}
          </div>
          {(creating || restoringTarget !== null || backupProgress?.active) && (
            <div role="status" className="w-full text-emerald-800 dark:text-emerald-200">
              {backupProgress?.phase === 'matching'
                ? `核对与匹配照片 ${backupProgress.total ? Math.floor(100 * backupProgress.done / backupProgress.total) : 0}%`
                : backupProgress?.phase === 'restoring'
                  ? '正在解压并校验备份数据库'
                  : backupProgress?.phase === 'fingerprinting'
                    ? `校验原文件 ${backupProgress.done} / ${backupProgress.total}`
                    : backupProgress?.phase === 'packing'
                      ? '正在打包整理数据'
                      : '正在准备数据库快照'}
            </div>
          )}
        </div>

        <p className="text-zinc-600 dark:text-zinc-300">
          全局管理员下载的数据库备份包含成员的个人标签及其与照片的关联，请妥善保管。合并会按备份更新匹配照片的评分、备注等字段，并追加标签和精选集成员关系。系统会先保存当前整理数据的快照，再次导入快照时也按同样规则合并。
        </p>

        {restoringTarget && <p role="status">正在核对「{restoringTarget}」…</p>}
        {pending && (
          <section className="rounded-xl border border-amber-400 p-4 space-y-2 break-words" aria-label="合并预览">
            <h3 className="font-semibold">合并预览 · {typeof pending.source === 'string' ? pending.source : pending.source.name}</h3>
            <p>匹配 {pending.result.restoredMediaMeta} 条，未找到 {pending.result.missingMedia} 条，多重匹配 {pending.result.ambiguousMedia} 条。可恢复 {pending.result.restoredOriginals} 条母版关联，跳过 {pending.result.skippedOriginals} 条。</p>
            <p>将覆盖匹配项的评分、收藏、备注等，合并 {pending.result.restoredTags} 个标签并追加精选集成员。确认后重新核验文件并保存合并前快照。</p>
            <MergeWarnings result={pending.result} />
            {!!pending.result.personConflicts && (
              <label className="block"><input type="checkbox" disabled={busy} checked={splitPeople} onChange={e => setSplitPeople(e.target.checked)} /> 将 {pending.result.personConflicts} 组冲突人物按备份拆分。默认保留 {pending.result.preservedFaces} 张人脸的当前归属。</label>
            )}
            <button type="button" disabled={busy} onClick={() => void merge(pending.source, false)} className="rounded-lg px-3 py-2 text-white bg-amber-700">确认合并</button>
            <button type="button" disabled={busy} onClick={() => setPending(null)} className="px-3 py-2">取消</button>
          </section>
        )}
        {coverage && <p role="status">{coverage}</p>}

        {restoreResult && (
          <Notice tone="info">
            <div className="font-semibold flex items-center gap-1.5"><CheckCircle2 className="w-4 h-4 text-blue-500" />元数据已合并</div>
            <div>
              已合并 {restoreResult.restoredMediaMeta} 条照片整理记录、{restoreResult.restoredAlbums} 个精选集、{restoreResult.restoredTags} 个标签、{restoreResult.restoredSmartAlbums} 条智能相册。匹配到 {restoreResult.matchedFaces} 张已有的人脸。已恢复 {restoreResult.restoredPeople} 位人物、{restoreResult.restoredFaces} 项人脸归属，跳过 {restoreResult.skippedFaces} 项（其中 {restoreResult.preservedFaces} 项保留当前归属），检测到 {restoreResult.personConflicts} 组人物冲突。恢复 {restoreResult.restoredOriginals} 条母版关联，跳过 {restoreResult.skippedOriginals} 条。
              {restoreResult.albumConflicts > 0 && `有 ${restoreResult.albumConflicts} 个相册因权限、名称冲突、父相册或标签规则无法确定而跳过。`}
              跳过 {restoreResult.missingMedia} 条未匹配记录、{restoreResult.ambiguousMedia} 条有多个匹配的记录。
            </div>
            <MergeWarnings result={restoreResult} />
            <div className="text-[11px] opacity-80">已保存合并前快照 {restoreResult.safetyBackupFilename}</div>
          </Notice>
        )}

        <Notice tone="error">{act.error}</Notice>
        {summaryError && <Notice tone="error">{summaryError}<button className="underline" onClick={() => void loadSummary()}>重试</button></Notice>}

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
                  <div className="flex flex-wrap items-center gap-1.5">
                    <a href={galleryReadUrl(b.downloadUrl)} download={b.filename} className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1">
                      <Download className="w-3 h-3 text-indigo-500" />下载
                    </a>
                    <button type="button" disabled={busy} onClick={() => void merge(b.filename, true)} className="px-2.5 py-1 rounded-lg border border-amber-300 flex items-center gap-1 text-amber-700 dark:text-amber-300">
                      <ArchiveRestore className="w-3 h-3" />预览合并
                    </button>
                    {review?.archive === b ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <p role="alert" className="w-full break-all whitespace-pre-line text-rose-600 dark:text-rose-400">{review.warning}</p>
                        <button type="button" className="px-2 py-2" onClick={() => setReview(null)}>取消</button>
                        <button type="button" className="px-2 py-2 text-rose-600 disabled:opacity-60"
                          disabled={!review.ready || busy || pending?.source === b.filename}
                          onClick={() => {
                            setReview(null);
                            if (!confirmRemoval(review, summary.backups, sessionProof, message => message === review.warning)) return;
                            void act.run(async () => applySummary((await api.deleteBackup(b.filename)).summary), '删除备份文件失败');
                          }}>
                          {review.ready ? '确认删除' : '请等待 3 秒'}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button" title="删除此备份文件" aria-label={`删除备份 ${b.filename}`}
                        disabled={busy || pending?.source === b.filename || !!review}
                        onClick={() => setReview({ archive: b, session: sessionProof(), ready: false, warning: deletionMessage(b, summary.backups) })}
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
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
