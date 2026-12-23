import React from 'react';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import { useOverlay } from '../context/OverlayContext';
import { emptyResults } from '../lib/emptyResults';

const secondary = 'min-h-11 rounded-xl px-4 border border-zinc-300 dark:border-zinc-700 text-zinc-800 dark:text-zinc-100';

export const TimelineEmptyState: React.FC = () => {
  const nav = useNavigation();
  const catalog = useCatalog();
  const ov = useOverlay();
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
  const primary = 'min-h-11 rounded-xl px-4 bg-blue-600 hover:bg-blue-700 text-white';
  const clearFirst = section === 'inbox' || !state.canSearchAll;
  const clear = hasFilters && <button type="button" className={clearFirst ? primary : secondary} onClick={nav.clearFilters}>{state.clear}</button>;
  return (
    <div role="status" className="max-w-lg text-sm space-y-2 break-words">
      <h2 className="text-base font-medium text-zinc-800 dark:text-zinc-100">{state.title}</h2>
      {state.detail && <p>{state.detail}</p>}
      <div className="flex flex-wrap items-center justify-center gap-2 pt-3">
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
