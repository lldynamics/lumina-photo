import React, { lazy, Suspense } from 'react';
import { useAiStatus, useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import { useOverlay } from '../../context/OverlayContext';
import { useSelectionActions } from '../../context/SelectionContext';
import { api } from '../../lib/api';
import { mediaWithoutTags } from '../../lib/tagEdits';
import { ToastStack } from './ToastStack';
import { ContextMenu } from '../ContextMenu';
import { ErrorBoundary } from '../ErrorBoundary';

const BatchDateModal = lazy(() => import('../BatchDateModal').then((m) => ({ default: m.BatchDateModal })));
const AddSelectionModal = lazy(() => import('../family/AddSelectionModal'));
const CompareModal = lazy(() => import('../CompareModal').then((m) => ({ default: m.CompareModal })));
const ExportModal = lazy(() => import('../ExportModal').then((m) => ({ default: m.ExportModal })));
const FolderPickerModal = lazy(() => import('../FolderPickerModal').then((m) => ({ default: m.FolderPickerModal })));
const FolderPrivacyModal = lazy(() => import('../FolderPrivacyModal').then((m) => ({ default: m.FolderPrivacyModal })));
const ImportModal = lazy(() => import('../ImportModal').then((m) => ({ default: m.ImportModal })));
const Lightbox = lazy(() => import('../Lightbox').then((m) => ({ default: m.Lightbox })));
const MobileTriageModal = lazy(() => import('../MobileTriageModal').then((m) => ({ default: m.MobileTriageModal })));
const SettingsModal = lazy(() => import('../SettingsModal').then((m) => ({ default: m.SettingsModal })));
const ShareModal = lazy(() => import('../ShareModal').then((m) => ({ default: m.ShareModal })));
const SmartAlbumModal = lazy(() => import('../SmartAlbumModal').then((m) => ({ default: m.SmartAlbumModal })));

const STRUCTURAL_SECTIONS = new Set([
  'favorites', 'inbox', 'smartAlbum', 'album', 'tag', 'people', 'storage', 'duplicates', 'family', 'insights',
]);

export const AppOverlays: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigation();
  const sel = useSelectionActions();
  const ov = useOverlay();
  const aiStatus = useAiStatus(ov.settingsTab !== null);

  return (
    <>
      {ov.lightboxId === null && <ToastStack allowUndo={!ov.anyOverlayOpen && !nav.mobileMenuOpen} />}
      <Suspense fallback={null}>
        {ov.toolDialog?.kind === 'addSelection' && catalog.canEdit && (
          <ErrorBoundary title="家庭相册加载失败" onReset={() => ov.setToolDialog(null)}>
            <AddSelectionModal />
          </ErrorBoundary>
        )}
        {ov.triageOpen && catalog.canEdit && (
          <ErrorBoundary title="快速挑片遇到异常" onReset={() => ov.setTriageOpen(false)}>
            <MobileTriageModal
              key={catalog.authScope}
              account={JSON.stringify([catalog.authStatus?.currentUser?.id ?? 0, catalog.authStatus?.currentUser?.username])}
              open filter={nav.baseFilter} folderTrees={catalog.folderTrees}
              defaultVideoQuality={catalog.preferences.defaultVideoQuality}
              onClose={() => ov.setTriageOpen(false)}
              onClearFilters={nav.clearFilters}
              backHandler={ov.triageBackHandler} reviewBackHandler={ov.reviewBackHandler}
              onTrashed={(result) => {
                catalog.setStats(result.stats);
                sel.showTrashUndo(result, `已将 ${result.affected} 项移入回收站`);
              }}
              onChanged={() => catalog.refreshCatalog('all')}
              onMoveToFolder={sel.moveMediaToFolder}
              onCreateFolderAlbum={catalog.createFolderAlbum}
              onNotify={catalog.showToast}
            />
          </ErrorBoundary>
        )}

        {ov.lightboxId !== null && (
          <ErrorBoundary title="大图预览遇到异常" onReset={() => ov.setLightboxId(null)}>
            <Lightbox
              notifications={<ToastStack allowUndo viewer />}
              items={ov.lightboxItems}
              trashFilter={nav.baseFilter}
              currentId={ov.lightboxId}
              onClose={ov.closeLightbox}
              onChangeId={ov.setLightboxId}
              initialCropOpen={ov.lightboxInitialCrop}
              onClearInitialCrop={() => ov.setLightboxInitialCrop(false)}
              onNearBoundary={ov.lightboxBoundaryEnabled ? ov.handleLightboxNearBoundary : undefined}
              onItemCreated={(detail, sourceId) => {
                if (!catalog.isCurrent()) return;
                const created = mediaWithoutTags(detail);
                sel.loadedItemMapRef.current.set(created.id, created);
                ov.setLightboxItems((prev) => [created, ...prev.filter((it) => it.id !== created.id)]);
                ov.setLightboxId((cur) => (cur === sourceId ? created.id : cur));
              }}
              onItemPatched={(detail) => {
                if (!catalog.isCurrent()) return;
                const updated = mediaWithoutTags(detail);
                sel.loadedItemMapRef.current.set(updated.id, updated);
                ov.setLightboxItems((prev) => prev.map((it) => (it.id === updated.id ? { ...it, ...updated } : it)));
                nav.patchSemanticMedia(updated);
                sel.emitInlineMutation({
                  type: 'patch', id: updated.id,
                  patch: {
                    isFavorite: updated.isFavorite, rating: updated.rating, isOrganized: updated.isOrganized,
                    estimatedDate: updated.estimatedDate, takenAt: updated.takenAt, takenAtTs: updated.takenAtTs,
                    monthBucket: updated.monthBucket, dayBucket: updated.dayBucket, width: updated.width,
                    height: updated.height, mtimeMs: updated.mtimeMs, thumbhash: updated.thumbhash, fileSize: updated.fileSize,
                  },
                });
              }}
              onItemTrashed={(id, result) => {
                sel.showTrashUndo(result, '已将 1 项移入回收站', restoredIds => {
                  if (restoredIds.includes(id)) ov.setViewerItemTrashed(id, false);
                });
                const trashed = ov.lightboxItems.find((it) => it.id === id) ?? sel.loadedItemMapRef.current.get(id);
                sel.loadedItemMapRef.current.delete(id);
                sel.setSelectedIds((prev) => {
                  if (!prev.has(id)) return prev;
                  const next = new Set(prev); next.delete(id); return next;
                });
                ov.setViewerItemTrashed(id, true);
                if (!result.trashUndo) nav.removeSemanticMedia(id);
                // Boundary prefetch can open photos whose timeline page isn't in memory.
                sel.emitInlineMutation({
                  type: 'remove', id,
                  removedItem: trashed && {
                    monthBucket: trashed.monthBucket, dayBucket: trashed.dayBucket,
                    estimatedDate: trashed.estimatedDate, mediaType: trashed.mediaType,
                    width: trashed.width, height: trashed.height,
                  },
                });
                nav.setTotalCount((c) => Math.max(0, c - 1));
              }}
              onNotify={catalog.showToast}
              onMoveToFolder={(mediaId, libId, fp) => sel.moveMediaToFolder([mediaId], libId, fp, 'move', true)}
              onSetFolderCover={catalog.setFolderCover}
              onJumpToPerson={nav.jumpToPerson}
              onFindVisualSimilar={(source) => void nav.runSemanticSearch({ source: mediaWithoutTags(source) })}
              onMutated={({ change, structural, stats: updatedStats }) => {
                const filterMayExclude = STRUCTURAL_SECTIONS.has(nav.section) ||
                  nav.hasFilters || Boolean(nav.debouncedSearch) || Boolean(structural);
                if (updatedStats) catalog.setStats(updatedStats);
                catalog.refreshCatalog(change, {
                  timeline: filterMayExclude,
                  updated: updatedStats ? ['stats'] : undefined,
                });
              }}
              folderTrees={catalog.folderTrees} albums={catalog.albums} tags={catalog.tags}
              tagSpacesSupported={catalog.tagSpacesSupported}
              readOnly={!catalog.canEdit || nav.section === 'trash'}
              defaultSlideshowIntervalSec={catalog.preferences.slideshowIntervalSec}
              defaultShowFaceBoxes={catalog.preferences.showFaceBoxesDefault}
              defaultVideoQuality={catalog.preferences.defaultVideoQuality}
              ambientBackdrop={catalog.preferences.ambientLightbox}
              onSlideshowIntervalChange={(sec) => catalog.updatePreferences({ slideshowIntervalSec: sec })}
              onVideoQualityChange={(q) => catalog.updatePreferences({ defaultVideoQuality: q })}
            />
          </ErrorBoundary>
        )}

        {ov.settingsTab !== null && (
          <ErrorBoundary title="设置加载失败" onReset={() => ov.setSettingsTab(null)}>
            <SettingsModal
              open initialTab={ov.settingsTab} startOnMobileIndex={ov.settingsStartOnIndex} onClose={() => ov.setSettingsTab(null)}
              isAdmin={catalog.isAdmin} userRole={catalog.userRole} authStatus={catalog.authStatus}
              libraries={catalog.libraries} folderTrees={catalog.folderTrees} aiStatus={aiStatus}
              density={nav.density} preferences={catalog.preferences}
              privacyRefreshNonce={catalog.privacyRefreshNonce}
              onUpdatePreferences={catalog.updatePreferences} onDensityChange={nav.setDensity}
              onAiStatusUpdated={catalog.setAiStatus} onLibrariesChanged={() => catalog.refreshCatalog('all')}
              onOpenFolderPrivacy={ov.openFolderPrivacy} onJumpToFolder={(id, path) => { nav.clearFilters(); nav.selectFolderAlbum(id, path); }}
              onOpenInbox={() => nav.selectSection('inbox')}
              onFolderTreesUpdated={ov.refreshAfterPrivacyChange}
              onAuthUpdated={(st) => { catalog.setAuthStatus(st); catalog.showToast('安全与成员配置已更新'); }}
              onLogout={() => void ov.handleLogout()}
              onRestored={() => catalog.refreshCatalog('all', { invalidatePending: true })}
              onNotify={catalog.showToast}
            />
          </ErrorBoundary>
        )}

        {ov.importModal && !ov.settingsTab && catalog.canEdit && (
          <ErrorBoundary title="导入加载失败" onReset={() => ov.setImportModal(null)}>
            <ImportModal
              open folderTrees={catalog.folderTrees}
              albums={catalog.albums}
              tags={catalog.tags}
              defaultTarget={ov.importModal.drop ? ov.importModal.defaultTarget : ov.importModal.defaultTarget ?? nav.activeFolder}
              initialDrop={ov.importModal.drop}
              initialFiles={ov.importModal.files}
              onClose={() => ov.setImportModal(null)}
              onImported={() => catalog.refreshCatalog('files')}
              onOpenSetup={() => ov.openSettings('libraries')}
              onBackgroundMinimize={() => catalog.showToast('上传已转入后台运行，可随时点击右下角进度条展开')}
              onNavigateFolder={(libId, fp) => { ov.setImportModal(null); nav.selectFolderAlbum(libId, fp); }}
              onNavigateInbox={() => { ov.setImportModal(null); nav.selectSection('inbox'); }}
              isAdmin={catalog.isAdmin}
            />
          </ErrorBoundary>
        )}

        {ov.exportTarget && (
          <ErrorBoundary title="导出加载失败" onReset={() => ov.setExportTarget(null)}>
            <ExportModal
              open target={ov.exportTarget} onClose={() => ov.setExportTarget(null)} isAdmin={catalog.isAdmin}
            />
          </ErrorBoundary>
        )}

        {ov.shareTarget && (
          <ErrorBoundary title="分享加载失败" onReset={() => ov.setShareTarget(null)}>
            <ShareModal
              open target={ov.shareTarget} authStatus={catalog.authStatus}
              onOpenSecurity={() => { ov.setShareTarget(null); ov.openSettings('security'); }}
              onClose={() => ov.setShareTarget(null)}
            />
          </ErrorBoundary>
        )}

        {ov.folderPickerState && (
          <ErrorBoundary title="文件夹选择加载失败" onReset={() => ov.setFolderPickerState(null)}>
            <FolderPickerModal
              open
              title={ov.folderPickerState.kind === 'moveFolder'
                ? `移动文件夹「${ov.folderPickerState.name}」`
                : ov.folderPickerState.title ?? '选择目标相册文件夹'}
              subtitle={ov.folderPickerState.kind === 'moveFolder'
                ? '将会在硬盘上将整个目录及其照片一起搬迁到所选父文件夹下'
                : ov.folderPickerState.kind === 'copyMedia'
                  ? '保留原图，在目标文件夹新建一份副本'
                  : '将在硬盘上把原文件（及关联实况视频）移动到目标文件夹'}
              confirmLabel={ov.folderPickerState.kind === 'copyMedia' ? '确认复制到此处' : '确认移动到此处'}
              folderTrees={catalog.folderTrees}
              excludeFolder={ov.folderPickerState.kind === 'moveFolder'
                ? { libraryId: ov.folderPickerState.libraryId, folderPath: ov.folderPickerState.folderPath }
                : undefined}
              onCreateFolder={catalog.createFolderAlbum}
              onConfirm={async (targetLibId, targetPath) => {
                const fp = ov.folderPickerState;
                if (!fp) return;
                if (fp.kind === 'moveFolder') {
                  await nav.moveFolderAlbum(fp.libraryId, fp.folderPath, targetLibId, targetPath, true);
                } else {
                  await sel.moveMediaToFolder(fp.mediaIds, targetLibId, targetPath, fp.kind === 'copyMedia' ? 'copy' : 'move', true);
                }
              }}
              onClose={() => ov.setFolderPickerState(null)}
            />
          </ErrorBoundary>
        )}

        {ov.compareItems && (
          <ErrorBoundary title="照片对比加载失败" onReset={() => ov.setCompareItems(null)}>
            <CompareModal
              open items={ov.compareItems} onClose={() => ov.setCompareItems(null)} readOnly={!catalog.canEdit}
              filter={nav.section === 'folderAlbum' ? nav.baseFilter : {}}
              reviewBackHandler={ov.reviewBackHandler}
              onChoose={(preferred) => {
                sel.setSelectedIds(new Set([preferred.id]));
                ov.setCompareItems(null);
              }}
              onTrashed={(result) => {
                const removed = new Set(result.trashUndo?.mediaIds ?? []);
                catalog.setStats(result.stats);
                catalog.refreshCatalog('all', { updated: ['stats'] });
                sel.setSelectedIds(prev => new Set(Array.from(prev).filter(id => !removed.has(id))));
                ov.setCompareItems(null);
                sel.showTrashUndo(result, `已将 ${result.affected} 张移入回收站`);
              }}
              onToggleFavorite={async (item) => {
                try {
                  const updated = mediaWithoutTags(await api.updateMedia(item.id, { isFavorite: !item.isFavorite }));
                  if (!catalog.isCurrent()) return;
                  sel.loadedItemMapRef.current.set(updated.id, updated);
                  ov.setCompareItems((prev) =>
                    prev ? prev.map((it) => (it.id === item.id ? { ...it, ...updated } : it)) : null,
                  );
                  sel.emitInlineMutation({ type: 'patch', id: updated.id, patch: { isFavorite: updated.isFavorite } });
                  nav.patchSemanticMedia(updated);
                  // DuplicatesView applies the patch locally. Filtered views
                  // may need to remove the item from their result set.
                  catalog.refreshCatalog('marks', {
                    timeline: nav.section !== 'duplicates' &&
                      (STRUCTURAL_SECTIONS.has(nav.section) || nav.hasFilters || Boolean(nav.debouncedSearch)),
                  });
                } catch (err) {
                  catalog.showToast((err as Error).message || '更新收藏状态失败');
                }
              }}
            />
          </ErrorBoundary>
        )}

        {ov.batchDateState && (
          <ErrorBoundary title="批量日期加载失败" onReset={() => ov.setBatchDateState(null)}>
            <BatchDateModal
              open mediaIds={ov.batchDateState.mediaIds} sampleItem={ov.batchDateState.sampleItem}
              onClose={() => ov.setBatchDateState(null)}
              onSaved={(affected) => {
                sel.handleClearSelection();
                catalog.refreshCatalog('dates');
                catalog.showToast(`已更新 ${affected} 项的日期或地点`);
              }}
            />
          </ErrorBoundary>
        )}

        {ov.smartAlbumModalState && (
          <ErrorBoundary title="智能相册加载失败" onReset={() => ov.setSmartAlbumModalState(null)}>
            <SmartAlbumModal
              open editing={ov.smartAlbumModalState.editing} initialFilter={ov.smartAlbumModalState.initialFilter}
              tags={catalog.tags} onClose={() => ov.setSmartAlbumModalState(null)} onSaved={nav.saveSmartAlbumResult}
            />
          </ErrorBoundary>
        )}

        {ov.folderPrivacyTarget && (
          <ErrorBoundary title="文件夹隐私设置加载失败" onReset={() => ov.setFolderPrivacyTarget(null)}>
            <FolderPrivacyModal
              open target={ov.folderPrivacyTarget} onClose={() => ov.setFolderPrivacyTarget(null)}
              onUpdated={({ libraries: nextLibraries, displayOnly, notice }) => {
                ov.refreshAfterPrivacyChange(nextLibraries, displayOnly, notice);
              }}
            />
          </ErrorBoundary>
        )}
      </Suspense>

      {ov.contextMenu && ov.contextMenuView && (
        <ContextMenu
          x={ov.contextMenu.x} y={ov.contextMenu.y} header={ov.contextMenuView.header}
          entries={ov.contextMenuView.entries} onClose={() => ov.setContextMenu(null)}
        />
      )}
    </>
  );
};
