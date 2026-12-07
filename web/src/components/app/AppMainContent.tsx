import React, { lazy, Suspense } from 'react';
import { FolderPlus } from 'lucide-react';
import { api } from '../../lib/api';
import type { CatalogChange, CatalogRefreshOptions } from '../../lib/catalogRefresh';
import type { TimelineGranularity, UserPreferences } from '../../lib/preferences';
import type { ViewportAnchor } from '../../lib/timelineLayoutEngine';
import type { SemanticSearchTarget } from '../../hooks/useSemanticSearch';
import type {
  AiStatusResponse,
  BatchActionResult,
  GridDensity,
  LibraryFolderTree,
  LibraryStats,
  MediaFilterParams,
  MediaItem,
  NavSection,
  SemanticSearchResponse,
  TimelineBucket,
  UserRole,
} from '../../lib/types';
import { ErrorBoundary } from '../ErrorBoundary';
import { LockedFolderGate } from '../LockedFolderGate';
import {
  VirtualTimeline,
  type TimelineInlineMutation,
  type TimelineRevealRequest,
} from '../VirtualTimeline';

const DuplicatesView = lazy(() =>
  import('../DuplicatesView').then((m) => ({
    default: m.DuplicatesView,
  })),
);
const MapView = lazy(() =>
  import('../MapView').then((m) => ({ default: m.MapView })),
);
const PeopleView = lazy(() =>
  import('../PeopleView').then((m) => ({ default: m.PeopleView })),
);
const SemanticSearchView = lazy(() =>
  import('../SemanticSearchView').then((m) => ({
    default: m.SemanticSearchView,
  })),
);
const StorageView = lazy(() =>
  import('../StorageView').then((m) => ({ default: m.StorageView })),
);
const TrashView = lazy(() =>
  import('../TrashView').then((m) => ({ default: m.TrashView })),
);

export interface ActiveFolderLockState {
  libraryId: number;
  libraryName: string;
  folderPath: string;
  lockedByPath: string;
}

interface AppMainContentProps {
  showOnboarding: boolean;
  isAdmin: boolean;
  canEdit: boolean;
  userRole: UserRole;
  section: NavSection;
  onSelectSection: (section: NavSection) => void;
  onOpenLibrariesSettings: () => void;
  onOpenAiSettings: () => void;
  onOpenMapSettings: () => void;
  baseFilter: MediaFilterParams;
  density: GridDensity;
  reloadToken: number;
  inlineMutation: TimelineInlineMutation | null;
  selectedIds: Set<number>;
  anyOverlayOpen: boolean;
  preferences: UserPreferences;
  onUpdatePreferences: (patch: Partial<UserPreferences>) => void;
  aiStatus: AiStatusResponse | null;
  onSetAiStatus: (st: AiStatusResponse) => void;
  activePersonId: number | null;
  onSelectPerson: (personId: number | null) => void;
  stats: LibraryStats | null;
  onSetStats: (stats: LibraryStats) => void;
  purgeTarget: number[] | 'all_trashed' | null;
  onSetPurgeTarget: (target: number[] | 'all_trashed' | null) => void;
  onPurgeConfirm: (target: number[] | 'all_trashed') => Promise<void>;
  onTrashRestoreResult: (res: BatchActionResult) => void;
  semanticQuery: string;
  semanticSourceItem: MediaItem | null;
  semanticResult: SemanticSearchResponse | null;
  semanticLoading: boolean;
  semanticError: string | null;
  onRunSemanticSearch: (target: SemanticSearchTarget) => Promise<void>;
  onSetSearchInput: (q: string) => void;
  onSetSearchMode: (mode: 'keyword' | 'semantic') => void;
  activeFolderLockState: ActiveFolderLockState | null;
  onSetFolderTrees: React.Dispatch<React.SetStateAction<LibraryFolderTree[]>>;
  onBumpPrivacyRefresh: () => void;
  onOpenFolderPrivacy: (libraryId: number, folderPath: string) => void;
  restoredAnchor: ViewportAnchor | null;
  onAnchorChange: (anchor: ViewportAnchor | null) => void;
  revealMedia: TimelineRevealRequest | null;
  onGranularityChange: (g: TimelineGranularity) => void;
  folderAlbumHeaderSlot: React.ReactNode;
  onRememberExportIds: (ids: number[] | null) => void;
  onRememberMapFilter: (filter: MediaFilterParams | null) => void;
  onBucketsLoaded: (buckets: TimelineBucket[], filter: MediaFilterParams) => void;
  onToggleSelect: (id: number, shiftKey: boolean, orderedIds: number[]) => void;
  onSelectMultiple: (ids: number[], selected: boolean) => void;
  onReplaceSelection: React.Dispatch<React.SetStateAction<Set<number>>>;
  onClearSelection: () => void;
  onLoadedItemsChange: (items: MediaItem[]) => void;
  onOpenLightbox: (
    item: MediaItem,
    list: MediaItem[],
    opts?: { boundary?: boolean; crop?: boolean },
  ) => void;
  onContextMenuTile: (
    e: React.MouseEvent,
    item: MediaItem,
    orderedItems: MediaItem[],
  ) => void;
  onTotalCountChange: (count: number) => void;
  onCompareItems: (items: MediaItem[]) => void;
  onRefreshCatalog: (
    change: CatalogChange,
    options?: CatalogRefreshOptions,
  ) => void;
  onNotify: (msg: string) => void;
  onHandleOpenTimelineLightbox: (item: MediaItem, loadedList: MediaItem[]) => void;
}

export const AppMainContent: React.FC<AppMainContentProps> = ({
  showOnboarding,
  isAdmin,
  canEdit,
  userRole,
  section,
  onSelectSection,
  onOpenLibrariesSettings,
  onOpenAiSettings,
  onOpenMapSettings,
  baseFilter,
  density,
  reloadToken,
  inlineMutation,
  selectedIds,
  anyOverlayOpen,
  preferences,
  onUpdatePreferences,
  aiStatus,
  onSetAiStatus,
  activePersonId,
  onSelectPerson,
  stats,
  onSetStats,
  purgeTarget,
  onSetPurgeTarget,
  onPurgeConfirm,
  onTrashRestoreResult,
  semanticQuery,
  semanticSourceItem,
  semanticResult,
  semanticLoading,
  semanticError,
  onRunSemanticSearch,
  onSetSearchInput,
  onSetSearchMode,
  activeFolderLockState,
  onSetFolderTrees,
  onBumpPrivacyRefresh,
  onOpenFolderPrivacy,
  restoredAnchor,
  onAnchorChange,
  revealMedia,
  onGranularityChange,
  folderAlbumHeaderSlot,
  onRememberExportIds,
  onRememberMapFilter,
  onBucketsLoaded,
  onToggleSelect,
  onSelectMultiple,
  onReplaceSelection,
  onClearSelection,
  onLoadedItemsChange,
  onOpenLightbox,
  onContextMenuTile,
  onTotalCountChange,
  onCompareItems,
  onRefreshCatalog,
  onNotify,
  onHandleOpenTimelineLightbox,
}) => (
  <ErrorBoundary
    compact
    key={section}
    title="当前视图渲染出错"
    onReset={() => onRefreshCatalog('timeline')}
  >
    {showOnboarding ? (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <img
          src="/icon.svg?v=2"
          alt="自己用的一个相册"
          className="w-20 h-20 rounded-3xl shadow-lg mb-5"
        />
        {isAdmin ? (
          <>
            <h2 className="text-xl font-bold">
              欢迎使用「自己用的一个相册」
            </h2>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-2 max-w-md leading-relaxed">
              选择电脑或外接硬盘里的照片文件夹后，左侧会自动按真实文件夹建立树状相册；导入自动查重、拖拽或按钮移动照片直接同步硬盘目录，也支持跨目录虚拟精选集与一键打包导出。
            </p>
            <button
              type="button"
              onClick={onOpenLibrariesSettings}
              className="mt-6 px-6 py-3 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium shadow-md flex items-center gap-2 transition-colors"
            >
              <FolderPlus className="w-4 h-4" />
              添加第一个本地照片文件夹
            </button>
          </>
        ) : (
          <>
            <h2 className="text-xl font-bold">当前账号暂无可访问的相册图库</h2>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-2 max-w-md leading-relaxed">
              请联系相册管理员添加本地照片目录，或在「安全与成员」中为当前账号开启对应的图库目录访问权限。
            </p>
          </>
        )}
      </div>
    ) : section === 'map' ? (
      <Suspense
        fallback={
          <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
            正在加载地图视图...
          </div>
        }
      >
        <MapView
          onExportFilter={onRememberMapFilter}
          onBucketsLoaded={onBucketsLoaded}
          baseFilter={baseFilter}
          density={density}
          reloadToken={reloadToken}
          inlineMutation={inlineMutation}
          selectedIds={selectedIds}
          keyboardSelectionEnabled={!anyOverlayOpen}
          basemap={preferences.mapBasemap}
          customTileUrl={preferences.mapCustomTileUrl}
          onChangeBasemap={(mode) =>
            onUpdatePreferences({ mapBasemap: mode })
          }
          onOpenMapSettings={onOpenMapSettings}
          onToggleSelect={onToggleSelect}
          onSelectMultiple={onSelectMultiple}
          onReplaceSelection={onReplaceSelection}
          onClearSelection={onClearSelection}
          onLoadedItemsChange={onLoadedItemsChange}
          onOpenLightbox={(item, list) => {
            onOpenLightbox(item, list, { boundary: true });
          }}
          onContextMenuTile={onContextMenuTile}
          onTotalCountChange={onTotalCountChange}
        />
      </Suspense>
    ) : section === 'people' ? (
      <Suspense
        fallback={
          <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
            正在加载人物相册...
          </div>
        }
      >
        <PeopleView
          onBucketsLoaded={onBucketsLoaded}
          aiStatus={aiStatus}
          activePersonId={activePersonId}
          onSelectPerson={onSelectPerson}
          baseFilter={baseFilter}
          density={density}
          reloadToken={reloadToken}
          inlineMutation={inlineMutation}
          selectedIds={selectedIds}
          keyboardSelectionEnabled={!anyOverlayOpen}
          onToggleSelect={onToggleSelect}
          onSelectMultiple={onSelectMultiple}
          onReplaceSelection={onReplaceSelection}
          onClearSelection={onClearSelection}
          onLoadedItemsChange={onLoadedItemsChange}
          onOpenLightbox={(item, list) => {
            onOpenLightbox(item, list, { boundary: true });
          }}
          onContextMenuTile={onContextMenuTile}
          onTotalCountChange={onTotalCountChange}
          onOpenAiModal={onOpenAiSettings}
          onNotify={onNotify}
          onRefreshAiStatus={() => {
            void api
              .getAiStatus()
              .then(onSetAiStatus)
              .catch(() => undefined);
          }}
          readOnly={!canEdit}
          isAdmin={isAdmin}
        />
      </Suspense>
    ) : section === 'semantic' ? (
      <Suspense
        fallback={
          <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
            正在加载语义搜图...
          </div>
        }
      >
        <SemanticSearchView
          query={semanticQuery}
          similarSourceItem={semanticSourceItem}
          result={semanticResult}
          loading={semanticLoading}
          error={semanticError}
          aiStatus={aiStatus}
          selectedIds={selectedIds}
          onToggleSelect={onToggleSelect}
          onQuickQuery={(query) => {
            onSetSearchInput(query);
            void onRunSemanticSearch({ query });
          }}
          onOpenLightbox={(item, list) => {
            onOpenLightbox(item, list, { boundary: false });
          }}
          onContextMenuTile={onContextMenuTile}
          onOpenAiModal={onOpenAiSettings}
          onClear={() => {
            onSetSearchMode('keyword');
            onSelectSection('all');
          }}
        />
      </Suspense>
    ) : section === 'storage' ? (
      <Suspense
        fallback={
          <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
            正在加载空间分析...
          </div>
        }
      >
        <StorageView
          onExportIds={onRememberExportIds}
          reloadToken={reloadToken}
          onTrashIds={async (ids) => {
            try {
              const res = await api.batchMedia({ mediaIds: ids, action: 'trash' });
              onSetStats(res.stats);
              onRefreshCatalog('all', { updated: ['stats'] });
              onNotify(`已将 ${ids.length} 个大文件移入回收站`);
            } catch (err) {
              onNotify((err as Error).message || '移入回收站失败');
              throw err;
            }
          }}
          onOpenLightbox={(item, list) => {
            onOpenLightbox(item, list, { boundary: false });
          }}
          onTotalCountChange={onTotalCountChange}
          readOnly={!canEdit}
          isAdmin={isAdmin}
          onNotify={onNotify}
          onReloadRequest={() => onRefreshCatalog('all')}
        />
      </Suspense>
    ) : section === 'trash' ? (
      <Suspense
        fallback={
          <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
            正在加载回收站...
          </div>
        }
      >
        <TrashView
          onBucketsLoaded={onBucketsLoaded}
          stats={stats}
          baseFilter={baseFilter}
          density={density}
          reloadToken={reloadToken}
          inlineMutation={inlineMutation}
          selectedIds={selectedIds}
          keyboardSelectionEnabled={!anyOverlayOpen}
          onToggleSelect={onToggleSelect}
          onSelectMultiple={onSelectMultiple}
          onReplaceSelection={onReplaceSelection}
          onClearSelection={onClearSelection}
          onLoadedItemsChange={onLoadedItemsChange}
          onOpenLightbox={(item, list) => {
            onOpenLightbox(item, list, { boundary: true });
          }}
          onContextMenuTile={onContextMenuTile}
          onTotalCountChange={onTotalCountChange}
          onRestoreAll={async () => {
            const res = await api.batchMedia({
              mediaIds: 'all_trashed',
              action: 'restore',
            });
            onSetStats(res.stats);
            onRefreshCatalog('all', { updated: ['stats'] });
            onTrashRestoreResult(res);
          }}
          onPurgeConfirm={onPurgeConfirm}
          purgeTarget={purgeTarget}
          onSetPurgeTarget={onSetPurgeTarget}
          userRole={userRole}
          isAdmin={isAdmin}
        />
      </Suspense>
    ) : section === 'duplicates' ? (
      <Suspense
        fallback={
          <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
            正在加载重复查重...
          </div>
        }
      >
        <DuplicatesView
          onExportIds={onRememberExportIds}
          reloadToken={reloadToken}
          onTrashIds={async (ids) => {
            try {
              const res = await api.batchMedia({ mediaIds: ids, action: 'trash' });
              onSetStats(res.stats);
              onRefreshCatalog('all', { updated: ['stats'] });
              onNotify(`已将 ${ids.length} 个项目移入回收站`);
            } catch (err) {
              onNotify((err as Error).message || '移入回收站失败');
              throw err;
            }
          }}
          onOpenLightbox={(item, list) => {
            onOpenLightbox(item, list, { boundary: false });
          }}
          onCompareItems={onCompareItems}
          onTotalCountChange={onTotalCountChange}
          readOnly={!canEdit}
        />
      </Suspense>
    ) : activeFolderLockState ? (
      <LockedFolderGate
        libraryId={activeFolderLockState.libraryId}
        libraryName={activeFolderLockState.libraryName}
        folderPath={activeFolderLockState.folderPath}
        lockedByPath={activeFolderLockState.lockedByPath}
        isAdmin={isAdmin}
        onUnlocked={(nextLibraries) => {
          onSetFolderTrees(nextLibraries);
          onBumpPrivacyRefresh();
          onRefreshCatalog('all', { updated: ['folders'], invalidatePending: true });
          onNotify('已解锁隐私文件夹');
        }}
        onOpenManagePrivacy={
          isAdmin
            ? () =>
                onOpenFolderPrivacy(
                  activeFolderLockState.libraryId,
                  activeFolderLockState.lockedByPath,
                )
            : undefined
        }
      />
    ) : (
      <VirtualTimeline
        filter={baseFilter}
        density={density}
        reloadToken={reloadToken}
        inlineMutation={inlineMutation}
        selectedIds={selectedIds}
        keyboardSelectionEnabled={!anyOverlayOpen}
        onToggleSelect={onToggleSelect}
        onSelectMultiple={onSelectMultiple}
        onReplaceSelection={onReplaceSelection}
        onClearSelection={onClearSelection}
        onLoadedItemsChange={onLoadedItemsChange}
        onOpenLightbox={onHandleOpenTimelineLightbox}
        onContextMenuTile={onContextMenuTile}
        onBucketsLoaded={onBucketsLoaded}
        onTotalCountChange={onTotalCountChange}
        initialAnchor={restoredAnchor}
        onAnchorChange={onAnchorChange}
        revealMedia={revealMedia}
        granularity={preferences.timelineGranularity}
        onGranularityChange={onGranularityChange}
        headerSlot={folderAlbumHeaderSlot}
        emptyTitle={
          section === 'inbox'
            ? '太棒了！待整理收件箱已清空'
            : section === 'folderAlbum'
              ? '此相册文件夹暂无直属照片'
              : section === 'album'
                ? '此虚拟精选集暂无照片'
                : '当前视图暂无照片或视频'
        }
        emptySubtitle={
          section === 'inbox'
            ? '所有照片均已归入精选集、贴标签或打分收藏'
            : section === 'folderAlbum'
              ? '可直接把照片拖拽到左侧此文件夹，或点击「导入照片(查重)」导入到这里'
              : section === 'album'
                ? '可在浏览照片时直接拖拽照片到左侧此精选集，或选中后点击顶部「精选集」'
                : '尝试清空搜索框或切换筛选条件'
        }
      />
    )}
  </ErrorBoundary>
);
