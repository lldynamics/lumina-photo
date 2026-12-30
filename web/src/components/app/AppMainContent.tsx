import React, { lazy, Suspense, useCallback } from 'react';
import { FolderPlus } from 'lucide-react';
import { useAiStatus, useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import { useOverlay } from '../../context/OverlayContext';
import { useSelection, useSelectionActions } from '../../context/SelectionContext';
import { resolveSelectionFavoriteAction } from '../../lib/mobileOrganize';
import { api } from '../../lib/api';
import { debugFallback } from '../../lib/debug';
import type { MediaItem } from '../../lib/types';
import { ErrorBoundary } from '../ErrorBoundary';
import { FolderAlbumHeader } from '../FolderAlbumHeader';
import { LockedFolderGate } from '../LockedFolderGate';
import { TimelineEmptyState } from '../TimelineEmptyState';
import { VirtualTimeline } from '../VirtualTimeline';

const DuplicatesView = lazy(() => import('../DuplicatesView').then((m) => ({ default: m.DuplicatesView })));
const FamilyView = lazy(() => import('../family/FamilyView'));
const InsightsView = lazy(() => import('../insights/InsightsView'));
const MapView = lazy(() => import('../MapView').then((m) => ({ default: m.MapView })));
const PeopleView = lazy(() => import('../PeopleView').then((m) => ({ default: m.PeopleView })));
const SemanticSearchView = lazy(() => import('../SemanticSearchView').then((m) => ({ default: m.SemanticSearchView })));
const StorageView = lazy(() => import('../StorageView').then((m) => ({ default: m.StorageView })));
const TrashView = lazy(() => import('../TrashView').then((m) => ({ default: m.TrashView })));

const LazyView: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <Suspense fallback={<div className="flex-1 flex items-center justify-center text-xs text-zinc-400">{label}</div>}>
    {children}
  </Suspense>
);

const folderHeader = <FolderAlbumHeader />;
const emptyState = <TimelineEmptyState />;

export const AppMainContent: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigation();
  const aiStatus = useAiStatus(nav.section === 'people' || nav.section === 'semantic');
  const { selectedIds, mobileSelectMode, inlineMutation, batchBusy } = useSelection();
  const selectingInbox = nav.section === 'inbox' && (mobileSelectMode || selectedIds.size > 0);
  const sel = useSelectionActions();
  const ov = useOverlay();
  const scope = JSON.stringify([catalog.authStatus?.currentUser, catalog.privacyRefreshNonce]);

  const { openLightbox, clearSensitiveClientState } = ov;
  const { bumpPrivacyRefresh, refreshCatalog, showToast } = catalog;
  const { handleBatchAction } = sel;
  const openTimelineLightbox = useCallback(
    (item: MediaItem, list: MediaItem[]) => openLightbox(item, list, { boundary: true }),
    [openLightbox],
  );
  const openStaticLightbox = useCallback(
    (item: MediaItem, list: MediaItem[]) => openLightbox(item, list, { boundary: false }),
    [openLightbox],
  );
  const handleFolderLocked = useCallback(() => {
    clearSensitiveClientState();
    bumpPrivacyRefresh();
    refreshCatalog('folderLocked', { invalidatePending: true });
    showToast('隐私文件夹解锁已失效，请重新输入密码解锁');
  }, [clearSensitiveClientState, bumpPrivacyRefresh, refreshCatalog, showToast]);

  const onSelectionKey = useCallback((key: string, items: MediaItem[], run: MediaItem[]) => {
    if (batchBusy) return;
    const item = items[0];
    const editable = catalog.canEdit && nav.section !== 'trash';
    if (key === 'enter' || (key === 'c' && editable)) {
      if (!item) return showToast('请先滚动到选中的照片');
      if (key === 'c' && (selectedIds.size !== 1 || item.mediaType !== 'photo' || item.isMissing)) {
        return showToast('请选择一张可编辑的照片进行裁剪');
      }
      openLightbox(item, run, { boundary: true, crop: key === 'c' });
    } else if (editable && key === 'f') {
      const loaded = new Map(items.map(it => [it.id, it]));
      void handleBatchAction(resolveSelectionFavoriteAction(selectedIds, loaded, nav.section));
    } else if (editable && key === 'x') {
      void handleBatchAction('trash');
    } else if (editable && /^[0-5]$/.test(key)) {
      void handleBatchAction('rate', { rating: Number(key) });
    }
  }, [batchBusy, catalog.canEdit, showToast, nav.section, openLightbox, handleBatchAction, selectedIds]);

  const commonGridProps = {
    density: nav.density,
    reloadToken: catalog.reloadToken,
    inlineMutation,
    selectedIds,
    selectionModeOverride: mobileSelectMode,
    keyboardSelectionEnabled: !ov.anyOverlayOpen,
    onSelectionKey,
    onBucketsLoaded: nav.rememberTimeline,
    onToggleSelect: sel.handleToggleSelect,
    onSelectMultiple: sel.handleSelectMultiple,
    onReplaceSelection: sel.setSelectedIds,
    onClearSelection: sel.handleClearSelection,
    onLoadedItemsChange: sel.handleLoadedItemsChange,
    onOrderedIdsChange: sel.handleOrderedIdsChange,
    onOpenLightbox: openTimelineLightbox,
    onContextMenuTile: ov.handleContextMenuTile,
    onTotalCountChange: nav.setTotalCount,
  };

  return (
    <ErrorBoundary compact key={nav.section} title="当前视图渲染出错" onReset={() => catalog.refreshCatalog('timeline')}>
      {nav.showOnboarding ? (
        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center justify-center-safe p-6 sm:p-10 text-center lumina-mesh-bg [&>*]:shrink-0">
          <div className="lumina-modal-in flex flex-col items-center max-w-lg">
            <div className="relative mb-6">
              <div aria-hidden="true" className="absolute -inset-4 rounded-full bg-gradient-to-tr from-teal-400/30 via-sky-400/20 to-amber-400/30 blur-2xl" />
              <img src="/icon.svg?v=3" alt="Lumina 相册" className="relative w-22 h-22 rounded-[1.5rem] shadow-2xl ring-1 ring-white/25" />
            </div>
            {catalog.isAdmin ? (
              <>
                <h2 className="text-2xl font-bold tracking-tight">欢迎使用「Lumina 相册」</h2>
                <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-2.5 max-w-md leading-relaxed">
                  选择电脑、外接硬盘或 NAS 上已有的照片目录。相册会扫描原位置，建立索引和缩略图，不复制照片。
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 mt-5 text-[11px] text-zinc-600 dark:text-zinc-300">
                  <span className="px-2.5 py-1 rounded-full bg-[var(--lumina-surface)]/85 border border-[var(--lumina-border)] shadow-2xs">纯本地隐私</span>
                  <span className="px-2.5 py-1 rounded-full bg-[var(--lumina-surface)]/85 border border-[var(--lumina-border)] shadow-2xs">原位无损索引</span>
                  <span className="px-2.5 py-1 rounded-full bg-[var(--lumina-surface)]/85 border border-[var(--lumina-border)] shadow-2xs">离线 AI 搜图</span>
                </div>
                <button
                  type="button"
                  onClick={() => ov.openSettings('libraries')}
                  className="mt-7 px-6 py-3 rounded-2xl bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white text-sm font-medium shadow-lg shadow-teal-900/15 flex items-center gap-2 transition-all hover:-translate-y-0.5"
                >
                  <FolderPlus className="w-4 h-4" />
                  添加已有照片目录
                </button>
                <p className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">添加目录后，就能把手机或电脑上的新照片复制到图库。</p>
              </>
            ) : (
              <>
                <h2 className="text-xl font-bold tracking-tight">当前账号暂无可访问的相册图库</h2>
                <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-2 max-w-md leading-relaxed">
                  请联系相册管理员添加本地照片目录，或在「安全与成员」中为当前账号开启对应的图库目录访问权限。
                </p>
              </>
            )}
          </div>
        </div>
      ) : nav.section === 'family' ? (
        <LazyView label="正在加载家庭相册…"><FamilyView key={scope} /></LazyView>
      ) : nav.section === 'insights' ? (
        <LazyView label="正在加载图库统计与同步…"><InsightsView key={scope} /></LazyView>
      ) : nav.section === 'map' ? (
        <LazyView label="正在加载地图视图...">
          <MapView
            {...commonGridProps} baseFilter={nav.baseFilter} onExportFilter={nav.rememberMapFilter}
            basemap={catalog.preferences.mapBasemap} customTileUrl={catalog.preferences.mapCustomTileUrl}
            onChangeBasemap={(mode) => catalog.updatePreferences({ mapBasemap: mode })}
            onOpenMapSettings={() => ov.openSettings('appearance')}
          />
        </LazyView>
      ) : nav.section === 'people' ? (
        <LazyView label="正在加载人物相册...">
          <PeopleView
            key={scope}
            {...commonGridProps} baseFilter={nav.baseFilter} aiStatus={aiStatus}
            activePersonId={nav.activePersonId} onSelectPerson={nav.setActivePersonId}
            onOpenAiModal={() => ov.openSettings('ai')} onNotify={catalog.showToast}
            onRefreshAiStatus={() => void api.getAiStatus().then(catalog.setAiStatus).catch(() => debugFallback('AppMainContent.refreshAiStatus'))}
            readOnly={!catalog.canEdit} isAdmin={catalog.isAdmin}
          />
        </LazyView>
      ) : nav.section === 'semantic' ? (
        <LazyView label="正在加载语义搜图...">
          <SemanticSearchView
            query={nav.semanticQuery} similarSourceItem={nav.semanticSourceItem} result={nav.semanticResult}
            loading={nav.semanticLoading} error={nav.semanticError} aiStatus={aiStatus}
            selectedIds={selectedIds} selectionModeOverride={mobileSelectMode} onToggleSelect={sel.handleToggleSelect}
            onQuickQuery={(query) => { nav.setSearchInput(query); void nav.runSemanticSearch({ query }); }}
            onOpenLightbox={openStaticLightbox} onContextMenuTile={ov.handleContextMenuTile}
            onOpenAiModal={catalog.isAdmin ? () => ov.openSettings('ai') : undefined}
            onClear={() => nav.changeSearchMode('keyword')}
          />
        </LazyView>
      ) : nav.section === 'storage' ? (
        <LazyView label="正在加载空间分析...">
          <StorageView
            onExportIds={nav.rememberExportIds} reloadToken={catalog.reloadToken}
            onTrashIds={(ids) => sel.trashMediaIds(ids, `已将 ${ids.length} 个大文件移入回收站`)}
            onOpenLightbox={openStaticLightbox} onTotalCountChange={nav.setTotalCount}
            readOnly={!catalog.canEdit} isAdmin={catalog.isAdmin} onNotify={catalog.showToast}
            onReloadRequest={() => catalog.refreshCatalog('all')}
          />
        </LazyView>
      ) : nav.section === 'trash' ? (
        <LazyView label="正在加载回收站...">
          <TrashView
            {...commonGridProps} baseFilter={nav.baseFilter} stats={catalog.stats}
            onRestoreAll={sel.restoreAllTrash} onPurgeConfirm={ov.handlePurgeConfirm}
            onTrashChanged={() => catalog.refreshCatalog('all')}
            purgeTarget={ov.purgeTarget} onSetPurgeTarget={ov.setPurgeTarget}
            userRole={catalog.userRole} isAdmin={catalog.isAdmin}
          />
        </LazyView>
      ) : nav.section === 'duplicates' ? (
        <LazyView label="正在加载重复查重...">
          <DuplicatesView
            onExportIds={nav.rememberExportIds} reloadToken={catalog.reloadToken}
            inlineMutation={inlineMutation}
            onTrashIds={(ids, groups) => sel.trashMediaIds(ids, `已将 ${ids.length} 个项目移入回收站`, groups)}
            onOpenLightbox={openStaticLightbox} onCompareItems={ov.setCompareItems}
            onTotalCountChange={nav.setTotalCount} readOnly={!catalog.canEdit}
          />
        </LazyView>
      ) : nav.activeFolderLockState ? (
        <LockedFolderGate
          key={JSON.stringify([nav.activeFolderLockState.libraryId, nav.activeFolderLockState.folderPath, nav.activeFolderLockState.lockedByPath])}
          libraryId={nav.activeFolderLockState.libraryId} libraryName={nav.activeFolderLockState.libraryName}
          folderPath={nav.activeFolderLockState.folderPath} lockedByPath={nav.activeFolderLockState.lockedByPath}
          isAdmin={catalog.isAdmin}
          onUnlocked={(nextLibraries) => {
            catalog.setFolderTrees(nextLibraries);
            catalog.bumpPrivacyRefresh();
            catalog.refreshCatalog('all', { updated: ['folders'], invalidatePending: true });
            catalog.showToast('已解锁隐私文件夹');
          }}
          onOpenManagePrivacy={catalog.isAdmin
            ? () => ov.openFolderPrivacy(nav.activeFolderLockState!.libraryId, nav.activeFolderLockState!.lockedByPath)
            : undefined}
        />
      ) : (
        <VirtualTimeline
          {...commonGridProps} filter={nav.baseFilter} initialAnchor={nav.restoredAnchor}
          onAnchorChange={nav.handleTimelineAnchorChange} revealMedia={ov.revealMedia}
          granularity={catalog.preferences.timelineGranularity} onGranularityChange={nav.handleGranularityChange}
          onFolderLocked={handleFolderLocked}
          headerSlot={nav.immersive || selectingInbox ? null : folderHeader}
          emptyState={emptyState}
        />
      )}
    </ErrorBoundary>
  );
};
