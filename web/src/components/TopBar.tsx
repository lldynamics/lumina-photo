import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Album, CalendarClock, CheckCircle2, CheckSquare, Columns2, Download, FolderInput,
  FolderPlus, Heart, HeartOff, Layers, Menu, RefreshCw, RotateCcw, Search,
  Share2, SlidersHorizontal, Sparkles, Star, Tag, Trash2, Upload, X,
} from 'lucide-react';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import { useOverlay } from '../context/OverlayContext';
import { useSelection, useSelectionActions } from '../context/SelectionContext';
import { flattenAlbumOptions, flattenFolderTrees } from '../lib/folderTree';
import type { MediaType } from '../lib/types';
import { DensitySelector } from './shared/DensitySelector';

const ACTION_BTN =
  'px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 flex items-center gap-1';

const MEDIA_OPTS: Array<{ label: string; val: MediaType | undefined }> = [
  { label: '全部', val: undefined },
  { label: '照片', val: 'photo' },
  { label: '视频', val: 'video' },
];

export const TopBar: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigation();
  const { selectedIds } = useSelection();
  const sel = useSelectionActions();
  const ov = useOverlay();

  const selectedCount = selectedIds.size;
  const [activePopover, setActivePopover] = useState<'move' | 'album' | 'tag' | 'rate' | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const activeFilterCount = (nav.mediaTypeFilter ? 1 : 0) + (nav.minRating >= 4 ? 1 : 0) + (nav.screenshotsOnly ? 1 : 0);

  useEffect(() => {
    if (!mobileFiltersOpen) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setMobileFiltersOpen(false); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileFiltersOpen]);

  const actionClusterRef = useRef<HTMLDivElement | null>(null);
  const [moveMode, setMoveMode] = useState<'move' | 'copy'>('move');
  const [tagMode, setTagMode] = useState<'add' | 'remove'>('add');
  const [newSubName, setNewSubName] = useState('');
  const [newTagInput, setNewTagInput] = useState('');

  useEffect(() => {
    if (!activePopover) return;
    const onMouseDown = (ev: MouseEvent) => {
      if (actionClusterRef.current && !actionClusterRef.current.contains(ev.target as Node)) setActivePopover(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.stopPropagation(); setActivePopover(null); }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [activePopover]);

  const flatFolders = useMemo(() => flattenFolderTrees(catalog.folderTrees), [catalog.folderTrees]);
  const flatAlbums = useMemo(() => flattenAlbumOptions(catalog.albums), [catalog.albums]);

  if (selectedCount > 0) {
    return (
      <header className="sticky top-0 z-30 border-b border-blue-200 dark:border-blue-500/30 bg-blue-50/95 dark:bg-blue-950/60 backdrop-blur-md px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center justify-between w-full md:w-auto gap-3">
          <div className="flex items-center gap-3">
            <button type="button" onClick={sel.handleClearSelection} title="取消选择 (Esc)" className="p-1.5 rounded-lg hover:bg-blue-100 dark:hover:bg-blue-900/50 text-blue-700 dark:text-blue-200">
              <X className="w-4 h-4" />
            </button>
            <span className="text-sm font-semibold text-blue-900 dark:text-blue-100 flex items-center gap-1.5">
              <CheckSquare className="w-4 h-4" />已选 {selectedCount} 项
            </span>
          </div>
          <button type="button" onClick={sel.handleClearSelection} className="md:hidden px-2.5 py-1 rounded-lg text-xs font-medium bg-white/80 dark:bg-zinc-800/80 text-blue-700 dark:text-blue-200 border border-blue-200 dark:border-blue-700">
            完成
          </button>
        </div>

        <div ref={actionClusterRef} className="hidden md:flex flex-wrap items-center gap-1.5 relative">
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
              <button type="button" onClick={() => void sel.handleBatchAction('restore')} className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 flex items-center gap-1.5">
                <RotateCcw className="w-3.5 h-3.5" />恢复到相册
              </button>
              {catalog.isAdmin && (
                <button type="button" onClick={ov.requestPurgeSelected} className="px-3 py-1.5 rounded-lg text-xs font-medium bg-red-600 text-white hover:bg-red-700 flex items-center gap-1.5">
                  <Trash2 className="w-3.5 h-3.5" />彻底移入系统废纸篓
                </button>
              )}
            </>
          ) : (
            <>
              <div className="relative">
                <button type="button" onClick={() => setActivePopover(activePopover === 'move' ? null : 'move')} className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 flex items-center gap-1 shadow-xs">
                  <FolderInput className="w-3.5 h-3.5" />移动到文件夹
                </button>
                {activePopover === 'move' && (
                  <div className="absolute right-0 mt-1.5 w-72 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-2xl p-2.5 z-50 space-y-2">
                    <div className="flex items-center gap-1 bg-zinc-100 dark:bg-zinc-800 p-0.5 rounded-lg text-[11px]">
                      {(['move', 'copy'] as const).map((m) => (
                        <button key={m} type="button" onClick={() => setMoveMode(m)} className={`flex-1 py-1 rounded-md transition-colors ${moveMode === m ? 'bg-white dark:bg-zinc-700 font-medium shadow-2xs' : 'text-zinc-500'}`}>
                          {m === 'move' ? '移动文件（改变磁盘位置）' : '复制到目标'}
                        </button>
                      ))}
                    </div>
                    {catalog.folderTrees[0] && (
                      <form
                        onSubmit={async (e) => {
                          e.preventDefault();
                          const name = newSubName.trim();
                          if (!name) return;
                          await sel.createFolderAndMoveSelection(nav.activeFolder?.libraryId ?? catalog.folderTrees[0].libraryId, nav.activeFolder?.folderPath ?? '', name, moveMode).catch(() => {});
                          setNewSubName('');
                          setActivePopover(null);
                        }}
                        className="flex gap-1"
                      >
                        <input value={newSubName} onChange={(e) => setNewSubName(e.target.value)} placeholder="新建相册，如 旅行/京都" className="flex-1 text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none" />
                        <button type="submit" className="px-2.5 py-1 rounded-lg text-xs bg-blue-600 text-white flex items-center gap-1"><FolderPlus className="w-3 h-3" /></button>
                      </form>
                    )}
                    <div className="max-h-52 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800">
                      {flatFolders.map((f) => (
                        <button
                          key={`${f.libraryId}::${f.folderPath}`} type="button" disabled={Boolean(f.isLockedSealed)}
                          onClick={async () => { if (!f.isLockedSealed) { await sel.moveSelectionToFolder(f.libraryId, f.folderPath, moveMode); setActivePopover(null); } }}
                          className="w-full text-left px-2 py-1.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded whitespace-pre truncate flex items-center justify-between disabled:opacity-40 disabled:pointer-events-none"
                        >
                          <span className="truncate">{f.label}{f.isLockedSealed ? '（🔒 需先解锁）' : ''}</span>
                          {!f.isLockedSealed && <span className="text-[10px] text-zinc-400">{f.totalCount}</span>}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {flatAlbums.length > 0 && (
                <div className="relative">
                  <button type="button" onClick={() => setActivePopover(activePopover === 'album' ? null : 'album')} className={ACTION_BTN}>
                    <Album className="w-3.5 h-3.5 text-indigo-500" />精选集
                  </button>
                  {activePopover === 'album' && (
                    <div className="absolute right-0 mt-1.5 w-60 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-xl p-2 z-50 space-y-1">
                      <div className="text-[11px] text-zinc-400 px-2 pb-0.5">加入虚拟精选集（不移动文件）</div>
                      <div className="max-h-48 overflow-y-auto">
                        {flatAlbums.map((a) => (
                          <button
                            key={a.id} type="button"
                            onClick={() => { void sel.handleBatchAction('addToAlbum', { albumId: a.id }); setActivePopover(null); }}
                            className="w-full text-left px-2 py-1.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded whitespace-pre truncate flex items-center justify-between"
                          >
                            <span className="truncate">{a.label}</span>
                            <span className="text-[10px] text-zinc-400">{a.count}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <button type="button" onClick={ov.openExportSelection} className={ACTION_BTN}>
                <Download className="w-3.5 h-3.5 text-indigo-500" />导出选中
              </button>
              {selectedCount >= 2 && selectedCount <= 4 && (
                <button type="button" onClick={ov.openCompareSelection} title="并排放大对比 2–4 张照片" className={ACTION_BTN}>
                  <Columns2 className="w-3.5 h-3.5 text-blue-500" />并排对比
                </button>
              )}
              <button type="button" onClick={ov.openBatchDateSelection} title="批量偏移时区、修改拍摄时间或补充地点" className={ACTION_BTN}>
                <CalendarClock className="w-3.5 h-3.5 text-sky-500" />修正时间/地点
              </button>
              {nav.section === 'inbox' && (
                <button type="button" onClick={() => void sel.handleBatchAction('markOrganized')} title="标记选中照片已整理，移出待整理收件箱" className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 flex items-center gap-1 shadow-xs">
                  <CheckCircle2 className="w-3.5 h-3.5" />标记已整理
                </button>
              )}
              <button type="button" onClick={() => void sel.handleBatchAction('favorite')} title="批量收藏" className={ACTION_BTN}>
                <Heart className="w-3.5 h-3.5 text-rose-500" />收藏
              </button>
              <button type="button" onClick={() => void sel.handleBatchAction('unfavorite')} title="批量取消收藏" className="px-2 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 flex items-center gap-1 text-zinc-500">
                <HeartOff className="w-3.5 h-3.5" />
              </button>

              <div className="relative">
                <button type="button" onClick={() => setActivePopover(activePopover === 'rate' ? null : 'rate')} className={ACTION_BTN}>
                  <Star className="w-3.5 h-3.5 text-amber-500" />评分
                </button>
                {activePopover === 'rate' && (
                  <div className="absolute right-0 mt-1.5 w-44 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-xl p-2 z-50">
                    <div className="text-[11px] text-zinc-400 px-2 pb-1">批量设置星级</div>
                    {[5, 4, 3, 2, 1, 0].map((r) => (
                      <button
                        key={r} type="button"
                        onClick={() => { void sel.handleBatchAction('rate', { rating: r }); setActivePopover(null); }}
                        className="w-full text-left px-2 py-1.5 rounded-lg text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center justify-between"
                      >
                        <span>{r === 0 ? '清除评分' : `${r} 星`}</span>
                        <span className="text-amber-500">{'★'.repeat(r)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="relative">
                <button type="button" onClick={() => setActivePopover(activePopover === 'tag' ? null : 'tag')} className={ACTION_BTN}>
                  <Tag className="w-3.5 h-3.5 text-emerald-500" />标签
                </button>
                {activePopover === 'tag' && (
                  <div className="absolute right-0 mt-1.5 w-64 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-xl p-2 z-50 space-y-1.5">
                    <div className="flex items-center gap-1 bg-zinc-100 dark:bg-zinc-800 p-0.5 rounded-lg text-[11px]">
                      {(['add', 'remove'] as const).map((m) => (
                        <button
                          key={m} type="button" onClick={() => setTagMode(m)}
                          className={`flex-1 py-1 rounded-md transition-colors ${tagMode === m ? `bg-white dark:bg-zinc-700 font-medium shadow-2xs ${m === 'remove' ? 'text-rose-600' : ''}` : 'text-zinc-500'}`}
                        >
                          {m === 'add' ? '添加标签' : '移除标签'}
                        </button>
                      ))}
                    </div>
                    {tagMode === 'add' && (
                      <form
                        onSubmit={async (e) => {
                          e.preventDefault();
                          const p = newTagInput.trim();
                          if (!p) return;
                          await sel.handleBatchAction('addTag', { tagPath: p });
                          setNewTagInput('');
                          setActivePopover(null);
                        }}
                        className="flex gap-1"
                      >
                        <input value={newTagInput} onChange={(e) => setNewTagInput(e.target.value)} placeholder="输入如 旅行/京都..." className="flex-1 text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 outline-none" />
                        <button type="submit" className="px-2 py-1 rounded-lg text-xs bg-emerald-600 text-white">添加</button>
                      </form>
                    )}
                    <div className="max-h-48 overflow-y-auto space-y-0.5">
                      {catalog.tags.map((t) => (
                        <button
                          key={t.id} type="button"
                          onClick={() => { void sel.handleBatchAction(tagMode === 'add' ? 'addTag' : 'removeTag', { tagPath: t.path }); setActivePopover(null); }}
                          className="w-full text-left px-2 py-1.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded truncate flex items-center justify-between"
                        >
                          <span>{tagMode === 'remove' ? '− ' : '+ '}#{t.path}</span>
                          <span className="text-zinc-400">{t.itemCount}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {!nav.isViewingLockedFolder && (
                <button type="button" onClick={ov.openShareSelection} className={ACTION_BTN}>
                  <Share2 className="w-3.5 h-3.5 text-indigo-500" />分享
                </button>
              )}
              <button type="button" onClick={() => void sel.handleBatchAction('trash')} className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-rose-600 text-white hover:bg-rose-700 flex items-center gap-1">
                <Trash2 className="w-3.5 h-3.5" />移入回收站
              </button>
            </>
          )}
        </div>
      </header>
    );
  }

  const renderFilterControls = (drawer: boolean) => (
    <>
      <div className={`${drawer ? 'flex' : 'hidden lg:flex'} items-center gap-1 bg-zinc-100 dark:bg-zinc-800/80 p-0.5 rounded-xl text-xs`}>
        {MEDIA_OPTS.map((opt) => (
          <button
            key={opt.label} type="button" onClick={() => nav.setMediaTypeFilter(opt.val)}
            className={`px-2.5 py-1 rounded-lg transition-colors ${
              nav.mediaTypeFilter === opt.val ? 'bg-white dark:bg-zinc-700 font-medium shadow-xs'
                : drawer ? 'text-zinc-600 dark:text-zinc-400' : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>
      <button
        type="button" onClick={() => nav.setMinRating(nav.minRating >= 4 ? 0 : 4)}
        className={`${drawer ? 'flex' : 'hidden sm:flex'} items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border transition-colors ${
          nav.minRating >= 4 ? 'bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/15 dark:border-amber-500/40 dark:text-amber-300'
            : drawer ? 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300' : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
        }`}
      >
        <Star className="w-3.5 h-3.5 fill-current" />4★+
      </button>
      <button
        type="button" onClick={() => nav.setScreenshotsOnly((v) => !v)}
        className={`${drawer ? 'flex' : 'hidden xl:flex'} items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border transition-colors ${
          nav.screenshotsOnly ? 'bg-purple-50 border-purple-300 text-purple-700 dark:bg-purple-500/15 dark:border-purple-500/40 dark:text-purple-300'
            : drawer ? 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300' : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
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
    <header className="sticky top-0 z-30 border-b border-zinc-200/80 dark:border-zinc-800/80 bg-white/85 dark:bg-[#0f1115]/85 backdrop-blur-md px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
      <div className="flex items-center gap-2.5 min-w-0">
        <button type="button" onClick={() => nav.setMobileMenuOpen(true)} className="md:hidden p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label="打开菜单">
          <Menu className="w-5 h-5" />
        </button>
        <h1 className="font-semibold text-base truncate">{nav.sectionTitle}</h1>
        <span className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums shrink-0">{nav.totalCount.toLocaleString()} 项</span>
        {nav.section === 'inbox' && catalog.canEdit && nav.totalCount > 0 && (
          <button type="button" onClick={() => ov.setTriageOpen(true)} title="开启单手卡片快速挑片整理模式" className="px-2.5 py-1 rounded-full text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white shadow-2xs flex items-center gap-1 shrink-0 transition-colors">
            <Layers className="w-3 h-3" />快速挑片
          </button>
        )}
        {nav.section === 'folderAlbum' && (
          <button
            type="button" onClick={nav.toggleIncludeSubfolders} title="切换是否合并显示子文件夹中的照片"
            className={`px-2 py-0.5 rounded-full text-[11px] border flex items-center gap-1 transition-colors ${
              nav.includeSubfolders ? 'bg-blue-50 border-blue-300 text-blue-700 dark:bg-blue-500/20 dark:border-blue-500/40 dark:text-blue-300' : 'border-zinc-200 dark:border-zinc-700 text-zinc-500'
            }`}
          >
            <Layers className="w-3 h-3" />{nav.includeSubfolders ? '含子相册' : '仅当前层'}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 flex-1 justify-end">
        <div className="flex items-center gap-0.5 bg-zinc-100 dark:bg-zinc-800/80 p-0.5 rounded-xl text-[11px] shrink-0">
          <button
            type="button" onClick={() => nav.changeSearchMode('keyword')} title="按文件名、城市、标签、人名、OCR 文字瞬时搜索"
            className={`px-2 py-1 rounded-lg transition-colors ${nav.searchMode === 'keyword' ? 'bg-white dark:bg-zinc-700 font-medium shadow-xs' : 'text-zinc-500 dark:text-zinc-400'}`}
          >
            关键词/OCR
          </button>
          <button
            type="button" onClick={() => nav.changeSearchMode('semantic')} title="用自然语言描述画面内容（如 海边日落）进行 AI 语义搜图"
            className={`px-2 py-1 rounded-lg transition-colors flex items-center gap-1 ${nav.searchMode === 'semantic' ? 'bg-purple-600 text-white font-medium shadow-xs' : 'text-zinc-500 dark:text-zinc-400 hover:text-purple-600'}`}
          >
            <Sparkles className="w-3 h-3" />AI语义
          </button>
        </div>

        <form
          onSubmit={(e) => { e.preventDefault(); if (nav.searchMode === 'semantic') void nav.runSemanticSearch({ query: nav.searchInput }); }}
          className="flex items-center gap-1.5 w-full sm:w-64 lg:w-72 px-2.5 py-1 rounded-xl bg-zinc-100 dark:bg-zinc-800/90 border border-transparent focus-within:border-blue-500 focus-within:bg-white dark:focus-within:bg-zinc-900 transition-colors"
        >
          <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0 pointer-events-none" />
          <input
            value={nav.searchInput} onChange={(e) => nav.setSearchInput(e.target.value)}
            placeholder={nav.searchMode === 'semantic' ? '描述画面，如 海边日落...' : '搜文件名、地点、OCR文字、人名...'}
            className="flex-1 min-w-0 py-0.5 text-xs bg-transparent outline-none"
          />
          {nav.searchInput && (
            <button type="button" onClick={() => nav.setSearchInput('')} className="text-zinc-400 hover:text-zinc-600 shrink-0" aria-label="清空搜索">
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
            className="hidden md:flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/80 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100"
          >
            <Sparkles className="w-3.5 h-3.5" />存为智能相册
          </button>
        )}

        <DensitySelector density={nav.density} onChange={nav.setDensity} className="hidden sm:flex" />

        <button
          type="button" onClick={() => setMobileFiltersOpen((v) => !v)} aria-expanded={mobileFiltersOpen} aria-label="展开或收起筛选与视图选项"
          className={`xl:hidden flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border transition-colors ${
            mobileFiltersOpen || activeFilterCount > 0
              ? 'bg-blue-50 border-blue-300 text-blue-700 dark:bg-blue-500/15 dark:border-blue-500/40 dark:text-blue-300'
              : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" /><span>筛选</span>
          {activeFilterCount > 0 && <span className="px-1.5 py-0.2 rounded-full bg-blue-600 text-white text-[10px] font-semibold tabular-nums">{activeFilterCount}</span>}
        </button>

        {catalog.canEdit && (
          <button type="button" onClick={() => ov.openImport()} className="md:hidden px-2.5 py-1.5 rounded-xl text-xs font-medium bg-blue-600 text-white flex items-center gap-1">
            <Upload className="w-3.5 h-3.5" />导入
          </button>
        )}
        <button type="button" onClick={ov.openExportForCurrentView} title="导出当前视图" className="hidden sm:flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200">
          <Download className="w-3.5 h-3.5" />导出
        </button>
        {catalog.canEdit && (
          <button type="button" onClick={catalog.scanAll} title="增量扫描新增照片" className="p-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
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
            className="sm:hidden flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200"
          >
            <Download className="w-3.5 h-3.5" />导出视图
          </button>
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
