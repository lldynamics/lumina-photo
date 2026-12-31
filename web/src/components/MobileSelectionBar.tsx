import React, { useEffect, useMemo, useState } from 'react';
import {
  Album, CalendarClock, CheckCircle2, Columns2, Download, FolderInput,
  Heart, HeartHandshake, HeartOff, Loader2, MoreHorizontal, RotateCcw, Share, Share2, Sparkles, Star, Tag, Trash2, X,
} from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { useSheetDrag } from '../hooks/useSheetDrag';
import { useCatalog } from '../context/CatalogContext';
import { useNavigationState } from '../context/NavigationContext';
import { useOverlay, useOverlayActions } from '../context/OverlayContext';
import { useSelection, useSelectionActions } from '../context/SelectionContext';
import { useModalFocus } from '../hooks/useModalFocus';
import { flattenAlbumOptions, flattenFolderTrees } from '../lib/folderTree';
import { mediaOriginalUrl } from '../lib/format';
import { boundedShareBlob } from '../lib/shareFile';
import { galleryFetch } from '../lib/gallerySession';
import { loadRecentFolderKeys, resolveRecentFolders, resolveSelectionFavoriteAction, supportsWebFileShare } from '../lib/mobileOrganize';
import { AlbumPickerList, FolderTargetPickerContent, RatingPicker, TagPickerContent } from './shared/SelectionPickers';

const BAR_BTN = 'flex-1 flex flex-col items-center justify-center gap-0.5 min-h-12 py-1.5 text-[11px] font-medium active:scale-95 transition-transform';
const MORE_BTN = 'w-full px-3.5 py-3 rounded-xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] flex items-center gap-3 text-left font-medium hover:bg-[var(--lumina-surface-muted)] transition-colors';
const MAX_NATIVE_SHARE_ITEMS = 10;
const MAX_NATIVE_SHARE_BYTES = 150 * 1024 * 1024;
const SHARE_SIZE_ERROR = '所选原文件总大小超过 150 MiB，请使用「导出选中」打包下载';

function MovePicker({ variant, close }: { variant: 'sheet' | 'popover'; close: () => void }) {
  const catalog = useCatalog();
  const nav = useNavigationState();
  const sel = useSelectionActions();
  const { batchBusy } = useSelection();
  const flatFolders = useMemo(() => flattenFolderTrees(catalog.folderTrees), [catalog.folderTrees]);
  const defaultCreateLib = useMemo(
    () => catalog.folderTrees.find((t) => !t.isLocked || t.isUnlocked) ?? null,
    [catalog.folderTrees],
  );
  const recentFolders = useMemo(
    () => resolveRecentFolders(loadRecentFolderKeys(), flatFolders),
    [flatFolders],
  );

  return (
    <FolderTargetPickerContent
      variant={variant}
      flatFolders={flatFolders}
      recentFolders={recentFolders}
      canCreate={Boolean(defaultCreateLib)}
      createPlaceholder="新建目录，如 旅行/京都"
      createLabel="新建"
      onSelectFolder={async (libId, fp, mode) => {
        if (batchBusy) return;
        close();
        await sel.moveSelectionToFolder(libId, fp, mode);
      }}
      onCreateFolderAndMove={defaultCreateLib ? async (name, mode) => {
        if (batchBusy) return;
        close();
        await sel.createFolderAndMoveSelection(
          nav.activeFolder?.libraryId ?? defaultCreateLib.libraryId,
          nav.activeFolder?.folderPath ?? '',
          name,
          mode,
        );
      } : undefined}
    />
  );
}

const tools = [['move', '移目录', FolderInput], ['tag', '标签', Tag], ['rate', '评分', Star]] as const;

function DesktopPickers({ button }: { button: string }) {
  const catalog = useCatalog();
  const sel = useSelectionActions();
  const { batchBusy } = useSelection();
  const [active, setActive] = useState<typeof tools[number][0] | null>(null);
  const host = React.useRef<HTMLDivElement>(null);
  const close = () => setActive(null);
  const dialog = useModalFocus(active !== null, close);
  useEffect(() => {
    if (!active) return;
    const wide = window.matchMedia('(min-width: 64rem)');
    const outside = (event: PointerEvent) => {
      if (!host.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside);
    wide.addEventListener('change', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      wide.removeEventListener('change', close);
    };
  }, [active]);
  return <div ref={host} className="hidden lg:flex relative items-center">
    {tools.map(([id, label, Icon]) => <button key={id} type="button" className={`${button} ${id !== 'move' ? 'hidden xl:inline-flex' : ''}`} disabled={batchBusy}
      aria-haspopup="dialog" aria-expanded={active === id}
      onClick={() => setActive(active === id ? null : id)}><Icon />{label}</button>)}
    {active && <div role="dialog" ref={dialog} tabIndex={-1} aria-label={tools.find(([id]) => id === active)?.[1]}
      className="lumina-popover-in absolute top-full left-1/2 -translate-x-1/2 mt-2 z-40 w-80 max-h-[min(65dvh,30rem)] overflow-y-auto rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] shadow-xl p-3 text-sm backdrop-blur-xl">
      {active === 'move' && <MovePicker variant="popover" close={close} />}
      {active === 'rate' && <RatingPicker variant="popover" onSelectRating={rating => { close(); void sel.handleBatchAction('rate', { rating }); }} />}
      {active === 'tag' && <TagPickerContent variant="popover" tags={catalog.tags} tagSpacesSupported={catalog.tagSpacesSupported}
        onApplyTag={(action, edit) => { close(); void sel.handleBatchAction(action, edit); }} />}
    </div>}
  </div>;
}

// The same actions and permission checks drive the desktop header and the
// mobile bottom bar. Pickers live outside the sticky header for viewport sizing.
export const SelectionActions: React.FC<{ desktop?: boolean }> = ({ desktop }) => {
  const nav = useNavigationState();
  const ov = useOverlayActions();
  const sel = useSelectionActions();
  const { selectedIds, batchBusy } = useSelection();
  const { privateSession } = useCatalog();
  const favorite = resolveSelectionFavoriteAction(selectedIds, sel.loadedItemMapRef.current, nav.section);
  const canCompare = selectedIds.size >= 2 && selectedIds.size <= 4;
  const button = `${BAR_BTN} lg:flex-none lg:flex-row lg:gap-1.5 lg:text-[13px] lg:px-2.5 lg:min-h-9 lg:rounded-xl lg:hover:bg-[var(--lumina-surface-muted)] disabled:opacity-50 [&_svg]:size-5 lg:[&_svg]:size-4`;
  return <>
    <button type="button" disabled={batchBusy} onClick={() => ov.setMobileSelectionSheet('album')} title="加入精选集，原件位置不变" aria-label="加入精选集"
      className={`${button} text-[var(--lumina-accent-text)] lg:bg-[var(--lumina-accent-soft)]`}>
      <Album /><span><span className="hidden lg:inline">加入</span>精选集</span>
    </button>
    <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction(favorite)} className={button}>
      {favorite === 'unfavorite' ? <HeartOff /> : <Heart />}<span>{favorite === 'unfavorite' ? '取消收藏' : '收藏'}</span>
    </button>
    {desktop && <DesktopPickers button={button} />}
    {canCompare && <button type="button" disabled={batchBusy} onClick={ov.openCompareSelection} title="并排对比 2–4 张照片" className={button}>
      <Columns2 /><span>对比</span>
    </button>}
    {!privateSession && !nav.isViewingLockedFolder && <button type="button" disabled={batchBusy} onClick={ov.openShareSelection} className={button}>
      <Share2 /><span>分享</span>
    </button>}
    <button type="button" disabled={batchBusy} onClick={() => ov.setMobileSelectionSheet('more')} className={button}>
      <MoreHorizontal /><span>更多</span>
    </button>
    <span aria-hidden="true" className="w-px self-center h-6 bg-zinc-200 dark:bg-zinc-700 mx-0.5 shrink-0" />
    <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('trash')} title="移入相册回收站，可撤销"
      className={`${button} text-rose-700 dark:text-rose-300`}>
      <Trash2 /><span>删除</span>
    </button>
  </>;
};

const CollectionPicker: React.FC<{ close: () => void }> = ({ close }) => {
  const { albums } = useCatalog();
  const { batchBusy } = useSelection();
  const nav = useNavigationState();
  const sel = useSelectionActions();
  const flat = useMemo(() => flattenAlbumOptions(albums), [albums]);
  const [name, setName] = useState('');
  const act = useAsyncAction('未能新建并加入精选集');
  return <div className="space-y-4 text-sm">
    <p className="text-zinc-600 dark:text-zinc-300">精选集只记录照片的归属，不移动或复制磁盘原件。</p>
    <form className="flex flex-wrap gap-2" onSubmit={async e => {
      e.preventDefault();
      if (name.trim() && await act.run(() => sel.createAlbumFromSelection(name))) close();
    }}>
      <input type="text" aria-label="新精选集名称" placeholder="新精选集名称" value={name} disabled={batchBusy}
        onChange={e => { setName(e.target.value); act.clearError(); }} className="min-w-0 basis-36 flex-1 border border-zinc-300 dark:border-zinc-700 px-3 rounded-xl min-h-11 bg-transparent" />
      <button type="submit" disabled={!name.trim() || batchBusy || act.busy} className="px-3 min-h-11 bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white rounded-xl disabled:opacity-50 transition-colors">{act.busy ? '正在加入…' : '新建并加入'}</button>
    </form>
    {act.error && <p role="alert" className="text-rose-600 dark:text-rose-300">{act.error}</p>}
    {flat.length > 0 && <fieldset disabled={batchBusy} className="space-y-2">
      <legend className="text-xs font-medium text-zinc-600 dark:text-zinc-400">加入已有精选集</legend>
      <AlbumPickerList variant="chips" albums={flat} onSelectAlbum={albumId => { close(); void sel.handleBatchAction('addToAlbum', { albumId }); }} />
    </fieldset>}
    {nav.section === 'album' && nav.activeAlbumId !== null && <button type="button" disabled={batchBusy}
      className="text-rose-700 dark:text-rose-300 py-2" onClick={() => { close(); void sel.handleBatchAction('removeFromAlbum', { albumId: nav.activeAlbumId! }); }}>从当前精选集移除，保留原件</button>}
  </div>;
};

export const MobileSelectionBar: React.FC = () => {
  const catalog = useCatalog();
  const nav = useNavigationState();
  const { selectedIds, batchBusy } = useSelection();
  const sel = useSelectionActions();
  const ov = useOverlay();

  const selectedCount = selectedIds.size;
  const sheet = ov.mobileSelectionSheet;
  const setSheet = ov.setMobileSelectionSheet;
  const [sharingNative, setSharingNative] = useState(false);
  const { offset: sheetDragY, handlers: sheetHandlers } = useSheetDrag(Boolean(sheet && !batchBusy), () => setSheet(null));
  const canNativeShare = useMemo(() => supportsWebFileShare(), []) && !nav.isViewingLockedFolder && !catalog.privateSession;
  const shareRequest = React.useRef<AbortController | null>(null);
  React.useLayoutEffect(() => () => shareRequest.current?.abort(),
    [catalog.isCurrent, selectedIds, canNativeShare, sheet]);
  const sheetModalRef = useModalFocus(Boolean(sheet), () => { if (!batchBusy) setSheet(null); });

  useEffect(() => {
    if (selectedCount <= 0 && sheet !== null) setSheet(null);
  }, [selectedCount, sheet, setSheet]);

  if (selectedCount <= 0) return null;

  const handleBatchNativeShare = async () => {
    if (sharingNative || !canNativeShare || !catalog.isCurrent() || shareRequest.current) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    if (ids.length > MAX_NATIVE_SHARE_ITEMS) {
      catalog.showToast(`系统分享单次最多 ${MAX_NATIVE_SHARE_ITEMS} 项，更多文件请使用「导出选中」`);
      return;
    }
    const estimatedBytes = ids.reduce((sum, id) => sum + (sel.loadedItemMapRef.current.get(id)?.fileSize ?? 0), 0);
    if (estimatedBytes > MAX_NATIVE_SHARE_BYTES) {
      catalog.showToast(SHARE_SIZE_ERROR);
      return;
    }
    const request = shareRequest.current = new AbortController();
    const current = () => !request.signal.aborted && catalog.isCurrent() && sel.selectedIdsRef.current === selectedIds;
    setSharingNative(true);
    try {
      const files: File[] = [];
      let totalBytes = 0;
      for (const id of ids) {
        if (!current()) return;
        const res = await galleryFetch(mediaOriginalUrl(id), { credentials: 'same-origin', signal: request.signal });
        if (!res.ok) throw new Error('拉取原图失败');
        const blob = await boundedShareBlob(res, MAX_NATIVE_SHARE_BYTES - totalBytes, SHARE_SIZE_ERROR);
        if (!current()) return;
        totalBytes += blob.size;
        const meta = sel.loadedItemMapRef.current.get(id);
        const filename = meta?.filename || `photo-${id}`;
        files.push(new File([blob], filename, { type: blob.type || 'application/octet-stream' }));
      }
      if (navigator.canShare && !navigator.canShare({ files })) {
        catalog.showToast('当前浏览器不支持批量系统分享这批文件，请使用「导出选中」');
        return;
      }
      await navigator.share({ files, title: `${files.length} 个媒体文件` });
      if (current()) setSheet(null);
    } catch (err) {
      if (!current() || (err as { name?: string })?.name === 'AbortError') return;
      catalog.showToast((err as Error).message || '系统分享失败，可改用「导出选中」');
    } finally {
      request.abort();
      shareRequest.current = null;
      setSharingNative(false);
    }
  };

  const favAction = resolveSelectionFavoriteAction(selectedIds, sel.loadedItemMapRef.current, nav.section);

  return (
    <>
      <div role="toolbar" aria-label="移动端批量操作栏" className="lg:hidden shrink-0 border-t border-[var(--lumina-border)] bg-[var(--lumina-sidebar)]/92 backdrop-blur-md flex items-stretch px-1.5 pb-[env(safe-area-inset-bottom)]">
        {!catalog.canEdit ? (
          <>
            {canNativeShare && selectedCount <= MAX_NATIVE_SHARE_ITEMS && (
              <button type="button" disabled={sharingNative} onClick={() => void handleBatchNativeShare()} className={`${BAR_BTN} text-emerald-600 dark:text-emerald-400 disabled:opacity-60`}>
                {sharingNative ? <Loader2 className="w-5 h-5 motion-safe:animate-spin" /> : <Share className="w-5 h-5" />}
                <span>{sharingNative ? '准备中' : '存相册'}</span>
              </button>
            )}
            <button type="button" onClick={ov.openExportSelection} className={`${BAR_BTN} text-[var(--lumina-accent-text)]`}>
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
            <button type="button" disabled={batchBusy} onClick={() => void sel.handleBatchAction('restore')} className={`${BAR_BTN} text-[var(--lumina-accent-text)] disabled:opacity-50`}>
              {batchBusy ? <Loader2 className="w-5 h-5 motion-safe:animate-spin" /> : <RotateCcw className="w-5 h-5" />}<span>{batchBusy ? '处理中' : '恢复到相册'}</span>
            </button>
            {catalog.isAdmin && (
              <button type="button" disabled={batchBusy} onClick={ov.requestPurgeSelected} className={`${BAR_BTN} text-rose-600 dark:text-rose-400 disabled:opacity-50`}>
                <Trash2 className="w-5 h-5" /><span>移入废纸篓</span>
              </button>
            )}
          </>
        ) : (
          <SelectionActions />
        )}
      </div>

      {sheet && (
        <div className="fixed inset-0 z-45 safe-dialog bg-black/50 backdrop-blur-xs flex flex-col items-center justify-end sm:justify-center" onClick={() => { if (!batchBusy) setSheet(null); }}>
          <div
            ref={sheetModalRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="批量操作面板"
            onClick={(e) => e.stopPropagation()}
            style={sheetDragY > 0 ? { transform: `translateY(${sheetDragY}px)` } : undefined}
            className={`w-full sm:max-w-lg rounded-t-3xl sm:rounded-3xl bg-[var(--lumina-surface)] border-t border-[var(--lumina-border)] max-h-[min(85dvh,100%)] flex flex-col overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0 shadow-2xl ${sheetDragY > 0 ? '' : 'transition-transform duration-150'}`}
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
                    : sheet === 'album' ? `加入精选集 · ${selectedCount} 项`
                    : sheet === 'tag' ? `整理标签 · ${selectedCount} 项`
                    : sheet === 'organize' ? `整理已选 ${selectedCount} 项`
                    : `更多操作（已选 ${selectedCount} 项）`}
                </div>
                <button type="button" disabled={batchBusy} onClick={() => setSheet(null)} aria-label="关闭操作面板" className="size-10 grid place-items-center rounded-full hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="overflow-y-auto p-4 space-y-4 text-xs">
              {sheet === 'album' && <CollectionPicker close={() => setSheet(null)} />}
              {sheet === 'move' && <MovePicker variant="sheet" close={() => setSheet(null)} />}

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

                  {!catalog.privateSession && !nav.isViewingLockedFolder && (
                    <button type="button" onClick={() => { setSheet(null); ov.setToolDialog({ kind: 'addSelection' }); }}
                      className="flex items-center justify-center gap-2 w-full min-h-11 rounded-xl bg-[var(--lumina-accent-soft)] text-[var(--lumina-accent-text)] font-medium border border-[var(--lumina-accent-border)]">
                      <HeartHandshake className="size-4" />加入家庭相册
                    </button>
                  )}

                </>
              )}
              {(sheet === 'tag' || sheet === 'organize') && catalog.canEdit && (
                <div className="space-y-2">
                  {sheet === 'organize' && <div className="text-[11px] font-medium text-zinc-500 flex items-center gap-1"><Tag className="w-3.5 h-3.5 text-emerald-500" />批量标签</div>}
                  <TagPickerContent variant="sheet" tags={catalog.tags} tagSpacesSupported={catalog.tagSpacesSupported}
                    onApplyTag={(action, edit) => { setSheet(null); void sel.handleBatchAction(action, edit); }} />
                </div>
              )}

              {sheet === 'more' && (
                <div className="grid grid-cols-1 gap-2 text-sm">
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">相册整理</p>
                  <button type="button" className={MORE_BTN} onClick={() => setSheet('organize')}><Sparkles className="size-4" />评分、标签、整理状态{nav.isViewingLockedFolder || catalog.privateSession ? '' : '与家庭相册'}</button>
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
                  <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">磁盘原件</p>
                  <button type="button" className={MORE_BTN} onClick={() => setSheet('move')}><FolderInput className="size-4" />移动或复制原件到目录</button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
