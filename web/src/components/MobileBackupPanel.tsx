import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Cable, Check, CheckCircle2, Clock, Copy, Cpu, FolderOpen, FolderSync, Inbox, KeyRound,
  Loader2, Pause, Pencil, Play, Plus, QrCode, RefreshCw, ShieldCheck, Smartphone, Sparkles, StopCircle, Trash2, Wifi,
} from 'lucide-react';
import { useAsyncAction, useCopyText, useHostDirBrowser } from '../hooks/useAsync';
import { api } from '../lib/api';
import { describeIngestPhase, formatCleanupResult, formatIngestResult, type CleanupSelection } from '../lib/backupCleanup';
import { flattenFolderTrees, formatFolderKey, parseFolderKey } from '../lib/folderTree';
import { formatBytes, svgToDataUrl } from '../lib/format';
import type {
  IngestDuplicateAction, IngestStructureMode, IngestWatcher, LibraryFolderTree,
  SourceCleanupPreview, SourceCleanupResult, TransferPairingResponse,
} from '../lib/types';
import { SourceCleanupPanel } from './SourceCleanupPanel';
import TransferHistoryPanel from './TransferHistoryPanel';
import { HostDirBrowser } from './shared/HostDirBrowser';
import { EmptyState, Field, FolderSelect, Notice, SegmentedControl } from './shared/ui';

const STRUCTURE_LABELS: Record<IngestStructureMode, string> = {
  by_month: '按拍摄年月归档 (YYYY/YYYY-MM)',
  preserve: '保留原目录层级',
  flat: '直接平铺放入目标目录',
};

const DUPLICATE_LABELS: Record<IngestDuplicateAction, string> = {
  keep: '重复文件留在收件箱',
  trash: '确认交接后重复文件移入废纸篓',
};

const POLL_OPTIONS: ReadonlyArray<{ sec: number; label: string }> = [
  { sec: 0, label: '仅实时事件监听' },
  { sec: 60, label: '每 1 分钟补扫 (SMB/NFS)' },
  { sec: 300, label: '每 5 分钟补扫 (SMB/NFS)' },
  { sec: 900, label: '每 15 分钟补扫' },
];

const pollLabel = (sec: number) =>
  sec <= 0 ? '仅事件监听' : sec < 120 ? `每 ${sec} 秒补扫` : `每 ${Math.round(sec / 60)} 分钟补扫`;

const nextPollSec = (cur: number) => {
  const idx = POLL_OPTIONS.findIndex((o) => o.sec === cur);
  return POLL_OPTIONS[(idx + 1) % POLL_OPTIONS.length].sec;
};

const fmtShortTime = (iso: string) =>
  new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

export const MobileBackupPanel: React.FC<{
  folderTrees: LibraryFolderTree[];
  onIngested: () => void;
  onNotify: (msg: string) => void;
  onOpenLan: () => void;
  onOpenLibraries: () => void;
  onJumpToFolder?: (libraryId: number, folderPath: string) => void;
  onOpenInbox?: () => void;
}> = ({ folderTrees, onIngested, onNotify, onOpenLan, onOpenLibraries, onJumpToFolder, onOpenInbox }) => {
  const [watchers, setWatchers] = useState<IngestWatcher[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [runningIds, setRunningIds] = useState<Set<number>>(new Set());
  const [cancellingIds, setCancellingIds] = useState<Set<number>>(new Set());
  const [guideTab, setGuideTab] = useState<'lumina' | 'photosync' | 'android' | 'usb'>('lumina');
  const [expandedLogsId, setExpandedLogsId] = useState<number | null>(null);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);

  // Automatic receiver discovery status (GET /api/ingest/backup-service)
  const [backupServiceEndpoint, setBackupServiceEndpoint] = useState<string | null | undefined>(undefined);

  // Inline watcher rule editor
  const [editingWatcherId, setEditingWatcherId] = useState<number | null>(null);
  const [editName, setEditName] = useState('');
  const [editTargetKey, setEditTargetKey] = useState('');
  const [editStructureMode, setEditStructureMode] = useState<IngestStructureMode>('by_month');
  const [editDuplicateAction, setEditDuplicateAction] = useState<IngestDuplicateAction>('trash');
  const [editPollIntervalSec, setEditPollIntervalSec] = useState(0);
  const [editAutoIndexAi, setEditAutoIndexAi] = useState(true);

  // Safe post-backup inbox cleanup state (one watcher open at a time)
  const [cleanupWatcherId, setCleanupWatcherId] = useState<number | null>(null);
  const [cleanupPreview, setCleanupPreview] = useState<SourceCleanupPreview | null>(null);
  const [cleanupLoading, setCleanupLoading] = useState(false);
  const [cleanupExecuting, setCleanupExecuting] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupResult, setCleanupResult] = useState<SourceCleanupResult | null>(null);
  const cleanupAbortRef = useRef<AbortController | null>(null);

  // Lumina Transfer (iOS native uploader) pairing generator state (ephemeral, never persisted)
  const [pairEndpoint, setPairEndpoint] = useState(() =>
    typeof window !== 'undefined' && window.location.protocol === 'https:' ? window.location.origin : '',
  );
  const [pairToken, setPairToken] = useState('');
  const [pairWatcherId, setPairWatcherId] = useState<string | null>(null);
  const [pairing, setPairing] = useState<TransferPairingResponse | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [targetKey, setTargetKey] = useState('');
  const [structureMode, setStructureMode] = useState<IngestStructureMode>('by_month');
  const [duplicateAction, setDuplicateAction] = useState<IngestDuplicateAction>('trash');
  const [autoIndexAi, setAutoIndexAi] = useState(true);
  const [pollIntervalSec, setPollIntervalSec] = useState(0);

  const act = useAsyncAction('操作失败');
  const { copiedKey, copy } = useCopyText();
  const { browse, browsing, path: sourcePath, setPath: setSourcePath, loadDir } = useHostDirBrowser((m) => act.setError(m));
  const flatFolders = useMemo(() => flattenFolderTrees(folderTrees), [folderTrees]);

  const watcherRequest = useRef<AbortController | null>(null);
  useEffect(() => () => { cleanupAbortRef.current?.abort(); watcherRequest.current?.abort(); }, []);

  const loadWatchers = useCallback(async (silent = false) => {
    if (silent && watcherRequest.current) return;
    watcherRequest.current?.abort();
    const controller = new AbortController();
    watcherRequest.current = controller;
    if (!silent) setLoading(true);
    const res = silent
      ? await api.getIngestWatchers(controller.signal).catch(() => null)
      : await act.run(() => api.getIngestWatchers(controller.signal), '加载自动收件箱失败');
    if (controller.signal.aborted) return;
    watcherRequest.current = null;
    if (res) {
      setWatchers(res.watchers);
      if (!silent && res.watchers.length === 0) setShowCreateForm(true);
    }
    if (!silent) setLoading(false);
  }, [act.run]);

  useEffect(() => { void loadWatchers(); }, [loadWatchers]);
  useEffect(() => { if (showCreateForm && !browse) void loadDir(); }, [showCreateForm, browse, loadDir]);

  useEffect(() => {
    let alive = true;
    void api.getBackupService()
      .then((res) => {
        if (!alive) return;
        setBackupServiceEndpoint(res.endpoint);
        if (res.endpoint) {
          setPairEndpoint((prev) => prev.trim() ? prev : res.endpoint!);
        }
      })
      .catch(() => { if (alive) setBackupServiceEndpoint(null); });
    return () => { alive = false; };
  }, []);

  // Poll watchers silently only while at least one watcher is actively running or cleaning.
  const hasActiveRun = watchers.some((w) => w.isRunning) || runningIds.size > 0 || cleanupExecuting;
  useEffect(() => {
    if (!hasActiveRun) return;
    const timer = window.setInterval(() => {
      void loadWatchers(true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveRun, loadWatchers]);

  useEffect(() => {
    if (flatFolders.length === 0) return;
    if (!targetKey || !flatFolders.some((f) => formatFolderKey(f.libraryId, f.folderPath) === targetKey && !f.isLockedSealed)) {
      const first = flatFolders.find((f) => !f.isLockedSealed);
      setTargetKey(first ? formatFolderKey(first.libraryId, first.folderPath) : '');
    }
  }, [flatFolders, targetKey]);

  useEffect(() => {
    if (pairWatcherId === null && watchers.length > 0) {
      setPairWatcherId(String(watchers[0].id));
    } else if (pairWatcherId && !watchers.some((w) => String(w.id) === pairWatcherId)) {
      setPairWatcherId('');
      setPairing(null);
    }
  }, [watchers, pairWatcherId]);

  const closeCleanupPanel = useCallback(() => {
    cleanupAbortRef.current?.abort();
    cleanupAbortRef.current = null;
    setCleanupExecuting(false);
    setCleanupWatcherId(null);
    setCleanupPreview(null);
    setCleanupLoading(false);
    setCleanupError(null);
    setCleanupResult(null);
  }, []);

  const inspectWatcherCleanup = useCallback(async (watcherId: number) => {
    cleanupAbortRef.current?.abort();
    const controller = new AbortController();
    cleanupAbortRef.current = controller;
    setCleanupExecuting(false);
    setCleanupPreview(null);
    setCleanupWatcherId(watcherId);
    setCleanupLoading(true);
    setCleanupError(null);
    setCleanupResult(null);
    try {
      const res = await api.previewIngestCleanup(watcherId, controller.signal);
      if (!controller.signal.aborted) setCleanupPreview(res);
    } catch (err) {
      if (!controller.signal.aborted) {
        setCleanupPreview(null);
        setCleanupError((err as Error).message || '核验收件箱失败');
      }
    } finally {
      if (cleanupAbortRef.current === controller) {
        cleanupAbortRef.current = null;
        setCleanupLoading(false);
      }
    }
  }, []);

  const executeWatcherCleanup = async (watcherId: number, opts: CleanupSelection) => {
    if (cleanupAbortRef.current) return;
    const controller = new AbortController();
    cleanupAbortRef.current = controller;
    setCleanupExecuting(true);
    setCleanupError(null);
    try {
      const res = await api.executeIngestCleanup(watcherId, {
        confirm: true,
        planId: cleanupPreview?.planId,
        cleanDuplicates: opts.cleanDuplicates,
        cleanRetained: opts.cleanRetained,
        pruneEmptyDirs: opts.pruneEmptyDirs,
      }, controller.signal);
      if (controller.signal.aborted) return;
      setWatchers((prev) => prev.map((x) => (x.id === watcherId ? res.watcher : x)));
      setCleanupResult(res);
      setHistoryRefreshKey((k) => k + 1);
      onNotify(formatCleanupResult(res));
      // Refresh preview after cleanup so counts accurately reflect remaining items.
      const fresh = await api.previewIngestCleanup(watcherId, controller.signal).catch(() => null);
      if (!controller.signal.aborted) setCleanupPreview(fresh);
    } catch (err) {
      if (controller.signal.aborted) return;
      setCleanupPreview(null);
      await loadWatchers(true);
      if (controller.signal.aborted) return;
      setCleanupError((err as Error).message || '执行收件箱安全清理失败');
    } finally {
      if (cleanupAbortRef.current === controller) {
        cleanupAbortRef.current = null;
        setCleanupExecuting(false);
      }
    }
  };

  const openEditor = (w: IngestWatcher) => {
    if (editingWatcherId === w.id) {
      setEditingWatcherId(null);
      return;
    }
    setEditingWatcherId(w.id);
    setEditName(w.name);
    setEditTargetKey(formatFolderKey(w.targetLibraryId, w.targetFolderPath));
    setEditStructureMode(w.structureMode);
    setEditDuplicateAction(w.duplicateAction);
    setEditPollIntervalSec(w.pollIntervalSec);
    setEditAutoIndexAi(w.autoIndexAi);
  };

  const handleSaveEdit = async (e: React.FormEvent, w: IngestWatcher) => {
    e.preventDefault();
    const target = parseFolderKey(editTargetKey);
    if (!target || act.busy) return;
    const targetChanged = target.libraryId !== w.targetLibraryId || target.folderPath !== w.targetFolderPath;
    const res = await act.run(() => api.updateIngestWatcher(w.id, {
      name: editName.trim() || w.name,
      targetLibraryId: target.libraryId,
      targetFolderPath: target.folderPath,
      structureMode: editStructureMode,
      duplicateAction: editDuplicateAction,
      pollIntervalSec: editPollIntervalSec,
      autoIndexAi: editAutoIndexAi,
    }), '保存自动收件箱配置失败');
    if (res) {
      setWatchers(res.watchers);
      setEditingWatcherId(null);
      if (targetChanged && pairWatcherId === String(w.id)) {
        setPairing(null);
      }
      onNotify(
        targetChanged
          ? `已更新「${res.watcher.name}」。若已配对上传助手，请重新生成配对配置以更新目标目录`
          : `已保存「${res.watcher.name}」配置`,
      );
    }
  };

  const handleGeneratePairing = async (e: React.FormEvent) => {
    e.preventDefault();
    setPairingError(null);
    setPairingBusy(true);
    try {
      const res = await api.createTransferPairing({
        endpoint: pairEndpoint.trim(),
        ...(window.location.protocol === 'https:' ? { galleryOrigin: window.location.origin } : {}),
        token: pairToken.trim() || undefined,
        generateToken: pairToken.trim().length === 0,
        watcherId: pairWatcherId ? Number(pairWatcherId) : null,
      });
      setPairing(res);
      onNotify('已生成 Lumina 上传助手配对二维码（令牌仅临时展示，不写入数据库）');
    } catch (err) {
      setPairingError((err as Error).message || '生成配对二维码失败');
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = sourcePath.trim();
    const target = parseFolderKey(targetKey);
    if (act.busy || browsing || !trimmed || !target) return;
    const res = await act.run(() => api.createIngestWatcher({
      name: name.trim() || undefined,
      sourcePath: trimmed,
      targetLibraryId: target.libraryId,
      targetFolderPath: target.folderPath,
      structureMode,
      duplicateAction,
      autoIndexAi,
      pollIntervalSec,
      enabled: true,
    }), '添加自动收件箱失败');
    if (res) {
      setWatchers(res.watchers); setName(''); setShowCreateForm(false);
      onNotify(`已添加自动收件箱「${res.watcher.name}」，新照片落盘后将自动去重入库`);
    }
  };

  const patchWatcher = async (w: IngestWatcher, patch: Parameters<typeof api.updateIngestWatcher>[1], fallback: string, msg: (next: IngestWatcher) => string) => {
    const res = await act.run(() => api.updateIngestWatcher(w.id, patch), fallback);
    if (res) { setWatchers(res.watchers); onNotify(msg(res.watcher)); }
  };

  const copyPairing = async (value: string, key: string, success: string) => {
    onNotify(await copy(value, key) ? success : '复制失败，请手动选择并复制');
  };

  const handleCancelRun = async (w: IngestWatcher) => {
    setCancellingIds((prev) => new Set(prev).add(w.id));
    try {
      await api.cancelIngestWatcher(w.id);
      onNotify(`正在安全停止「${w.name}」（等待当前文件处理完成）`);
    } catch (err) {
      act.setError((err as Error).message || '停止入库失败');
    } finally {
      setCancellingIds((prev) => { const next = new Set(prev); next.delete(w.id); return next; });
    }
  };

  const handleRunNow = async (w: IngestWatcher) => {
    if (!window.confirm(`请确认「${w.name}」中的文件都已传输完毕。立即入库会移动新原件并清理已核验的转移留底。${DUPLICATE_LABELS[w.duplicateAction]}。继续吗？`)) return;
    if (cleanupWatcherId === w.id) closeCleanupPanel();
    setRunningIds((prev) => new Set(prev).add(w.id));
    act.clearError();
    try {
      const res = await api.runIngestWatcher(w.id);
      setWatchers((prev) => prev.map((x) => (x.id === w.id ? res.watcher : x)));
      setHistoryRefreshKey((k) => k + 1);
      if (res.importedCount > 0 || res.trashedDuplicateCount > 0) onIngested();
      if (res.errorCount && res.errors.length) act.setError(res.errors.slice(0,3).join('；'));
      onNotify(formatIngestResult(res));
    } catch (err) {
      await loadWatchers();
      act.setError((err as Error).message || '立即入库失败');
    } finally {
      setRunningIds((prev) => { const next = new Set(prev); next.delete(w.id); return next; });
    }
  };

  const totalKeptDuplicates = watchers.reduce((sum, w) => sum + (w.keptDuplicateCount ?? 0), 0);
  const totalPendingTransfers = watchers.reduce((sum, w) => sum + (w.pendingTransferCount ?? 0), 0);

  return (
    <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
      <div className="rounded-2xl border border-blue-200/80 dark:border-blue-500/30 bg-blue-50/70 dark:bg-blue-950/25 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0"><FolderSync className="w-5 h-5" /></div>
          <div className="space-y-1">
            <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">自动收件箱入库与安全清理（Lumina 上传助手 / PhotoSync / Mac 图像捕捉）</div>
            <p className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">
              普通同步文件自动查重、复制入库，原件留在收件箱。上传助手提交完整清单并通过原片和实况视频核验后才会自动移动。确认同步结束后可用「核验并清理」释放收件箱空间。
            </p>
            {(totalKeptDuplicates > 0 || totalPendingTransfers > 0) && (
              <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
                {totalPendingTransfers > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300 font-medium">
                    待处理手机回执 {totalPendingTransfers} 项
                  </span>
                )}
                {totalKeptDuplicates > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 font-medium">
                    收件箱留存重复 {totalKeptDuplicates} 项可核验清理
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-center">
          {onOpenInbox && (
            <button type="button" onClick={onOpenInbox} className="px-3 py-2 rounded-xl text-xs font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1.5">
              <Inbox className="w-3.5 h-3.5 text-emerald-500" />待整理挑片
            </button>
          )}
          <button type="button" onClick={onOpenLan} className="px-3 py-2 rounded-xl text-xs font-medium bg-white dark:bg-zinc-900 border border-blue-200 dark:border-blue-700 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/50 flex items-center gap-1.5">
            <Wifi className="w-3.5 h-3.5" />手机扫码访问
          </button>
        </div>
      </div>

      <Notice tone="error" icon={<AlertTriangle className="w-4 h-4" />}>{act.error}</Notice>

      {folderTrees.length === 0 ? (
        <EmptyState
          className="rounded-2xl border border-zinc-200 dark:border-zinc-800"
          title="请先添加至少一个正式图库目录"
          subtitle="自动收件箱需要将接收到的照片查重后归档到你的正式图库目录中。"
          action={<button type="button" onClick={onOpenLibraries} className="px-4 py-2 rounded-xl bg-blue-600 text-white font-medium">去添加图库目录</button>}
        />
      ) : (
        <>
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="font-semibold text-zinc-700 dark:text-zinc-200">已配置的自动收件箱 ({watchers.length})</div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => void loadWatchers()} className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500" title="刷新状态">
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
                <button type="button" onClick={() => setShowCreateForm((v) => !v)} className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-medium flex items-center gap-1">
                  <Plus className="w-3.5 h-3.5" />{showCreateForm ? '收起新建表单' : '添加收件箱'}
                </button>
              </div>
            </div>

            {loading ? (
              <div className="py-8 text-center text-zinc-400">正在读取自动收件箱配置...</div>
            ) : watchers.length === 0 ? (
              <EmptyState compact title="尚未配置自动收件箱目录。在下方选择一个图库外的独立文件夹即可启用。" className="rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700" />
            ) : (
              <div className="space-y-2.5">
                {watchers.map((w) => {
                  const busy = runningIds.has(w.id) || w.isRunning;
                  const cancelling = cancellingIds.has(w.id);
                  const cleanupOpen = cleanupWatcherId === w.id;
                  const isEditing = editingWatcherId === w.id;
                  const keptDups = w.keptDuplicateCount ?? 0;
                  const pendingTransfers = w.pendingTransferCount ?? 0;
                  const pct = w.progress && w.progress.total > 0
                    ? Math.min(99, Math.round((w.progress.processed / w.progress.total) * 100))
                    : null;

                  return (
                    <div key={w.id} className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-800/30 p-4 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{w.name}</span>
                            {busy ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300 flex items-center gap-1">
                                <Loader2 className="w-3 h-3 animate-spin" />
                                {w.progress ? describeIngestPhase(w.progress.phase) : '入库处理中'}
                              </span>
                            ) : !w.enabled ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">已暂停</span>
                            ) : !w.isSourceOnline || !w.isTargetOnline ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">{!w.isSourceOnline ? '收件箱目录不可访问' : '目标图库未挂载'}</span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300 flex items-center gap-1"><CheckCircle2 className="w-3 h-3" />实时监听中</span>
                            )}
                            {pendingTransfers > 0 && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
                                待处理回执 {pendingTransfers}
                              </span>
                            )}
                            {keptDups > 0 && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                                待核验重复 {keptDups}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-300 font-mono">
                            <span className="truncate">{w.sourcePath}</span>
                            <button type="button" onClick={() => void copy(w.sourcePath)} className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 shrink-0" title="复制收件箱路径">
                              {copiedKey === w.sourcePath ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3 text-zinc-400" />}
                            </button>
                          </div>

                          <div className="text-[11px] text-zinc-500 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                            {onJumpToFolder ? (
                              <button
                                type="button"
                                onClick={() => onJumpToFolder(w.targetLibraryId, w.targetFolderPath)}
                                className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
                                title="前往目标相册文件夹"
                              >
                                <FolderOpen className="w-3 h-3" />
                                目标：[{w.targetLibraryName}] {w.targetFolderPath || '根目录'}
                              </button>
                            ) : (
                              <span>目标：[{w.targetLibraryName}] {w.targetFolderPath || '根目录'}</span>
                            )}
                            <span>·</span>
                            <span>{STRUCTURE_LABELS[w.structureMode]}</span>
                            <span>·</span>
                            <button
                              type="button" title="点击切换重复文件处理方式" className="underline decoration-dotted hover:text-zinc-800 dark:hover:text-zinc-200"
                              onClick={() => void patchWatcher(w, { duplicateAction: w.duplicateAction === 'trash' ? 'keep' : 'trash' }, '更新重复策略失败', (next) => `已切换为「${DUPLICATE_LABELS[next.duplicateAction]}」`)}
                            >
                              {DUPLICATE_LABELS[w.duplicateAction]}
                            </button>
                            <span>·</span>
                            <button
                              type="button" title="点击切换入库后是否自动运行离线 AI 索引（仅使用本地离线模型，不会擅自联网下载）"
                              className={`inline-flex items-center gap-1 underline decoration-dotted ${w.autoIndexAi ? 'text-indigo-600 dark:text-indigo-400' : 'text-zinc-400'}`}
                              onClick={() => void patchWatcher(w, { autoIndexAi: !w.autoIndexAi }, '更新 AI 联动设置失败', (next) => next.autoIndexAi ? '已开启入库后自动触发离线 AI 索引（OCR / 人脸 / 已缓存语义模型）' : '已关闭入库后自动触发离线 AI 索引')}
                            >
                              <Cpu className="w-3 h-3" />{w.autoIndexAi ? '自动 AI 索引：开' : '自动 AI 索引：关'}
                            </button>
                            <span>·</span>
                            <button
                              type="button" title="针对 SMB/NFS 等收不到系统文件事件的挂载目录，可开启定时补扫轮询"
                              className={`inline-flex items-center gap-1 underline decoration-dotted ${w.pollIntervalSec > 0 ? 'text-cyan-600 dark:text-cyan-400' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'}`}
                              onClick={() => void patchWatcher(w, { pollIntervalSec: nextPollSec(w.pollIntervalSec) }, '更新定时补扫设置失败', (next) => next.pollIntervalSec > 0 ? `已开启定时补扫：${pollLabel(next.pollIntervalSec)}` : '已切换为仅实时事件监听')}
                            >
                              <Clock className="w-3 h-3" />{pollLabel(w.pollIntervalSec)}
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          {busy ? (
                            <button
                              type="button"
                              disabled={cancelling}
                              onClick={() => void handleCancelRun(w)}
                              className="px-2.5 py-1.5 rounded-xl border border-rose-300 dark:border-rose-500/40 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-45 font-medium flex items-center gap-1"
                            >
                              <StopCircle className="w-3.5 h-3.5" />{cancelling ? '停止中…' : '安全停止'}
                            </button>
                          ) : (
                            <button type="button" disabled={!w.isSourceOnline || !w.isTargetOnline} onClick={() => void handleRunNow(w)} className="px-2.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white font-medium flex items-center gap-1">
                              <Play className="w-3.5 h-3.5" />立即入库
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busy || !w.isSourceOnline}
                            onClick={() => {
                              if (cleanupOpen) closeCleanupPanel();
                              else void inspectWatcherCleanup(w.id);
                            }}
                            className={`px-2.5 py-1.5 rounded-xl border font-medium flex items-center gap-1 disabled:opacity-40 ${
                              cleanupOpen
                                ? 'border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                : 'border-emerald-300 dark:border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30'
                            }`}
                            title="核验收件箱中已在正式图库备份完整的重复原片、留底与空目录"
                          >
                            <Sparkles className="w-3.5 h-3.5" />核验并清理
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            title="编辑收件箱规则"
                            className={`p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-200/70 dark:hover:bg-zinc-700 ${isEditing ? 'text-blue-600 dark:text-blue-400 border-blue-400' : 'text-zinc-600 dark:text-zinc-300'}`}
                            onClick={() => openEditor(w)}
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button" title={w.enabled ? '暂停自动监听' : '恢复自动监听'}
                            className="p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-200/70 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300"
                            onClick={() => void patchWatcher(w, { enabled: !w.enabled }, '更新状态失败', (next) => next.enabled ? `已恢复监听「${w.name}」` : `已暂停监听「${w.name}」`)}
                          >
                            {w.enabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                          </button>
                          <button
                            type="button" title="移除规则（不删除磁盘文件）"
                            className="p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-rose-100 dark:hover:bg-rose-950/60 text-zinc-400 hover:text-rose-600"
                            onClick={() => {
                              if (!window.confirm(`确认移除自动收件箱规则「${w.name}」吗？（不会删除硬盘上的任何文件）`)) return;
                              if (cleanupWatcherId === w.id) closeCleanupPanel();
                              if (editingWatcherId === w.id) setEditingWatcherId(null);
                              void act.run(async () => {
                                const res = await api.deleteIngestWatcher(w.id);
                                setWatchers(res.watchers);
                                onNotify(`已移除自动收件箱「${w.name}」`);
                              }, '移除规则失败');
                            }}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {busy && w.progress && (
                        <div className="rounded-xl border border-blue-200 dark:border-blue-500/30 bg-blue-50/60 dark:bg-blue-950/25 p-3 space-y-1.5 text-[11px]">
                          <div className="flex items-center justify-between gap-2 text-blue-700 dark:text-blue-300 font-medium">
                            <span className="truncate">
                              {describeIngestPhase(w.progress.phase)}
                              {w.progress.total > 0 ? ` (${w.progress.processed} / ${w.progress.total})` : '…'}
                            </span>
                            {pct !== null && <span className="tabular-nums shrink-0">{pct}%</span>}
                          </div>
                          {pct !== null && (
                            <div className="h-1.5 rounded-full bg-blue-200/70 dark:bg-zinc-800 overflow-hidden">
                              <div className="h-full bg-blue-600 transition-all duration-200" style={{ width: `${pct}%` }} />
                            </div>
                          )}
                          <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-500 dark:text-zinc-400">
                            <span className="truncate font-mono">{w.progress.currentFile || '正在准备…'}</span>
                            <span className="tabular-nums shrink-0">
                              新增 {w.progress.importedCount} · 重复 {w.progress.duplicateCount}
                              {w.progress.importedBytes > 0 ? ` · ${formatBytes(w.progress.importedBytes)}` : ''}
                            </span>
                          </div>
                        </div>
                      )}

                      {isEditing && (
                        <form onSubmit={(e) => void handleSaveEdit(e, w)} className="rounded-xl border border-blue-200/80 dark:border-blue-500/30 bg-white dark:bg-zinc-900 p-3 space-y-3">
                          <div className="font-medium text-zinc-800 dark:text-zinc-100">编辑自动收件箱规则</div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                            <Field label="规则名称">
                              <input value={editName} onChange={(e) => setEditName(e.target.value)} className="w-full px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none focus:border-blue-500" />
                            </Field>
                            <Field label="投递到目标相册">
                              <FolderSelect options={flatFolders} value={editTargetKey} onChange={setEditTargetKey} lockedSuffix="（🔒 加密目录不可用）" />
                            </Field>
                            <Field label="目录归档方式">
                              <select value={editStructureMode} onChange={(e) => setEditStructureMode(e.target.value as IngestStructureMode)} className="w-full px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none">
                                <option value="by_month">按拍摄年月自动建目录（推荐）</option>
                                <option value="preserve">保留收件箱子目录层级</option>
                                <option value="flat">全部直接平铺入库</option>
                              </select>
                            </Field>
                            <Field label="检测到重复照片时">
                              <select value={editDuplicateAction} onChange={(e) => setEditDuplicateAction(e.target.value as IngestDuplicateAction)} className="w-full px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none">
                                <option value="trash">确认交接后移入系统废纸篓</option>
                                <option value="keep">跳过并保留在收件箱</option>
                              </select>
                            </Field>
                            <Field label="NAS / SMB 定时补扫">
                              <select value={editPollIntervalSec} onChange={(e) => setEditPollIntervalSec(Number(e.target.value))} className="w-full px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none">
                                {POLL_OPTIONS.map((opt) => (
                                  <option key={opt.sec} value={opt.sec}>{opt.label}</option>
                                ))}
                              </select>
                            </Field>
                            <div className="flex items-end pb-1">
                              <label className="flex items-center gap-2 cursor-pointer text-zinc-600 dark:text-zinc-300">
                                <input type="checkbox" checked={editAutoIndexAi} onChange={(e) => setEditAutoIndexAi(e.target.checked)} className="accent-indigo-600" />
                                <span>自动触发离线 AI 索引</span>
                              </label>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-zinc-500">若修改目标图库或目录，请同步更新上传助手的 LUMINA_TRANSFER_TARGET_ID。</span>
                            <div className="flex items-center gap-2">
                              <button type="button" onClick={() => setEditingWatcherId(null)} className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300">取消</button>
                              <button type="submit" disabled={act.busy || !editTargetKey} className="px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-medium">保存配置</button>
                            </div>
                          </div>
                        </form>
                      )}

                      {cleanupOpen && (
                        <SourceCleanupPanel
                          title={`收件箱「${w.name}」备份后安全核验与清理`}
                          preview={cleanupPreview}
                          loading={cleanupLoading}
                          executing={cleanupExecuting}
                          error={cleanupError}
                          result={cleanupResult}
                          onInspect={() => void inspectWatcherCleanup(w.id)}
                          onExecute={(opts) => void executeWatcherCleanup(w.id, opts)}
                          onClose={closeCleanupPanel}
                        />
                      )}

                      <div className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                        <div>
                          累计入库 <span className="font-semibold text-zinc-800 dark:text-zinc-200 tabular-nums">{w.totalImported.toLocaleString()}</span> 项 · 自动去重 <span className="font-semibold text-zinc-800 dark:text-zinc-200 tabular-nums">{w.totalDuplicates.toLocaleString()}</span> 项
                        </div>
                        {w.lastStatus && (
                          <div className="flex items-center gap-2 truncate">
                            <span className="truncate">最近：{w.lastStatus}{w.lastRunAt && ` (${fmtShortTime(w.lastRunAt)})`}</span>
                            {w.recentRuns && w.recentRuns.length > 0 && (
                              <button type="button" onClick={() => setExpandedLogsId(expandedLogsId === w.id ? null : w.id)} className="inline-flex items-center gap-0.5 text-blue-600 dark:text-blue-400 hover:underline shrink-0">
                                <Clock className="w-3 h-3" />{expandedLogsId === w.id ? '收起记录' : `历史 (${w.recentRuns.length})`}
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {expandedLogsId === w.id && w.recentRuns && w.recentRuns.length > 0 && (
                        <div className="rounded-xl bg-white/80 dark:bg-zinc-900/70 border border-zinc-200/80 dark:border-zinc-800 p-2.5 space-y-1.5 max-h-40 overflow-y-auto text-[11px]">
                          {w.recentRuns.map((run) => (
                            <div key={run.id} className="flex flex-wrap items-center justify-between gap-2 text-zinc-600 dark:text-zinc-300">
                              <span className="font-mono text-[10px] text-zinc-400 shrink-0">{fmtShortTime(run.ranAt)}</span>
                              <span className="flex-1 truncate">{run.status}{run.importedBytes > 0 ? ` · ${formatBytes(run.importedBytes)}` : ''}</span>
                              {run.errorMessage && <span className="text-rose-500 truncate max-w-full">{run.errorMessage}</span>}
                            </div>
                          ))}
                        </div>
                      )}
                      {w.lastError && <Notice tone="warn" className="text-[11px]">最近异常：{w.lastError}</Notice>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {showCreateForm && (
            <form onSubmit={handleCreate} className="rounded-2xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-3.5 bg-white dark:bg-zinc-900">
              <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">新建自动收件箱目录</div>
              <HostDirBrowser
                browse={browse} onNavigate={(dirPath) => void loadDir(dirPath, '读取目录失败')}
                highlightActiveRoot rootButtonTextClass="text-[11px]" folderIconClass="w-3.5 h-3.5 text-blue-500"
                listMaxHeightClass="max-h-40" emptyMessage="此目录下没有子文件夹，可直接选择当前目录作为收件箱"
              />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input value={sourcePath} onChange={(e) => setSourcePath(e.target.value)} placeholder="收件箱目录路径（不能与已有图库重叠）" className="sm:col-span-2 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 font-mono outline-none focus:border-blue-500" />
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="规则名称，如 iPhone 同步" className="px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none focus:border-blue-500" />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                <Field label="投递到目标相册">
                  <FolderSelect options={flatFolders} value={targetKey} onChange={setTargetKey} lockedSuffix="（🔒 加密目录不可用）" />
                </Field>
                <Field label="目录归档方式">
                  <select value={structureMode} onChange={(e) => setStructureMode(e.target.value as IngestStructureMode)} className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none">
                    <option value="by_month">按拍摄年月自动建目录（推荐）</option>
                    <option value="preserve">保留收件箱子目录层级</option>
                    <option value="flat">全部直接平铺入库</option>
                  </select>
                </Field>
                <Field label="检测到重复照片时">
                  <select value={duplicateAction} onChange={(e) => setDuplicateAction(e.target.value as IngestDuplicateAction)} className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none">
                    <option value="trash">确认交接后移入系统废纸篓</option>
                    <option value="keep">跳过并保留在收件箱</option>
                  </select>
                </Field>
                <Field label="NAS / SMB 定时补扫">
                  <select value={pollIntervalSec} onChange={(e) => setPollIntervalSec(Number(e.target.value))} className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none">
                    {POLL_OPTIONS.map((opt) => (
                      <option key={opt.sec} value={opt.sec}>{opt.label}</option>
                    ))}
                  </select>
                </Field>
              </div>

              <label className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
                <input type="checkbox" checked={autoIndexAi} onChange={(e) => setAutoIndexAi(e.target.checked)} className="w-4 h-4 accent-indigo-600 rounded" />
                <span>新照片入库后自动触发离线 AI 索引（OCR / 人脸识别；语义搜图仅在模型已离线缓存时自动运行）</span>
              </label>

              <div className="flex items-center justify-between pt-1">
                <span className="text-[11px] text-zinc-500">创建后仅监听新落盘文件；如需处理目录里已有照片，创建后点「立即入库」。</span>
                <button type="submit" disabled={act.busy || browsing || !sourcePath.trim() || !targetKey} className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-medium shrink-0">
                  {act.busy ? '保存中...' : '创建并开启监听'}
                </button>
              </div>
            </form>
          )}
        </>
      )}

      <TransferHistoryPanel isAdmin refreshKey={historyRefreshKey} />

      <div className="rounded-2xl border border-indigo-200/80 dark:border-indigo-500/30 bg-indigo-50/40 dark:bg-indigo-950/20 overflow-hidden">
        <div className="px-4 py-3 border-b border-indigo-200/70 dark:border-indigo-500/25 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <QrCode className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">Lumina iOS 上传助手 · 自动发现与扫码配对</span>
          </div>
          <span className="text-[11px] text-indigo-700 dark:text-indigo-300 flex items-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5" />令牌仅内存临时生成，不落库不进备份
          </span>
        </div>

        <form onSubmit={handleGeneratePairing} className="p-4 space-y-3">
          {backupServiceEndpoint !== undefined && (
            <div className={`rounded-xl px-3 py-2 text-[11px] border flex flex-wrap items-center justify-between gap-2 ${
              backupServiceEndpoint
                ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/80 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                : 'border-zinc-200/80 dark:border-zinc-700/80 bg-white/70 dark:bg-zinc-900/50 text-zinc-600 dark:text-zinc-300'
            }`}>
              <div className="flex items-center gap-1.5 min-w-0">
                <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 ${backupServiceEndpoint ? 'text-emerald-600 dark:text-emerald-400' : 'text-zinc-400'}`} />
                {backupServiceEndpoint ? (
                  <span className="truncate">
                    已启用接收端自动发现：<code className="font-mono">{backupServiceEndpoint}</code>（iOS 登录管理员后可免扫码直接授权本机）
                  </span>
                ) : (
                  <span>
                    未配置接收端自动发现（可配置 <code>LUMINA_TRANSFER_ENDPOINT</code> + <code>LUMINA_TRANSFER_PAIRING_KEY</code> 或 <code>.phone-pairing.json</code>，或直接使用下方扫码配对）
                  </span>
                )}
              </div>
            </div>
          )}

          <p className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">
            生成 <code>lumina://transfer</code> 配对二维码，供 iOS <strong>Lumina 上传助手 → 扫码配对</strong>（或模拟器「从剪贴板导入」）一键填入 HTTPS 接收地址与 48 位令牌；若绑定下方自动收件箱，可一键复制带 <code>LUMINA_TRANSFER_EXPORT_DIR</code> 的接收端启动配置实现全自动入库。
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Field label="接收端受信任 HTTPS 地址">
              <input
                value={pairEndpoint}
                disabled={pairingBusy}
                onChange={(e) => { setPairing(null); setPairEndpoint(e.target.value); }}
                placeholder="https://nas.example.com:18370"
                className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono outline-none focus:border-indigo-500"
              />
            </Field>
            <Field label="访问令牌（留空自动生成 48 位）">
              <input
                type="password"
                value={pairToken}
                disabled={pairingBusy}
                onChange={(e) => { setPairing(null); setPairToken(e.target.value); }}
                placeholder="留空自动生成，或填已有 32+ 位令牌"
                className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono outline-none focus:border-indigo-500"
              />
            </Field>
            <Field label="联动自动收件箱（可选）">
              <select
                value={pairWatcherId ?? ''}
                disabled={pairingBusy}
                onChange={(e) => { setPairing(null); setPairWatcherId(e.target.value); }}
                className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none"
              >
                <option value="">不绑定导出目录</option>
                {watchers.map((w) => (
                  <option key={w.id} value={String(w.id)}>{w.name} ({w.sourcePath})</option>
                ))}
              </select>
            </Field>
          </div>

          {pairingError && <Notice tone="error" icon={<AlertTriangle className="w-4 h-4" />}>{pairingError}</Notice>}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-zinc-500">需使用 iPhone 信任的私有 HTTPS 地址（不可含用户名、查询参数或片段）。</span>
            <div className="flex items-center gap-2">
              {pairing && (
                <button
                  type="button"
                  onClick={() => setPairing(null)}
                  className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-medium"
                >
                  清除配对码
                </button>
              )}
              <button
                type="submit"
                disabled={pairingBusy || !pairEndpoint.trim()}
                className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-medium flex items-center gap-1.5"
              >
                {pairingBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
                {pairing ? '重新生成配对码' : '生成配对二维码'}
              </button>
            </div>
          </div>

          {pairing && (
            <div className="mt-2 rounded-2xl border border-indigo-200/80 dark:border-indigo-500/30 bg-white dark:bg-zinc-900 p-4 flex flex-col sm:flex-row gap-4 items-start">
              <div className="w-40 h-40 rounded-xl bg-white p-2 border border-zinc-200 shrink-0 self-center sm:self-start">
                <img src={svgToDataUrl(pairing.qrSvg)} alt="Lumina 上传助手配对二维码" className="w-full h-full object-contain" />
              </div>
              <div className="flex-1 min-w-0 space-y-2.5 w-full">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void copyPairing(pairing.pairingUri, 'pair-uri', '已复制配对链接，可在 iOS 上传助手点「从剪贴板导入」')}
                    className="px-2.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-medium flex items-center gap-1"
                  >
                    {copiedKey === 'pair-uri' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}复制配对链接
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyPairing(pairing.token, 'pair-token', '已复制访问令牌')}
                    className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-medium flex items-center gap-1"
                  >
                    {copiedKey === 'pair-token' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}复制令牌
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyPairing(pairing.envSnippet, 'pair-env', '已复制 NAS 接收端启动环境变量')}
                    className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 font-medium flex items-center gap-1"
                  >
                    {copiedKey === 'pair-env' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}复制 NAS 启动命令
                  </button>
                </div>
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-zinc-500">NAS 接收端环境变量（{pairing.exportDir ? `已绑定导出目录：${pairing.exportDir}` : '未绑定自动收件箱导出目录'}）</div>
                  {pairing.exportDir && (
                    <div className="text-[11px] text-zinc-500">
                      改绑目标图库或文件夹后，请重新生成配对码，并用新的 <code>LUMINA_TRANSFER_TARGET_ID</code> 更新接收端配置。
                    </div>
                  )}
                  <pre className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[10px] font-mono text-zinc-700 dark:text-zinc-300 overflow-x-auto whitespace-pre-wrap break-all">
                    {pairing.envSnippet}
                  </pre>
                </div>
              </div>
            </div>
          )}
        </form>
      </div>

      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
        <div className="px-4 py-3 bg-zinc-50 dark:bg-zinc-800/60 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold text-sm flex items-center gap-2"><Smartphone className="w-4 h-4 text-blue-500" />手机 / NAS 自动备份与清理指南</div>
          <SegmentedControl
            value={guideTab}
            onChange={setGuideTab}
            className="bg-zinc-200/70 dark:bg-zinc-900 rounded-lg"
            options={[
              { id: 'lumina', label: <><QrCode className="w-3 h-3" />Lumina 上传助手</> },
              { id: 'photosync', label: <><Wifi className="w-3 h-3" />PhotoSync</> },
              { id: 'android', label: <><FolderSync className="w-3 h-3" />Android / NAS</> },
              { id: 'usb', label: <><Cable className="w-3 h-3" />有线 (图像捕捉)</> },
            ]}
          />
        </div>

        <div className="p-4 space-y-3 text-zinc-600 dark:text-zinc-300 leading-relaxed">
          {guideTab === 'lumina' ? (
            <ol className="list-decimal list-inside space-y-2">
              <li>先在上方创建一个独立的<strong>自动收件箱目录</strong>（如 NAS 同卷上的中转目录，不与正式图库重叠）。</li>
              <li>在「Lumina iOS 上传助手 · 自动发现与扫码配对」卡片填入受信任的 HTTPS 接收地址、选择该自动收件箱并点击<strong>生成配对二维码</strong>；复制生成的启动环境变量启动 <code>mobile/nas/server.mjs</code>。</li>
              <li>在 iPhone 的 <strong>Lumina 上传助手</strong> 中扫码配对并测试连接，选择上传范围。大视频按 4 MiB 分块传输，中断后可续传。</li>
              <li>启用收件箱后，主相册会把入库结果写回 <code>.lumina-transfer</code>。请让接收端和相册都能读写该目录。手机上的「待入库」表示仍在等待回执。</li>
              <li>使用 HTTPS 打开此页面生成的配对码包含网页相册链接。清理前请在「上传历史与备份核验」确认<strong>独立备份已核验</strong>并在手机上重新核验原件。若已开启 iCloud 照片，删除会同步到其他设备。</li>
            </ol>
          ) : guideTab === 'photosync' ? (
            <ol className="list-decimal list-inside space-y-2">
              <li>在主机或 NAS 开启 <strong>文件共享（SMB）</strong> 或 <strong>SSH/SFTP</strong>，将上方配置的收件箱目录设为可写共享目录。</li>
              <li>在 iPhone 安装 <strong>PhotoSync</strong>，添加该共享目录作为备份目标，开启「仅传输新照片」并保持<strong>原始格式（保留 HEIC 与实况 .MOV）</strong>。</li>
              <li>建议先写入临时文件，传输完成后改名。相册会配对实况照片、查重并复制到正式图库。确认同步结束后，点击「核验并清理」复核并移除收件箱副本。</li>
              <li>在手机 PWA 核对原件和实况视频，并另行验证独立备份。若开启 iCloud 照片，删除会同步到其他设备。</li>
            </ol>
          ) : guideTab === 'android' ? (
            <ol className="list-decimal list-inside space-y-2">
              <li>在 Android 手机安装 <strong>FolderSync</strong> 或 <strong>Syncthing</strong>，将手机的 <code>DCIM/Camera</code>（及截图、微信相册等目录）设置为单向同步到 NAS 或电脑上的收件箱共享目录（SMB / SFTP / WebDAV）。</li>
              <li>若是 <strong>NAS 容器部署</strong>，请挂载独立的收件箱和图库目录，在 <code>LUMINA_ALLOWED_ROOTS</code> 中放行，并为两份文件预留空间。</li>
              <li>服务会自动忽略 <code>.syncthing.*</code> / <code>.part</code> 等传输中临时文件，写完后自动查重并按拍摄年月归档到正式图库。</li>
              <li>若手机仅偶尔传少量照片，也可直接在移动浏览器点顶部「上传」按钮导入，支持大视频 4MB 分片断点续传与上传防息屏。</li>
            </ol>
          ) : (
            <ol className="list-decimal list-inside space-y-2">
              <li>用数据线把 iPhone 连到 Mac，打开系统自带的 <strong>「图像捕捉」</strong>，点击右上角 <code>⋯</code> 确认保留原格式。</li>
              <li>底部「导入到」选择上方配置的自动收件箱目录，点「全部下载」（先不要勾选自动删除）。</li>
              <li>本网站会自动完成实况配对、SHA-256 查重并按月归档入库；如需清理收件箱残留，点击「核验并清理」复核后再移入废纸篓。请另行核对独立备份。</li>
            </ol>
          )}
          <Notice tone="warn" className="text-[11px]">
            防丢提示：若手机开启了云相册同步（如 iCloud 照片），在手机删除可能会同步删云端；清理手机原片前请确保正式图库所在硬盘或 NAS 存储池本身有独立备份。
          </Notice>
        </div>
      </div>
    </div>
  );
};
