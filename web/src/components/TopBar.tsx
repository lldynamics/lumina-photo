import React, { useEffect, useRef, useState } from 'react';
import {
  CheckSquare, Columns2, Download, Ellipsis, Grid2X2, Layers, Maximize2, PanelLeft,
  RefreshCw, RotateCcw, Search, Settings, SlidersHorizontal, Sparkles, Trash2, Upload, X,
} from 'lucide-react';
import { useModalFocus } from '../hooks/useModalFocus';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import { useOverlay } from '../context/OverlayContext';
import { useSelection, useSelectionActions } from '../context/SelectionContext';
import { aiProgress, scanProgress } from '../lib/backgroundTasks';
import { findAlbumById } from '../lib/folderTree';
import { ruleLabels } from '../lib/smartRules';
import type { MediaType } from '../lib/types';
import { DensitySelector } from './shared/DensitySelector';
import { SelectionActions } from './MobileSelectionBar';
import { SegmentedControl } from './shared/ui';

const ACTION_BTN =
  'px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 flex items-center gap-1 disabled:opacity-50';

const MEDIA_OPTS: ReadonlyArray<{ id: 'all' | MediaType; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'photo', label: '照片' },
  { id: 'video', label: '视频' },
];

type Tool = '筛选' | '显示' | '更多操作';
const toolButton = 'shrink-0 min-h-11 lg:min-h-9 min-w-10 inline-flex items-center justify-center gap-1.5 lg:px-2 rounded-xl text-sm text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 aria-expanded:bg-zinc-100 dark:aria-expanded:bg-zinc-800 [&_svg]:size-[18px]';
const menuButton = 'w-full flex items-center gap-2.5 rounded-xl min-h-11 text-left px-3 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50 [&_svg]:size-4';
const supportsWall = (section: string) => ['all', 'inbox', 'favorites', 'folderAlbum', 'album', 'smartAlbum', 'tag'].includes(section);

const ActiveFilters: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigation();
  const ov = useOverlay();
  const saved = nav.section === 'smartAlbum' ? nav.activeSmartAlbum?.filter : undefined;
  const savedText = saved ? ruleLabels(saved, catalog.libraries.find(l => l.id === saved.libraryId)?.name,
    saved.albumId ? findAlbumById(catalog.albums, saved.albumId)?.name : undefined).join(' · ') : '';
  const chips = [
    { label: nav.searchInput.trim() && `“${nav.searchInput.trim()}”`, remove: () => nav.setSearchInput('') },
    { label: nav.mediaTypeFilter && (nav.mediaTypeFilter === 'photo' ? '照片' : '视频'), remove: () => nav.setMediaTypeFilter(undefined) },
    { label: nav.screenshotsOnly && '截屏', remove: () => nav.setScreenshotsOnly(false) },
    { label: nav.minRating > 0 && `${nav.minRating} 星及以上`, remove: () => nav.setMinRating(0) },
  ].filter(chip => chip.label);
  if (!saved && !chips.length) return null;
  return (
    <div className="mt-1.5 space-y-1 text-xs text-zinc-600 dark:text-zinc-300 max-h-[25dvh] overflow-y-auto">
      {saved && <div className="flex items-center gap-2">
        <span className="font-medium shrink-0">已保存条件</span>
        <span className="break-words min-w-0">{savedText || '全部可访问图库'}</span>
        {catalog.canEdit && <button type="button" className="shrink-0 min-h-8 text-blue-700 dark:text-blue-300 hover:underline" onClick={() => ov.setSmartAlbumModalState({ editing: nav.activeSmartAlbum })}>编辑规则</button>}
      </div>}
      {chips.length > 0 && <div className="flex gap-1.5 items-center flex-wrap">
        <span className="font-medium">{saved ? '临时筛选' : '筛选条件'}</span>
        {chips.map(chip => <button key={String(chip.label)} type="button" onClick={chip.remove} aria-label={`移除条件 ${chip.label}`}
          className="inline-flex min-w-0 max-w-full items-center min-h-8 gap-1 px-2.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-100">
          <span className="truncate">{chip.label}</span><X className="shrink-0 size-3" />
        </button>)}
        {(saved || chips.length > 1) && <button type="button" onClick={nav.clearFilters} className="min-h-8 px-1 hover:underline">{saved ? '清除临时筛选' : '清除全部'}</button>}
        {catalog.canEdit && nav.section !== 'trash' && <button type="button" disabled={!nav.countReady || nav.baseFilter.matchNone}
          className="ml-auto min-h-8 text-blue-700 dark:text-blue-300 hover:underline disabled:opacity-50" onClick={() => ov.setSmartAlbumModalState({ editing: null, initialFilter: nav.baseFilter })}>存为智能相册</button>}
      </div>}
    </div>
  );
};

const ToolPanel: React.FC<{ tool: Tool; close: () => void }> = ({ tool, close }) => {
  const nav = useNavigation();
  const catalog = useCatalog();
  const ov = useOverlay();
  const panel = useModalFocus(true, close);
  const run = (action: () => void) => () => { close(); action(); };
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Element && !panel.current?.contains(e.target) && !e.target.closest('[data-browse-tool]')) close();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [panel, close]);
  return (
    <div ref={panel} role="dialog" aria-label={tool} tabIndex={-1}
      className="absolute right-2 sm:right-4 top-[calc(100%-0.25rem)] z-40 rounded-2xl shadow-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm w-80 max-w-[calc(100%-1rem)] max-h-[min(65dvh,30rem)] overflow-y-auto p-3">
      <div className="flex items-center justify-between mb-2 pl-2">
        <h2 className="font-semibold">{tool}</h2>
        <button type="button" aria-label={`关闭${tool}`} onClick={close} className="size-8 grid place-items-center rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800"><X className="size-4" /></button>
      </div>
      {tool === '筛选' && <div className="space-y-2">
        <SegmentedControl fullWidth size="sm" options={MEDIA_OPTS} value={nav.mediaTypeFilter ?? 'all'} onChange={v => nav.setMediaTypeFilter(v === 'all' ? undefined : v)} />
        <label className="flex items-center justify-between gap-2 px-2 min-h-11">最低评分
          <select className="bg-zinc-100 dark:bg-zinc-800 rounded-lg p-2" value={nav.minRating} onChange={e => nav.setMinRating(Number(e.target.value))}>
            {[0, 1, 2, 3, 4, 5].map(stars => <option key={stars} value={stars}>{stars ? `${stars} 星及以上` : '全部星级'}</option>)}
          </select>
        </label>
        <label className="flex items-center justify-between px-2 min-h-10">仅看截屏<input type="checkbox" className="size-4" checked={nav.screenshotsOnly} onChange={e => nav.setScreenshotsOnly(e.target.checked)} /></label>
        {nav.section === 'folderAlbum' && <label className="flex items-center justify-between px-2 min-h-10">含子相册<input type="checkbox" className="size-4" checked={nav.includeSubfolders} onChange={nav.toggleIncludeSubfolders} /></label>}
        <div className="flex justify-between items-center pt-2 border-t border-zinc-200 dark:border-zinc-700">
          <button type="button" className="min-h-10 px-2" onClick={nav.clearFilters}>{nav.activeSmartAlbum ? '清除临时筛选' : '清除条件'}</button>
          <button type="button" onClick={close} className="min-h-10 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white">{nav.countReady ? `查看 ${nav.totalCount.toLocaleString()} 项` : '完成'}</button>
        </div>
      </div>}
      {tool === '显示' && <>
        <p className="text-xs text-zinc-600 dark:text-zinc-300 px-2 pb-1">照片密度</p>
        <DensitySelector density={nav.density} onChange={nav.setDensity} className="w-full [&_button]:flex-1 [&_button]:min-h-9 [&_button]:text-xs" />
        {supportsWall(nav.section) && <>
          <p className="text-xs text-zinc-600 dark:text-zinc-300 px-2 pt-3 pb-1">时间轴分组</p>
          <SegmentedControl fullWidth size="sm" options={[{ id: 'year', label: '年' }, { id: 'month', label: '月' }, { id: 'day', label: '日' }]}
            value={catalog.preferences.timelineGranularity} onChange={nav.handleGranularityChange} />
          <button type="button" className={menuButton} onClick={run(() => nav.setImmersive(true))}><Maximize2 />沉浸浏览</button>
        </>}
        <button type="button" className={`${menuButton} max-md:hidden`} onClick={run(() => nav.setSidebarCompact(v => !v))}><PanelLeft />{nav.sidebarCompact ? '展开侧栏' : '收起侧栏'}</button>
      </>}
      {tool === '更多操作' && <>
        {catalog.canEdit && catalog.libraries.length > 0 && <button type="button" onClick={run(() => ov.openImport(nav.activeFolder ?? undefined))} className={menuButton}><Upload />复制新照片到图库</button>}
        {nav.totalCount > 0 && <button type="button" className={menuButton} onClick={run(ov.openExportForCurrentView)}><Download />导出当前视图</button>}
        {catalog.canEdit && <button type="button" onClick={run(catalog.scanAll)} className={menuButton}><RefreshCw />增量扫描图库</button>}
        <button type="button" className={menuButton} onClick={run(() => ov.openSettings())}><Settings />设置</button>
      </>}
    </div>
  );
};

function BackgroundTasks() {
  const { scan, aiStatus } = useCatalog();
  const { sidebarCompact } = useNavigation();
  const scanning = scanProgress(scan);
  const ai = aiProgress(aiStatus);
  if (!scanning && !ai) return null;
  return (
    <div role="status" className={`${sidebarCompact ? '' : 'md:hidden'} flex items-center gap-1.5 w-fit max-w-full mx-2 my-1 rounded-full px-2.5 py-1 bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-300 text-xs tabular-nums`}>
      <RefreshCw aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
      <span>{[scanning?.label, ai].filter(Boolean).join(' · ')}</span>
    </div>
  );
}

export const TopBar: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigation();
  const { selectedIds, mobileSelectMode, batchBusy } = useSelection();
  const sel = useSelectionActions();
  const ov = useOverlay();

  const selectedCount = selectedIds.size;
  const canEnterMobileSelect = nav.totalCount > 0 && !nav.showOnboarding && !nav.activeFolderLockState &&
    !['storage', 'duplicates'].includes(nav.section) &&
    (nav.section !== 'people' || nav.activePersonId !== null) &&
    (nav.section !== 'map' || nav.mapPhotosVisible);
  const [tool, setTool] = useState<Tool | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setTool(null);
    setSearchOpen(false);
  }, [nav.section, mobileSelectMode, selectedCount, ov.anyOverlayOpen]);
  // Collection tools provide their own heading, filters and actions.
  if (nav.section === 'family' || nav.section === 'insights' || nav.showOnboarding) return <BackgroundTasks />;

  if (selectedCount > 0 || mobileSelectMode) {
    return (
      <header className="sticky top-0 z-30 border-b border-blue-200 dark:border-blue-500/30 bg-blue-50/95 dark:bg-blue-950/60 backdrop-blur-md px-2 min-[20rem]:px-4 pt-[max(0.625rem,env(safe-area-inset-top))] pb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center justify-between w-full lg:w-auto gap-1 min-[20rem]:gap-3 max-[20rem]:flex-wrap">
          <div className="flex items-center gap-1 min-[20rem]:gap-3 min-w-0">
            <button type="button" onClick={sel.handleClearSelection} title="取消选择 (Esc)" className="max-lg:size-11 max-lg:grid max-lg:place-items-center lg:p-1.5 rounded-xl hover:bg-blue-100 dark:hover:bg-blue-900/50 text-blue-700 dark:text-blue-200 shrink-0">
              <X className="w-4 h-4" />
            </button>
            <span className="text-sm font-semibold text-blue-900 dark:text-blue-100 flex items-center gap-1.5 truncate">
              <CheckSquare className="hidden min-[20rem]:block w-4 h-4 shrink-0" />
              {selectedCount > 0 ? `已选 ${selectedCount} 项` : '轻点照片多选'}
            </span>
          </div>
          <div className="lg:hidden flex items-center gap-1.5 shrink-0">
            {selectedCount >= 2 && (
              <button
                type="button"
                onClick={sel.selectRangeBetweenSelection}
                disabled={batchBusy}
                className="px-3 min-h-11 rounded-xl text-xs font-medium bg-blue-600 text-white active:bg-blue-700"
              >
                连选区间
              </button>
            )}
            <button type="button" onClick={sel.handleClearSelection} className="px-3 min-h-11 rounded-xl text-xs font-medium bg-white/80 dark:bg-zinc-800/80 text-blue-700 dark:text-blue-200 border border-blue-200 dark:border-blue-700">
              完成
            </button>
          </div>
        </div>

        {selectedCount > 0 && <div className="hidden lg:flex flex-wrap items-center gap-1.5 relative">
          {!catalog.canEdit ? (
            <>
              <button type="button" onClick={ov.openExportSelection} className={ACTION_BTN}>
                <Download className="w-3.5 h-3.5 text-indigo-500" />导出选中
              </button>
              {selectedCount >= 2 && selectedCount <= 4 && (
                <button type="button" onClick={ov.openCompareSelection} title="并排放大对比 2–4 张照片" className={ACTION_BTN}>
                  <Columns2 className="w-3.5 h-3.5 text-blue-500" />并排对比
                </button>
              )}
            </>
          ) : nav.section === 'trash' ? (
            <>
              <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('restore')} className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 flex items-center gap-1.5 disabled:opacity-50">
                <RotateCcw className="w-3.5 h-3.5" />{batchBusy ? '处理中...' : '恢复到相册'}
              </button>
              {catalog.isAdmin && (
                <button type="button" disabled={batchBusy} onClick={ov.requestPurgeSelected} className="px-3 py-1.5 rounded-lg text-xs font-medium bg-red-600 text-white hover:bg-red-700 flex items-center gap-1.5 disabled:opacity-50">
                  <Trash2 className="w-3.5 h-3.5" />彻底移入系统废纸篓
                </button>
              )}
            </>
          ) : (
            <SelectionActions />
          )}
        </div>}
        <BackgroundTasks />
      </header>
    );
  }

  const semantic = nav.section === 'semantic';
  const supportsGrid = !['duplicates', 'storage', 'semantic'].includes(nav.section) && !nav.activeFolderLockState &&
    (nav.section !== 'people' || nav.activePersonId !== null);
  const searchable = supportsGrid || semantic;
  const toolTrigger = (label: Tool, icon: React.ReactNode) => (
    <button type="button" data-browse-tool aria-expanded={tool === label} aria-label={label} title={label} aria-haspopup="dialog"
      className={toolButton} onClick={() => setTool(tool === label ? null : label)}>
      {icon}<span className="hidden @min-[51rem]:inline">{label === '更多操作' ? '更多' : label}</span>
    </button>
  );

  return (
    <header className="@container relative z-30 shrink-0 px-2 sm:px-4 pt-[max(0.375rem,env(safe-area-inset-top))] pb-1.5 border-b border-zinc-200/80 dark:border-zinc-800">
      <div className="flex flex-wrap items-center gap-x-0.5 @min-[37rem]:gap-x-2 gap-y-1">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <h1 className="font-semibold text-base truncate" title={nav.sectionTitle}>{nav.sectionTitle}</h1>
          {(nav.countReady || semantic) && <span className="hidden @min-[26rem]:block text-[13px] text-zinc-600 dark:text-zinc-300 tabular-nums shrink-0">{nav.totalCount.toLocaleString()} 项</span>}
          {nav.section === 'folderAlbum' && !nav.activeFolderLockState && <button type="button" onClick={nav.toggleIncludeSubfolders}
            className="hidden @min-[47rem]:inline-flex items-center gap-1 px-2 min-h-8 text-xs rounded-lg shrink-0 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            aria-pressed={nav.includeSubfolders} title="切换子相册范围"><Layers className="size-3.5" />{nav.includeSubfolders ? '含子相册' : '仅当前层'}</button>}
        </div>
        {nav.section === 'inbox' && nav.inboxHeaderHidden && catalog.canEdit && <button type="button"
          onClick={() => ov.setTriageOpen(true)} aria-label={nav.totalCount ? `挑片 ${nav.totalCount}` : '挑片进度'}
          className="text-xs min-h-10 px-2 rounded-xl bg-blue-600 text-white">
          挑片<span className="hidden @min-[22rem]:inline"> {nav.totalCount || '进度'}</span>
        </button>}
        {canEnterMobileSelect && <button type="button" onClick={() => sel.setMobileSelectMode(true)} aria-label="进入多选模式" title="多选" className={`${toolButton} lg:hidden`}><CheckSquare /></button>}
        {searchable && <>
          <button type="button" onClick={() => { setSearchOpen(!searchOpen); if (!searchOpen) requestAnimationFrame(() => input.current?.focus()); }}
            aria-expanded={searchOpen || semantic} aria-label="搜索照片" className={`${toolButton} @min-[39rem]:hidden`}><Search /></button>
          <form role="search" onSubmit={e => { e.preventDefault(); if (semantic) void nav.runSemanticSearch({ query: nav.searchInput }); }}
            className={`${searchOpen || semantic ? 'flex' : 'hidden'} @min-[39rem]:flex order-last @min-[39rem]:order-none items-center gap-1.5 w-full @min-[39rem]:w-[clamp(15rem,32cqw,26rem)] min-h-10 rounded-xl px-2 bg-zinc-100 dark:bg-zinc-800/80 border border-transparent focus-within:border-blue-500`}>
            <Search className="size-4 shrink-0 text-zinc-500" />
            <input ref={input} type="search" aria-label="搜索照片或文字" value={nav.searchInput} onChange={e => nav.setSearchInput(e.target.value)}
              placeholder={semantic ? '描述画面，如海边日落' : '搜索照片、地点、文字'} className="flex-1 min-w-0 text-base lg:text-sm bg-transparent outline-none [&::-webkit-search-cancel-button]:hidden" />
            {(nav.searchInput || searchOpen) && <button type="button" onClick={() => {
              nav.setSearchInput(''); setSearchOpen(false);
              if (semantic) nav.resetSemanticSearch();
            }} aria-label="清空搜索" className="size-8 grid place-items-center"><X className="size-4" /></button>}
            <button type="button" onClick={() => nav.changeSearchMode(semantic ? 'keyword' : 'semantic')} aria-pressed={semantic}
              title={semantic ? '返回关键词与 OCR 文字搜索' : '使用 AI 语义搜图'} aria-label="AI 语义搜图"
              className="flex items-center justify-center gap-1 text-xs rounded-lg min-h-8 px-2 text-zinc-600 dark:text-zinc-300 aria-pressed:bg-violet-600 aria-pressed:text-white hover:bg-zinc-200 dark:hover:bg-zinc-700">
              <Sparkles className="size-3.5" />AI
            </button>
            {semantic && <button type="submit" className="min-h-8 px-2 rounded-lg text-sm font-medium">搜图</button>}
          </form>
        </>}
        {supportsGrid && toolTrigger('筛选', <SlidersHorizontal />)}
        {supportsGrid && toolTrigger('显示', <Grid2X2 />)}
        {toolTrigger('更多操作', <Ellipsis />)}
      </div>
      <BackgroundTasks />
      {supportsGrid && <ActiveFilters />}
      {tool && <ToolPanel tool={tool} close={() => setTool(null)} />}
    </header>
  );
};
