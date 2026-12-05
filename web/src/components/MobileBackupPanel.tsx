import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Cable,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Folder,
  FolderSync,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Smartphone,
  Trash2,
  Wifi,
} from 'lucide-react';
import { api } from '../lib/api';
import { flattenFolderTrees } from '../lib/folderTree';
import { formatBytes } from '../lib/format';
import type {
  DirBrowseResponse,
  IngestDuplicateAction,
  IngestStructureMode,
  IngestWatcher,
  LibraryFolderTree,
} from '../lib/types';

interface MobileBackupPanelProps {
  folderTrees: LibraryFolderTree[];
  onIngested: () => void;
  onNotify: (msg: string) => void;
  onOpenLan: () => void;
  onOpenLibraries: () => void;
}

const STRUCTURE_LABELS: Record<IngestStructureMode, string> = {
  by_month: '按拍摄年月归档 (YYYY/YYYY-MM)',
  preserve: '保留原目录层级',
  flat: '直接平铺放入目标目录',
};

const DUPLICATE_LABELS: Record<IngestDuplicateAction, string> = {
  keep: '重复文件留在收件箱',
  trash: '重复文件移入系统废纸篓',
};

export const MobileBackupPanel: React.FC<MobileBackupPanelProps> = ({
  folderTrees,
  onIngested,
  onNotify,
  onOpenLan,
  onOpenLibraries,
}) => {
  const [watchers, setWatchers] = useState<IngestWatcher[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [runningIds, setRunningIds] = useState<Set<number>>(new Set());
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [guideTab, setGuideTab] = useState<'photosync' | 'usb'>('photosync');

  // Create form state
  const flatFolders = useMemo(
    () => flattenFolderTrees(folderTrees),
    [folderTrees],
  );
  const [browse, setBrowse] = useState<DirBrowseResponse | null>(null);
  const [sourcePath, setSourcePath] = useState('');
  const [name, setName] = useState('');
  const [targetKey, setTargetKey] = useState('');
  const [structureMode, setStructureMode] =
    useState<IngestStructureMode>('by_month');
  const [duplicateAction, setDuplicateAction] =
    useState<IngestDuplicateAction>('trash');
  const [autoIndexAi, setAutoIndexAi] = useState(true);
  const [expandedLogsId, setExpandedLogsId] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadWatchers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getIngestWatchers();
      setWatchers(res.watchers);
      if (res.watchers.length === 0) {
        setShowCreateForm(true);
      }
    } catch (err) {
      setError((err as Error).message || '加载自动收件箱失败');
    } finally {
      setLoading(false);
    }
  }, []);

  const dirLoadSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const loadDir = useCallback(async (dirPath?: string) => {
    const seq = ++dirLoadSeqRef.current;
    setError(null);
    try {
      const res = await api.browseDirs(dirPath);
      if (seq !== dirLoadSeqRef.current) return;
      setBrowse(res);
      if (res.currentPath) {
        setSourcePath(res.currentPath);
      }
    } catch (err) {
      if (seq !== dirLoadSeqRef.current) return;
      setError((err as Error).message || '读取目录失败');
    }
  }, []);

  useEffect(() => {
    void loadWatchers();
  }, [loadWatchers]);

  useEffect(() => {
    if (showCreateForm && !browse) {
      void loadDir();
    }
  }, [showCreateForm, browse, loadDir]);

  useEffect(() => {
    if (flatFolders.length === 0) return;
    const stillValid =
      targetKey &&
      flatFolders.some(
        (f) => `${f.libraryId}::${f.folderPath}` === targetKey && !f.isLockedSealed,
      );
    if (!stillValid) {
      const firstUnlocked = flatFolders.find((f) => !f.isLockedSealed);
      setTargetKey(
        firstUnlocked ? `${firstUnlocked.libraryId}::${firstUnlocked.folderPath}` : '',
      );
    }
  }, [flatFolders, targetKey]);

  const copyText = async (text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedPath(text);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedPath((cur) => (cur === text ? null : cur));
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedSource = sourcePath.trim();
    if (!trimmedSource || !targetKey) return;
    const sep = targetKey.indexOf('::');
    if (sep === -1) return;
    const targetLibraryId = Number(targetKey.slice(0, sep));
    const targetFolderPath = targetKey.slice(sep + 2);

    setSubmitting(true);
    setError(null);
    try {
      const res = await api.createIngestWatcher({
        name: name.trim() || undefined,
        sourcePath: trimmedSource,
        targetLibraryId,
        targetFolderPath,
        structureMode,
        duplicateAction,
        autoIndexAi,
        enabled: true,
      });
      setWatchers(res.watchers);
      setName('');
      setShowCreateForm(false);
      onNotify(`已添加自动收件箱「${res.watcher.name}」，新照片落盘后将自动去重入库`);
    } catch (err) {
      setError((err as Error).message || '添加自动收件箱失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleEnabled = async (watcher: IngestWatcher) => {
    setError(null);
    try {
      const res = await api.updateIngestWatcher(watcher.id, {
        enabled: !watcher.enabled,
      });
      setWatchers(res.watchers);
      onNotify(
        res.watcher.enabled
          ? `已恢复监听「${watcher.name}」`
          : `已暂停监听「${watcher.name}」`,
      );
    } catch (err) {
      setError((err as Error).message || '更新状态失败');
    }
  };

  const handleToggleDuplicateAction = async (watcher: IngestWatcher) => {
    setError(null);
    const nextAction: IngestDuplicateAction =
      watcher.duplicateAction === 'trash' ? 'keep' : 'trash';
    try {
      const res = await api.updateIngestWatcher(watcher.id, {
        duplicateAction: nextAction,
      });
      setWatchers(res.watchers);
      onNotify(`已切换为「${DUPLICATE_LABELS[nextAction]}」`);
    } catch (err) {
      setError((err as Error).message || '更新重复策略失败');
    }
  };

  const handleToggleAutoAi = async (watcher: IngestWatcher) => {
    setError(null);
    const nextAi = !watcher.autoIndexAi;
    try {
      const res = await api.updateIngestWatcher(watcher.id, {
        autoIndexAi: nextAi,
      });
      setWatchers(res.watchers);
      onNotify(
        nextAi
          ? '已开启入库后自动触发离线 AI 索引（OCR / 人脸 / 已缓存语义模型）'
          : '已关闭入库后自动触发离线 AI 索引',
      );
    } catch (err) {
      setError((err as Error).message || '更新 AI 联动设置失败');
    }
  };

  const handleRunNow = async (watcher: IngestWatcher) => {
    setRunningIds((prev) => new Set(prev).add(watcher.id));
    setError(null);
    try {
      const res = await api.runIngestWatcher(watcher.id);
      setWatchers((prev) =>
        prev.map((w) => (w.id === watcher.id ? res.watcher : w)),
      );
      if (res.deferred) {
        onNotify(res.deferredReason || '检测到文件仍在传输中，已延后入库');
      } else if (res.importedCount > 0 || res.trashedDuplicateCount > 0) {
        onIngested();
        const extra =
          res.duplicateCount > 0
            ? res.trashedDuplicateCount > 0
              ? `，重复 ${res.duplicateCount} 项已移入废纸篓`
              : `，跳过重复 ${res.duplicateCount} 项`
            : '';
        onNotify(
          `收件箱入库完成：新增 ${res.importedCount} 项（${formatBytes(res.importedBytes)}）${extra}`,
        );
      } else if (res.duplicateCount > 0) {
        onNotify(`检测到 ${res.duplicateCount} 项已存在图库的重复照片，未重复导入`);
      } else {
        onNotify('收件箱当前没有待入库的新照片或视频');
      }
    } catch (err) {
      setError((err as Error).message || '立即入库失败');
      void loadWatchers();
    } finally {
      setRunningIds((prev) => {
        const next = new Set(prev);
        next.delete(watcher.id);
        return next;
      });
    }
  };

  const handleDelete = async (watcher: IngestWatcher) => {
    if (
      !window.confirm(
        `确认移除自动收件箱规则「${watcher.name}」吗？（不会删除硬盘上的任何文件）`,
      )
    ) {
      return;
    }
    setError(null);
    try {
      const res = await api.deleteIngestWatcher(watcher.id);
      setWatchers(res.watchers);
      onNotify(`已移除自动收件箱「${watcher.name}」`);
    } catch (err) {
      setError((err as Error).message || '移除规则失败');
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
      {/* Header Explanation */}
      <div className="rounded-2xl border border-blue-200/80 dark:border-blue-500/30 bg-blue-50/70 dark:bg-blue-950/25 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0">
            <FolderSync className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              自动收件箱入库（配合 PhotoSync / Mac 图像捕捉）
            </div>
            <p className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-relaxed">
              指定一个独立的中转文件夹接收 iPhone 传来的原片与实况 `.MOV`。服务端会自动等待传输稳定、完成实况配对、SHA-256 精确查重，并按拍摄年月自动移入正式图库与「待整理收件箱」。
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onOpenLan}
          className="px-3 py-2 rounded-xl text-xs font-medium bg-white dark:bg-zinc-900 border border-blue-200 dark:border-blue-700 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/50 flex items-center gap-1.5 shrink-0 self-start sm:self-center"
        >
          <Wifi className="w-3.5 h-3.5" />
          手机扫码访问
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 text-rose-700 dark:text-rose-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {folderTrees.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 p-6 text-center space-y-2.5">
          <div className="text-sm font-medium">请先添加至少一个正式图库目录</div>
          <p className="text-zinc-500">
            自动收件箱需要将接收到的照片查重后归档到你的正式图库目录中。
          </p>
          <button
            type="button"
            onClick={onOpenLibraries}
            className="px-4 py-2 rounded-xl bg-blue-600 text-white font-medium"
          >
            去添加图库目录
          </button>
        </div>
      ) : (
        <>
          {/* Configured Watchers */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="font-semibold text-zinc-700 dark:text-zinc-200">
                已配置的自动收件箱 ({watchers.length})
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadWatchers()}
                  className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
                  title="刷新状态"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setShowCreateForm((v) => !v)}
                  className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-medium flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {showCreateForm ? '收起新建表单' : '添加收件箱'}
                </button>
              </div>
            </div>

            {loading ? (
              <div className="py-8 text-center text-zinc-400">
                正在读取自动收件箱配置...
              </div>
            ) : watchers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 p-5 text-center text-zinc-500">
                尚未配置自动收件箱目录。在下方选择一个图库外的独立文件夹即可启用。
              </div>
            ) : (
              <div className="space-y-2.5">
                {watchers.map((w) => {
                  const busy = runningIds.has(w.id) || w.isRunning;
                  return (
                    <div
                      key={w.id}
                      className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-800/30 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                              {w.name}
                            </span>
                            {busy ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300 flex items-center gap-1">
                                <Loader2 className="w-3 h-3 animate-spin" />
                                入库处理中
                              </span>
                            ) : !w.enabled ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">
                                已暂停
                              </span>
                            ) : !w.isSourceOnline || !w.isTargetOnline ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                                {!w.isSourceOnline
                                  ? '收件箱目录不可访问'
                                  : '目标图库未挂载'}
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300 flex items-center gap-1">
                                <CheckCircle2 className="w-3 h-3" />
                                实时监听中
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-300 font-mono">
                            <span className="truncate">{w.sourcePath}</span>
                            <button
                              type="button"
                              onClick={() => void copyText(w.sourcePath)}
                              className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 shrink-0"
                              title="复制收件箱路径"
                            >
                              {copiedPath === w.sourcePath ? (
                                <Check className="w-3 h-3 text-emerald-500" />
                              ) : (
                                <Copy className="w-3 h-3 text-zinc-400" />
                              )}
                            </button>
                          </div>

                          <div className="text-[11px] text-zinc-500 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                            <span>
                              目标：[{w.targetLibraryName}]{' '}
                              {w.targetFolderPath || '根目录'}
                            </span>
                            <span>·</span>
                            <span>{STRUCTURE_LABELS[w.structureMode]}</span>
                            <span>·</span>
                            <button
                              type="button"
                              onClick={() => void handleToggleDuplicateAction(w)}
                              className="underline decoration-dotted hover:text-zinc-800 dark:hover:text-zinc-200"
                              title="点击切换重复文件处理方式"
                            >
                              {DUPLICATE_LABELS[w.duplicateAction]}
                            </button>
                            <span>·</span>
                            <button
                              type="button"
                              onClick={() => void handleToggleAutoAi(w)}
                              className={`inline-flex items-center gap-1 underline decoration-dotted ${
                                w.autoIndexAi
                                  ? 'text-indigo-600 dark:text-indigo-400'
                                  : 'text-zinc-400'
                              }`}
                              title="点击切换入库后是否自动运行离线 AI 索引（仅使用本地离线模型，不会擅自联网下载）"
                            >
                              <Cpu className="w-3 h-3" />
                              {w.autoIndexAi ? '自动 AI 索引：开' : '自动 AI 索引：关'}
                            </button>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={busy || !w.isSourceOnline || !w.isTargetOnline}
                            onClick={() => void handleRunNow(w)}
                            className="px-2.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white font-medium flex items-center gap-1"
                          >
                            {busy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Play className="w-3.5 h-3.5" />
                            )}
                            立即入库
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleToggleEnabled(w)}
                            className="p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-200/70 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300"
                            title={w.enabled ? '暂停自动监听' : '恢复自动监听'}
                          >
                            {w.enabled ? (
                              <Pause className="w-3.5 h-3.5" />
                            ) : (
                              <Play className="w-3.5 h-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDelete(w)}
                            className="p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-rose-100 dark:hover:bg-rose-950/60 text-zinc-400 hover:text-rose-600"
                            title="移除规则（不删除磁盘文件）"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                        <div>
                          累计入库{' '}
                          <span className="font-semibold text-zinc-800 dark:text-zinc-200 tabular-nums">
                            {w.totalImported.toLocaleString()}
                          </span>{' '}
                          项 · 自动去重{' '}
                          <span className="font-semibold text-zinc-800 dark:text-zinc-200 tabular-nums">
                            {w.totalDuplicates.toLocaleString()}
                          </span>{' '}
                          项
                        </div>
                        {w.lastStatus && (
                          <div className="flex items-center gap-2 truncate">
                            <span className="truncate">
                              最近：{w.lastStatus}
                              {w.lastRunAt &&
                                ` (${new Date(w.lastRunAt).toLocaleString('zh-CN', {
                                  month: '2-digit',
                                  day: '2-digit',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })})`}
                            </span>
                            {w.recentRuns && w.recentRuns.length > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedLogsId(
                                    expandedLogsId === w.id ? null : w.id,
                                  )
                                }
                                className="inline-flex items-center gap-0.5 text-blue-600 dark:text-blue-400 hover:underline shrink-0"
                              >
                                <Clock className="w-3 h-3" />
                                {expandedLogsId === w.id
                                  ? '收起记录'
                                  : `历史 (${w.recentRuns.length})`}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      {expandedLogsId === w.id &&
                        w.recentRuns &&
                        w.recentRuns.length > 0 && (
                          <div className="rounded-xl bg-white/80 dark:bg-zinc-900/70 border border-zinc-200/80 dark:border-zinc-800 p-2.5 space-y-1.5 max-h-40 overflow-y-auto text-[11px]">
                            {w.recentRuns.map((run) => (
                              <div
                                key={run.id}
                                className="flex flex-wrap items-center justify-between gap-2 text-zinc-600 dark:text-zinc-300"
                              >
                                <span className="font-mono text-[10px] text-zinc-400 shrink-0">
                                  {new Date(run.ranAt).toLocaleString('zh-CN', {
                                    month: '2-digit',
                                    day: '2-digit',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })}
                                </span>
                                <span className="flex-1 truncate">
                                  {run.status}
                                  {run.importedBytes > 0
                                    ? ` · ${formatBytes(run.importedBytes)}`
                                    : ''}
                                </span>
                                {run.errorMessage && (
                                  <span className="text-rose-500 truncate max-w-full">
                                    {run.errorMessage}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      {w.lastError && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 rounded-lg px-2.5 py-1.5">
                          最近异常：{w.lastError}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Create New Watcher Form */}
          {showCreateForm && (
            <form
              onSubmit={handleCreate}
              className="rounded-2xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-3.5 bg-white dark:bg-zinc-900"
            >
              <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                新建自动收件箱目录
              </div>

              {browse && browse.quickRoots.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {browse.quickRoots.map((qr) => (
                    <button
                      key={qr.path}
                      type="button"
                      onClick={() => void loadDir(qr.path)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] border transition-colors ${
                        browse.currentPath === qr.path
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
                <div className="flex items-center gap-2 px-3 py-2 bg-zinc-50 dark:bg-zinc-800/70 border-b border-zinc-200 dark:border-zinc-800">
                  {browse?.parentPath && (
                    <button
                      type="button"
                      onClick={() => void loadDir(browse.parentPath!)}
                      className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700"
                      title="返回上一级"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <span className="truncate font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
                    {browse?.currentPath || '/'}
                  </span>
                </div>
                <div className="max-h-40 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800/60">
                  {browse?.entries.length === 0 ? (
                    <div className="px-4 py-4 text-center text-[11px] text-zinc-400">
                      此目录下没有子文件夹，可直接选择当前目录作为收件箱
                    </div>
                  ) : (
                    browse?.entries.map((entry) => (
                      <button
                        key={entry.path}
                        type="button"
                        disabled={!entry.isReadable}
                        onClick={() => void loadDir(entry.path)}
                        className="w-full flex items-center justify-between px-3 py-1.5 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/60 disabled:opacity-40"
                      >
                        <span className="flex items-center gap-2 truncate">
                          <Folder className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                          <span className="truncate">{entry.name}</span>
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  value={sourcePath}
                  onChange={(e) => setSourcePath(e.target.value)}
                  placeholder="收件箱目录路径（不能与已有图库重叠）"
                  className="sm:col-span-2 px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 font-mono outline-none focus:border-blue-500"
                />
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="规则名称，如 iPhone 同步"
                  className="px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none focus:border-blue-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="space-y-1">
                  <label className="block text-[11px] text-zinc-500">
                    投递到目标相册
                  </label>
                  <select
                    value={targetKey}
                    onChange={(e) => setTargetKey(e.target.value)}
                    className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none"
                  >
                    {flatFolders.map((opt) => (
                      <option
                        key={`${opt.libraryId}::${opt.folderPath}`}
                        value={`${opt.libraryId}::${opt.folderPath}`}
                        disabled={Boolean(opt.isLockedSealed)}
                      >
                        {opt.label}
                        {opt.isLockedSealed ? '（🔒 加密目录不可用）' : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="block text-[11px] text-zinc-500">
                    目录归档方式
                  </label>
                  <select
                    value={structureMode}
                    onChange={(e) =>
                      setStructureMode(e.target.value as IngestStructureMode)
                    }
                    className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none"
                  >
                    <option value="by_month">按拍摄年月自动建目录（推荐）</option>
                    <option value="preserve">保留收件箱子目录层级</option>
                    <option value="flat">全部直接平铺入库</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="block text-[11px] text-zinc-500">
                    检测到重复照片时
                  </label>
                  <select
                    value={duplicateAction}
                    onChange={(e) =>
                      setDuplicateAction(e.target.value as IngestDuplicateAction)
                    }
                    className="w-full px-2.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none"
                  >
                    <option value="trash">自动移入系统废纸篓（保持收件箱干净）</option>
                    <option value="keep">跳过并保留在收件箱</option>
                  </select>
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoIndexAi}
                  onChange={(e) => setAutoIndexAi(e.target.checked)}
                  className="w-4 h-4 accent-indigo-600 rounded"
                />
                <span>
                  新照片入库后自动触发离线 AI 索引（OCR / 人脸识别；语义搜图仅在模型已离线缓存时自动运行）
                </span>
              </label>

              <div className="flex items-center justify-between pt-1">
                <span className="text-[11px] text-zinc-500">
                  创建后仅监听新落盘文件；如需处理目录里已有照片，创建后点「立即入库」。
                </span>
                <button
                  type="submit"
                  disabled={submitting || !sourcePath.trim() || !targetKey}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-medium shrink-0"
                >
                  {submitting ? '保存中...' : '创建并开启监听'}
                </button>
              </div>
            </form>
          )}
        </>
      )}

      {/* iOS Setup Guide */}
      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
        <div className="px-4 py-3 bg-zinc-50 dark:bg-zinc-800/60 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold text-sm flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-blue-500" />
            iPhone 备份并安全清理手机空间指南
          </div>
          <div className="flex items-center gap-1 bg-zinc-200/70 dark:bg-zinc-900 p-0.5 rounded-lg text-[11px]">
            <button
              type="button"
              onClick={() => setGuideTab('photosync')}
              className={`px-2.5 py-1 rounded-md flex items-center gap-1 transition-colors ${
                guideTab === 'photosync'
                  ? 'bg-white dark:bg-zinc-700 font-medium shadow-2xs'
                  : 'text-zinc-500'
              }`}
            >
              <Wifi className="w-3 h-3" />
              无线自动 (PhotoSync)
            </button>
            <button
              type="button"
              onClick={() => setGuideTab('usb')}
              className={`px-2.5 py-1 rounded-md flex items-center gap-1 transition-colors ${
                guideTab === 'usb'
                  ? 'bg-white dark:bg-zinc-700 font-medium shadow-2xs'
                  : 'text-zinc-500'
              }`}
            >
              <Cable className="w-3 h-3" />
              有线高速 (图像捕捉)
            </button>
          </div>
        </div>

        <div className="p-4 space-y-3 text-zinc-600 dark:text-zinc-300 leading-relaxed">
          {guideTab === 'photosync' ? (
            <ol className="list-decimal list-inside space-y-2">
              <li>
                在电脑开启 <strong>文件共享（SMB）</strong> 或 <strong>SSH/SFTP</strong>，将上方配置的收件箱目录设为可写共享目录。
              </li>
              <li>
                在 iPhone 安装 <strong>PhotoSync</strong>，添加该共享目录作为备份目标，开启「仅传输新照片」并保持<strong>原始格式（保留 HEIC 与实况 .MOV）</strong>。
              </li>
              <li>
                手机照片同步到收件箱后，本网站会自动等待传输完成、配对实况照片、SHA-256 去重并按年月移入正式图库，同时出现在「待整理」中方便单手快速挑片。
              </li>
              <li>
                在手机 PWA 确认照片已正常显示后，回到 PhotoSync 点 <strong>「删除已传输照片」</strong>，最后清空 iPhone 相册的「最近删除」即可释放存储空间。
              </li>
            </ol>
          ) : (
            <ol className="list-decimal list-inside space-y-2">
              <li>
                用数据线把 iPhone 连到 Mac，打开系统自带的 <strong>「图像捕捉」</strong>，点击右上角 <code>⋯</code> 确认保留原格式。
              </li>
              <li>
                底部「导入到」选择上方配置的自动收件箱目录，点「全部下载」（先不要勾选自动删除）。
              </li>
              <li>
                本网站会自动完成实况配对、SHA-256 查重并按月归档入库；确认时间轴照片完整后，回到「图像捕捉」将带绿色对勾的已导入项批量删除。
              </li>
            </ol>
          )}
          <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/50 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
            防丢提示：若 iPhone 开启了「iCloud 照片」，在手机删除会同步删云端；清理手机原片前请确保正式图库所在硬盘本身有第二份冷备或 Time Machine。
          </div>
        </div>
      </div>
    </div>
  );
};
