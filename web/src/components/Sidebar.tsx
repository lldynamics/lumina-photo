import { debugFallback } from '../lib/debug';
import { aiProgress } from '../lib/backgroundTasks';
import { useModalFocus } from '../hooks/useModalFocus';
import React, { useEffect, useRef, useState } from 'react';
import {
  Camera, ChartColumn, ChevronDown, ChevronRight, Clock, CopyCheck, Download, Film, Heart, HeartHandshake,
  Image as ImageIcon, Inbox, MapPin, PanelLeftClose, PanelLeftOpen, Pencil, PieChart, Plus, Settings, Smartphone,
  Moon, Sun, Sparkles, Star, Trash2, Upload, Users, X,
} from 'lucide-react';
import { useAiStatus, useCatalog } from '../context/CatalogContext';
import { useNavigationWithCount } from '../context/NavigationContext';
import { useOverlayActions } from '../context/OverlayContext';
import type { NavSection } from '../lib/types';
import { observeViewportChanges } from '../lib/viewport';
import { SidebarFolderTree } from './sidebar/SidebarFolderTree';
import { SidebarFooter } from './sidebar/SidebarFooter';
import { PinAction, PinnedAlbums, SidebarPins } from './sidebar/SidebarPins';
import { SidebarMenu, SidebarActionButton } from './sidebar/SidebarInlineForm';
import { SidebarTagTree } from './sidebar/SidebarTagTree';
import { SidebarVirtualAlbums } from './sidebar/SidebarVirtualAlbums';

const SMART_ICONS: Record<string, { Icon: React.ComponentType<{ className?: string }>; color: string }> = {
  star: { Icon: Star, color: 'text-amber-500' },
  heart: { Icon: Heart, color: 'text-rose-500' },
  film: { Icon: Film, color: 'text-indigo-500' },
  camera: { Icon: Camera, color: 'text-blue-500' },
  smartphone: { Icon: Smartphone, color: 'text-purple-500' },
  'map-pin': { Icon: MapPin, color: 'text-emerald-500' },
  clock: { Icon: Clock, color: 'text-sky-500' },
};

const TOOL_SECTIONS: NavSection[] = ['map', 'people', 'insights', 'duplicates', 'storage'];

export const Sidebar: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigationWithCount();
  const { setMobileMenuOpen } = nav;
  const ov = useOverlayActions();

  const onCloseMobile = () => {
    setDrawerOffsetX(0);
    setMobileMenuOpen(false);
  };
  const drawerRef = useModalFocus(nav.mobileMenuOpen, onCloseMobile);
  const [drawerOffsetX, setDrawerOffsetX] = useState(0);
  const drawerSwipeRef = useRef<{ x: number; y: number; axis: 'none' | 'horizontal' | 'vertical' } | null>(null);
  const [toolsExpanded, setToolsExpanded] = useState(() => TOOL_SECTIONS.includes(nav.section));
  useEffect(() => {
    if (TOOL_SECTIONS.includes(nav.section)) setToolsExpanded(true);
  }, [nav.section]);

  const [smartAlbumsExpanded, setSmartAlbumsExpanded] = useState(() => {
    if (nav.section === 'smartAlbum') return true;
    try { const s = localStorage.getItem('lumina_sidebar_smart_expanded'); if (s !== null) return s === '1'; }
    catch { debugFallback('Sidebar.readExpandedSections'); }
    return false;
  });
  useEffect(() => { if (nav.section === 'smartAlbum') setSmartAlbumsExpanded(true); }, [nav.section]);

  useEffect(() => {
    if (!nav.mobileMenuOpen) {
      drawerSwipeRef.current = null;
      setDrawerOffsetX(0);
      return;
    }
    // Once the sidebar is docked, release the drawer's browser Back entry.
    const docked = window.matchMedia('(min-width: 48rem)');
    const syncDrawer = () => {
      drawerSwipeRef.current = null;
      setDrawerOffsetX(0);
      if (docked.matches) setMobileMenuOpen(false);
    };
    syncDrawer();
    docked.addEventListener('change', syncDrawer);
    const stopObserving = observeViewportChanges(syncDrawer);
    return () => {
      docked.removeEventListener('change', syncDrawer);
      stopObserving();
    };
  }, [nav.mobileMenuOpen, setMobileMenuOpen]);

  const toggleSmartAlbums = () => {
    setSmartAlbumsExpanded((prev) => {
      const next = !prev;
      try { localStorage.setItem('lumina_sidebar_smart_expanded', next ? '1' : '0'); } catch { debugFallback('Sidebar.saveExpandedSections'); }
      return next;
    });
  };

  const renderNavBtn = (
    target: NavSection, label: string, icon: React.ReactNode,
    badge?: { text: string | number; pill?: boolean },
  ) => {
    const active = nav.section === target;
    return (
      <button
        key={target} type="button"
        onClick={() => { nav.selectSection(target); onCloseMobile(); }} aria-current={active ? 'page' : undefined}
        className={`flex items-center justify-between w-full px-3 py-2 rounded-xl text-sm transition-colors ${
          active ? 'bg-[var(--lumina-accent-soft)] text-[var(--lumina-accent-text)] font-medium'
            : 'text-zinc-700 hover:bg-zinc-200/60 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
        }`}
      >
        <span className="flex items-center gap-2.5">{icon}{label}</span>
        {badge && (
          <span className={badge.pill
            ? `text-xs px-1.5 py-0.5 rounded-full tabular-nums ${active ? 'bg-teal-600/15 text-[var(--lumina-accent-text)] dark:bg-teal-400/20 dark:text-teal-200' : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'}`
            : `text-xs tabular-nums ${active ? 'text-[var(--lumina-accent-text)]' : 'text-zinc-500 dark:text-zinc-400'}`}>
            {badge.text}
          </span>
        )}
      </button>
    );
  };

  const { stats } = catalog;
  const aiStatus = useAiStatus();
  const aiTask = aiProgress(aiStatus);
  const railButton = 'relative size-11 shrink-0 rounded-xl grid place-items-center hover:bg-zinc-200 dark:hover:bg-zinc-800';
  const themeLabel = catalog.darkMode ? '切换浅色主题' : '切换深色主题';
  const rail = [
    { id: 'all', icon: ImageIcon, label: '全部照片' },
    { id: 'inbox', icon: Inbox, label: '待整理' },
    { id: 'favorites', icon: Heart, label: '我的收藏' },
    { id: 'family', icon: HeartHandshake, label: '家庭相册' },
    { id: 'map', icon: MapPin, label: '足迹地图' },
    { id: 'people', icon: Users, label: '人物相册' },
    { id: 'trash', icon: Trash2, label: '回收站' },
  ] as const;
  const content = (
    <div className="album-sidebar flex flex-col h-full bg-[var(--lumina-sidebar)] border-r border-[var(--lumina-border)] w-68 md:max-lg:w-62 max-w-full select-none pb-[env(safe-area-inset-bottom)]">
      <div className="flex items-center justify-between px-4 pt-[max(0.875rem,env(safe-area-inset-top))] pb-3.5 border-b border-[var(--lumina-border)]">
        <div className="flex items-center gap-2.5">
          <img src="/icon.svg?v=3" alt="Lumina 相册" className="w-8 h-8 rounded-xl shadow-sm shrink-0" />
          <div>
            <div className="font-semibold text-sm leading-tight tracking-tight">Lumina 相册</div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">纯本地隐私相册</div>
          </div>
        </div>
        <button type="button" onClick={() => nav.setSidebarCompact(true)} className="hidden md:grid place-items-center size-9 rounded-xl text-zinc-500 hover:bg-zinc-200 dark:hover:bg-zinc-800" title="收起侧栏" aria-label="收起侧栏">
          <PanelLeftClose className="size-4" />
        </button>
        <button type="button" onClick={onCloseMobile} className="md:hidden size-11 grid place-items-center rounded-xl hover:bg-[var(--lumina-surface-muted)] transition-colors" aria-label="关闭侧边栏">
          <X className="w-4 h-4" />
        </button>
      </div>

      {!nav.showOnboarding && catalog.libraries.length > 0 && <div className="px-3 pt-3 space-y-2">
        <button
          type="button"
          onClick={() => { onCloseMobile(); window.dispatchEvent(new Event('lumina:open-quick-jump')); }}
          className="hidden md:flex w-full items-center justify-between px-3 py-1.5 rounded-xl text-xs text-zinc-500 dark:text-zinc-400 bg-[var(--lumina-surface)] border border-[var(--lumina-border)] hover:border-[var(--lumina-accent-border)] hover:text-zinc-800 dark:hover:text-zinc-200 transition-colors"
        >
          <span>快速跳转与指令…</span>
          <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded-md bg-[var(--lumina-surface-muted)] text-zinc-500 dark:text-zinc-400">⌘K</kbd>
        </button>
        <div className="flex gap-2">
          {catalog.canEdit && (
            <button
              type="button" onClick={() => { ov.openImport(); onCloseMobile(); }}
              className="flex-1 flex items-center justify-center gap-1.5 py-2 max-md:min-h-10 rounded-xl text-xs font-medium bg-[var(--lumina-surface)] text-zinc-800 dark:text-zinc-100 border border-[var(--lumina-border)] hover:bg-[var(--lumina-surface-muted)] transition-colors"
            >
              <Upload className="w-3.5 h-3.5 text-[var(--lumina-accent-text)]" />复制新照片到图库
            </button>
          )}
          {nav.totalCount > 0 && !['family', 'insights'].includes(nav.section) && <button
            type="button" onClick={() => { ov.openExportForCurrentView(); onCloseMobile(); }}
            className={`sm:hidden ${catalog.canEdit ? 'px-3' : 'flex-1 justify-center'} py-2 max-md:min-h-10 rounded-xl text-xs font-medium bg-[var(--lumina-surface)] border border-[var(--lumina-border)] hover:bg-[var(--lumina-surface-muted)] flex items-center gap-1 transition-colors`}
          >
            <Download className="w-3.5 h-3.5" />导出
          </button>}
        </div>
      </div>}

      <SidebarPins key={catalog.authScope}>
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
        <div className="space-y-1">
          {renderNavBtn('all', '全部照片', <ImageIcon className="w-4 h-4" />, stats ? { text: (stats.allPhotosCount ?? stats.totalMedia).toLocaleString() } : undefined)}
          {renderNavBtn('inbox', '待整理', <Inbox className="w-4 h-4" />, stats && stats.inboxCount > 0 ? { text: stats.inboxCount.toLocaleString(), pill: true } : undefined)}
          {renderNavBtn('favorites', '我的收藏', <Heart className="w-4 h-4" />, stats && stats.favoriteCount > 0 ? { text: stats.favoriteCount } : undefined)}
          {renderNavBtn('family', '家庭相册', <HeartHandshake className="w-4 h-4" />)}

          <PinnedAlbums />
          <button
            type="button" aria-expanded={toolsExpanded} onClick={() => setToolsExpanded((v) => !v)}
            className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70 transition-colors"
          >
            探索与整理工具
            {toolsExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
          </button>
          {toolsExpanded && (
            <div className="space-y-1">
              {renderNavBtn('map', '足迹地图', <MapPin className="w-4 h-4" />)}
              {renderNavBtn('people', '人物相册', <Users className="w-4 h-4" />, aiStatus && aiStatus.peopleCount > 0 ? { text: aiStatus.peopleCount } : undefined)}
              {renderNavBtn('insights', '图库统计与同步', <ChartColumn className="w-4 h-4" />)}
              {renderNavBtn('duplicates', '重复与相似挑片', <CopyCheck className="w-4 h-4" />)}
              {renderNavBtn('storage', '空间与大文件', <PieChart className="w-4 h-4" />)}
            </div>
          )}

          {renderNavBtn('trash', '回收站', <Trash2 className="w-4 h-4" />, stats && stats.trashCount > 0 ? { text: stats.trashCount } : undefined)}
        </div>

        <div>
          <div className="flex items-center justify-between px-2 mb-1.5">
            <button
              type="button" aria-expanded={smartAlbumsExpanded} onClick={toggleSmartAlbums}
              className="flex-1 flex items-center gap-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors"
            >
              {smartAlbumsExpanded ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
              <span>动态智能相册</span>
              {!smartAlbumsExpanded && catalog.smartAlbums.length > 0 && (
                <span className="text-[10px] font-normal tabular-nums text-zinc-400/80">({catalog.smartAlbums.length})</span>
              )}
            </button>
            {catalog.canEdit && (
              <button
                type="button" onClick={() => ov.setSmartAlbumModalState({ editing: null })}
                className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500" aria-label="新建智能相册规则" title="新建智能相册规则"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {smartAlbumsExpanded && (
            <div className="space-y-0.5">
              {catalog.smartAlbums.map((sa) => {
                const { Icon, color } = SMART_ICONS[sa.icon] ?? { Icon: Sparkles, color: 'text-indigo-500' };
                const isSelected = nav.section === 'smartAlbum' && nav.activeSmartAlbumId === sa.id;
                return (
                  <div
                    key={sa.id}
                    onClick={() => { nav.selectSmartAlbum(sa.id); onCloseMobile(); }}
                    className={`flex items-center gap-1.5 rounded-lg pl-2 pr-1 py-0.5 text-[13px] cursor-pointer transition-colors ${
                      isSelected ? 'bg-indigo-50 text-indigo-700 font-medium dark:bg-indigo-500/15 dark:text-indigo-300'
                        : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
                    }`}
                  >
                    <Icon className={`w-3.5 h-3.5 ${color} shrink-0`} />
                    <button type="button" className="truncate flex-1 text-left" aria-current={isSelected ? 'page' : undefined}>{sa.name}</button>
                    <span className="text-[11px] text-zinc-400 tabular-nums">{sa.itemCount}</span>
                    <SidebarMenu name={sa.name}>
                      <PinAction identity={`smart:${sa.id}`} />
                      {catalog.canEdit && (<>
                        <SidebarActionButton title="编辑规则" onClick={() => ov.setSmartAlbumModalState({ editing: sa })}>
                          <Pencil className="w-3 h-3" />
                        </SidebarActionButton>
                        <SidebarActionButton title="删除智能相册" tone="danger" onClick={() => void nav.deleteSmartAlbum(sa.id)}>
                          <Trash2 className="w-3 h-3" />
                        </SidebarActionButton>
                      </>)}
                    </SidebarMenu>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <SidebarFolderTree />
        <SidebarVirtualAlbums />
        <SidebarTagTree key={catalog.privacyRefreshNonce} />
      </div>

      </SidebarPins>
      <SidebarFooter />
    </div>
  );

  return (
    <aside
      role={nav.mobileMenuOpen ? 'dialog' : undefined}
      aria-modal={nav.mobileMenuOpen || undefined}
      aria-label="导航菜单"
      className={`shrink-0 h-full md:block ${nav.mobileMenuOpen ? 'max-md:fixed max-md:inset-0 max-md:z-40 max-md:safe-inline max-md:flex' : 'hidden'}`}
    >
      {nav.mobileMenuOpen && (
        <div className="md:hidden fixed inset-0 bg-black/50 backdrop-blur-xs" onClick={onCloseMobile} />
      )}
      {nav.sidebarCompact && <div className="hidden md:flex album-sidebar flex-col h-full px-2 py-3 gap-2 items-center overflow-auto bg-[var(--lumina-sidebar)] border-r border-[var(--lumina-border)]">
        <button type="button" title="展开侧栏" aria-label="展开侧栏" className="size-11 shrink-0 rounded-xl grid place-items-center hover:bg-zinc-200/70 dark:hover:bg-zinc-800"
          onClick={() => nav.setSidebarCompact(false)}><PanelLeftOpen className="size-5" /></button>
        {rail.map(({ id, icon: Icon, label }) => (
          <button key={id} type="button" title={label} aria-label={label} aria-current={id === nav.section ? 'page' : undefined}
            className="relative size-11 shrink-0 rounded-xl grid place-items-center text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 aria-[current=page]:text-[var(--lumina-accent-text)] aria-[current=page]:bg-[var(--lumina-accent-soft)]"
            onClick={() => nav.selectSection(id)}><Icon className="size-5" />
            {id === 'inbox' && !!stats?.inboxCount && <span className="absolute top-0 right-0 rounded-full bg-amber-500 text-white px-1 text-[10px]">{stats.inboxCount > 99 ? '99+' : stats.inboxCount}</span>}
          </button>
        ))}
        {catalog.canEdit && !nav.showOnboarding && catalog.libraries.length > 0 &&
          <button type="button" title="导入照片" aria-label="导入照片" onClick={() => ov.openImport()} className={railButton}><Upload className="size-5" /></button>}
        <button type="button" title={themeLabel} aria-label={themeLabel} onClick={catalog.toggleDarkMode} className={`mt-auto ${railButton}`}>
          {catalog.darkMode ? <Sun className="size-5" /> : <Moon className="size-5" />}
        </button>
        <button type="button" title={aiTask || '设置'} aria-label="设置" onClick={() => ov.openSettings()} className={railButton}>
          <Settings className="size-5" />
          {aiTask && <span className="absolute top-1 right-1 size-2 rounded-full bg-indigo-500 motion-safe:animate-pulse" title={aiTask} />}
        </button>
      </div>}
      <div ref={drawerRef} tabIndex={-1}
        className={`relative h-full max-w-full ${nav.sidebarCompact ? 'md:hidden' : ''} ${drawerOffsetX < 0 ? '' : 'transition-transform duration-150'}`}
        style={drawerOffsetX < 0 ? { transform: `translateX(${drawerOffsetX}px)` } : undefined}
        onTouchStart={(e) => {
          if (!nav.mobileMenuOpen || e.touches.length !== 1) return;
          drawerSwipeRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, axis: 'none' };
        }}
        onTouchMove={(e) => {
          const st = drawerSwipeRef.current;
          if (!st || e.touches.length !== 1) return;
          const dx = e.touches[0].clientX - st.x;
          const dy = e.touches[0].clientY - st.y;
          if (st.axis === 'none') {
            if (Math.hypot(dx, dy) < 10) return;
            st.axis = Math.abs(dx) > Math.abs(dy) * 1.2 && dx < 0 ? 'horizontal' : 'vertical';
          }
          if (st.axis === 'horizontal') setDrawerOffsetX(Math.min(0, dx));
        }}
        onTouchEnd={() => {
          const dx = drawerOffsetX;
          drawerSwipeRef.current = null;
          setDrawerOffsetX(0);
          if (dx < -64) onCloseMobile();
        }}
        onTouchCancel={() => {
          drawerSwipeRef.current = null;
          setDrawerOffsetX(0);
        }}
      >
        {content}
      </div>
    </aside>
  );
};
