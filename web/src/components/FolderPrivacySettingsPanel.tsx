import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { EyeOff, FolderOpen, Lock, Plus, ShieldCheck, Unlock } from 'lucide-react';
import { api } from '../lib/api';
import { flattenFolderTrees, formatFolderKey, parseFolderKey } from '../lib/folderTree';
import type { FolderPrivacyRuleItem, LibraryFolderTree } from '../lib/types';
import { EmptyState } from './shared/ui';

export const FolderPrivacySettingsPanel: React.FC<{
  folderTrees: LibraryFolderTree[];
  onOpenFolderPrivacy: (libraryId: number, folderPath: string) => void;
  onJumpToFolder: (libraryId: number, folderPath: string) => void;
  onTreesUpdated: (libraries: LibraryFolderTree[], displayOnly?: boolean) => void;
  onNotify: (msg: string) => void;
  refreshNonce?: number;
}> = ({ folderTrees, onOpenFolderPrivacy, onJumpToFolder, onTreesUpdated, onNotify, refreshNonce = 0 }) => {
  const [rules, setRules] = useState<FolderPrivacyRuleItem[]>([]);
  const [unlockedCount, setUnlockedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedFolderKey, setSelectedFolderKey] = useState('');

  const flatFolders = useMemo(() => [
    ...folderTrees.map((lib) => ({
      key: formatFolderKey(lib.libraryId, ''), libraryId: lib.libraryId, folderPath: '', label: `${lib.libraryName}（整个图库根目录）`,
    })),
    ...flattenFolderTrees(folderTrees).filter((f) => f.folderPath).map((f) => ({
      key: formatFolderKey(f.libraryId, f.folderPath), libraryId: f.libraryId, folderPath: f.folderPath, label: `${f.libraryName} / ${f.folderPath}`,
    })),
  ], [folderTrees]);

  const [loadError, setLoadError] = useState(false);
  const request = React.useRef<AbortController | null>(null);
  const loadRules = useCallback(async () => {
    request.current?.abort();
    const ctrl = request.current = new AbortController();
    setLoading(true);
    setLoadError(false);
    try {
      const res = await api.getFolderPrivacyRules(ctrl.signal);
      if (ctrl.signal.aborted) return;
      setRules(res.rules); setUnlockedCount(res.unlockedCount);
    } catch { if (!ctrl.signal.aborted) setLoadError(true); }
    finally { if (!ctrl.signal.aborted) setLoading(false); }
  }, []);

  useEffect(() => {
    void loadRules();
    return () => request.current?.abort();
  }, [loadRules, refreshNonce]);
  useEffect(() => {
    if (!selectedFolderKey && flatFolders.length > 0) setSelectedFolderKey(flatFolders[0].key);
  }, [flatFolders, selectedFolderKey]);

  const runBusy = async (key: string, fn: () => Promise<void>, fallback: string) => {
    setBusyKey(key);
    try { await fn(); }
    catch (err) { onNotify((err as Error).message || fallback); }
    finally { setBusyKey(null); }
  };

  const lockedCount = rules.filter((r) => r.isLocked).length;
  const excludedCount = rules.filter((r) => r.isExcluded && !r.isLocked).length;
  const allPhotosOnlyCount = rules.filter((r) => r.exclusionScope === 'allPhotos' && !r.isLocked).length;

  return (
    <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
      <div className="rounded-xl border border-amber-200/80 dark:border-amber-500/30 bg-amber-50/50 dark:bg-amber-950/20 p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-amber-500" />相册访问锁与显示范围
          </div>
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
            访问锁 {lockedCount} · 仅在「全部照片」隐藏 {allPhotosOnlyCount} · 全局排除 {excludedCount}
            {unlockedCount > 0 ? ` · 当前会话已解锁 ${unlockedCount} 个` : ''}
          </p>
        </div>
        {unlockedCount > 0 && (
          <button
            type="button" disabled={busyKey !== null}
            onClick={() => void runBusy('lock-all', async () => {
              const res = await api.lockFolder({ all: true });
              onTreesUpdated(res.libraries); await loadRules();
              onNotify('已将所有已解锁的隐私文件夹重新上锁');
            }, '上锁失败')}
            className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-medium flex items-center gap-1.5 shadow-2xs disabled:opacity-50"
          >
            <Lock className="w-3.5 h-3.5" />一键全部上锁 ({unlockedCount})
          </button>
        )}
      </div>

      <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-2.5">
        <div className="font-semibold text-zinc-800 dark:text-zinc-100">设置目录访问口令或隐藏范围</div>
        <p className="text-[11px] text-zinc-500">
          也可在侧栏点目录旁的「更多操作」。访问锁要求在相册内输入口令，磁盘原文件保持原样。
        </p>

        {flatFolders.length === 0 ? (
          <div className="text-zinc-400 py-2">请先在「图库与目录」中添加本地照片文件夹</div>
        ) : (
          <div className="flex flex-wrap sm:flex-nowrap gap-2 pt-1">
            <select value={selectedFolderKey} onChange={(e) => setSelectedFolderKey(e.target.value)} className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-zinc-50 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 outline-none focus:border-amber-500">
              {flatFolders.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
            </select>
            <button
              type="button"
              onClick={() => {
                const picked = parseFolderKey(selectedFolderKey);
                if (picked) onOpenFolderPrivacy(picked.libraryId, picked.folderPath);
              }}
              className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-medium flex items-center gap-1.5 shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />配置此目录
            </button>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="font-semibold text-zinc-600 dark:text-zinc-300">已生效的隐私与排除规则{!loading && !loadError && <> ({rules.length})</>}</div>
        {loading ? (
          <div className="py-8 text-center text-zinc-400">加载规则列表...</div>
        ) : loadError ? (
          <div role="alert">读取隐私规则失败。<button type="button" className="underline" onClick={() => void loadRules()}>重试</button></div>
        ) : rules.length === 0 ? (
          <EmptyState
            compact className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800"
            title="尚未设置访问锁或隐藏目录"
            subtitle="可仅在「全部照片」隐藏工作截图，保留搜索结果，也可设置全局排除或独立密码。"
          />
        ) : (
          <div className="divide-y divide-zinc-200 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            {rules.map((rule) => {
              const rKey = formatFolderKey(rule.libraryId, rule.folderPath);
              return (
                <div key={rKey} className="px-3.5 py-3 flex flex-wrap items-center justify-between gap-2 hover:bg-zinc-50 dark:hover:bg-zinc-800/40">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {rule.isLocked
                        ? rule.isUnlocked ? <Unlock className="w-3.5 h-3.5 text-emerald-500 shrink-0" /> : <Lock className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                        : <EyeOff className="w-3.5 h-3.5 text-zinc-500 shrink-0" />}
                      <span className="font-medium font-mono truncate">
                        {rule.folderPath ? `${rule.libraryName} / ${rule.folderPath}` : `${rule.libraryName}（根目录）`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      {rule.isLocked && (
                        <span className={`px-2 py-0.5 rounded-full font-medium ${
                          rule.isUnlocked ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                        }`}>
                          {rule.isUnlocked ? '本次会话已解锁' : '已上锁'}
                        </span>
                      )}
                      {rule.isExcluded && <span className="px-2 py-0.5 rounded-full bg-zinc-200/80 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 font-medium">从全部相册与搜索排除</span>}
                      {rule.exclusionScope === 'allPhotos' && <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-medium">仅在「全部照片」中隐藏</span>}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {rule.isLocked && rule.isUnlocked && (
                      <button
                        type="button" disabled={busyKey === rKey}
                        onClick={() => void runBusy(rKey, async () => {
                          const res = await api.lockFolder({ libraryId: rule.libraryId, folderPath: rule.folderPath });
                          onTreesUpdated(res.libraries); await loadRules(); onNotify('已立即重新上锁');
                        }, '上锁失败')}
                        className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-medium disabled:opacity-50"
                      >
                        上锁
                      </button>
                    )}
                    {(rule.isExcluded || rule.exclusionScope === 'allPhotos') && !rule.isLocked && (
                      <button
                        type="button" disabled={busyKey === rKey}
                        onClick={() => void runBusy(rKey, async () => {
                          const res = await api.updateFolderPrivacyRule({ libraryId: rule.libraryId, folderPath: rule.folderPath, exclusionScope: 'none' });
                          setRules(res.rules); setUnlockedCount(res.unlockedCount);
                          onTreesUpdated(res.libraries, rule.exclusionScope === 'allPhotos');
                          onNotify('已取消排除显示');
                        }, '更新失败')}
                        className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 disabled:opacity-50"
                      >
                        {rule.exclusionScope === 'allPhotos' ? '取消隐藏' : '取消排除'}
                      </button>
                    )}
                    <button type="button" onClick={() => onOpenFolderPrivacy(rule.libraryId, rule.folderPath)} className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:border-amber-400 font-medium">
                      管理
                    </button>
                    <button type="button" onClick={() => onJumpToFolder(rule.libraryId, rule.folderPath)} aria-label={`打开文件夹「${rule.folderPath || rule.libraryName}」`} title="打开该文件夹" className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500">
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
