import { ErrorBoundary } from './ErrorBoundary';
import React, { useEffect, useState } from 'react';
import {
  Activity, AlertTriangle, ArrowDownCircle, CheckCircle2, ChevronLeft, ChevronRight, Cpu, DatabaseBackup, Film, FolderSync, Globe2, HardDrive, Lock,
  Monitor, Moon, Palette, Play, RefreshCw, ScanFace, Search, Settings, Share2, ShieldCheck, Sun, Trash2, Wifi, X, XCircle,
} from 'lucide-react';
import { serverEnvExample } from '../lib/serverEnv';
import { settingsGroups, type SettingsTab } from '../lib/settingsGroups';
import { EmbeddedCloseContext } from './shared/ModalShell';
import { useModalFocus } from '../hooks/useModalFocus';
import { api } from '../lib/api';
import { formatBytes } from '../lib/format';
import {
  validateTileUrlTemplate, type MapBasemapMode, type SlideshowIntervalSec,
  type ThemeMode, type UserPreferences, type VideoQualityPreference,
} from '../lib/preferences';
import type {
  AiStatusResponse, AuthStatusResponse, GridDensity, Library, LibraryFolderTree, SystemDiagnostics, UserRole,
} from '../lib/types';
import { ConfigSnippet } from './shared/ConfigSnippet';
import { DensitySelector } from './shared/DensitySelector';
import { INPUT_CLS, SegmentedControl } from './shared/ui';

const AdminSecurityModal = React.lazy(() => import('./AdminAuthModal').then(m => ({ default: m.AdminSecurityModal })));
const AiCenterModal = React.lazy(() => import('./AiCenterModal').then(m => ({ default: m.AiCenterModal })));
const BackupRestoreModal = React.lazy(() => import('./BackupRestoreModal').then(m => ({ default: m.BackupRestoreModal })));
const FolderPrivacySettingsPanel = React.lazy(() => import('./FolderPrivacySettingsPanel').then(m => ({ default: m.FolderPrivacySettingsPanel })));
const LanAccessModal = React.lazy(() => import('./LanAccessModal').then(m => ({ default: m.LanAccessModal })));
const MobileBackupPanel = React.lazy(() => import('./MobileBackupPanel').then(m => ({ default: m.MobileBackupPanel })));
const SetupModal = React.lazy(() => import('./SetupModal').then(m => ({ default: m.SetupModal })));
const SoftwareUpdatePanel = React.lazy(() => import('./SoftwareUpdatePanel').then(m => ({ default: m.SoftwareUpdatePanel })));

const ShareModal = React.lazy(() => import('./ShareModal').then(m => ({ default: m.ShareModal })));
export type { SettingsTab };

interface SettingsModalProps {
  open: boolean;
  initialTab: SettingsTab;
  startOnMobileIndex?: boolean;
  onClose: () => void;
  isAdmin: boolean;
  userRole: UserRole;
  authStatus: AuthStatusResponse | null;
  libraries: Library[];
  folderTrees: LibraryFolderTree[];
  aiStatus: AiStatusResponse | null;
  density: GridDensity;
  preferences: UserPreferences;
  privacyRefreshNonce?: number;
  onUpdatePreferences: (patch: Partial<UserPreferences>) => void;
  onDensityChange: (density: GridDensity) => void;
  onAiStatusUpdated: (st: AiStatusResponse) => void;
  onLibrariesChanged: () => void;
  onOpenFolderPrivacy: (libraryId: number, folderPath: string) => void;
  onJumpToFolder: (libraryId: number, folderPath: string) => void;
  onOpenInbox?: () => void;
  onFolderTreesUpdated: (libraries: LibraryFolderTree[], displayOnly?: boolean) => void;
  onAuthUpdated: (st: AuthStatusResponse) => void;
  onLogout?: () => void;
  onRestored: () => void;
  onNotify: (msg: string) => void;
}

const SLIDESHOW_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: '3', label: '3 秒' },
  { id: '5', label: '5 秒（推荐）' },
  { id: '8', label: '8 秒' },
  { id: '15', label: '15 秒' },
];

const VIDEO_QUALITY_OPTIONS: ReadonlyArray<{ id: VideoQualityPreference; label: string }> = [
  { id: 'original', label: '原画直播' },
  { id: '1080', label: '1080p' },
  { id: '720', label: '720p 省流' },
];

const THEME_OPTIONS: ReadonlyArray<{ id: ThemeMode; label: string; icon: React.ReactNode }> = [
  { id: 'system', label: '跟随系统', icon: <Monitor className="w-3.5 h-3.5" /> },
  { id: 'light', label: '浅色模式', icon: <Sun className="w-3.5 h-3.5" /> },
  { id: 'dark', label: '深色模式', icon: <Moon className="w-3.5 h-3.5" /> },
];

const BASEMAP_OPTIONS: ReadonlyArray<{ id: MapBasemapMode; label: string; desc: string }> = [
  { id: 'offline', label: '纯离线简图', desc: '零外网 · 隐私优先' },
  { id: 'osm', label: '在线高清 (OSM)', desc: '街道与地形细节' },
  { id: 'carto-dark', label: '在线暗色底图', desc: '深色高对比度足迹' },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open, initialTab, startOnMobileIndex = false, onClose, isAdmin, userRole, authStatus, libraries, folderTrees,
  aiStatus, density, preferences, privacyRefreshNonce = 0,
  onUpdatePreferences, onDensityChange, onAiStatusUpdated, onLibrariesChanged,
  onOpenFolderPrivacy, onJumpToFolder, onOpenInbox, onFolderTreesUpdated, onAuthUpdated,
  onLogout, onRestored, onNotify,
}) => {
  const [firstRun] = useState(() => initialTab === 'libraries' && isAdmin && libraries.length === 0);
  const [query, setQuery] = useState('');
  const selectedTab = React.useRef<HTMLButtonElement>(null);
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [wide, setWide] = useState(() => window.matchMedia('(min-width: 64rem)').matches);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 64rem)');
    const update = () => setWide(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const [mobileShowIndex, setMobileShowIndex] = useState(Boolean(startOnMobileIndex));
  useEffect(() => {
    if (!open) return;
    const reveal = () => selectedTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    reveal();
    window.addEventListener('resize', reveal);
    return () => window.removeEventListener('resize', reveal);
  }, [activeTab, open, wide]);
  const [customTileDraft, setCustomTileDraft] = useState(preferences.mapCustomTileUrl);
  const [customTileError, setCustomTileError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [clearingCache, setClearingCache] = useState(false);

  const loadDiagnostics = React.useCallback(async (refresh = false) => {
    setDiagLoading(true);
    setDiagError(null);
    try {
      setDiagnostics(await api.getSystemDiagnostics(refresh));
    } catch (err) {
      setDiagError((err as Error).message || '读取诊断信息失败');
    } finally {
      setDiagLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && activeTab === 'diagnostics' && isAdmin) {
      void loadDiagnostics(false);
    }
  }, [open, activeTab, isAdmin, loadDiagnostics]);

  useEffect(() => {
    if (!open) return;
    const adminRestricted =
      initialTab === 'libraries' || initialTab === 'mobileBackup' || initialTab === 'backup' ||
      initialTab === 'privacy' || initialTab === 'diagnostics' || initialTab === 'updates' || initialTab === 'lan';
    setActiveTab((!isAdmin && adminRestricted) || (initialTab === 'shares' && userRole === 'viewer') ? 'appearance' : initialTab);
    setQuery('');
    setMobileShowIndex(Boolean(startOnMobileIndex));
  }, [open, initialTab, isAdmin, userRole, startOnMobileIndex]);

  useEffect(() => {
    if (!open) return;
    setCustomTileDraft(preferences.mapCustomTileUrl);
    setCustomTileError(null);
  }, [open, preferences.mapCustomTileUrl]);

  const [panelBusy, setPanelBusy] = useState(false);
  const modalRef = useModalFocus(open && !firstRun, panelBusy ? () => {} : query ? () => setQuery('') : onClose);
  if (!open) return null;

  if (firstRun && isAdmin) return <SetupModal open libraries={libraries} onChanged={onLibrariesChanged} onClose={onClose}
    onView={libraryId => { onClose(); onJumpToFolder(libraryId, ''); }} />;

  const aiBusy = Boolean(aiStatus && (aiStatus.tasks.clip.running || aiStatus.tasks.face.running || aiStatus.tasks.ocr.running || aiStatus.clipModel?.downloading));

  const allNavItems: Array<{
    id: SettingsTab; label: string; subtitle: string; icon: React.ReactNode; adminOnly?: boolean; badge?: React.ReactNode;
  }> = [
    {
      id: 'ai', label: 'AI 与模型', subtitle: 'SigLIP2 下载 / 人脸 / OCR', icon: <Cpu className="w-4 h-4 text-indigo-500" />,
      badge: aiBusy ? <span className="w-2 h-2 rounded-full bg-indigo-500 animate-pulse shrink-0" />
        : aiStatus?.clipModel?.cached ? <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">就绪</span> : null,
    },
    {
      id: 'libraries', label: '图库与目录', subtitle: '挂载硬盘与扫描目录', icon: <HardDrive className="w-4 h-4 text-blue-500" />, adminOnly: true,
      badge: <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500 tabular-nums">{libraries.length}</span>,
    },
    { id: 'mobileBackup', label: '手机备份与入库', subtitle: 'iPhone 配对、收件箱与独立备份核验', icon: <FolderSync className="w-4 h-4 text-cyan-500" />, adminOnly: true },
    { id: 'privacy', label: '隐私与排除', subtitle: '相册访问锁与显示范围', icon: <Lock className="w-4 h-4 text-amber-500" />, adminOnly: true },
    {
      id: 'security', label: '安全与成员', subtitle: '口令与家庭多账号权限', icon: <ShieldCheck className="w-4 h-4 text-emerald-500" />,
      badge: authStatus?.hasPasscode || authStatus?.hasUsers ? <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" /> : null,
    },
    { id: 'shares', label: '分享链接', subtitle: '查看、复制或撤销已有分享', icon: <Share2 className="size-4 text-indigo-500" /> },
    { id: 'lan', label: '手机浏览相册', subtitle: '手机直连与远程访问', icon: <Wifi className="w-4 h-4 text-sky-500" />, adminOnly: true },
    { id: 'backup', label: '备份与合并', subtitle: '整理数据快照与合并', icon: <DatabaseBackup className="w-4 h-4 text-teal-500" />, adminOnly: true },
    { id: 'diagnostics', label: '运行与诊断', subtitle: '硬件转码 / 媒体工具 / 容器状态', icon: <Activity className="w-4 h-4 text-rose-500" />, adminOnly: true },
    { id: 'updates', label: '软件更新', subtitle: '稳定版与安装说明', icon: <ArrowDownCircle className="w-4 h-4 text-blue-500" />, adminOnly: true },
    { id: 'appearance', label: '外观与偏好', subtitle: '主题 / 地图底图 / 幻灯片', icon: <Palette className="w-4 h-4 text-purple-500" /> },
  ];
  const navItems = allNavItems.filter(item => (!item.adminOnly || isAdmin) && (item.id !== 'shares' || userRole !== 'viewer'));
  const groups = settingsGroups(navItems);
  const activeGroup = groups.find(group => group.items.some(item => item.id === activeTab));
  const searching = Boolean(query.trim());
  const flat = wide || searching;
  const results = searching ? settingsGroups(navItems, query) : groups;

  const navigateToTab = (tab: SettingsTab) => {
    setQuery('');
    setActiveTab(tab);
    setMobileShowIndex(false);
  };

  const currentMeta = navItems.find((it) => it.id === activeTab) ?? navItems[0];

  const handleSaveCustomTile = (e: React.FormEvent) => {
    e.preventDefault();
    const valid = validateTileUrlTemplate(customTileDraft);
    if (!valid) { setCustomTileError('请输入有效的 http(s) 瓦片模板，必须包含 {z}、{x}、{y} 占位符'); return; }
    setCustomTileError(null);
    onUpdatePreferences({ mapCustomTileUrl: valid, mapBasemap: 'custom' });
    onNotify('已保存并启用自定义在线地图底图');
  };

  return (
    <div
      ref={modalRef} role="dialog" aria-modal="true" aria-label="系统设置中心" tabIndex={-1}
      className="fixed inset-0 z-50 safe-dialog flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-xs"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !panelBusy) onClose(); }}
    >
      <div className="w-full max-w-4xl h-[92dvh] lg:h-[84dvh] max-h-[min(780px,100%)] flex flex-col sm:flex-row rounded-t-2xl sm:rounded-2xl bg-white dark:bg-zinc-900 border-t sm:border border-zinc-200 dark:border-zinc-800 shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0">
        <aside className={`${mobileShowIndex ? 'flex flex-1 sm:flex-none min-h-0' : 'hidden sm:flex'} sm:w-44 md:w-56 shrink-0 border-b sm:border-b-0 sm:border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-950/60 flex-col`}>
          <div className="px-4 py-3 flex items-center justify-between border-b border-zinc-200/80 dark:border-zinc-800/80 shrink-0">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-blue-600 to-indigo-600 text-white flex items-center justify-center shadow-2xs">
                <Settings className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-semibold leading-tight">设置中心</div>
                <div className="text-[10px] text-zinc-500">Lumina 相册</div>
              </div>
            </div>
            <button type="button" disabled={panelBusy} onClick={onClose} aria-label="关闭设置中心" className="sm:hidden size-11 grid place-items-center rounded-xl hover:bg-zinc-200/70 dark:hover:bg-zinc-800 text-zinc-500 disabled:opacity-40">
              <X className="w-4 h-4" />
            </button>
          </div>

          <label className="flex mx-3 mt-3 mb-1 gap-2 items-center rounded-xl border border-zinc-200 dark:border-zinc-700 px-2 py-2 bg-white dark:bg-zinc-900 focus-within:border-blue-500">
            <Search className="size-4 shrink-0 text-zinc-500" />
            <input type="search" aria-label="搜索设置" placeholder="搜索设置" disabled={panelBusy}
              value={query} onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && searching && results.length) {
                  e.preventDefault(); navigateToTab(results[0].items[0].id);
                }
              }} className="min-w-0 flex-1 bg-transparent outline-none text-sm" />
          </label>
          <nav aria-label="设置分组列表" className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1">
            {!results.length && <p role="status" className="px-3 py-4 text-sm text-zinc-600 dark:text-zinc-300">没有匹配的设置</p>}
            {results.map(group => {
              const active = group.title === activeGroup?.title;
              const rows = flat ? group.items : [group.items[0]];
              return <div key={group.title}>
                {flat && <p className="px-3 pt-3 pb-1 text-xs text-zinc-600 dark:text-zinc-400">{group.title}</p>}
                {rows.map(item => {
                  const current = flat ? item.id === activeTab : active;
                  return <button key={item.id} ref={current ? selectedTab : undefined} type="button" disabled={panelBusy}
                    aria-current={current ? 'page' : undefined} onClick={() => navigateToTab(item.id)}
                    className="flex items-center w-full text-left gap-2.5 p-3 sm:px-2.5 rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 aria-[current=page]:bg-blue-500/10 disabled:opacity-60">
                    <span className="shrink-0">{item.icon}</span>
                    <div className="flex-1 min-w-0 space-y-0.5">
                      <div className="text-sm font-medium">{flat ? item.label : group.title}</div>
                      <div className="text-xs leading-5 text-balance text-zinc-600 dark:text-zinc-400">
                        {flat || group.items.length === 1 ? item.subtitle : group.items.map(n => n.label).join(' · ')}
                      </div>
                    </div>
                    {item.badge}<ChevronRight className="sm:hidden size-4 text-zinc-400" />
                  </button>;
                })}
              </div>;
            })}
          </nav>
        </aside>

        <section className={`${mobileShowIndex ? 'hidden sm:flex' : 'flex'} flex-1 flex-col min-w-0 min-h-0`}>
          <div className="sm:hidden flex items-center justify-between gap-2 px-2 py-2 border-b border-zinc-200 dark:border-zinc-800 shrink-0 bg-white/95 dark:bg-zinc-900/95">
            <button
              type="button"
              disabled={panelBusy}
              onClick={() => setMobileShowIndex(true)}
              className="min-h-11 px-2 rounded-xl inline-flex items-center gap-0.5 text-sm font-medium text-blue-600 dark:text-blue-400 active:bg-zinc-100 dark:active:bg-zinc-800 disabled:opacity-40 shrink-0"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>设置</span>
            </button>
            <div className="min-w-0 text-center flex-1">
              <h2 className="text-sm font-semibold truncate">{currentMeta?.label}</h2>
            </div>
            <button
              type="button"
              disabled={panelBusy}
              onClick={onClose}
              aria-label="关闭设置中心"
              className="size-11 grid place-items-center rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500 disabled:opacity-40 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="hidden sm:flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              {currentMeta?.icon}
              <div className="min-w-0">
                <h2 className="text-sm font-semibold truncate">{currentMeta?.label}</h2>
                <p className="text-[11px] text-zinc-500 truncate">{currentMeta?.subtitle}</p>
              </div>
            </div>
            <button type="button" disabled={panelBusy} onClick={onClose} aria-label="关闭设置中心" className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500">
              <X className="w-4 h-4" />
            </button>
          </div>

          {!wide && activeGroup && activeGroup.items.length > 1 && <nav aria-label={activeGroup.title}
            className="flex gap-1 overflow-x-auto shrink-0 px-3 py-2 border-b border-zinc-200 dark:border-zinc-800">
            {activeGroup.items.map(item => <button type="button" key={item.id} disabled={panelBusy}
              onClick={() => navigateToTab(item.id)} aria-current={activeTab === item.id ? 'page' : undefined}
              className="shrink-0 flex items-center gap-1.5 text-[13px] px-3 py-2 rounded-xl text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 aria-[current=page]:bg-blue-500/10 aria-[current=page]:text-blue-700 dark:aria-[current=page]:text-blue-300">
              {item.label}{item.badge}
            </button>)}
          </nav>}

          <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            <ErrorBoundary key={activeTab} compact title="设置页面加载失败">
            <React.Suspense fallback={<p role="status" className="p-4 text-sm">正在加载设置…</p>}>
            <EmbeddedCloseContext.Provider value={setPanelBusy}>
            {activeTab === 'ai' && (
              <AiCenterModal open embedded status={aiStatus} onClose={onClose} onStatusUpdated={onAiStatusUpdated} onNotify={onNotify} onChanged={onLibrariesChanged} userRole={userRole} isAdmin={isAdmin} />
            )}
            {activeTab === 'libraries' && isAdmin && (
              <SetupModal open embedded libraries={libraries} onClose={onClose} onChanged={onLibrariesChanged} />
            )}
            {activeTab === 'mobileBackup' && isAdmin && (
              <MobileBackupPanel
                folderTrees={folderTrees}
                onIngested={onLibrariesChanged}
                onNotify={onNotify}
                onOpenLan={() => navigateToTab('lan')}
                onOpenLibraries={() => navigateToTab('libraries')}
                onJumpToFolder={(libId, fp) => { onClose(); onJumpToFolder(libId, fp); }}
                onOpenInbox={onOpenInbox ? () => { onClose(); onOpenInbox(); } : undefined}
              />
            )}
            {activeTab === 'privacy' && isAdmin && (
              <FolderPrivacySettingsPanel folderTrees={folderTrees} onOpenFolderPrivacy={onOpenFolderPrivacy} onJumpToFolder={(libId, fp) => { onClose(); onJumpToFolder(libId, fp); }} onTreesUpdated={onFolderTreesUpdated} onNotify={onNotify} refreshNonce={privacyRefreshNonce} />
            )}
            {activeTab === 'security' && (
              <AdminSecurityModal open embedded authStatus={authStatus} libraries={libraries} onLogout={onLogout} onClose={onClose} onUpdated={onAuthUpdated} />
            )}
            {activeTab === 'shares' && userRole !== 'viewer' && (
              <ShareModal open embedded target={null} authStatus={authStatus} onOpenSecurity={() => navigateToTab('security')} onClose={onClose} />
            )}
            {activeTab === 'lan' && isAdmin && (
              <LanAccessModal open embedded authStatus={authStatus} onOpenSecurity={() => navigateToTab('security')} onClose={onClose} />
            )}
            {activeTab === 'backup' && isAdmin && (
              <BackupRestoreModal open embedded onClose={onClose} onRestored={onRestored} onNotify={onNotify} />
            )}

            </EmbeddedCloseContext.Provider>
            {activeTab === 'updates' && isAdmin && (
              <SoftwareUpdatePanel onBackup={() => navigateToTab('backup')} />
            )}
            </React.Suspense>
            </ErrorBoundary>
            {activeTab === 'diagnostics' && isAdmin && (
              <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">服务端运行状态与媒体解码环境</div>
                    <p className="text-[11px] text-zinc-500 mt-0.5">用于排查 NAS 容器部署、硬件视频转码与 HEIC/RAW 外部解码工具</p>
                  </div>
                  <button
                    type="button"
                    disabled={diagLoading}
                    onClick={() => void loadDiagnostics(true)}
                    className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${diagLoading ? 'animate-spin' : ''}`} />重新检测
                  </button>
                </div>

                {diagError && (
                  <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 px-3.5 py-2.5 text-rose-600 dark:text-rose-300">
                    {diagError}
                  </div>
                )}

                {diagnostics ? (
                  <>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                      {[
                        { label: '程序版本', value: `v${diagnostics.version}${diagnostics.commit ? ` (${diagnostics.commit.slice(0, 7)})` : ''}` },
                        { label: '运行环境', value: `${diagnostics.platform}/${diagnostics.arch}${diagnostics.inContainer ? ' · 容器' : ''}` },
                        { label: 'Node.js', value: diagnostics.nodeVersion },
                        { label: '常驻内存 (RSS)', value: `${diagnostics.memoryRssMb} MiB` },
                        { label: '扫描并发 / 周期补扫', value: `${diagnostics.scanConcurrency} 线程 · ${diagnostics.scanIntervalMin > 0 ? `每 ${diagnostics.scanIntervalMin} 分钟` : '仅实时监听'}` },
                        { label: 'AI 限速 / 静默时段', value: `${diagnostics.aiThrottleMs > 0 ? `${diagnostics.aiThrottleMs} ms/张` : '全速'} · ${diagnostics.aiQuietHours ?? '全天可自动索引'}` },
                        { label: '定时元数据备份', value: diagnostics.autoBackupIntervalHours > 0 ? `每 ${diagnostics.autoBackupIntervalHours} 小时（留 ${diagnostics.autoBackupKeep} 份）` : '未开启自动备份' },
                        { label: '回收站模式', value: diagnostics.trashMode === 'custom-dir' ? '自定义回收目录' : '系统废纸篓' },
                      ].map((item) => (
                        <div key={item.label} className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-800/40 p-3">
                          <div className="text-[10px] text-zinc-500">{item.label}</div>
                          <div className="font-mono font-medium text-zinc-900 dark:text-zinc-100 mt-1 break-all">{item.value}</div>
                        </div>
                      ))}
                    </div>

                    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-2.5">
                      <div className="font-semibold text-zinc-900 dark:text-zinc-100">媒体解码与硬件加速工具自检</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {[
                          { label: 'FFmpeg（视频转码与封面）', ok: diagnostics.mediaTools.ffmpeg, detail: diagnostics.mediaTools.ffmpeg ? '可用' : '缺失' },
                          { label: 'FFprobe（视频元数据探测）', ok: diagnostics.mediaTools.ffprobe, detail: diagnostics.mediaTools.ffprobe ? '可用' : '已使用 ExifTool，部分视频信息可能缺失' },
                          {
                            label: '硬件视频编码加速',
                            ok: Boolean(diagnostics.mediaTools.hwEncoder),
                            detail: diagnostics.mediaTools.hwEncoder
                              ? `已启用 (${diagnostics.mediaTools.hwEncoder})`
                              : diagnostics.platform === 'linux' && !diagnostics.mediaTools.vaapiDeviceAvailable
                                ? 'CPU 软编（未检测到渲染设备）'
                                : 'CPU 软编 (libx264)',
                          },
                          ...(diagnostics.platform === 'darwin'
                            ? [{ label: 'macOS sips（HEIC / RAW 原生解码）', ok: diagnostics.mediaTools.sips, detail: diagnostics.mediaTools.sips ? '可用' : '不可用' }]
                            : [
                                { label: 'heif-convert（HEIC 全尺寸解码）', ok: diagnostics.mediaTools.heifConvert, detail: diagnostics.mediaTools.heifConvert ? '可用' : '缺失（退回 Sharp/FFmpeg）' },
                                { label: 'dcraw_emu（LibRaw RAW 解码）', ok: diagnostics.mediaTools.dcrawEmu, detail: diagnostics.mediaTools.dcrawEmu ? '可用' : '缺失（仅支持内嵌预览）' },
                              ]),
                        ].map((row) => (
                          <div key={row.label} className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/70 dark:border-zinc-800">
                            <span className="text-zinc-700 dark:text-zinc-200">{row.label}</span>
                            <span className={`inline-flex items-center gap-1 font-medium shrink-0 ${row.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                              {row.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
                              {row.detail}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold text-zinc-900 dark:text-zinc-100">可重建预览缓存管理</div>
                          <div className="text-[11px] text-zinc-500 mt-0.5">
                            清理高清大图预览与视频悬停预览不会影响任何原片、相册数据或时间线小缩略图，浏览时会自动按需重建
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={clearingCache || (diagnostics.cacheBytes.thumbsLg + diagnostics.cacheBytes.videoPreviews === 0)}
                          onClick={async () => {
                            setClearingCache(true);
                            setDiagError(null);
                            try {
                              const res = await api.clearSystemCache(['thumbsLg', 'videoPreviews']);
                              onNotify(res.removedFiles > 0 ? `已清理 ${res.removedFiles} 个缓存文件，释放 ${formatBytes(res.freedBytes)}` : '当前没有可清理的预览缓存');
                              await loadDiagnostics(false);
                            } catch (err) {
                              setDiagError((err as Error).message || '清理缓存失败');
                            } finally {
                              setClearingCache(false);
                            }
                          }}
                          className="px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-500/40 bg-rose-50/70 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-500/20 font-medium inline-flex items-center gap-1.5 disabled:opacity-45 shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />{clearingCache ? '正在清理...' : '清理高清预览与视频缓存'}
                        </button>
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        {[
                          { label: '时间线小图（保留）', val: formatBytes(diagnostics.cacheBytes.thumbsSm) },
                          { label: '高清预览缓存', val: formatBytes(diagnostics.cacheBytes.thumbsLg) },
                          { label: '视频悬停预览', val: formatBytes(diagnostics.cacheBytes.videoPreviews) },
                        ].map((c) => (
                          <div key={c.label} className="rounded-lg bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/70 dark:border-zinc-800 px-3 py-2">
                            <div className="text-[10px] text-zinc-500">{c.label}</div>
                            <div className="font-mono font-medium text-zinc-900 dark:text-zinc-100 mt-0.5 tabular-nums">{c.val}</div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {(() => {
                      const hints: string[] = [];
                      if (diagnostics.inContainer && diagnostics.trashMode === 'os-trash') {
                        hints.push('建议把回收站设在与图库同卷的独立目录，避免删除时跨盘复制或占用容器空间。');
                      }
                      if (diagnostics.platform === 'linux' && !diagnostics.mediaTools.hwEncoder && !diagnostics.mediaTools.vaapiDeviceAvailable) {
                        hints.push('当前由 CPU 转码。如果主机有支持硬件加速的显卡，请检查相册能否访问它。');
                      }
                      if (diagnostics.inContainer && diagnostics.scanIntervalMin === 0) {
                        hints.push('使用网络盘时，建议每小时补扫一次，避免遗漏新增的照片。');
                      }
                      if (diagnostics.inContainer && diagnostics.autoBackupIntervalHours === 0) {
                        hints.push('建议每天自动备份一次整理元数据。照片和视频原件需要另外备份。');
                      }
                      if (hints.length === 0) return null;
                      return (
                        <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/25 p-3.5 space-y-1.5 text-amber-900 dark:text-amber-200">
                          <div className="font-semibold flex items-center gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />NAS / 服务端部署优化建议
                          </div>
                          <ul className="list-disc pl-4 space-y-1 text-[11px] leading-relaxed">
                            {hints.map((h) => <li key={h}>{h}</li>)}
                          </ul>
                        </div>
                      );
                    })()}
                    <details className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3.5 space-y-2.5 leading-relaxed break-words">
                      <summary className="cursor-pointer font-medium">高级配置 · 主相册服务</summary>
                      <p>示例沿用已开启的周期，未开启时建议每小时补扫、每天备份元数据。按需合并到主相册的 .env 文件，复制不会更改运行中的服务。</p>
                      <ConfigSnippet value={serverEnvExample(diagnostics)} label="复制主相册 .env 片段" onNotify={onNotify} />
                      <p>回收站示例默认注释。请先确认同卷的独立目录可写，再替换路径并去掉行首的 #。</p>
                      {diagnostics.trashDir && <p className="break-all">当前回收站目录 <code>{diagnostics.trashDir}</code></p>}
                      <p>请让启动程序加载文件并重启服务。使用 Docker Compose 时，检查 <code>env_file</code> 或 <code>environment</code> 是否传入配置，显式设置的值会覆盖文件配置。</p>
                      {diagnostics.platform === 'linux' && !diagnostics.mediaTools.vaapiDeviceAvailable && (
                        <p>使用 Intel 或 AMD 核显时，请检查 <code>/dev/dri</code> 是否可访问。容器部署还需在 <code>docker-compose.yml</code> 中映射设备。</p>
                      )}
                    </details>
                  </>
                ) : (
                  <div className="py-10 text-center text-zinc-400">正在检测服务端运行环境...</div>
                )}
              </div>
            )}

            {activeTab === 'appearance' && (
              <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
                <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
                  <div>
                    <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">外观主题与相册密度</div>
                    <p className="text-[11px] text-zinc-500 mt-0.5">偏好仅保存在当前浏览器本地，实时生效</p>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {THEME_OPTIONS.map((opt) => (
                      <button
                        key={opt.id} type="button" onClick={() => onUpdatePreferences({ themeMode: opt.id })}
                        className={`px-3 py-2 rounded-xl border font-medium flex items-center justify-center gap-1.5 transition-colors ${
                          preferences.themeMode === opt.id
                            ? 'bg-blue-600 text-white border-blue-600 shadow-2xs'
                            : 'bg-zinc-50 dark:bg-zinc-800/60 border-zinc-200 dark:border-zinc-700 hover:border-blue-400 text-zinc-700 dark:text-zinc-200'
                        }`}
                      >
                        {opt.icon}{opt.label}
                      </button>
                    ))}
                  </div>
                  <div className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium">时间轴默认网格密度</span>
                    <DensitySelector density={density} onChange={onDensityChange} variant="settings" />
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
                  <div className="flex items-start gap-2">
                    <Globe2 className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
                    <div>
                      <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">足迹地图底图模式</div>
                      <p className="text-[11px] text-zinc-500 mt-0.5">
                        默认「纯离线简图」不发送任何外网请求；开启在线底图后会向地图服务请求对应区域的瓦片，服务商可能据此推断所查看的地理区域。照片文件不会随瓦片请求上传。
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {BASEMAP_OPTIONS.map((opt) => (
                      <button
                        key={opt.id} type="button" onClick={() => onUpdatePreferences({ mapBasemap: opt.id })}
                        className={`p-2.5 rounded-xl border text-left transition-colors ${
                          preferences.mapBasemap === opt.id
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-500 text-emerald-900 dark:text-emerald-100'
                            : 'bg-zinc-50 dark:bg-zinc-800/50 border-zinc-200 dark:border-zinc-700 hover:border-emerald-400'
                        }`}
                      >
                        <div className="font-medium">{opt.label}</div>
                        <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                  <form onSubmit={handleSaveCustomTile} className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800 space-y-1.5">
                    <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-300">可选：自定义 XYZ 瓦片源模板（支持自建离线瓦片服务器）</label>
                    <div className="flex gap-2">
                      <input
                        value={customTileDraft} onChange={(e) => { setCustomTileDraft(e.target.value); setCustomTileError(null); }}
                        placeholder="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                        className={`${INPUT_CLS} flex-1 font-mono text-[11px] focus:border-emerald-500`}
                      />
                      <button type="submit" className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-medium shrink-0">启用自定义</button>
                    </div>
                    {customTileError && <div className="text-[11px] text-rose-500">{customTileError}</div>}
                  </form>
                </div>

                <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
                  <div>
                    <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">灯箱浏览与幻灯片偏好</div>
                    <p className="text-[11px] text-zinc-500 mt-0.5">在灯箱内可随时按 Space 播放幻灯片、按 B 切换原图人脸框、按 ? 查看全部快捷键</p>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium flex items-center gap-1.5">
                      <Play className="w-3.5 h-3.5 text-blue-500" />幻灯片默认切换间隔
                    </span>
                    <SegmentedControl
                      options={SLIDESHOW_OPTIONS}
                      value={String(preferences.slideshowIntervalSec)}
                      onChange={(v) => onUpdatePreferences({ slideshowIntervalSec: Number(v) as SlideshowIntervalSec })}
                    />
                  </div>
                  <div className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium flex items-center gap-1.5">
                      <Film className="w-3.5 h-3.5 text-indigo-500" />视频默认播放画质（省流转码）
                    </span>
                    <SegmentedControl
                      options={VIDEO_QUALITY_OPTIONS}
                      value={preferences.defaultVideoQuality}
                      onChange={(v) => onUpdatePreferences({ defaultVideoQuality: v })}
                    />
                  </div>
                  <label className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800 flex items-center justify-between gap-3 cursor-pointer">
                    <span className="flex items-center gap-1.5 text-zinc-600 dark:text-zinc-300 font-medium">
                      <ScanFace className="w-3.5 h-3.5 text-sky-500" />打开照片灯箱时默认显示原图人脸识别框
                    </span>
                    <input type="checkbox" checked={preferences.showFaceBoxesDefault} onChange={(e) => onUpdatePreferences({ showFaceBoxesDefault: e.target.checked })} className="w-4 h-4 accent-blue-600 rounded" />
                  </label>
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
