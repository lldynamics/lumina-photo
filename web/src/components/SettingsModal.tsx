import { ErrorBoundary } from './ErrorBoundary';
import React, { useEffect, useState } from 'react';
import {
  Activity, ArrowDownCircle, ChevronLeft, ChevronRight, Cpu, DatabaseBackup, Film, FolderSync, Globe2, HardDrive, Lock,
  Monitor, Moon, Palette, Play, ScanFace, Search, Settings, Share2, ShieldCheck, Sparkles, Sun, Wifi, X,
} from 'lucide-react';
import { settingsGroups, type SettingsTab } from '../lib/settingsGroups';
import { EmbeddedCloseContext } from './shared/ModalShell';
import { useModalFocus } from '../hooks/useModalFocus';
import {
  validateTileUrlTemplate, type MapBasemapMode, type SlideshowIntervalSec,
  type ThemeMode, type TileCornerStyle, type UserPreferences, type VideoQualityPreference,
} from '../lib/preferences';
import type {
  AiStatusResponse, AuthStatusResponse, FolderPrivacyRuleItem, GridDensity, Library, LibraryFolderTree, UserRole,
} from '../lib/types';
import { DensitySelector } from './shared/DensitySelector';
import { INPUT_CLS, SegmentedControl } from './shared/ui';

const AdminSecurityModal = React.lazy(() => import('./AdminAuthModal').then(m => ({ default: m.AdminSecurityModal })));
const AiCenterModal = React.lazy(() => import('./AiCenterModal').then(m => ({ default: m.AiCenterModal })));
const BackupRestoreModal = React.lazy(() => import('./BackupRestoreModal').then(m => ({ default: m.BackupRestoreModal })));
const DiagnosticsPanel = React.lazy(() => import('./DiagnosticsPanel').then(m => ({ default: m.DiagnosticsPanel })));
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
  onOpenFolderPrivacy: (libraryId: number, folderPath: string, rule?: FolderPrivacyRuleItem) => void;
  onJumpToFolder: (libraryId: number, folderPath: string) => void;
  onOpenInbox?: () => void;
  onFolderTreesUpdated: (libraries: LibraryFolderTree[], displayOnly?: boolean, notice?: string) => void;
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

const THEME_OPTIONS: ReadonlyArray<{
  id: ThemeMode;
  label: string;
  sidebarBg: string;
  canvasBg: string;
  tileBg: string;
  accentBg: string;
  icon: React.ReactNode;
}> = [
  { id: 'system', label: '跟随系统', sidebarBg: 'bg-zinc-200', canvasBg: 'bg-gradient-to-br from-white via-zinc-100 to-zinc-800', tileBg: 'bg-zinc-400/50', accentBg: 'bg-teal-600', icon: <Monitor className="w-3.5 h-3.5" /> },
  { id: 'light', label: '浅色模式', sidebarBg: 'bg-[#f4f6f8]', canvasBg: 'bg-white', tileBg: 'bg-zinc-200', accentBg: 'bg-[#0a7478]', icon: <Sun className="w-3.5 h-3.5" /> },
  { id: 'paper', label: '暖纸画廊', sidebarBg: 'bg-[#eee8dd]', canvasBg: 'bg-[#faf8f4]', tileBg: 'bg-[#e0d7c7]', accentBg: 'bg-[#0b6e72]', icon: <Palette className="w-3.5 h-3.5" /> },
  { id: 'dark', label: '深色模式', sidebarBg: 'bg-[#131720]', canvasBg: 'bg-[#0f1115]', tileBg: 'bg-[#232936]', accentBg: 'bg-[#0d8b8f]', icon: <Moon className="w-3.5 h-3.5" /> },
  { id: 'oled', label: '纯黑 OLED', sidebarBg: 'bg-[#06080b]', canvasBg: 'bg-black', tileBg: 'bg-[#171b24]', accentBg: 'bg-[#14a3a8]', icon: <Moon className="w-3.5 h-3.5" /> },
];

const TILE_STYLE_OPTIONS: ReadonlyArray<{ id: TileCornerStyle; label: string }> = [
  { id: 'rounded', label: '微圆角' },
  { id: 'sharp', label: '直角拼接' },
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
  const customTileInputId = React.useId();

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
      className="lumina-fade-in fixed inset-0 z-50 safe-dialog flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-sm"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !panelBusy) onClose(); }}
    >
      <div className="lumina-modal-in w-full max-w-4xl h-[92dvh] lg:h-[84dvh] max-h-[min(780px,100%)] flex flex-col sm:flex-row rounded-t-3xl sm:rounded-2xl bg-[var(--lumina-surface)] border-t sm:border border-[var(--lumina-border)] shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0">
        <aside className={`${mobileShowIndex ? 'flex flex-1 sm:flex-none min-h-0' : 'hidden sm:flex'} sm:w-44 md:w-56 shrink-0 border-b sm:border-b-0 sm:border-r border-[var(--lumina-border)] bg-[var(--lumina-sidebar)] flex-col`}>
          <div className="px-4 py-3 flex items-center justify-between border-b border-[var(--lumina-border)] shrink-0">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-[#0a7478] to-[#135d66] text-white flex items-center justify-center shadow-2xs">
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

          <label className="flex mx-3 mt-3 mb-1 gap-2 items-center rounded-xl border border-[var(--lumina-border)] px-2.5 py-2 bg-[var(--lumina-surface)] focus-within:border-[var(--lumina-accent)] transition-colors">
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
                    className="flex items-center w-full text-left gap-2.5 p-3 sm:px-2.5 rounded-xl hover:bg-zinc-200/50 dark:hover:bg-zinc-800/70 aria-[current=page]:bg-[var(--lumina-accent-soft)] aria-[current=page]:text-[var(--lumina-accent-text)] transition-colors disabled:opacity-60">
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
          <div className="sm:hidden flex items-center justify-between gap-2 px-2 py-2 border-b border-[var(--lumina-border)] shrink-0 bg-[var(--lumina-surface)]/95 backdrop-blur-md">
            <button
              type="button"
              disabled={panelBusy}
              onClick={() => setMobileShowIndex(true)}
              className="min-h-11 px-2 rounded-xl inline-flex items-center gap-0.5 text-sm font-medium text-[var(--lumina-accent-text)] active:bg-zinc-100 dark:active:bg-zinc-800 disabled:opacity-40 shrink-0"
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

          <div className="hidden sm:flex items-center justify-between px-5 py-3.5 border-b border-[var(--lumina-border)] shrink-0">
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
            className="flex gap-1 overflow-x-auto shrink-0 px-3 py-2 border-b border-[var(--lumina-border)]">
            {activeGroup.items.map(item => <button type="button" key={item.id} disabled={panelBusy}
              onClick={() => navigateToTab(item.id)} aria-current={activeTab === item.id ? 'page' : undefined}
              className="shrink-0 flex items-center gap-1.5 text-[13px] px-3 py-2 rounded-xl text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 aria-[current=page]:bg-[var(--lumina-accent-soft)] aria-[current=page]:text-[var(--lumina-accent-text)] aria-[current=page]:font-medium transition-colors">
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
            {activeTab === 'diagnostics' && isAdmin && (
              <DiagnosticsPanel userId={authStatus?.currentUser?.id} onNotify={onNotify} />
            )}
            </React.Suspense>
            </ErrorBoundary>

            {activeTab === 'appearance' && (
              <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
                <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 space-y-3">
                  <div>
                    <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">外观主题与相册密度</div>
                    <p className="text-[11px] text-zinc-500 mt-0.5">偏好仅保存在当前浏览器本地，实时生效</p>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                    {THEME_OPTIONS.map((opt) => {
                      const active = preferences.themeMode === opt.id;
                      const radiusCls = preferences.tileStyle === 'sharp' ? 'rounded-[1px]' : 'rounded-[3px]';
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => onUpdatePreferences({ themeMode: opt.id })}
                          className={`p-2 rounded-xl border font-medium flex flex-col items-center gap-2 transition-all active:scale-[0.98] ${
                            active
                              ? 'bg-[var(--lumina-accent-soft)] text-[var(--lumina-accent-text)] border-[var(--lumina-accent)] ring-1 ring-[var(--lumina-accent)]/40 shadow-xs'
                              : 'bg-[var(--lumina-surface-muted)]/60 border-[var(--lumina-border)] hover:border-[var(--lumina-accent-border)] text-zinc-700 dark:text-zinc-200'
                          }`}
                        >
                          <div aria-hidden="true" className={`w-full h-11 rounded-lg overflow-hidden border border-black/10 dark:border-white/10 flex ${opt.canvasBg}`}>
                            <div className={`w-3.5 h-full p-1 flex flex-col gap-0.5 ${opt.sidebarBg}`}>
                              <span className={`h-1 w-full rounded-full ${opt.accentBg}`} />
                              <span className={`h-0.5 w-2 rounded-full ${opt.tileBg}`} />
                              <span className={`h-0.5 w-2 rounded-full ${opt.tileBg}`} />
                            </div>
                            <div className="flex-1 p-1 grid grid-cols-3 gap-0.5 content-center">
                              <span className={`h-3 ${radiusCls} ${opt.tileBg}`} />
                              <span className={`h-3 ${radiusCls} ${opt.accentBg} opacity-80`} />
                              <span className={`h-3 ${radiusCls} ${opt.tileBg}`} />
                              <span className={`h-3 ${radiusCls} ${opt.tileBg}`} />
                              <span className={`h-3 ${radiusCls} ${opt.tileBg}`} />
                              <span className={`h-3 ${radiusCls} ${opt.tileBg}`} />
                            </div>
                          </div>
                          <span className="flex items-center gap-1 text-[11px]">{opt.icon}{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="pt-2.5 border-t border-[var(--lumina-border)] flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium">时间轴默认网格密度</span>
                    <DensitySelector density={density} onChange={onDensityChange} variant="settings" />
                  </div>
                  <div className="pt-2.5 border-t border-[var(--lumina-border)] flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium">缩略图边角风格</span>
                    <SegmentedControl<TileCornerStyle>
                      size="sm"
                      value={preferences.tileStyle}
                      onChange={(v) => onUpdatePreferences({ tileStyle: v })}
                      options={TILE_STYLE_OPTIONS}
                    />
                  </div>
                  <div className="pt-2.5 border-t border-[var(--lumina-border)] flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium">网页界面语言</span>
                    <span className="text-zinc-500 dark:text-zinc-400">简体中文</span>
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 space-y-3">
                  <div className="flex items-start gap-2">
                    <Globe2 className="w-4 h-4 text-[var(--lumina-accent-text)] mt-0.5 shrink-0" />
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
                        key={opt.id} type="button" aria-pressed={preferences.mapBasemap === opt.id} onClick={() => onUpdatePreferences({ mapBasemap: opt.id })}
                        className={`p-2.5 rounded-xl border text-left transition-colors ${
                          preferences.mapBasemap === opt.id
                            ? 'bg-[var(--lumina-accent-soft)] border-[var(--lumina-accent)] text-[var(--lumina-accent-text)]'
                            : 'bg-[var(--lumina-surface-muted)]/60 border-[var(--lumina-border)] hover:border-[var(--lumina-accent-border)]'
                        }`}
                      >
                        <div className="font-medium">{opt.label}</div>
                        <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                  <form onSubmit={handleSaveCustomTile} className="pt-2.5 border-t border-[var(--lumina-border)] space-y-1.5">
                    <label htmlFor={customTileInputId} className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-300">可选：自定义 XYZ 瓦片源模板（支持自建离线瓦片服务器）</label>
                    <div className="flex gap-2">
                      <input
                        id={customTileInputId}
                        value={customTileDraft} onChange={(e) => { setCustomTileDraft(e.target.value); setCustomTileError(null); }}
                        placeholder="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                        className={`${INPUT_CLS} flex-1 font-mono text-[11px]`}
                      />
                      <button type="submit" className="px-3.5 py-1.5 rounded-xl bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white font-medium shrink-0 transition-colors">启用自定义</button>
                    </div>
                    {customTileError && <div className="text-[11px] text-rose-500">{customTileError}</div>}
                  </form>
                </div>

                <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 space-y-3">
                  <div>
                    <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">灯箱浏览与幻灯片偏好</div>
                    <p className="text-[11px] text-zinc-500 mt-0.5">在灯箱内可随时按 Space 播放幻灯片、按 B 切换原图人脸框、按 ? 查看全部快捷键</p>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium flex items-center gap-1.5">
                      <Play className="w-3.5 h-3.5 text-[var(--lumina-accent-text)]" />幻灯片默认切换间隔
                    </span>
                    <SegmentedControl
                      options={SLIDESHOW_OPTIONS}
                      value={String(preferences.slideshowIntervalSec)}
                      onChange={(v) => onUpdatePreferences({ slideshowIntervalSec: Number(v) as SlideshowIntervalSec })}
                    />
                  </div>
                  <div className="pt-2.5 border-t border-[var(--lumina-border)] flex flex-wrap items-center justify-between gap-2">
                    <span className="text-zinc-600 dark:text-zinc-300 font-medium flex items-center gap-1.5">
                      <Film className="w-3.5 h-3.5 text-[var(--lumina-accent-text)]" />视频默认播放画质（省流转码）
                    </span>
                    <SegmentedControl
                      options={VIDEO_QUALITY_OPTIONS}
                      value={preferences.defaultVideoQuality}
                      onChange={(v) => onUpdatePreferences({ defaultVideoQuality: v })}
                    />
                  </div>
                  <div className="pt-2.5 border-t border-[var(--lumina-border)] flex items-center justify-between gap-3 min-h-11">
                    <span className="flex items-center gap-1.5 text-zinc-600 dark:text-zinc-300 font-medium">
                      <Sparkles className="w-3.5 h-3.5 text-amber-500" />灯箱背景启用柔和环境氛围光
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={preferences.ambientLightbox}
                      aria-label="灯箱背景启用柔和环境氛围光"
                      onClick={() => onUpdatePreferences({ ambientLightbox: !preferences.ambientLightbox })}
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                        preferences.ambientLightbox ? 'bg-[var(--lumina-accent)]' : 'bg-zinc-300 dark:bg-zinc-700'
                      }`}
                    >
                      <span className={`inline-block size-4.5 rounded-full bg-white shadow-xs transition-transform ${
                        preferences.ambientLightbox ? 'translate-x-5.5' : 'translate-x-1'
                      }`} />
                    </button>
                  </div>
                  <div className="pt-2.5 border-t border-[var(--lumina-border)] flex items-center justify-between gap-3 min-h-11">
                    <span className="flex items-center gap-1.5 text-zinc-600 dark:text-zinc-300 font-medium">
                      <ScanFace className="w-3.5 h-3.5 text-sky-500" />打开照片灯箱时默认显示原图人脸识别框
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={preferences.showFaceBoxesDefault}
                      aria-label="打开照片灯箱时默认显示原图人脸识别框"
                      onClick={() => onUpdatePreferences({ showFaceBoxesDefault: !preferences.showFaceBoxesDefault })}
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                        preferences.showFaceBoxesDefault ? 'bg-[var(--lumina-accent)]' : 'bg-zinc-300 dark:bg-zinc-700'
                      }`}
                    >
                      <span className={`inline-block size-4.5 rounded-full bg-white shadow-xs transition-transform ${
                        preferences.showFaceBoxesDefault ? 'translate-x-5.5' : 'translate-x-1'
                      }`} />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
