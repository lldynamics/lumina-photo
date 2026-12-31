import { useSessionProofVersion } from '../hooks/useSessionProofVersion';
import { debugFallback } from '../lib/debug';
import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronRight, Download, EyeOff, Folder, FolderPlus, Layers, Lock, Share2, ShieldCheck, Unlock,
} from 'lucide-react';
import { useCatalog, useFolderPrivacyWrite } from '../context/CatalogContext';
import { useNavigationWithCount } from '../context/NavigationContext';
import { useOverlayActions } from '../context/OverlayContext';
import { useSelectionActions } from '../context/SelectionContext';
import { mediaThumbSmUrl } from '../lib/format';
import { MemoriesStrip } from './MemoriesStrip';

const HEADER_BTN =
  'px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1';

export const FolderAlbumHeader: React.FC = () => {
  useSessionProofVersion();
  const catalog = useCatalog();
  const privacy = useFolderPrivacyWrite();
  const nav = useNavigationWithCount();
  const { setInboxHeaderHidden } = nav;
  const sel = useSelectionActions();
  const ov = useOverlayActions();

  const inboxCard = useRef<HTMLDivElement>(null);
  const showTriage = nav.section === 'inbox' && catalog.canEdit;
  useEffect(() => {
    const card = inboxCard.current;
    if (!showTriage || !card || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      setInboxHeaderHidden(!entry.isIntersecting && entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0));
    }, { root: card.closest('[data-scroll-container]') });
    observer.observe(card);
    return () => { observer.disconnect(); setInboxHeaderHidden(false); };
  }, [showTriage, setInboxHeaderHidden]);

  const [dropChildKey, setDropChildKey] = useState<string | null>(null);
  const [creatingChildInline, setCreatingChildInline] = useState(false);
  const [childInlineName, setChildInlineName] = useState('');
  const [creatingChildBusy, setCreatingChildBusy] = useState(false);

  const activeFolderKey = nav.section === 'folderAlbum' && nav.activeFolder
    ? `${nav.activeFolder.libraryId}::${nav.activeFolder.folderPath}`
    : null;
  useEffect(() => {
    setCreatingChildInline(false);
    setChildInlineName('');
    setCreatingChildBusy(false);
  }, [activeFolderKey]);

  if (nav.section === 'all' && !nav.hasFilters && catalog.memories.length > 0) {
    return (
      <MemoriesStrip
        memories={catalog.memories}
        isNearbyFallback={catalog.memoriesFallback}
        onOpenLightbox={(item, list) => ov.openLightbox(item, list, { boundary: false })}
      />
    );
  }

  if (showTriage) {
    return (
      <div ref={inboxCard} className="pt-3 pb-2">
        <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface-muted)]/85 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="text-sm font-medium flex items-center gap-1.5"><Layers className="size-4 text-[var(--lumina-accent-text)]" />左滑待删 · 上滑收藏 · 右滑保留</div>
            <p className="text-xs text-zinc-600 dark:text-zinc-300">待删只做标记，复核后才会移入回收站。</p>
          </div>
          <button type="button" onClick={() => ov.setTriageOpen(true)}
            className="max-sm:w-full px-4 min-h-11 rounded-xl bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white text-sm font-medium shadow-xs transition-colors">
            {nav.totalCount ? '开始快速挑片（' + nav.totalCount.toLocaleString() + ' 项）' : '查看挑片进度'}
          </button>
        </div>
      </div>
    );
  }

  if (nav.section === 'album' && nav.currentAlbumNode) {
    const album = nav.currentAlbumNode;
    return (
      <div className="pt-4 pb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-zinc-500">虚拟精选集不改变硬盘原文件目录，可随时从左侧拖拽照片加入</div>
        <div className="flex items-center gap-1.5 text-xs">
          <button type="button" onClick={ov.openExportForCurrentView} className={HEADER_BTN}>
            <Download className="w-3.5 h-3.5 text-indigo-500" />导出此精选集
          </button>
          {catalog.canShareAlbum && (
            <button type="button" onClick={() => ov.openShareAlbum(album.id, album.name)} className={HEADER_BTN}>
              <Share2 className="w-3.5 h-3.5 text-emerald-500" />局域网分享
            </button>
          )}
        </div>
      </div>
    );
  }

  const af = nav.activeFolder;
  if (nav.section !== 'folderAlbum' || !af) return null;

  const folderNode = nav.currentFolderInfo?.node ?? null;
  const libTree = catalog.folderTrees.find((t) => t.libraryId === af.libraryId);
  const childNodes = af.folderPath ? (folderNode?.children ?? []) : (libTree?.children ?? []);
  const segments = af.folderPath ? af.folderPath.split('/') : [];

  const activeLocked = af.folderPath ? Boolean(folderNode?.effectiveLocked) : Boolean(libTree?.isLocked);
  const activeUnlocked = af.folderPath ? Boolean(folderNode?.isUnlocked) : Boolean(libTree?.isUnlocked);
  const activeExcluded = af.folderPath ? Boolean(folderNode?.effectiveExcluded) : Boolean(libTree?.isExcluded || libTree?.isLocked);
  const allPhotosOnly = af.folderPath ? folderNode?.effectiveAllPhotosOnly : libTree?.exclusionScope === 'allPhotos';

  return (
    <div className="@container pt-4 pb-2 space-y-3">
      {activeLocked && activeUnlocked ? (
        <div className="rounded-xl border border-amber-200/80 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/30 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-amber-800 dark:text-amber-200">
            <Unlock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>隐私文件夹已解锁（仅在此目录内可见，不会出现在全部照片、搜索、地图或回忆中）</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button" disabled={privacy.busy} onClick={() => void ov.handleLockFolder(af.libraryId, af.folderPath)}
              className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-medium flex items-center gap-1"
            >
              <Lock className="w-3 h-3" />立即上锁
            </button>
            {catalog.isAdmin && (
              <button
                type="button" disabled={privacy.busy} onClick={() => ov.openFolderPrivacy(af.libraryId, af.folderPath)}
                className="px-2.5 py-1 rounded-lg border border-amber-300 dark:border-amber-600/50 text-amber-800 dark:text-amber-200 hover:bg-amber-100/70 dark:hover:bg-amber-900/40 font-medium"
              >
                访问锁设置
              </button>
            )}
          </div>
        </div>
      ) : (activeExcluded || allPhotosOnly) && !activeLocked ? (
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-700/80 bg-zinc-50 dark:bg-zinc-900/70 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
            <EyeOff className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
            <span>{activeExcluded
              ? '此文件夹已设为「排除显示」，不会出现在全部照片、收件箱、搜索、回忆、地图与人物/AI 中'
              : '此文件夹仅在「全部照片」中隐藏，搜索和其他页面照常显示。'}</span>
          </div>
          {catalog.isAdmin && (
            <button
              type="button" onClick={() => ov.openFolderPrivacy(af.libraryId, af.folderPath)}
              className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium text-zinc-700 dark:text-zinc-200"
            >
              修改设置
            </button>
          )}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 max-w-full text-xs text-zinc-600 dark:text-zinc-300 bg-[var(--lumina-surface-muted)] px-3 py-2 rounded-xl">
          <button type="button" onClick={() => nav.setActiveFolder({ libraryId: af.libraryId, folderPath: '' })} className="hover:text-[var(--lumina-accent-text)] font-medium text-left wrap-anywhere transition-colors">
            {libTree?.libraryName ?? '根目录'}
          </button>
          {segments.map((seg, idx) => {
            const target = segments.slice(0, idx + 1).join('/');
            return (
              <span key={target} className="inline-flex items-center gap-1 max-w-full">
                <ChevronRight className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
                <button
                  type="button" onClick={() => nav.setActiveFolder({ libraryId: af.libraryId, folderPath: target })}
                  className={`text-left wrap-anywhere hover:text-[var(--lumina-accent-text)] transition-colors ${idx === segments.length - 1 ? 'font-semibold text-zinc-900 dark:text-white' : ''}`}
                >
                  {seg}
                </button>
              </span>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {catalog.isAdmin && (
            <button
              type="button" onClick={() => ov.openFolderPrivacy(af.libraryId, af.folderPath)}
              title="管理相册访问锁与显示范围"
              className={`px-2.5 py-1.5 rounded-xl border flex items-center gap-1 transition-colors ${
                activeLocked ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-300'
                  : activeExcluded ? 'border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-200'
                  : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              {activeLocked ? <ShieldCheck className="w-3.5 h-3.5 text-amber-500" />
                : activeExcluded ? <EyeOff className="w-3.5 h-3.5 text-zinc-500" />
                : <Lock className="w-3.5 h-3.5 text-amber-500" />}
              访问锁与显示范围
            </button>
          )}
          {catalog.canEdit && (
            <button type="button" onClick={() => { setCreatingChildInline((v) => !v); setChildInlineName(''); }} className={HEADER_BTN}>
              <FolderPlus className="w-3.5 h-3.5 text-[var(--lumina-accent-text)]" />新建子相册
            </button>
          )}
          <button type="button" onClick={ov.openExportForCurrentView} className={HEADER_BTN}>
            <Download className="w-3.5 h-3.5 text-indigo-500" />导出此相册
          </button>
          {catalog.canEdit && !activeLocked && (
            <button type="button" onClick={() => ov.openShareFolder(af.libraryId, af.folderPath, nav.sectionTitle)} className={HEADER_BTN}>
              <Share2 className="w-3.5 h-3.5 text-emerald-500" />局域网分享
            </button>
          )}
        </div>
      </div>

      {creatingChildInline && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (creatingChildBusy) return;
            const name = childInlineName.trim();
            if (!name) return;
            setCreatingChildBusy(true);
            try {
              const created = await catalog.createFolderAlbum(af.libraryId, af.folderPath, name);
              if (created) {
                setCreatingChildInline(false);
                setChildInlineName('');
              }
            } finally {
              setCreatingChildBusy(false);
            }
          }}
          className="flex items-center gap-2 max-w-sm"
        >
          <input
            autoFocus disabled={creatingChildBusy} value={childInlineName} onChange={(e) => setChildInlineName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !creatingChildBusy) {
                e.preventDefault();
                e.stopPropagation();
                setCreatingChildInline(false);
                setChildInlineName('');
              }
            }}
            placeholder="输入名称或路径，如 日本/京都"
            className="flex-1 min-w-0 px-3 py-1.5 rounded-xl text-xs border border-[var(--lumina-accent)] bg-[var(--lumina-surface)] outline-none disabled:opacity-60"
          />
          <button type="submit" disabled={creatingChildBusy} className="px-3 py-1.5 rounded-xl text-xs bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white disabled:opacity-60 transition-colors">创建</button>
        </form>
      )}

      {childNodes.length > 0 && (
        <div className="grid grid-cols-2 @min-[29rem]:grid-cols-3 @min-[38rem]:grid-cols-4 @min-[58rem]:grid-cols-6 gap-3 pt-1">
          {childNodes.map((c) => {
            const cKey = `${c.libraryId}::${c.folderPath}`;
            const sealed = Boolean(c.effectiveLocked && !c.isUnlocked);
            return (
              <button
                key={cKey} type="button"
                data-import-folder={cKey}
                data-import-locked={sealed}
                onDragOver={(e) => {
                  if (catalog.canEdit && !sealed && e.dataTransfer.types.includes('application/x-lumina-media-ids')) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dropChildKey !== cKey) setDropChildKey(cKey);
                  }
                }}
                onDragLeave={() => { if (dropChildKey === cKey) setDropChildKey(null); }}
                onDrop={async (e) => {
                  e.preventDefault();
                  setDropChildKey(null);
                  if (sealed) return;
                  const raw = e.dataTransfer.getData('application/x-lumina-media-ids');
                  if (!raw) return;
                  try {
                    const ids = JSON.parse(raw);
                    if (Array.isArray(ids) && ids.length > 0) await sel.moveMediaToFolder(ids as number[], c.libraryId, c.folderPath, 'move');
                  } catch { debugFallback('FolderAlbumHeader.dropMedia'); }
                }}
                onClick={() => nav.setActiveFolder({ libraryId: c.libraryId, folderPath: c.folderPath })}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  ov.handleContextMenuFolder(e, { libraryId: c.libraryId, folderPath: c.folderPath, name: c.name, isRoot: false });
                }}
                className={`group text-left rounded-2xl overflow-hidden border transition-all duration-200 shadow-2xs hover:shadow-md hover:-translate-y-0.5 ${
                  dropChildKey === cKey
                    ? 'border-[var(--lumina-accent)] ring-2 ring-[var(--lumina-accent)] bg-[var(--lumina-accent-soft)]'
                    : 'border-[var(--lumina-border)] bg-[var(--lumina-surface)] hover:border-teal-500/50'
                }`}
              >
                <div className="aspect-[4/3] bg-zinc-100 dark:bg-zinc-800 overflow-hidden relative">
                  {sealed ? (
                    <div className="w-full h-full flex flex-col items-center justify-center gap-1 bg-zinc-900/90 text-amber-400">
                      <Lock className="w-7 h-7" />
                      <span className="text-[10px] text-amber-300/90 font-medium">已上锁</span>
                    </div>
                  ) : c.coverMediaId ? (
                    <>
                      <img src={mediaThumbSmUrl(c.coverMediaId)} alt={c.name} loading="lazy" className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 ease-out" />
                      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/45 to-transparent" />
                    </>
                  ) : (
                    <div className="w-full h-full flex items-center justify-center"><Folder className="w-8 h-8 text-zinc-400" /></div>
                  )}
                  {c.effectiveLocked && c.isUnlocked ? (
                    <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-emerald-600/90 backdrop-blur-xs text-white text-[10px] inline-flex items-center gap-0.5">
                      <Unlock className="w-2.5 h-2.5" />已解锁
                    </span>
                  ) : c.effectiveExcluded && !c.effectiveLocked ? (
                    <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-zinc-900/75 backdrop-blur-xs text-zinc-200 text-[10px] inline-flex items-center gap-0.5">
                      <EyeOff className="w-2.5 h-2.5" />已排除
                    </span>
                  ) : null}
                  {!sealed && (
                    <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded-md bg-black/55 backdrop-blur-xs text-white text-[10px] tabular-nums">{c.totalCount}</span>
                  )}
                </div>
                <div className="px-2.5 py-2 flex items-center gap-1.5">
                  {c.effectiveLocked ? (
                    <Lock className={`w-3.5 h-3.5 shrink-0 ${c.isUnlocked ? 'text-emerald-500' : 'text-amber-500'}`} />
                  ) : c.effectiveExcluded ? (
                    <EyeOff className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  ) : (
                    <Folder className="w-3.5 h-3.5 text-[var(--lumina-accent-text)] shrink-0" />
                  )}
                  <span className="text-xs font-medium truncate">{c.name}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
