import React from 'react';
import {
  AlertTriangle, Cpu, FolderSync, LogOut, Moon, QrCode, Settings, ShieldCheck, Sun,
} from 'lucide-react';
import { aiProgress } from '../../lib/backgroundTasks';
import { ScanProgress } from '../shared/ScanProgress';
import { useAiStatus, useCatalog, useScanProgress } from '../../context/CatalogContext';
import { useOverlayActions } from '../../context/OverlayContext';

const FOOTER_ICON = 'p-1.5 max-md:size-10 max-md:grid max-md:place-items-center rounded-xl border transition-colors shrink-0';
const FOOTER_IDLE = 'bg-[var(--lumina-surface)] border-[var(--lumina-border)] hover:bg-[var(--lumina-surface-muted)]';

export const SidebarFooter: React.FC = React.memo(() => {
  const scan = useScanProgress();
  const aiStatus = useAiStatus();
  const { authStatus, isAdmin, darkMode, toggleDarkMode } = useCatalog();
  const ov = useOverlayActions();

  const aiBusy = aiProgress(aiStatus);

  return (
    <div className="max-h-[42dvh] overflow-y-auto p-3 border-t border-[var(--lumina-border)] space-y-2">
      {scan.watchWarnings?.map((w) => (
        <div key={w.libraryId} role="status" className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200">
          图库 {w.libraryId}：{w.message}
        </div>
      ))}
      {scan.status !== 'idle' && (
        <div role="status" className="rounded-xl bg-[var(--lumina-accent-soft)] px-3 py-2 text-xs text-[var(--lumina-accent-text)]">
          <ScanProgress scan={scan} />
          {scan.currentFile && (
            <div className="truncate text-[11px] opacity-80 mt-1">{scan.currentFile}</div>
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
            type="button" onClick={() => ov.openSettings()}
            title="系统设置中心（AI 与 SigLIP2 模型 / 图库 / 安全 / 局域网 / 备份 / 外观）"
            className={`flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 max-md:min-h-10 rounded-xl text-xs font-medium whitespace-nowrap border transition-colors ${
              aiBusy
                ? 'bg-violet-50 border-violet-300 text-violet-700 dark:bg-violet-500/20 dark:border-violet-500/40 dark:text-violet-300'
                : 'bg-[var(--lumina-surface)] border-[var(--lumina-border)] text-zinc-700 dark:text-zinc-200 hover:bg-[var(--lumina-surface-muted)]'
            }`}
          >
            <Settings className="w-3.5 h-3.5 shrink-0" />
            <span>设置中心</span>
            {aiBusy && <span className="w-1.5 h-1.5 rounded-full bg-violet-500 motion-safe:animate-ping" title={aiBusy} />}
          </button>
          <button
            type="button" onClick={() => ov.openSettings('ai')} aria-label="本地离线 AI 与模型下载" title="本地离线 AI 与 SigLIP2 模型下载"
            className={`${FOOTER_ICON} ${aiBusy
              ? 'bg-indigo-50 border-indigo-300 text-indigo-600 dark:bg-indigo-500/20 dark:border-indigo-500/40 dark:text-indigo-300'
              : `${FOOTER_IDLE} text-indigo-500`}`}
          >
            <Cpu className="w-3.5 h-3.5" />
          </button>
          {isAdmin && (
            <button
              type="button" onClick={() => ov.openSettings('mobileBackup')} title="设置 iPhone 备份" aria-label="设置 iPhone 备份"
              className={`${FOOTER_ICON} ${FOOTER_IDLE} text-cyan-600 dark:text-cyan-400`}
            >
              <FolderSync className="w-3.5 h-3.5" />
            </button>
          )}
          {isAdmin && (
            <button
              type="button" onClick={() => ov.openSettings('lan')} title="手机浏览相册" aria-label="手机浏览相册"
              className={`${FOOTER_ICON} ${FOOTER_IDLE} text-zinc-600 dark:text-zinc-300`}
            >
              <QrCode className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button" onClick={() => ov.openSettings('security')} title="访问安全与家庭成员权限"
            className={`flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 max-md:min-h-10 rounded-xl text-[11px] font-medium whitespace-nowrap border transition-colors ${
              authStatus?.hasPasscode || authStatus?.hasUsers
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-500/15 dark:border-emerald-500/30 dark:text-emerald-300'
                : `${FOOTER_IDLE} text-zinc-600 dark:text-zinc-300`
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">
              {authStatus?.currentUser && authStatus.currentUser.id !== null
                ? `${authStatus.currentUser.displayName} (${authStatus.currentUser.role === 'viewer' ? '只读' : authStatus.currentUser.role === 'member' ? '成员' : '管理'})`
                : '安全与成员'}
            </span>
          </button>
          {authStatus?.authRequired && (
            <button
              type="button" onClick={() => void ov.handleLogout()} aria-label="退出当前账号" title="退出当前账号"
              className={`${FOOTER_ICON} bg-[var(--lumina-surface)] border-[var(--lumina-border)] hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/30 text-zinc-500`}
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button" onClick={toggleDarkMode} aria-label={darkMode ? '切换浅色主题' : '切换深色主题'} title={darkMode ? '切换浅色主题' : '切换深色主题'}
            className={`${FOOTER_ICON} ${FOOTER_IDLE}`}
          >
            {darkMode ? <Sun className="w-3.5 h-3.5 text-amber-400" /> : <Moon className="w-3.5 h-3.5 text-zinc-600" />}
          </button>
        </div>
      </div>
    </div>
  );
});

SidebarFooter.displayName = 'SidebarFooter';
