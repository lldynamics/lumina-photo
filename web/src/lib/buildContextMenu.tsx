import type React from 'react';
import {
  CalendarClock, Columns2, Copy, Crop, Download, Eye, Film, FolderArchive, FolderInput,
  FolderPlus, Heart, Lock, Pencil, RotateCcw, RotateCw, Share2, Star, Tag, Trash2, Upload,
} from 'lucide-react';
import type { ContextMenuEntry } from '../components/ContextMenu';
import type { ExportTarget } from '../components/ExportModal';
import { api } from './api';
import { mediaLiveBundleUrl, mediaLiveVideoUrl, mediaOriginalUrl } from './format';
import type { BatchEditOptions } from './tagEdits';
import type { ActiveFolderSelection, BatchActionType, MediaItem, NavSection } from './types';

export type AppContextMenuState =
  | {
      kind: 'folder'; x: number; y: number; libraryId: number; folderPath: string;
      name: string; isRoot: boolean; isEffectiveLocked?: boolean; isUnlocked?: boolean;
    }
  | { kind: 'media'; x: number; y: number; item: MediaItem; targetIds: number[]; orderedItems: MediaItem[] };

export type AppFolderPickerState =
  | { kind: 'moveMedia'; mediaIds: number[]; title: string }
  | { kind: 'copyMedia'; mediaIds: number[]; title: string }
  | { kind: 'moveFolder'; libraryId: number; folderPath: string; name: string };

export type AppShareTarget =
  | { shareType: 'album'; albumId: number; defaultTitle: string }
  | { shareType: 'folder'; libraryId: number; folderPath: string; defaultTitle: string }
  | { shareType: 'selection'; mediaIds: number[]; defaultTitle: string };

export interface BuildContextMenuArgs {
  contextMenu: AppContextMenuState | null;
  section: NavSection;
  canEdit: boolean;
  isAdmin: boolean;
  onCloseMenu: () => void;
  onOpenExport: (target: ExportTarget) => void;
  onOpenShare: (target: AppShareTarget) => void;
  onOpenImport: (target: ActiveFolderSelection) => void;
  onTriggerSidebarCreate: (libraryId: number, parentPath: string) => void;
  onTriggerSidebarRename: (libraryId: number, folderPath: string, currentName: string) => void;
  onOpenFolderPicker: (state: AppFolderPickerState) => void;
  onOpenFolderPrivacy?: (libraryId: number, folderPath: string) => void;
  onSelectFolderAlbum?: (libraryId: number, folderPath: string) => void;
  onDeleteFolderAlbum: (libraryId: number, folderPath: string) => void;
  onRunBatch: (ids: number[], action: BatchActionType, extra?: BatchEditOptions) => Promise<void>;
  onOpenTags: (ids: number[]) => void;
  onRequestPurge: (ids: number[]) => void;
  onOpenLightbox: (item: MediaItem, orderedItems: MediaItem[]) => void;
  onOpenLightboxCrop?: (item: MediaItem, orderedItems: MediaItem[]) => void;
  onOpenCompare: (ids: number[]) => void;
  onOpenBatchDate: (ids: number[], sample: MediaItem) => void;
  onPatchRotated: (updated: MediaItem) => void;
  onNotify: (msg: string) => void;
  isSelectionInLockedFolder?: boolean;
}

const DIVIDER: ContextMenuEntry = { type: 'divider' };

function itemEntry(
  label: string, icon: React.ReactNode, onClick: () => void, extra?: { danger?: boolean; shortcut?: string },
): ContextMenuEntry {
  return { type: 'item', label, icon, onClick, ...extra };
}

function triggerDownload(href: string, download?: string): void {
  const a = document.createElement('a');
  a.href = href;
  if (download) a.download = download;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

function buildSingleDownloadEntries(item: MediaItem): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = [];
  if (item.hasLivePhoto) {
    out.push(
      itemEntry('打包下载实况套装 (.zip)', <FolderArchive className="w-3.5 h-3.5 text-amber-500" />, () =>
        triggerDownload(mediaLiveBundleUrl(item.id)),
      ),
      itemEntry('仅下载实况视频 (.mov)', <Film className="w-3.5 h-3.5 text-emerald-500" />, () =>
        triggerDownload(mediaLiveVideoUrl(item.id, undefined, { download: true, versionMs: item.mtimeMs })),
      ),
    );
  }
  out.push(
    itemEntry(item.hasLivePhoto ? '仅下载静态原图' : '下载原文件', <Download className="w-3.5 h-3.5 text-zinc-500" />, () =>
      triggerDownload(mediaOriginalUrl(item.id, true, undefined, item.mtimeMs), item.filename),
    ),
  );
  return out;
}

function makeRotateEntry(
  item: MediaItem, degrees: 90 | 270, label: string, icon: React.ReactNode,
  onPatchRotated: (updated: MediaItem) => void, onNotify: (msg: string) => void,
): ContextMenuEntry {
  const dir = degrees === 90 ? '顺时针' : '逆时针';
  return itemEntry(label, icon, async () => {
    try {
      const res = await api.rotateMedia(item.id, degrees);
      onPatchRotated(res.media);
      onNotify(`已${dir}旋转 90°，原片已保存至同目录 ${res.originalBackup}`);
    } catch (err) { onNotify((err as Error).message); }
  });
}

function buildFolderMenu(
  ctx: Extract<AppContextMenuState, { kind: 'folder' }>, args: BuildContextMenuArgs,
): { header: string; entries: ContextMenuEntry[] } | null {
  const header = ctx.isRoot ? `图库：${ctx.name}` : `相册：${ctx.name}`;
  const privacyEntry = args.isAdmin && args.onOpenFolderPrivacy
    ? itemEntry('相册访问锁与显示范围…', <Lock className="w-3.5 h-3.5 text-amber-500" />, () => args.onOpenFolderPrivacy!(ctx.libraryId, ctx.folderPath))
    : null;

  if (ctx.isEffectiveLocked && !ctx.isUnlocked) {
    const sealed: ContextMenuEntry[] = [];
    if (args.onSelectFolderAlbum) {
      sealed.push(itemEntry('输入密码解锁此文件夹...', <Lock className="w-3.5 h-3.5 text-amber-500" />, () => args.onSelectFolderAlbum!(ctx.libraryId, ctx.folderPath)));
    }
    if (privacyEntry) {
      if (sealed.length) sealed.push(DIVIDER);
      sealed.push(privacyEntry);
    }
    return sealed.length ? { header, entries: sealed } : null;
  }

  const exportEntry = itemEntry('导出此相册文件夹...', <Download className="w-3.5 h-3.5 text-indigo-500" />, () =>
    args.onOpenExport({
      label: `相册文件夹：${ctx.folderPath || ctx.name}`, scope: 'folder',
      libraryId: ctx.libraryId, folderPath: ctx.folderPath, includeSubfolders: true, defaultZipName: ctx.name,
    }),
  );
  if (!args.canEdit) return { header, entries: [exportEntry] };

  const entries: ContextMenuEntry[] = [
    itemEntry('新建子文件夹（支持 / 多级）', <FolderPlus className="w-3.5 h-3.5 text-blue-500" />, () => args.onTriggerSidebarCreate(ctx.libraryId, ctx.folderPath)),
    itemEntry('导入照片到此文件夹（查重）', <Upload className="w-3.5 h-3.5 text-blue-500" />, () => args.onOpenImport({ libraryId: ctx.libraryId, folderPath: ctx.folderPath })),
  ];
  if (!ctx.isRoot) {
    entries.push(
      itemEntry('重命名', <Pencil className="w-3.5 h-3.5 text-zinc-500" />, () => args.onTriggerSidebarRename(ctx.libraryId, ctx.folderPath, ctx.name)),
      itemEntry('移动到其他文件夹...', <FolderInput className="w-3.5 h-3.5 text-indigo-500" />, () =>
        args.onOpenFolderPicker({ kind: 'moveFolder', libraryId: ctx.libraryId, folderPath: ctx.folderPath, name: ctx.name }),
      ),
    );
  }
  if (privacyEntry) entries.push(DIVIDER, privacyEntry);
  entries.push(DIVIDER, exportEntry);
  if (!ctx.isEffectiveLocked) {
    entries.push(
      itemEntry('局域网分享此相册...', <Share2 className="w-3.5 h-3.5 text-emerald-500" />, () =>
        args.onOpenShare({ shareType: 'folder', libraryId: ctx.libraryId, folderPath: ctx.folderPath, defaultTitle: ctx.name }),
      ),
    );
  }
  if (!ctx.isRoot) {
    entries.push(DIVIDER, itemEntry('删除相册文件夹', <Trash2 className="w-3.5 h-3.5" />, () => args.onDeleteFolderAlbum(ctx.libraryId, ctx.folderPath), { danger: true }));
  }
  return { header, entries };
}

export function buildContextMenuView(args: BuildContextMenuArgs): { header: string; entries: ContextMenuEntry[] } | null {
  const { contextMenu, section, canEdit, isAdmin, isSelectionInLockedFolder = false } = args;
  if (!contextMenu) return null;
  if (contextMenu.kind === 'folder') return buildFolderMenu(contextMenu, args);

  const { item, targetIds, orderedItems } = contextMenu;
  const isMulti = targetIds.length > 1;
  const header = isMulti ? `已选 ${targetIds.length} 项` : item.filename;

  if (section === 'trash') {
    if (!canEdit) return null;
    const entries: ContextMenuEntry[] = [
      itemEntry(isMulti ? `恢复选中的 ${targetIds.length} 项` : '恢复到相册', <RotateCcw className="w-3.5 h-3.5 text-emerald-500" />, () => void args.onRunBatch(targetIds, 'restore')),
    ];
    if (isAdmin) {
      entries.push(DIVIDER, itemEntry('彻底移入系统废纸篓...', <Trash2 className="w-3.5 h-3.5" />, () => args.onRequestPurge(targetIds), { danger: true }));
    }
    return { header, entries };
  }

  const entries: ContextMenuEntry[] = [];
  if (!isMulti) {
    entries.push(itemEntry(item.mediaType === 'video' ? '播放视频' : '查看大图', <Eye className="w-3.5 h-3.5 text-zinc-500" />, () => args.onOpenLightbox(item, orderedItems)));
  }

  const compareEntry = targetIds.length >= 2 && targetIds.length <= 4
    ? itemEntry(`并排放大对比 (${targetIds.length} 张)...`, <Columns2 className="w-3.5 h-3.5 text-blue-500" />, () => args.onOpenCompare(targetIds))
    : null;
  const exportEntry = itemEntry(isMulti ? `导出选中的 ${targetIds.length} 项...` : '导出...', <Download className="w-3.5 h-3.5 text-indigo-500" />, () =>
    args.onOpenExport({
      label: isMulti ? `已选中的 ${targetIds.length} 项照片/视频` : item.filename, scope: 'selection',
      mediaIds: targetIds, defaultZipName: isMulti ? `精选导出_${targetIds.length}项` : item.filename.replace(/\.[^.]+$/, ''),
    }),
  );

  if (!canEdit) {
    if (compareEntry) entries.push(compareEntry);
    entries.push(exportEntry);
    if (!isMulti) entries.push(...buildSingleDownloadEntries(item));
    return { header, entries };
  }

  entries.push(
    itemEntry('移动到相册文件夹...', <FolderInput className="w-3.5 h-3.5 text-blue-500" />, () =>
      args.onOpenFolderPicker({ kind: 'moveMedia', mediaIds: targetIds, title: isMulti ? `移动 ${targetIds.length} 项到相册文件夹` : `移动「${item.filename}」到相册文件夹` }),
    ),
    itemEntry('复制到相册文件夹...', <Copy className="w-3.5 h-3.5 text-zinc-500" />, () =>
      args.onOpenFolderPicker({ kind: 'copyMedia', mediaIds: targetIds, title: isMulti ? `复制 ${targetIds.length} 项到相册文件夹` : `复制「${item.filename}」到相册文件夹` }),
    ),
    DIVIDER,
    itemEntry(
      !isMulti && item.isFavorite ? '取消收藏' : '收藏',
      <Heart className={`w-3.5 h-3.5 ${!isMulti && item.isFavorite ? 'text-rose-500 fill-rose-500' : 'text-rose-500'}`} />,
      () => void args.onRunBatch(targetIds, !isMulti && item.isFavorite ? 'unfavorite' : 'favorite'),
      { shortcut: 'F' },
    ),
    {
      type: 'custom', key: 'quick-rate',
      render: () => (
        <div className="px-3 py-1.5 flex items-center justify-between gap-2">
          <span className="text-[11px] text-zinc-400">快速评分</span>
          <div className="flex items-center gap-0.5">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star} type="button" role="menuitem" tabIndex={-1} aria-label={`评分 ${star} 星`} title={`${star} 星`} className="p-0.5 hover:scale-110 transition-transform"
                onClick={() => { args.onCloseMenu(); void args.onRunBatch(targetIds, 'rate', { rating: !isMulti && item.rating === star ? 0 : star }); }}
              >
                <Star className={`w-3.5 h-3.5 ${!isMulti && star <= item.rating ? 'text-amber-400 fill-amber-400' : 'text-zinc-400'}`} />
              </button>
            ))}
          </div>
        </div>
      ),
    },
    itemEntry('添加或移除标签...', <Tag className="w-3.5 h-3.5 text-emerald-500" />, () => args.onOpenTags(targetIds)),
    itemEntry('修正拍摄时间 / 地点...', <CalendarClock className="w-3.5 h-3.5 text-sky-500" />, () => args.onOpenBatchDate(targetIds, item)),
  );

  if (compareEntry) entries.push(compareEntry);
  if (!isMulti && item.mediaType === 'photo') {
    entries.push(itemEntry('裁剪与翻转...', <Crop className="w-3.5 h-3.5 text-sky-500" />, () => (args.onOpenLightboxCrop ?? args.onOpenLightbox)(item, orderedItems), { shortcut: 'C' }));
    if (!item.hasLivePhoto) {
      entries.push(
        makeRotateEntry(item, 90, '顺时针旋转 90°', <RotateCw className="w-3.5 h-3.5 text-indigo-500" />, args.onPatchRotated, args.onNotify),
        makeRotateEntry(item, 270, '逆时针旋转 90°', <RotateCcw className="w-3.5 h-3.5 text-indigo-500" />, args.onPatchRotated, args.onNotify),
      );
    }
  }

  entries.push(DIVIDER, exportEntry);
  if (!isSelectionInLockedFolder) {
    entries.push(
      itemEntry('局域网分享...', <Share2 className="w-3.5 h-3.5 text-emerald-500" />, () =>
        args.onOpenShare({ shareType: 'selection', mediaIds: targetIds, defaultTitle: isMulti ? `精选照片分享 (${targetIds.length}项)` : item.filename }),
      ),
    );
  }
  if (!isMulti) entries.push(...buildSingleDownloadEntries(item));
  entries.push(
    DIVIDER,
    itemEntry(isMulti ? `移入回收站 (${targetIds.length} 项)` : '移入回收站', <Trash2 className="w-3.5 h-3.5" />, () => void args.onRunBatch(targetIds, 'trash'), { danger: true, shortcut: 'X' }),
  );
  return { header, entries };
}
