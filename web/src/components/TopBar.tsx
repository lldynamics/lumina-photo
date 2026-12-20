import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Album, CalendarClock, CheckCircle2, CheckSquare, Columns2, Download, FolderInput,
  Heart, HeartHandshake, HeartOff, Layers, Menu, RefreshCw, RotateCcw, Search,
  Share2, SlidersHorizontal, Sparkles, Star, Tag, Trash2, Upload, X,
} from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import { useOverlay } from '../context/OverlayContext';
import { useSelection, useSelectionActions } from '../context/SelectionContext';
import { flattenAlbumOptions, flattenFolderTrees } from '../lib/folderTree';
import type { MediaType } from '../lib/types';
import { DensitySelector } from './shared/DensitySelector';
import { AlbumPickerList, FolderTargetPickerContent, RatingPicker, TagPickerContent } from './shared/SelectionPickers';
import { SegmentedControl } from './shared/ui';

const ACTION_BTN =
  'px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 flex items-center gap-1 disabled:opacity-50';

const MEDIA_OPTS: ReadonlyArray<{ id: 'all' | MediaType; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'photo', label: '照片' },
  { id: 'video', label: '视频' },
];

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
  const [activePopover, setActivePopover] = useState<'move' | 'album' | 'tag' | 'rate' | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const activeFilterCount = (nav.mediaTypeFilter ? 1 : 0) + (nav.minRating >= 4 ? 1 : 0) + (nav.screenshotsOnly ? 1 : 0);
  const actionClusterRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const showMobileSearchRow = mobileSearchOpen || Boolean(nav.searchInput.trim()) || nav.searchMode === 'semantic';

  useEffect(() => {
    if (!mobileFiltersOpen) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setMobileFiltersOpen(false); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileFiltersOpen]);

  useEffect(() => {
    if (!activePopover) return;
    const desktop = window.matchMedia('(min-width: 64rem)');
    const closePopover = () => setActivePopover(null);
    desktop.addEventListener('change', closePopover);
    const onMouseDown = (ev: MouseEvent) => {
      if (actionClusterRef.current && !actionClusterRef.current.contains(ev.target as Node)) setActivePopover(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.stopPropagation(); setActivePopover(null); }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      desktop.removeEventListener('change', closePopover);
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [activePopover]);

  const flatFolders = useMemo(() => flattenFolderTrees(catalog.folderTrees), [catalog.folderTrees]);
  const flatAlbums = useMemo(() => flattenAlbumOptions(catalog.albums), [catalog.albums]);
  const defaultCreateLib = useMemo(
    () => catalog.folderTrees.find((t) => !t.isLocked || t.isUnlocked) ?? null,
    [catalog.folderTrees],
  );

  // Collection tools provide their own heading, filters and actions.
  if (nav.section === 'family' || nav.section === 'insights') return null;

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

        {selectedCount > 0 && <div ref={actionClusterRef} className="hidden lg:flex flex-wrap items-center gap-1.5 relative">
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
            <>
              <div className="relative">
                <button type="button" disabled={batchBusy} onClick={() => setActivePopover(activePopover === 'move' ? null : 'move')} className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 flex items-center gap-1 shadow-xs disabled:opacity-50">
                  <FolderInput className="w-3.5 h-3.5" />移动到文件夹
                </button>
                {activePopover === 'move' && (
                  <div className="absolute right-0 mt-1.5 w-72 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-2xl p-2.5 z-50">
                    <FolderTargetPickerContent
                      variant="popover"
                      flatFolders={flatFolders}
                      canCreate={Boolean(defaultCreateLib)}
                      createPlaceholder="新建相册，如 旅行/京都"
                      onSelectFolder={async (libId, fp, mode) => { await sel.moveSelectionToFolder(libId, fp, mode); setActivePopover(null); }}
                      onCreateFolderAndMove={defaultCreateLib ? async (name, mode) => {
                        await sel.createFolderAndMoveSelection(nav.activeFolder?.libraryId ?? defaultCreateLib.libraryId, nav.activeFolder?.folderPath ?? '', name, mode);
                        setActivePopover(null);
                      } : undefined}
                    />
                  </div>
                )}
              </div>

              {flatAlbums.length > 0 && (
                <div className="relative">
                  <button type="button" disabled={batchBusy} onClick={() => setActivePopover(activePopover === 'album' ? null : 'album')} className={ACTION_BTN}>
                    <Album className="w-3.5 h-3.5 text-indigo-500" />精选集
                  </button>
                  {activePopover === 'album' && (
                    <div className="absolute right-0 mt-1.5 w-60 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-xl p-2 z-50 space-y-1">
                      <div className="text-[11px] text-zinc-400 px-2 pb-0.5">加入虚拟精选集（不移动文件）</div>
                      <AlbumPickerList variant="popover" albums={flatAlbums} onSelectAlbum={(albumId) => { void sel.handleBatchAction('addToAlbum', { albumId }); setActivePopover(null); }} />
                    </div>
                  )}
                </div>
              )}

              <button type="button" disabled={batchBusy} onClick={ov.openExportSelection} className={ACTION_BTN}>
                <Download className="w-3.5 h-3.5 text-indigo-500" />导出选中
              </button>
              {selectedCount >= 2 && selectedCount <= 4 && (
                <button type="button" disabled={batchBusy} onClick={ov.openCompareSelection} title="并排放大对比 2–4 张照片" className={ACTION_BTN}>
                  <Columns2 className="w-3.5 h-3.5 text-blue-500" />并排对比
                </button>
              )}
              {!nav.isViewingLockedFolder && (
                <button type="button" disabled={batchBusy} onClick={() => ov.setToolDialog({ kind: 'addSelection' })} className={ACTION_BTN}>
                  <HeartHandshake className="w-3.5 h-3.5 text-rose-500" />加入家庭相册
                </button>
              )}
              <button type="button" disabled={batchBusy} onClick={ov.openBatchDateSelection} title="批量偏移时区、修改拍摄时间或补充地点" className={ACTION_BTN}>
                <CalendarClock className="w-3.5 h-3.5 text-sky-500" />修正时间/地点
              </button>
              {nav.section === 'inbox' && (
                <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('markOrganized')} title="标记选中照片已整理，移出待整理收件箱" className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 flex items-center gap-1 shadow-xs disabled:opacity-50">
                  <CheckCircle2 className="w-3.5 h-3.5" />标记已整理
                </button>
              )}
              <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('favorite')} title="批量收藏" className={ACTION_BTN}>
                <Heart className="w-3.5 h-3.5 text-rose-500" />收藏
              </button>
              <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('unfavorite')} title="批量取消收藏" className="px-2 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 flex items-center gap-1 text-zinc-500 disabled:opacity-50">
                <HeartOff className="w-3.5 h-3.5" />
              </button>

              <div className="relative">
                <button type="button" disabled={batchBusy} onClick={() => setActivePopover(activePopover === 'rate' ? null : 'rate')} className={ACTION_BTN}>
                  <Star className="w-3.5 h-3.5 text-amber-500" />评分
                </button>
                {activePopover === 'rate' && (
                  <div className="absolute right-0 mt-1.5 w-44 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-xl p-2 z-50">
                    <div className="text-[11px] text-zinc-400 px-2 pb-1">批量设置星级</div>
                    <RatingPicker variant="popover" onSelectRating={(rating) => { void sel.handleBatchAction('rate', { rating }); setActivePopover(null); }} />
                  </div>
                )}
              </div>

              <div className="relative">
                <button type="button" disabled={batchBusy} onClick={() => setActivePopover(activePopover === 'tag' ? null : 'tag')} className={ACTION_BTN}>
                  <Tag className="w-3.5 h-3.5 text-emerald-500" />标签
                </button>
                {activePopover === 'tag' && (
                  <div className="absolute right-0 mt-1.5 w-64 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-xl p-2 z-50">
                    <TagPickerContent variant="popover" tags={catalog.tags} onApplyTag={(action, tagPath) => { void sel.handleBatchAction(action, { tagPath }); setActivePopover(null); }} />
                  </div>
                )}
              </div>

              {!nav.isViewingLockedFolder && (
                <button type="button" disabled={batchBusy} onClick={ov.openShareSelection} className={ACTION_BTN}>
                  <Share2 className="w-3.5 h-3.5 text-indigo-500" />分享
                </button>
              )}
              <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('trash')} className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-rose-600 text-white hover:bg-rose-700 flex items-center gap-1 disabled:opacity-50">
                <Trash2 className="w-3.5 h-3.5" />移入回收站
              </button>
            </>
          )}
        </div>}
      </header>
    );
  }

  const renderFilterControls = (drawer: boolean) => (
    <>
      <SegmentedControl
        options={MEDIA_OPTS}
        value={nav.mediaTypeFilter ?? 'all'}
        onChange={(v) => nav.setMediaTypeFilter(v === 'all' ? undefined : v)}
        className={`${drawer ? 'inline-flex' : 'max-lg:hidden!'} bg-zinc-100 dark:bg-zinc-800/80`}
      />
      <button
        type="button" onClick={() => nav.setMinRating(nav.minRating >= 4 ? 0 : 4)}
        className={`${drawer ? 'flex' : 'hidden lg:flex'} items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border transition-colors ${
          nav.minRating >= 4 ? 'bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/15 dark:border-amber-500/40 dark:text-amber-300'
            : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
        }`}
      >
        <Star className="w-3.5 h-3.5 fill-current" />4★+
      </button>
      <button
        type="button" onClick={() => nav.setScreenshotsOnly((v) => !v)}
        className={`${drawer ? 'flex' : 'hidden xl:flex'} items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border transition-colors ${
          nav.screenshotsOnly ? 'bg-purple-50 border-purple-300 text-purple-700 dark:bg-purple-500/15 dark:border-purple-500/40 dark:text-purple-300'
            : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
        }`}
      >
        截屏
      </button>
    </>
  );

  const canSaveSmartAlbum =
    catalog.canEdit && nav.searchMode !== 'semantic' &&
    Boolean(nav.mediaTypeFilter || nav.minRating > 0 || nav.screenshotsOnly || nav.searchInput.trim());

  return (
    <header className="@container sticky top-0 z-30 border-b border-zinc-200/80 dark:border-zinc-800/80 bg-white/85 dark:bg-[#0f1115]/85 backdrop-blur-md px-2 sm:px-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 lg:pb-2.5 flex flex-wrap items-center justify-between gap-2 max-lg:max-h-[65dvh] max-lg:overflow-y-auto">
      <div className="flex items-center justify-between lg:justify-start gap-1.5 min-w-0 max-lg:w-full @max-[18rem]:flex-col @max-[18rem]:items-stretch">
        <div className="flex items-center gap-2 min-w-0">
          <button type="button" onClick={() => nav.setMobileMenuOpen(true)} className="md:hidden size-11 @max-[22rem]:size-10 grid place-items-center rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0" aria-label="打开菜单">
            <Menu className="w-5 h-5" />
          </button>
          <h1 className="font-semibold text-base truncate" title={nav.sectionTitle}>{nav.sectionTitle}</h1>
          <span className="hidden @min-[26rem]:block text-xs text-zinc-500 dark:text-zinc-400 tabular-nums shrink-0">{nav.totalCount.toLocaleString()} 项</span>
          {nav.section === 'inbox' && catalog.canEdit && nav.totalCount > 0 && (
            <button type="button" onClick={() => ov.setTriageOpen(true)} title="开启单手卡片快速挑片整理模式" className="px-2.5 py-1 rounded-full text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white shadow-2xs hidden @min-[29rem]:flex items-center gap-1 shrink-0 transition-colors">
              <Layers className="w-3 h-3" />快速挑片
            </button>
          )}
          {nav.section === 'folderAlbum' && (
            <button
              type="button" onClick={nav.toggleIncludeSubfolders} aria-pressed={nav.includeSubfolders} aria-label="含子相册" title="切换是否合并显示子文件夹中的照片"
              className={`px-2 py-1 rounded-full text-[11px] border flex items-center gap-1 shrink-0 transition-colors ${
                nav.includeSubfolders ? 'bg-blue-50 border-blue-300 text-blue-700 dark:bg-blue-500/20 dark:border-blue-500/40 dark:text-blue-300' : 'border-zinc-200 dark:border-zinc-700 text-zinc-500'
              }`}
            >
              <Layers className="w-3.5 h-3.5" /><span className="hidden @min-[29rem]:inline">{nav.includeSubfolders ? '含子相册' : '仅当前层'}</span>
            </button>
          )}
        </div>

        <div className="flex lg:hidden items-center justify-between gap-1 shrink-0 [&>button]:size-11 @max-[22rem]:[&>button]:size-10 [&>button]:grid [&>button]:place-items-center [&_svg]:size-4.5">
          {nav.section === 'inbox' && catalog.canEdit && nav.totalCount > 0 && (
            <button
              type="button"
              onClick={() => ov.setTriageOpen(true)}
              aria-label="开启快速挑片"
              title="开启单手卡片快速挑片整理模式"
              className="@min-[29rem]:hidden rounded-xl border border-blue-200 dark:border-blue-500/40 bg-blue-50 dark:bg-blue-500/15 text-blue-700 dark:text-blue-300"
            >
              <Layers className="w-4 h-4" />
            </button>
          )}
          {canEnterMobileSelect && (
            <button
              type="button"
              onClick={() => sel.setMobileSelectMode(true)}
              aria-label="进入多选模式"
              title="批量多选照片"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300"
            >
              <CheckSquare className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setMobileSearchOpen((v) => {
                const next = !v;
                if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
                return next;
              });
            }}
            aria-expanded={showMobileSearchRow}
            aria-label="展开或收起搜索"
            className={`rounded-xl border transition-colors ${
              showMobileSearchRow
                ? 'bg-blue-50 border-blue-300 text-blue-700 dark:bg-blue-500/15 dark:border-blue-500/40 dark:text-blue-300'
                : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
            }`}
          >
            <Search className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setMobileFiltersOpen((v) => !v)}
            aria-expanded={mobileFiltersOpen}
            aria-label="展开或收起筛选与视图选项"
            className={`relative rounded-xl border transition-colors ${
              mobileFiltersOpen || activeFilterCount > 0
                ? 'bg-blue-50 border-blue-300 text-blue-700 dark:bg-blue-500/15 dark:border-blue-500/40 dark:text-blue-300'
                : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
            }`}
          >
            <SlidersHorizontal className="w-4 h-4" />
            {activeFilterCount > 0 && (
              <span className="absolute -top-1 -right-1 px-1 rounded-full bg-blue-600 text-white text-[9px] font-semibold tabular-nums leading-tight">
                {activeFilterCount}
              </span>
            )}
          </button>
          {catalog.canEdit && (
            <button type="button" onClick={() => ov.openImport()} aria-label="导入照片" className="rounded-xl bg-blue-600 text-white">
              <Upload className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      <div className={`${showMobileSearchRow ? 'flex' : 'hidden lg:flex'} flex-wrap items-center gap-2 flex-1 max-lg:basis-full justify-end`}>
        <SegmentedControl
          value={nav.searchMode}
          onChange={nav.changeSearchMode}
          className="bg-zinc-100 dark:bg-zinc-800/80 shrink-0 @max-[29rem]:order-1"
          options={[
            { id: 'keyword', label: '关键词/OCR', title: '按文件名、城市、标签、人名、OCR 文字瞬时搜索' },
            { id: 'semantic', label: <><Sparkles className="w-3 h-3" />AI语义</>, title: '用自然语言描述画面内容（如 海边日落）进行 AI 语义搜图', activeClassName: 'bg-purple-600 text-white font-medium shadow-xs' },
          ]}
        />

        <form
          onSubmit={(e) => { e.preventDefault(); if (nav.searchMode === 'semantic') void nav.runSemanticSearch({ query: nav.searchInput }); }}
          className="flex items-center gap-1.5 min-w-0 flex-1 @max-[29rem]:basis-full lg:flex-none lg:w-72 px-2.5 py-1 rounded-xl bg-zinc-100 dark:bg-zinc-800/90 border border-transparent focus-within:border-blue-500 focus-within:bg-white dark:focus-within:bg-zinc-900 transition-colors"
        >
          <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0 pointer-events-none" />
          <input
            ref={searchInputRef}
            value={nav.searchInput} onChange={(e) => nav.setSearchInput(e.target.value)}
            placeholder={nav.searchMode === 'semantic' ? '描述画面，如 海边日落...' : '搜文件名、地点、OCR文字、人名...'}
            className="flex-1 min-w-0 py-0.5 text-base lg:text-xs bg-transparent outline-none"
          />
          {(nav.searchInput || mobileSearchOpen) && (
            <button
              type="button"
              onClick={() => { nav.setSearchInput(''); setMobileSearchOpen(false); }}
              className="max-lg:size-8 max-lg:grid max-lg:place-items-center text-zinc-400 hover:text-zinc-600 shrink-0"
              aria-label="清空搜索"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          {nav.searchMode === 'semantic' && (
            <button type="submit" className="px-2 py-0.5 rounded-lg bg-purple-600 hover:bg-purple-700 text-white text-[10px] font-medium whitespace-nowrap shrink-0">搜图</button>
          )}
        </form>

        {renderFilterControls(false)}

        {canSaveSmartAlbum && (
          <button
            type="button" onClick={() => ov.setSmartAlbumModalState({ editing: null, initialFilter: nav.baseFilter })}
            title="将当前筛选条件保存为动态智能相册"
            className="hidden lg:flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/80 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100"
          >
            <Sparkles className="w-3.5 h-3.5" />存为智能相册
          </button>
        )}

        <DensitySelector density={nav.density} onChange={nav.setDensity} className="max-lg:hidden!" />

        <button
          type="button" onClick={() => setMobileFiltersOpen((v) => !v)} aria-expanded={mobileFiltersOpen} aria-label="展开或收起筛选与视图选项"
          className={`hidden lg:flex xl:hidden items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border transition-colors ${
            mobileFiltersOpen || activeFilterCount > 0
              ? 'bg-blue-50 border-blue-300 text-blue-700 dark:bg-blue-500/15 dark:border-blue-500/40 dark:text-blue-300'
              : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" /><span>筛选</span>
          {activeFilterCount > 0 && <span className="px-1.5 py-0.2 rounded-full bg-blue-600 text-white text-[10px] font-semibold tabular-nums">{activeFilterCount}</span>}
        </button>

        {nav.totalCount > 0 && <button type="button" onClick={ov.openExportForCurrentView} title="导出当前视图" className="hidden lg:flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200">
          <Download className="w-3.5 h-3.5" />导出
        </button>}
        {catalog.canEdit && (
          <button type="button" onClick={catalog.scanAll} title="增量扫描新增照片" className="hidden lg:inline-flex p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
            <RefreshCw className="w-4 h-4" />
          </button>
        )}
      </div>

      {mobileFiltersOpen && (
        <div role="region" aria-label="筛选与视图选项" className="xl:hidden w-full pt-2 mt-1 border-t border-zinc-200/80 dark:border-zinc-800 flex flex-wrap items-center gap-2">
          {renderFilterControls(true)}
          <DensitySelector density={nav.density} onChange={nav.setDensity} />
          <button
            type="button" onClick={() => { setMobileFiltersOpen(false); ov.openExportForCurrentView(); }}
            className="lg:hidden flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200"
          >
            <Download className="w-3.5 h-3.5" />导出视图
          </button>
          {catalog.canEdit && (
            <button type="button" onClick={catalog.scanAll} aria-label="增量扫描新增照片" className={`lg:hidden ${ACTION_BTN}`}>
              <RefreshCw className="w-3.5 h-3.5" />增量扫描
            </button>
          )}
          {canSaveSmartAlbum && (
            <button
              type="button" onClick={() => { setMobileFiltersOpen(false); ov.setSmartAlbumModalState({ editing: null, initialFilter: nav.baseFilter }); }}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/80 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300"
            >
              <Sparkles className="w-3.5 h-3.5" />存为智能相册
            </button>
          )}
          {activeFilterCount > 0 && (
            <button
              type="button" onClick={() => { nav.setMediaTypeFilter(undefined); nav.setMinRating(0); nav.setScreenshotsOnly(false); }}
              className="ml-auto px-2 py-1 rounded-lg text-xs text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              重置筛选
            </button>
          )}
        </div>
      )}
    </header>
  );
};
