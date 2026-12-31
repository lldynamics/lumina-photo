import React, { useState } from 'react';
import { KeyRound, Settings, ShieldAlert, Unlock } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { useFolderPrivacyWrite } from '../context/CatalogContext';
import { api } from '../lib/api';
import type { LibraryFolderTree } from '../lib/types';
import { LockedVaultIllustration } from './shared/Illustrations';
import { INPUT_CLS, Notice } from './shared/ui';

export const LockedFolderGate: React.FC<{
  libraryId: number;
  libraryName: string;
  folderPath: string;
  lockedByPath?: string | null;
  isAdmin: boolean;
  onUnlocked: (libraries: LibraryFolderTree[]) => void;
  onOpenManagePrivacy?: () => void;
}> = ({ libraryId, libraryName, folderPath, lockedByPath, isAdmin, onUnlocked, onOpenManagePrivacy }) => {
  const [passcode, setPasscode] = useState('');
  const act = useAsyncAction('密码不正确');
  const privacy = useFolderPrivacyWrite();

  const effectivePath = lockedByPath ?? folderPath;
  const displayLabel = effectivePath ? `${libraryName} / ${effectivePath}` : `${libraryName}（图库根目录）`;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!passcode.trim()) { act.setError('请输入文件夹密码'); return; }
    void act.run(() => privacy.run(() => api.unlockFolder(libraryId, folderPath, passcode), res => {
      setPasscode('');
      onUnlocked(res.libraries);
    }));
  };

  return (
    <div className="flex-1 flex flex-col items-center justify-center p-6 text-center lumina-mesh-bg">
      <div className="lumina-modal-in w-full max-w-sm rounded-3xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)]/92 backdrop-blur-xl shadow-2xl p-6 sm:p-7 space-y-4">
        <div className="flex justify-center">
          <LockedVaultIllustration className="w-22 h-22" />
        </div>
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">相册访问锁</h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 font-mono break-all">{displayLabel}</p>
          <p className="text-[11px] text-zinc-400 pt-0.5 leading-relaxed">请输入独立口令以查看此目录。解锁仅在当前会话有效，磁盘原文件保持原样。</p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3 text-left">
          <div className="relative">
            <KeyRound className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              autoFocus type="password" value={passcode} autoComplete="off" placeholder="输入文件夹密码..."
              onChange={(e) => { setPasscode(e.target.value); if (act.error) act.clearError(); }}
              className={`${INPUT_CLS} text-sm py-2.5 pl-9 focus:border-amber-500`}
            />
          </div>
          <Notice tone="error" icon={<ShieldAlert className="w-3.5 h-3.5" />}>{act.error}</Notice>
          <button type="submit" disabled={act.busy || privacy.busy || !passcode.trim()} className="w-full py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-medium flex items-center justify-center gap-1.5 shadow-sm disabled:opacity-50 transition-colors">
            <Unlock className="w-4 h-4" />{act.busy ? '正在验证...' : '解锁查看文件夹'}
          </button>
        </form>

        {isAdmin && onOpenManagePrivacy && (
          <div className="pt-2 border-t border-[var(--lumina-border)]">
            <button type="button" disabled={privacy.busy} onClick={onOpenManagePrivacy} className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-amber-600 dark:hover:text-amber-400 transition-colors">
              <Settings className="w-3 h-3" />管理相册访问锁或重置口令
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
