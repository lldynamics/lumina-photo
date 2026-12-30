import React from 'react';
import { useCatalog } from '../context/CatalogContext';
import { useNavigationWithCount } from '../context/NavigationContext';
import { useOverlayActions } from '../context/OverlayContext';
import { emptyResults } from '../lib/emptyResults';
import { EmptyGalleryIllustration, EmptySearchIllustration } from './shared/Illustrations';

const secondary = 'min-h-11 rounded-xl px-4 border border-zinc-300 dark:border-zinc-700 text-zinc-800 dark:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors';

export const TimelineEmptyState: React.FC = () => {
  const nav = useNavigationWithCount();
  const catalog = useCatalog();
  const ov = useOverlayActions();
  const { section, activeSmartAlbum, hasFilters, debouncedSearch, includeSubfolders } = nav;
  if (!nav.countReady) return <p role="status">正在更新结果…</p>;
  const folder = nav.currentFolderInfo?.node ?? (!nav.activeFolder?.folderPath
    ? catalog.folderTrees.find(item => item.libraryId === nav.activeFolder?.libraryId) : undefined);
  const canImport = !hasFilters && section === 'folderAlbum' && nav.activeFolder && folder && catalog.canEdit;
  const state = emptyResults({
    section, sectionTitle: nav.sectionTitle, hasFilters, search: debouncedSearch, includeSubfolders,
    videoOnly: nav.mediaTypeFilter === 'video' && !debouncedSearch && !nav.screenshotsOnly && !nav.minRating && !Object.values(nav.advanced).some(Boolean),
    missingRule: section === 'smartAlbum' && !activeSmartAlbum, savedQuery: activeSmartAlbum?.filter.search,
    folderCount: includeSubfolders ? folder?.totalCount : folder?.directCount,
    inboxCount: catalog.stats?.inboxCount, trashCount: catalog.stats?.trashCount,
  });
  const primary = 'min-h-11 rounded-xl px-4 bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white shadow-xs transition-colors';
  const clearFirst = section === 'inbox' || !state.canSearchAll;
  const clear = hasFilters && <button type="button" className={clearFirst ? primary : secondary} onClick={nav.clearFilters}>{state.clear}</button>;
  const showSearchArt = Boolean(hasFilters || debouncedSearch || section === 'smartAlbum');
  return (
    <div role="status" className="max-w-lg text-sm space-y-2.5 break-words flex flex-col items-center">
      {showSearchArt
        ? <EmptySearchIllustration className="w-28 h-24 mb-1" />
        : <EmptyGalleryIllustration className="w-28 h-24 mb-1" />}
      <h2 className="text-base font-semibold tracking-tight text-zinc-800 dark:text-zinc-100">{state.title}</h2>
      {state.detail && <p className="text-zinc-500 dark:text-zinc-400 leading-relaxed">{state.detail}</p>}
      <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
        {clearFirst && clear}
        {state.canSearchAll && <button type="button" className={clearFirst ? secondary : primary} onClick={() => nav.searchAll(state.query)}>在全部照片中搜索</button>}
        {!clearFirst && clear}
        {section === 'smartAlbum' && activeSmartAlbum && catalog.canEdit && <button type="button" className={secondary}
          onClick={() => ov.setSmartAlbumModalState({ editing: activeSmartAlbum })}>编辑相册规则</button>}
        {!hasFilters && section === 'folderAlbum' && !includeSubfolders && Boolean(folder?.totalCount) &&
          <button type="button" className={secondary} onClick={nav.toggleIncludeSubfolders}>查看子相册</button>}
        {canImport && <button type="button" className={secondary} onClick={() => ov.openImport(nav.activeFolder!)}>复制新照片到此目录</button>}
      </div>
    </div>
  );
};
