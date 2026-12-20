import React, { useEffect, useMemo, useState } from 'react';
import {
  Album, CalendarClock, CheckCircle2, Columns2, Download, FolderInput,
  Heart, HeartHandshake, HeartOff, Loader2, MoreHorizontal, RotateCcw, Share, Share2, Sparkles, Star, Tag, Trash2, X,
} from 'lucide-react';
import { useSheetDrag } from '../hooks/useSheetDrag';
import { useCatalog } from '../context/CatalogContext';
import { useNavigation } from '../context/NavigationContext';
import { useOverlay } from '../context/OverlayContext';
import { useSelection, useSelectionActions } from '../context/SelectionContext';
import { useModalFocus } from '../hooks/useModalFocus';
import { flattenAlbumOptions, flattenFolderTrees } from '../lib/folderTree';
import { mediaOriginalUrl } from '../lib/format';
import { galleryFetch } from '../lib/gallerySession';
import { loadRecentFolderKeys, resolveRecentFolders, resolveSelectionFavoriteAction, supportsWebFileShare } from '../lib/mobileOrganize';
import { AlbumPickerList, FolderTargetPickerContent, RatingPicker, TagPickerContent } from './shared/SelectionPickers';

const BAR_BTN = 'flex-1 flex flex-col items-center justify-center gap-0.5 min-h-12 py-1.5 text-[11px] font-medium active:scale-95 transition-transform';
const MORE_BTN = 'w-full px-3.5 py-3 rounded-xl border border-zinc-200 dark:border-zinc-800 flex items-center gap-3 text-left font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800';
const MAX_NATIVE_SHARE_ITEMS = 10;
const MAX_NATIVE_SHARE_BYTES = 150 * 1024 * 1024;

export const MobileSelectionBar: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigation();
  const { selectedIds, batchBusy } = useSelection();
  const sel = useSelectionActions();
  const ov = useOverlay();

  const selectedCount = selectedIds.size;
  const sheet = ov.mobileSelectionSheet;
  const setSheet = ov.setMobileSelectionSheet;
  const [sharingNative, setSharingNative] = useState(false);
  const { offset: sheetDragY, handlers: sheetHandlers } = useSheetDrag(Boolean(sheet), () => setSheet(null));
  const canNativeShare = useMemo(() => supportsWebFileShare(), []);
  const sheetModalRef = useModalFocus(Boolean(sheet));

  const flatFolders = useMemo(() => flattenFolderTrees(catalog.folderTrees), [catalog.folderTrees]);
  const flatAlbums = useMemo(() => flattenAlbumOptions(catalog.albums), [catalog.albums]);
  const defaultCreateLib = useMemo(
    () => catalog.folderTrees.find((t) => !t.isLocked || t.isUnlocked) ?? null,
    [catalog.folderTrees],
  );
  const recentFolders = useMemo(
    () => resolveRecentFolders(loadRecentFolderKeys(), flatFolders),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flatFolders, sheet],
  );

  useEffect(() => {
    if (selectedCount <= 0 && sheet !== null) setSheet(null);
  }, [selectedCount, sheet, setSheet]);

  useEffect(() => {
    if (!sheet) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSheet(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sheet, setSheet]);

  if (selectedCount <= 0) return null;

  const handleBatchNativeShare = async () => {
    if (sharingNative) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    if (ids.length > MAX_NATIVE_SHARE_ITEMS) {
      catalog.showToast(`系统分享单次最多 ${MAX_NATIVE_SHARE_ITEMS} 项，更多文件请使用「导出选中」`);
      return;
    }
    const estimatedBytes = ids.reduce((sum, id) => sum + (sel.loadedItemMapRef.current.get(id)?.fileSize ?? 0), 0);
    if (estimatedBytes > MAX_NATIVE_SHARE_BYTES) {
      catalog.showToast('所选原文件总大小超过 150 MB，请使用「导出选中」打包下载');
      return;
    }
    setSharingNative(true);
    try {
      const files: File[] = [];
      let totalBytes = 0;
      for (const id of ids) {
        const res = await galleryFetch(mediaOriginalUrl(id), { credentials: 'same-origin' });
        if (!res.ok) throw new Error('拉取原图失败');
        const blob = await res.blob();
        totalBytes += blob.size;
        if (totalBytes > MAX_NATIVE_SHARE_BYTES) {
          catalog.showToast('所选原文件总大小超过 150 MB，请使用「导出选中」打包下载');
          return;
        }
        const meta = sel.loadedItemMapRef.current.get(id);
        const filename = meta?.filename || `photo-${id}`;
        files.push(new File([blob], filename, { type: blob.type || 'application/octet-stream' }));
      }
      if (navigator.canShare && !navigator.canShare({ files })) {
        catalog.showToast('当前浏览器不支持批量系统分享这批文件，请使用「导出选中」');
        return;
      }
      await navigator.share({ files, title: `${files.length} 个媒体文件` });
      setSheet(null);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      catalog.showToast((err as Error).message || '系统分享失败，可改用「导出选中」');
    } finally {
      setSharingNative(false);
    }
  };

  const sheetBtn = (active: boolean) =>
    `${BAR_BTN} ${active ? 'text-blue-600 dark:text-blue-400' : 'text-zinc-700 dark:text-zinc-200'}`;
  const favAction = resolveSelectionFavoriteAction(selectedIds, sel.loadedItemMapRef.current, nav.section);

  return (
    <>
      <div role="toolbar" aria-label="移动端批量操作栏" className="lg:hidden shrink-0 border-t border-zinc-200/80 dark:border-zinc-800/80 bg-white/90 dark:bg-[#14171d]/90 backdrop-blur-md flex items-stretch px-1.5 pb-[env(safe-area-inset-bottom)]">
        {!catalog.canEdit ? (
          <>
            {canNativeShare && selectedCount <= MAX_NATIVE_SHARE_ITEMS && (
              <button type="button" disabled={sharingNative} onClick={() => void handleBatchNativeShare()} className={`${BAR_BTN} text-emerald-600 dark:text-emerald-400 disabled:opacity-60`}>
                {sharingNative ? <Loader2 className="w-5 h-5 animate-spin" /> : <Share className="w-5 h-5" />}
                <span>{sharingNative ? '准备中' : '存相册'}</span>
              </button>
            )}
            <button type="button" onClick={ov.openExportSelection} className={`${BAR_BTN} text-blue-600 dark:text-blue-400`}>
              <Download className="w-5 h-5" /><span>导出选中</span>
            </button>
            {selectedCount >= 2 && selectedCount <= 4 && (
              <button type="button" onClick={ov.openCompareSelection} className={`${BAR_BTN} text-zinc-700 dark:text-zinc-200`}>
                <Columns2 className="w-5 h-5" /><span>并排对比</span>
              </button>
            )}
          </>
        ) : nav.section === 'trash' ? (
          <>
            <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('restore')} className={`${BAR_BTN} text-blue-600 dark:text-blue-400 disabled:opacity-50`}>
              {batchBusy ? <Loader2 className="w-5 h-5 animate-spin" /> : <RotateCcw className="w-5 h-5" />}<span>{batchBusy ? '处理中' : '恢复到相册'}</span>
            </button>
            {catalog.isAdmin && (
              <button type="button" disabled={batchBusy} onClick={ov.requestPurgeSelected} className={`${BAR_BTN} text-rose-600 dark:text-rose-400 disabled:opacity-50`}>
                <Trash2 className="w-5 h-5" /><span>移入废纸篓</span>
              </button>
            )}
          </>
        ) : (
          <>
            <button type="button" disabled={batchBusy} onClick={() => setSheet(sheet === 'move' ? null : 'move')} className={`${sheetBtn(sheet === 'move')} disabled:opacity-50`}>
              <FolderInput className="w-5 h-5" /><span>移到目录</span>
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => void sel.handleBatchAction(favAction)}
              className={`${BAR_BTN} ${favAction === 'unfavorite' ? 'text-zinc-600 dark:text-zinc-300' : 'text-rose-600 dark:text-rose-400'} disabled:opacity-50`}
            >
              {batchBusy ? <Loader2 className="w-5 h-5 animate-spin" /> : favAction === 'unfavorite' ? <HeartOff className="w-5 h-5" /> : <Heart className="w-5 h-5" />}
              <span>{favAction === 'unfavorite' ? '取消收藏' : '收藏'}</span>
            </button>
            <button type="button" disabled={batchBusy} onClick={() => setSheet(sheet === 'organize' ? null : 'organize')} className={`${sheetBtn(sheet === 'organize')} disabled:opacity-50`}>
              <Sparkles className="w-5 h-5" /><span>整理</span>
            </button>
            <button type="button" disabled={batchBusy} onClick={() => setSheet(sheet === 'more' ? null : 'more')} className={`${sheetBtn(sheet === 'more')} disabled:opacity-50`}>
              <MoreHorizontal className="w-5 h-5" /><span>更多</span>
            </button>
            <span aria-hidden="true" className="w-px self-center h-6 bg-zinc-200 dark:bg-zinc-800 mx-0.5 shrink-0" />
            <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('trash')} className={`${BAR_BTN} text-rose-600 dark:text-rose-400 disabled:opacity-50`}>
              <Trash2 className="w-5 h-5" /><span>回收站</span>
            </button>
          </>
        )}
      </div>

      {sheet && (
        <div className="fixed inset-0 z-45 safe-dialog bg-black/50 backdrop-blur-xs flex flex-col items-center justify-end sm:justify-center" onClick={() => setSheet(null)}>
          <div
            ref={sheetModalRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="移动端批量操作面板"
            onClick={(e) => e.stopPropagation()}
            style={sheetDragY > 0 ? { transform: `translateY(${sheetDragY}px)` } : undefined}
            className={`w-full sm:max-w-lg rounded-t-3xl sm:rounded-3xl bg-white dark:bg-zinc-900 border-t border-zinc-200 dark:border-zinc-800 max-h-[min(85dvh,100%)] flex flex-col overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0 shadow-2xl ${sheetDragY > 0 ? '' : 'transition-transform duration-150'}`}
          >
            <div
              {...sheetHandlers}
              className="shrink-0 touch-none sm:pt-3"
            >
              <div className="sm:hidden flex justify-center pt-2 pb-1">
                <span className="w-10 h-1 rounded-full bg-zinc-300 dark:bg-zinc-700" />
              </div>
              <div className="flex items-center justify-between px-4 pb-2.5 pt-0.5 border-b border-zinc-200 dark:border-zinc-800">
                <div className="text-sm font-semibold">
                  {sheet === 'move' ? `移动 / 复制 ${selectedCount} 项到相册目录`
                    : sheet === 'organize' ? `整理已选 ${selectedCount} 项`
                    : `更多操作（已选 ${selectedCount} 项）`}
                </div>
                <button type="button" onClick={() => setSheet(null)} aria-label="关闭操作面板" className="size-10 grid place-items-center rounded-full hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="overflow-y-auto p-4 space-y-4 text-xs">
              {sheet === 'move' && (
                <FolderTargetPickerContent
                  variant="sheet"
                  flatFolders={flatFolders}
                  recentFolders={recentFolders}
                  canCreate={Boolean(defaultCreateLib)}
                  createPlaceholder="新建目录，如 旅行/京都"
                  createLabel="新建"
                  onSelectFolder={async (libId, fp, mode) => {
                    if (batchBusy) return;
                    setSheet(null);
                    await sel.moveSelectionToFolder(libId, fp, mode);
                  }}
                  onCreateFolderAndMove={defaultCreateLib ? async (name, mode) => {
                    if (batchBusy) return;
                    setSheet(null);
                    await sel.createFolderAndMoveSelection(
                      nav.activeFolder?.libraryId ?? defaultCreateLib.libraryId,
                      nav.activeFolder?.folderPath ?? '',
                      name,
                      mode,
                    );
                  } : undefined}
                />
              )}

              {sheet === 'organize' && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <button type="button" onClick={() => { setSheet(null); void sel.handleBatchAction('markOrganized'); }} className="px-3 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300 font-medium flex items-center justify-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" />标记为已整理
                    </button>
                    <button type="button" onClick={() => { setSheet(null); void sel.handleBatchAction('unmarkOrganized'); }} className="px-3 py-2.5 rounded-xl bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 font-medium flex items-center justify-center gap-1.5">
                      移回待整理
                    </button>
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-zinc-500 flex items-center gap-1"><Star className="w-3.5 h-3.5 text-amber-500" />批量评分</div>
                    <RatingPicker variant="grid" onSelectRating={(rating) => { setSheet(null); void sel.handleBatchAction('rate', { rating }); }} />
                  </div>

                  {!nav.isViewingLockedFolder && (
                    <button type="button" onClick={() => { setSheet(null); ov.setToolDialog({ kind: 'addSelection' }); }}
                      className="flex items-center justify-center gap-2 w-full min-h-11 rounded-xl bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300">
                      <HeartHandshake className="size-4" />加入家庭相册
                    </button>
                  )}

                  {flatAlbums.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-medium text-zinc-500 flex items-center gap-1"><Album className="w-3.5 h-3.5 text-indigo-500" />加入虚拟精选集</div>
                      <AlbumPickerList variant="chips" albums={flatAlbums} onSelectAlbum={(albumId) => { setSheet(null); void sel.handleBatchAction('addToAlbum', { albumId }); }} />
                    </div>
                  )}

                  <div className="space-y-2">
                    <div className="text-[11px] font-medium text-zinc-500 flex items-center gap-1"><Tag className="w-3.5 h-3.5 text-emerald-500" />批量标签</div>
                    <TagPickerContent variant="sheet" tags={catalog.tags} onApplyTag={(action, tagPath) => { setSheet(null); void sel.handleBatchAction(action, { tagPath }); }} />
                  </div>
                </>
              )}

              {sheet === 'more' && (
                <div className="grid grid-cols-1 gap-2">
                  {canNativeShare && selectedCount <= MAX_NATIVE_SHARE_ITEMS && (
                    <button
                      type="button"
                      disabled={sharingNative}
                      onClick={() => void handleBatchNativeShare()}
                      className={`${MORE_BTN} border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/60 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 disabled:opacity-60`}
                    >
                      {sharingNative ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share className="w-4 h-4" />}
                      {sharingNative ? '正在准备原图用于系统分享...' : `存相册 / 系统分享（${selectedCount} 项原图）`}
                    </button>
                  )}
                  {[
                    { show: true, label: '导出选中照片 / ZIP 打包下载', icon: <Download className="w-4 h-4 text-indigo-500" />, onClick: ov.openExportSelection },
                    { show: !nav.isViewingLockedFolder, label: '创建分享外链', icon: <Share2 className="w-4 h-4 text-blue-500" />, onClick: ov.openShareSelection },
                    { show: selectedCount >= 2 && selectedCount <= 4, label: '并排放大对比（2–4 张）', icon: <Columns2 className="w-4 h-4 text-sky-500" />, onClick: ov.openCompareSelection },
                    { show: true, label: '批量修正拍摄时间 / 地点', icon: <CalendarClock className="w-4 h-4 text-teal-500" />, onClick: ov.openBatchDateSelection },
                    {
                      show: true,
                      label: favAction === 'unfavorite' ? '设为收藏' : '取消收藏选中项',
                      icon: favAction === 'unfavorite' ? <Heart className="w-4 h-4 text-rose-500" /> : <HeartOff className="w-4 h-4 text-zinc-400" />,
                      extraCls: 'text-zinc-600 dark:text-zinc-300',
                      onClick: () => void sel.handleBatchAction(favAction === 'unfavorite' ? 'favorite' : 'unfavorite'),
                    },
                  ]
                    .filter((item) => item.show)
                    .map((item) => (
                      <button key={item.label} type="button" onClick={() => { setSheet(null); item.onClick(); }} className={`${MORE_BTN} ${item.extraCls ?? ''}`}>
                        {item.icon}{item.label}
                      </button>
                    ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
