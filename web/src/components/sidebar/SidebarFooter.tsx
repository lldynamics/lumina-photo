import React from 'react';
import {
  AlertTriangle,
  Cpu,
  FolderSync,
  LogOut,
  Moon,
  QrCode,
  Settings,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import type {
  AiStatusResponse,
  AuthStatusResponse,
  ScanProgressEvent,
} from '../../lib/types';
import type { SettingsTab } from '../SettingsModal';

interface SidebarFooterProps {
  scan: ScanProgressEvent;
  aiStatus?: AiStatusResponse | null;
  authStatus: AuthStatusResponse | null;
  isAdmin: boolean;
  darkMode: boolean;
  onToggleDark: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onLogout?: () => void;
}

export const SidebarFooter: React.FC<SidebarFooterProps> = React.memo(
  ({
    scan,
    aiStatus,
    authStatus,
    isAdmin,
    darkMode,
    onToggleDark,
    onOpenSettings,
    onLogout,
  }) => {
    const aiBusy = Boolean(
      aiStatus &&
        (aiStatus.tasks.clip.running ||
          aiStatus.tasks.face.running ||
          aiStatus.tasks.ocr.running ||
          aiStatus.clipModel?.downloading),
    );

    return (
      <div className="p-3 border-t border-zinc-200/70 dark:border-zinc-800/70 space-y-2">
        {scan.watchWarnings?.map((warning) => (
          <div
            key={warning.libraryId}
            role="status"
            className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200"
          >
            图库 {warning.libraryId}：{warning.message}
          </div>
        ))}
        {scan.status !== 'idle' && (
          <div className="rounded-xl bg-blue-50 dark:bg-blue-500/10 px-3 py-2 text-xs">
            <div className="flex items-center justify-between font-medium text-blue-700 dark:text-blue-300">
              <span>
                {scan.status === 'scanning' ? '正在扫描照片...' : '生成缩略图...'}
              </span>
              {scan.status === 'thumbnails' && scan.thumbnailsTotal > 0 && (
                <span className="tabular-nums">
                  {scan.thumbnailsDone}/{scan.thumbnailsTotal}
                </span>
              )}
            </div>
            {scan.currentFile && (
              <div className="truncate text-[11px] text-blue-600/80 dark:text-blue-300/70 mt-0.5">
                {scan.currentFile}
              </div>
            )}
            {scan.status === 'thumbnails' && scan.thumbnailsTotal > 0 && (
              <div className="mt-1.5 h-1.5 w-full rounded-full bg-blue-200/70 dark:bg-blue-900/60 overflow-hidden">
                <div
                  className="h-full bg-blue-600 transition-all duration-300"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        (scan.thumbnailsDone / scan.thumbnailsTotal) * 100,
                      ),
                    )}%`,
                  }}
                />
              </div>
            )}
          </div>
        )}

        {scan.status === 'idle' && scan.message && (
          <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200 flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
            <span>{scan.message}</span>
          </div>
        )}

        <div className="space-y-1.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onOpenSettings(isAdmin ? 'ai' : 'appearance')}
              title="系统设置中心（AI 与 SigLIP2 模型 / 图库 / 安全 / 局域网 / 备份 / 外观）"
              className={`flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium whitespace-nowrap border transition-colors ${
                aiBusy
                  ? 'bg-indigo-50 border-indigo-300 text-indigo-700 dark:bg-indigo-500/20 dark:border-indigo-500/40 dark:text-indigo-300'
                  : 'bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-700'
              }`}
            >
              <Settings className="w-3.5 h-3.5 shrink-0" />
              <span>设置中心</span>
              {aiBusy && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-ping"
                  title="AI 任务或模型下载进行中"
                />
              )}
            </button>
            <button
              type="button"
              onClick={() => onOpenSettings('ai')}
              title="本地离线 AI 与 SigLIP2 模型下载"
              className={`p-1.5 rounded-xl border transition-colors shrink-0 ${
                aiBusy
                  ? 'bg-indigo-50 border-indigo-300 text-indigo-600 dark:bg-indigo-500/20 dark:border-indigo-500/40 dark:text-indigo-300'
                  : 'bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-indigo-500 hover:bg-zinc-100 dark:hover:bg-zinc-700'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" />
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={() => onOpenSettings('mobileBackup')}
                title="手机备份与自动收件箱入库"
                className="p-1.5 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-cyan-600 dark:text-cyan-400 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-colors shrink-0"
              >
                <FolderSync className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenSettings('lan')}
              title="局域网扫码访问 / 远程 Tailscale 访问向导"
              className="p-1.5 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-colors shrink-0"
            >
              <QrCode className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onOpenSettings('security')}
              title="访问安全与家庭成员权限"
              className={`flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-medium whitespace-nowrap border transition-colors ${
                authStatus?.hasPasscode || authStatus?.hasUsers
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-500/15 dark:border-emerald-500/30 dark:text-emerald-300'
                  : 'bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-700'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {authStatus?.currentUser && authStatus.currentUser.id !== null
                  ? `${authStatus.currentUser.displayName} (${
                      authStatus.currentUser.role === 'viewer'
                        ? '只读'
                        : authStatus.currentUser.role === 'member'
                          ? '成员'
                          : '管理'
                    })`
                  : '安全与成员'}
              </span>
            </button>

            {authStatus?.authRequired && onLogout && (
              <button
                type="button"
                onClick={onLogout}
                title="退出当前账号"
                className="p-1.5 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/30 text-zinc-500 transition-colors shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            )}

            <button
              type="button"
              onClick={onToggleDark}
              title={darkMode ? '切换浅色主题' : '切换深色主题'}
              className="p-1.5 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-colors shrink-0"
            >
              {darkMode ? (
                <Sun className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <Moon className="w-3.5 h-3.5 text-zinc-600" />
              )}
            </button>
          </div>
        </div>
      </div>
    );
  },
);

SidebarFooter.displayName = 'SidebarFooter';
