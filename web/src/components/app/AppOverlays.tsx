import React, { lazy, Suspense } from 'react';
import { api } from '../../lib/api';
import type {
  AppContextMenuState,
  AppFolderPickerState,
  AppShareTarget,
} from '../../lib/buildContextMenu';
import type { CatalogChange, CatalogRefreshOptions } from '../../lib/catalogRefresh';
import type { UserPreferences } from '../../lib/preferences';
import type { SemanticSearchTarget } from '../../hooks/useSemanticSearch';
import type {
  ActiveFolderSelection,
  AiStatusResponse,
  AlbumNode,
  AuthStatusResponse,
  GridDensity,
  Library,
  LibraryFolderTree,
  LibraryStats,
  MediaFilterParams,
  MediaItem,
  NavSection,
  SmartAlbum,
  TagItem,
  UserRole,
} from '../../lib/types';
import { ContextMenu, type ContextMenuEntry } from '../ContextMenu';
import { ErrorBoundary } from '../ErrorBoundary';
import type { ExportTarget } from '../ExportModal';
import {
  FolderPrivacyModal,
  type FolderPrivacyTarget,
} from '../FolderPrivacyModal';
import type { SettingsTab } from '../SettingsModal';
import type { TimelineInlineMutation } from '../VirtualTimeline';

const BatchDateModal = lazy(() =>
  import('../BatchDateModal').then((m) => ({
    default: m.BatchDateModal,
  })),
);
const CompareModal = lazy(() =>
  import('../CompareModal').then((m) => ({
    default: m.CompareModal,
  })),
);
const ExportModal = lazy(() =>
  import('../ExportModal').then((m) => ({ default: m.ExportModal })),
);
const FolderPickerModal = lazy(() =>
  import('../FolderPickerModal').then((m) => ({
    default: m.FolderPickerModal,
  })),
);
const ImportModal = lazy(() =>
  import('../ImportModal').then((m) => ({ default: m.ImportModal })),
);
const Lightbox = lazy(() =>
  import('../Lightbox').then((m) => ({ default: m.Lightbox })),
);
const MobileTriageModal = lazy(() =>
  import('../MobileTriageModal').then((m) => ({
    default: m.MobileTriageModal,
  })),
);
const SettingsModal = lazy(() =>
  import('../SettingsModal').then((m) => ({
    default: m.SettingsModal,
  })),
);
const ShareModal = lazy(() =>
  import('../ShareModal').then((m) => ({ default: m.ShareModal })),
);
const SmartAlbumModal = lazy(() =>
  import('../SmartAlbumModal').then((m) => ({
    default: m.SmartAlbumModal,
  })),
);

interface AppOverlaysProps {
  triageOpen: boolean;
  onCloseTriage: () => void;
  baseFilter: MediaFilterParams;
  folderTrees: LibraryFolderTree[];
  onSetFolderTrees: React.Dispatch<React.SetStateAction<LibraryFolderTree[]>>;
  onMoveToFolder: (
    mediaIds: number[],
    targetLibraryId: number,
    targetFolderPath: string,
    mode?: 'move' | 'copy',
    fromPicker?: boolean,
  ) => Promise<void>;
  onCreateFolderAlbum: (
    libraryId: number,
    parentPath: string,
    name: string,
  ) => Promise<string | null>;
  onMoveFolderAlbum: (
    libraryId: number,
    folderPath: string,
    targetLibraryId: number,
    targetParentPath: string,
    fromPicker?: boolean,
  ) => Promise<void>;
  onNotify: (msg: string) => void;
  lightboxId: number | null;
  lightboxIdRef: React.MutableRefObject<number | null>;
  lightboxItems: MediaItem[];
  onSetLightboxItems: React.Dispatch<React.SetStateAction<MediaItem[]>>;
  onSetLightboxId: React.Dispatch<React.SetStateAction<number | null>>;
  lightboxInitialCrop: boolean;
  onSetLightboxInitialCrop: React.Dispatch<React.SetStateAction<boolean>>;
  lightboxBoundaryEnabled: boolean;
  onLightboxNearBoundary: (direction: 'prev' | 'next') => void;
  onTriggerRevealFromLightbox: (closingId: number | null) => void;
  loadedItemMapRef: React.MutableRefObject<Map<number, MediaItem>>;
  onPatchSemanticMedia: (media: MediaItem) => void;
  onRemoveSemanticMedia: (id: number) => void;
  onEmitInlineMutation: (mutation: Omit<TimelineInlineMutation, 'seq'>) => void;
  onSetSelectedIds: React.Dispatch<React.SetStateAction<Set<number>>>;
  onSetTotalCount: React.Dispatch<React.SetStateAction<number>>;
  onSetStats: (stats: LibraryStats) => void;
  onJumpToPerson: (personId: number) => void;
  onRunSemanticSearch: (target: SemanticSearchTarget) => Promise<void>;
  section: NavSection;
  minRating: number;
  debouncedSearch: string;
  albums: AlbumNode[];
  tags: TagItem[];
  canEdit: boolean;
  isAdmin: boolean;
  userRole: UserRole;
  preferences: UserPreferences;
  onUpdatePreferences: (patch: Partial<UserPreferences>) => void;
  settingsTab: SettingsTab | null;
  onOpenSettings: (tab: SettingsTab) => void;
  onCloseSettings: () => void;
  authStatus: AuthStatusResponse | null;
  onSetAuthStatus: (st: AuthStatusResponse) => void;
  libraries: Library[];
  aiStatus: AiStatusResponse | null;
  onSetAiStatus: (st: AiStatusResponse) => void;
  density: GridDensity;
  onDensityChange: (density: GridDensity) => void;
  privacyRefreshNonce: number;
  onBumpPrivacyRefresh: () => void;
  onOpenFolderPrivacy: (libraryId: number, folderPath: string) => void;
  onJumpToFolder: (libraryId: number, folderPath: string) => void;
  onFolderTreesUpdated: (nextLibraries: LibraryFolderTree[]) => void;
  onLogout: () => Promise<void>;
  importOpen: boolean;
  importDefaultTarget: ActiveFolderSelection | null;
  activeFolder: ActiveFolderSelection | null;
  onCloseImport: () => void;
  exportOpen: boolean;
  exportTarget: ExportTarget | null;
  onCloseExport: () => void;
  shareOpen: boolean;
  shareTarget: AppShareTarget | null;
  onCloseShare: () => void;
  folderPickerState: AppFolderPickerState | null;
  onCloseFolderPicker: () => void;
  compareItems: MediaItem[] | null;
  onSetCompareItems: React.Dispatch<React.SetStateAction<MediaItem[] | null>>;
  batchDateState: { mediaIds: number[]; sampleItem: MediaItem | null } | null;
  onCloseBatchDate: () => void;
  smartAlbumModalState: {
    editing: SmartAlbum | null;
    initialFilter?: MediaFilterParams;
  } | null;
  onCloseSmartAlbumModal: () => void;
  onSmartAlbumSaved: (list: SmartAlbum[], createdId?: number) => void;
  folderPrivacyTarget: FolderPrivacyTarget | null;
  onCloseFolderPrivacy: () => void;
  contextMenu: AppContextMenuState | null;
  contextMenuView: { header?: string; entries: ContextMenuEntry[] } | null;
  onCloseContextMenu: () => void;
  toast: string | null;
  onRefreshCatalog: (
    change: CatalogChange,
    options?: CatalogRefreshOptions,
  ) => void;
}

export const AppOverlays: React.FC<AppOverlaysProps> = ({
  triageOpen,
  onCloseTriage,
  baseFilter,
  folderTrees,
  onSetFolderTrees,
  onMoveToFolder,
  onCreateFolderAlbum,
  onMoveFolderAlbum,
  onNotify,
  lightboxId,
  lightboxIdRef,
  lightboxItems,
  onSetLightboxItems,
  onSetLightboxId,
  lightboxInitialCrop,
  onSetLightboxInitialCrop,
  lightboxBoundaryEnabled,
  onLightboxNearBoundary,
  onTriggerRevealFromLightbox,
  loadedItemMapRef,
  onPatchSemanticMedia,
  onRemoveSemanticMedia,
  onEmitInlineMutation,
  onSetSelectedIds,
  onSetTotalCount,
  onSetStats,
  onJumpToPerson,
  onRunSemanticSearch,
  section,
  minRating,
  debouncedSearch,
  albums,
  tags,
  canEdit,
  isAdmin,
  userRole,
  preferences,
  onUpdatePreferences,
  settingsTab,
  onOpenSettings,
  onCloseSettings,
  authStatus,
  onSetAuthStatus,
  libraries,
  aiStatus,
  onSetAiStatus,
  density,
  onDensityChange,
  privacyRefreshNonce,
  onBumpPrivacyRefresh,
  onOpenFolderPrivacy,
  onJumpToFolder,
  onFolderTreesUpdated,
  onLogout,
  importOpen,
  importDefaultTarget,
  activeFolder,
  onCloseImport,
  exportOpen,
  exportTarget,
  onCloseExport,
  shareOpen,
  shareTarget,
  onCloseShare,
  folderPickerState,
  onCloseFolderPicker,
  compareItems,
  onSetCompareItems,
  batchDateState,
  onCloseBatchDate,
  smartAlbumModalState,
  onCloseSmartAlbumModal,
  onSmartAlbumSaved,
  folderPrivacyTarget,
  onCloseFolderPrivacy,
  contextMenu,
  contextMenuView,
  onCloseContextMenu,
  toast,
  onRefreshCatalog,
}) => (
  <>
    <Suspense fallback={null}>
      {triageOpen && (
        <ErrorBoundary
          title="快速挑片遇到异常"
          onReset={onCloseTriage}
        >
          <MobileTriageModal
            open={triageOpen}
            filter={baseFilter}
            folderTrees={folderTrees}
            onClose={onCloseTriage}
            onChanged={() => onRefreshCatalog('all')}
            onMoveToFolder={onMoveToFolder}
            onCreateFolderAlbum={onCreateFolderAlbum}
            onNotify={onNotify}
          />
        </ErrorBoundary>
      )}
      {lightboxId !== null && (
        <ErrorBoundary
          title="大图预览遇到异常"
          onReset={() => onSetLightboxId(null)}
        >
          <Lightbox
            items={lightboxItems}
            currentId={lightboxId}
            onClose={() => {
              const closingId = lightboxIdRef.current;
              onSetLightboxInitialCrop(false);
              onSetLightboxId(null);
              onTriggerRevealFromLightbox(closingId);
            }}
            onChangeId={onSetLightboxId}
            initialCropOpen={lightboxInitialCrop}
            onClearInitialCrop={() => onSetLightboxInitialCrop(false)}
            onNearBoundary={
              lightboxBoundaryEnabled ? onLightboxNearBoundary : undefined
            }
            onItemCreated={(created, sourceId) => {
              loadedItemMapRef.current.set(created.id, created);
              onSetLightboxItems((prev) => [
                created,
                ...prev.filter((it) => it.id !== created.id),
              ]);
              onSetLightboxId((current) =>
                current === sourceId ? created.id : current,
              );
            }}
            onItemPatched={(updated) => {
              loadedItemMapRef.current.set(updated.id, updated);
              onSetLightboxItems((prev) =>
                prev.map((it) =>
                  it.id === updated.id ? { ...it, ...updated } : it,
                ),
              );
              onPatchSemanticMedia(updated);
              onEmitInlineMutation({
                type: 'patch',
                id: updated.id,
                patch: {
                  isFavorite: updated.isFavorite,
                  rating: updated.rating,
                  isOrganized: updated.isOrganized,
                  estimatedDate: updated.estimatedDate,
                  takenAt: updated.takenAt,
                  takenAtTs: updated.takenAtTs,
                  monthBucket: updated.monthBucket,
                  dayBucket: updated.dayBucket,
                  width: updated.width,
                  height: updated.height,
                  mtimeMs: updated.mtimeMs,
                  thumbhash: updated.thumbhash,
                  fileSize: updated.fileSize,
                },
              });
            }}
            onItemTrashed={(id) => {
              const trashedItem =
                lightboxItems.find((it) => it.id === id) ??
                loadedItemMapRef.current.get(id);
              loadedItemMapRef.current.delete(id);
              onSetSelectedIds((prev) => {
                if (!prev.has(id)) return prev;
                const next = new Set(prev);
                next.delete(id);
                return next;
              });
              onSetLightboxItems((prev) => prev.filter((it) => it.id !== id));
              onRemoveSemanticMedia(id);
              onEmitInlineMutation({
                type: 'remove',
                id,
                monthBucket: trashedItem?.monthBucket,
              });
              onSetTotalCount((c) => Math.max(0, c - 1));
            }}
            onNotify={onNotify}
            onMoveToFolder={async (mediaId, libId, fp) => {
              await onMoveToFolder([mediaId], libId, fp, 'move');
            }}
            onSetFolderCover={async (libId, fp, mediaId) => {
              try {
                const res = await api.setFolderAlbumCover(libId, fp, mediaId);
                onSetFolderTrees(res.libraries);
                onNotify('已将该照片设为相册文件夹封面');
              } catch (err) {
                onNotify((err as Error).message);
              }
            }}
            onJumpToPerson={onJumpToPerson}
            onFindVisualSimilar={(source) => void onRunSemanticSearch({ source })}
            onMutated={({ change, structural, stats: updatedStats }) => {
              // Reload view if item sort order/filter membership may have changed
              const filterMayExclude =
                section === 'favorites' ||
                section === 'inbox' ||
                section === 'smartAlbum' ||
                section === 'album' ||
                section === 'tag' ||
                section === 'people' ||
                section === 'storage' ||
                section === 'duplicates' ||
                minRating > 0 ||
                Boolean(debouncedSearch) ||
                Boolean(structural);
              if (updatedStats) onSetStats(updatedStats);
              onRefreshCatalog(change, {
                timeline: filterMayExclude,
                updated: updatedStats ? ['stats'] : undefined,
              });
            }}
            folderTrees={folderTrees}
            albums={albums}
            tags={tags}
            readOnly={!canEdit || section === 'trash'}
            defaultSlideshowIntervalSec={preferences.slideshowIntervalSec}
            defaultShowFaceBoxes={preferences.showFaceBoxesDefault}
            onSlideshowIntervalChange={(sec) =>
              onUpdatePreferences({ slideshowIntervalSec: sec })
            }
          />
        </ErrorBoundary>
      )}

      {settingsTab !== null && (
        <SettingsModal
          open={settingsTab !== null}
          initialTab={settingsTab}
          onClose={onCloseSettings}
          isAdmin={isAdmin}
          userRole={userRole}
          authStatus={authStatus}
          libraries={libraries}
          folderTrees={folderTrees}
          aiStatus={aiStatus}
          density={density}
          preferences={preferences}
          privacyRefreshNonce={privacyRefreshNonce}
          onUpdatePreferences={onUpdatePreferences}
          onDensityChange={onDensityChange}
          onAiStatusUpdated={onSetAiStatus}
          onLibrariesChanged={() => onRefreshCatalog('all')}
          onOpenFolderPrivacy={onOpenFolderPrivacy}
          onJumpToFolder={onJumpToFolder}
          onFolderTreesUpdated={onFolderTreesUpdated}
          onAuthUpdated={(st) => {
            onSetAuthStatus(st);
            onNotify('安全与成员配置已更新');
          }}
          onLogout={() => void onLogout()}
          onRestored={() => onRefreshCatalog('all', { invalidatePending: true })}
          onNotify={onNotify}
        />
      )}

      {importOpen && (
        <ImportModal
          open={importOpen}
          folderTrees={folderTrees}
          defaultTarget={importDefaultTarget ?? activeFolder}
          onClose={onCloseImport}
          onImported={() => onRefreshCatalog('files')}
          onOpenSetup={() => onOpenSettings('libraries')}
          isAdmin={isAdmin}
        />
      )}

      {exportOpen && (
        <ExportModal
          open={exportOpen}
          target={exportTarget}
          onClose={onCloseExport}
          isAdmin={isAdmin}
        />
      )}

      {shareOpen && (
        <ShareModal
          open={shareOpen}
          target={shareTarget}
          authStatus={authStatus}
          onOpenSecurity={() => {
            onCloseShare();
            onOpenSettings('security');
          }}
          onClose={onCloseShare}
        />
      )}

      {folderPickerState !== null && (
        <FolderPickerModal
          open={folderPickerState !== null}
          title={
            folderPickerState?.kind === 'moveFolder'
              ? `移动文件夹「${folderPickerState.name}」`
              : folderPickerState?.title ?? '选择目标相册文件夹'
          }
          subtitle={
            folderPickerState?.kind === 'moveFolder'
              ? '将会在硬盘上将整个目录及其照片一起搬迁到所选父文件夹下'
              : folderPickerState?.kind === 'copyMedia'
                ? '保留原图，在目标文件夹新建一份副本'
                : '将在硬盘上把原文件（及关联实况视频）移动到目标文件夹'
          }
          confirmLabel={
            folderPickerState?.kind === 'copyMedia'
              ? '确认复制到此处'
              : '确认移动到此处'
          }
          folderTrees={folderTrees}
          excludeFolder={
            folderPickerState?.kind === 'moveFolder'
              ? {
                  libraryId: folderPickerState.libraryId,
                  folderPath: folderPickerState.folderPath,
                }
              : undefined
          }
          onCreateFolder={onCreateFolderAlbum}
          onConfirm={async (targetLibId, targetPath) => {
            if (!folderPickerState) return;
            if (folderPickerState.kind === 'moveFolder') {
              await onMoveFolderAlbum(
                folderPickerState.libraryId,
                folderPickerState.folderPath,
                targetLibId,
                targetPath,
                true,
              );
            } else {
              await onMoveToFolder(
                folderPickerState.mediaIds,
                targetLibId,
                targetPath,
                folderPickerState.kind === 'copyMedia' ? 'copy' : 'move',
                true,
              );
            }
          }}
          onClose={onCloseFolderPicker}
        />
      )}

      {compareItems !== null && (
        <CompareModal
          open={compareItems !== null}
          items={compareItems ?? []}
          onClose={() => onSetCompareItems(null)}
          readOnly={!canEdit}
          onKeepOnly={async (_keepId, trashIds) => {
            if (trashIds.length > 0) {
              const res = await api.batchMedia({
                mediaIds: trashIds,
                action: 'trash',
              });
              onSetStats(res.stats);
              onRefreshCatalog('all', { updated: ['stats'] });
              onNotify(`已保留最佳照片，并将 ${trashIds.length} 张移入回收站`);
            }
            onSetCompareItems(null);
            onSetSelectedIds(new Set());
          }}
          onTrashSingle={async (id) => {
            const res = await api.batchMedia({ mediaIds: [id], action: 'trash' });
            onSetStats(res.stats);
            onRefreshCatalog('all', { updated: ['stats'] });
            onSetCompareItems((prev) => {
              if (!prev) return null;
              const next = prev.filter((x) => x.id !== id);
              return next.length > 0 ? next : null;
            });
            onNotify('已移入回收站');
          }}
          onToggleFavorite={async (item) => {
            const updated = await api.updateMedia(item.id, {
              isFavorite: !item.isFavorite,
            });
            onSetCompareItems((prev) =>
              prev
                ? prev.map((it) =>
                    it.id === item.id ? { ...it, ...updated } : it,
                  )
                : null,
            );
            onEmitInlineMutation({
              type: 'patch',
              id: updated.id,
              patch: { isFavorite: updated.isFavorite },
            });
            onRefreshCatalog('marks', { timeline: false });
          }}
        />
      )}

      {batchDateState !== null && (
        <BatchDateModal
          open={batchDateState !== null}
          mediaIds={batchDateState?.mediaIds ?? []}
          sampleItem={batchDateState?.sampleItem}
          onClose={onCloseBatchDate}
          onSaved={(affected) => {
            onSetSelectedIds(new Set());
            onRefreshCatalog('dates');
            onNotify(`已更新 ${affected} 项的日期或地点`);
          }}
        />
      )}

      {smartAlbumModalState !== null && (
        <SmartAlbumModal
          open={smartAlbumModalState !== null}
          editing={smartAlbumModalState?.editing ?? null}
          initialFilter={smartAlbumModalState?.initialFilter}
          tags={tags}
          onClose={onCloseSmartAlbumModal}
          onSaved={onSmartAlbumSaved}
        />
      )}
    </Suspense>

    {folderPrivacyTarget !== null && (
      <FolderPrivacyModal
        open={folderPrivacyTarget !== null}
        target={folderPrivacyTarget}
        onClose={onCloseFolderPrivacy}
        onUpdated={({ libraries: nextLibraries }) => {
          onFolderTreesUpdated(nextLibraries);
          onBumpPrivacyRefresh();
        }}
        onNotify={onNotify}
      />
    )}

    {contextMenu && contextMenuView && (
      <ContextMenu
        x={contextMenu.x}
        y={contextMenu.y}
        header={contextMenuView.header}
        entries={contextMenuView.entries}
        onClose={onCloseContextMenu}
      />
    )}

    {toast && (
      <div
        role="status"
        aria-live="polite"
        className="fixed bottom-16 md:bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-medium shadow-xl"
      >
        {toast}
      </div>
    )}
  </>
);
