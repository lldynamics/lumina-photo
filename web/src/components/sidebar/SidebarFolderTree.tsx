import { debugFallback } from '../../lib/debug';
import React, { useEffect, useState } from 'react';
import {
  ChevronDown, ChevronRight, Download, EyeOff, Folder, FolderOpen,
  FolderPlus, HardDrive, Lock, Pencil, Plus, Share2, Trash2, Unlock,
} from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import { useOverlay } from '../../context/OverlayContext';
import { useSelectionActions } from '../../context/SelectionContext';
import type { FolderAlbumNode } from '../../lib/types';
import { PinAction } from './SidebarPins';
import { SidebarMenu, SidebarActionButton, SidebarInlineForm } from './SidebarInlineForm';

function renderFolderIcon(isLocked?: boolean, isUnlocked?: boolean, isRoot?: boolean, isOpen?: boolean) {
  if (isLocked) {
    return isUnlocked
      ? <Unlock className="w-3.5 h-3.5 text-emerald-500 shrink-0" aria-label={isRoot ? undefined : '已解锁隐私文件夹'} />
      : <Lock className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-label={isRoot ? undefined : '已启用相册访问锁'} />;
  }
  if (isRoot) return <HardDrive className="w-3.5 h-3.5 text-zinc-500 shrink-0" />;
  return isOpen
    ? <FolderOpen className="w-3.5 h-3.5 text-[var(--lumina-accent-text)] shrink-0" />
    : <Folder className="w-3.5 h-3.5 text-teal-600/80 dark:text-teal-400/80 shrink-0" />;
}

export const SidebarFolderTree: React.FC = React.memo(() => {
  const { folderTrees, canEdit, isAdmin, createFolderAlbum } = useCatalog();
  const createRoot = folderTrees.find(tree => !tree.isLocked || tree.isUnlocked);
  const nav = useNavigation();
  const sel = useSelectionActions();
  const ov = useOverlay();

  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [creatingTarget, setCreatingTarget] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  useEffect(() => {
    const t = ov.sidebarCreateTrigger;
    if (!t) return;
    setCreatingTarget(`${t.libraryId}::${t.parentPath}`);
    setNewFolderName('');
    setRenamingKey(null);
    if (t.parentPath) {
      setExpandedFolders((prev) => {
        const next = new Set(prev);
        const parts = t.parentPath.split('/');
        for (let i = 1; i <= parts.length; i++) next.add(`${t.libraryId}::${parts.slice(0, i).join('/')}`);
        return next;
      });
    }
  }, [ov.sidebarCreateTrigger]);

  useEffect(() => {
    const t = ov.sidebarRenameTrigger;
    if (!t) return;
    setRenamingKey(`${t.libraryId}::${t.folderPath}`);
    setRenameDraft(t.currentName);
    setCreatingTarget(null);
  }, [ov.sidebarRenameTrigger]);

  const toggleExpand = (key: string) =>
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });

  const handleDrop = async (e: React.DragEvent, libraryId: number, folderPath: string) => {
    e.preventDefault();
    setDragOverKey(null);
    const folderPayload = e.dataTransfer.getData('application/x-lumina-folder');
    if (folderPayload) {
      try {
        const src = JSON.parse(folderPayload) as { libraryId: number; folderPath: string };
        if (src.libraryId && src.folderPath && !(src.libraryId === libraryId && src.folderPath === folderPath)) {
          await nav.moveFolderAlbum(src.libraryId, src.folderPath, libraryId, folderPath);
          setExpandedFolders((prev) => new Set(prev).add(`${libraryId}::${folderPath}`));
        }
      } catch { debugFallback('SidebarFolderTree.dropFolder'); }
      return;
    }
    const raw = e.dataTransfer.getData('application/x-lumina-media-ids');
    if (!raw) return;
    try {
      const ids = JSON.parse(raw) as number[];
      if (Array.isArray(ids) && ids.length > 0) await sel.moveMediaToFolder(ids, libraryId, folderPath, 'move');
    } catch { debugFallback('SidebarFolderTree.dropMedia'); }
  };

  const submitCreate = async (e: React.FormEvent, libraryId: number, parentPath: string) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;
    const createdPath = await createFolderAlbum(libraryId, parentPath, name);
    if (createdPath) {
      setExpandedFolders((prev) => {
        const next = new Set(prev).add(`${libraryId}::${parentPath}`);
        const parts = createdPath.split('/');
        for (let i = 1; i < parts.length; i++) next.add(`${libraryId}::${parts.slice(0, i).join('/')}`);
        return next;
      });
    }
    setNewFolderName('');
    setCreatingTarget(null);
  };

  const renderRow = (opts: {
    libraryId: number; folderPath: string; name: string; isRoot: boolean;
    isLocked?: boolean; isUnlocked?: boolean; isExcluded?: boolean; allPhotosOnly?: boolean;
    totalCount: number; hasChildren?: boolean; isExpanded?: boolean; depth?: number;
  }) => {
    const key = `${opts.libraryId}::${opts.folderPath}`;
    const depth = opts.depth ?? 0;
    const sealed = Boolean(opts.isLocked && !opts.isUnlocked);
    const isSelected =
      nav.section === 'folderAlbum' &&
      nav.activeFolder?.libraryId === opts.libraryId &&
      nav.activeFolder?.folderPath === opts.folderPath;

    if (!opts.isRoot && renamingKey === key) {
      return (
        <SidebarInlineForm
          value={renameDraft} onChange={setRenameDraft} accent="blue"
          style={{ paddingLeft: `${10 + depth * 14}px` }}
          onSubmit={async (e) => {
            e.preventDefault();
            if (renameDraft.trim()) await nav.renameFolderAlbum(opts.libraryId, opts.folderPath, renameDraft.trim());
            setRenamingKey(null);
          }}
          onCancel={() => setRenamingKey(null)}
        />
      );
    }

    return (
      <>
        <div
          data-import-folder={key}
          data-import-locked={sealed}
          draggable={!opts.isRoot && canEdit && !sealed}
          onDragStart={!opts.isRoot ? (e) => {
            if (!canEdit || sealed) return e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.setData('application/x-lumina-folder', JSON.stringify({ libraryId: opts.libraryId, folderPath: opts.folderPath }));
            e.dataTransfer.effectAllowed = 'move';
          } : undefined}
          onDragOver={(e) => {
            if (!sealed && canEdit && (e.dataTransfer.types.includes('application/x-lumina-media-ids') ||
              e.dataTransfer.types.includes('application/x-lumina-folder'))) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (dragOverKey !== key) setDragOverKey(key);
            }
          }}
          onDragLeave={() => { if (dragOverKey === key) setDragOverKey(null); }}
          onDrop={(e) => { if (!sealed) void handleDrop(e, opts.libraryId, opts.folderPath); }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            ov.handleContextMenuFolder(e, { libraryId: opts.libraryId, folderPath: opts.folderPath, name: opts.name, isRoot: opts.isRoot });
          }}
          onClick={() => { nav.selectFolderAlbum(opts.libraryId, opts.folderPath); nav.setMobileMenuOpen(false); }}
          style={opts.isRoot ? undefined : { paddingLeft: `${6 + Math.min(depth, 5) * 12}px` }}
          className={`flex items-center min-w-0 ${opts.isRoot ? 'gap-1.5 font-medium' : 'gap-1'} rounded-lg pl-2 pr-1 py-0.5 text-[13px] cursor-pointer transition-colors ${
            dragOverKey === key
              ? 'bg-[var(--lumina-accent-soft)] ring-2 ring-[var(--lumina-accent)] text-[var(--lumina-accent-text)]'
              : isSelected
                ? 'bg-[var(--lumina-accent-soft)] text-[var(--lumina-accent-text)] font-medium'
                : opts.isRoot
                  ? 'text-zinc-800 hover:bg-zinc-200/60 dark:text-zinc-200 dark:hover:bg-zinc-800/70'
                  : 'text-zinc-700 hover:bg-zinc-200/60 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
          }`}
        >
          {!opts.isRoot && (
            <button
              type="button" disabled={!opts.hasChildren} aria-hidden={!opts.hasChildren}
              aria-label={`${opts.isExpanded ? '收起' : '展开'} ${opts.name}`} aria-expanded={opts.isExpanded}
              className={`p-0.5 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-700 ${opts.hasChildren ? 'opacity-80' : 'opacity-0 pointer-events-none'}`}
              onClick={(e) => { e.stopPropagation(); toggleExpand(key); }}
            >
              {opts.isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
          )}
          {renderFolderIcon(opts.isLocked, opts.isUnlocked, opts.isRoot, isSelected || opts.isExpanded)}
          <button type="button" className="truncate min-h-8 min-w-0 flex-1 text-left" title={opts.name} aria-current={isSelected ? 'page' : undefined}>{opts.name}</button>
          {(opts.isExcluded || opts.allPhotosOnly) && !opts.isLocked && (
            <span title={opts.isExcluded ? '已从全部相册与搜索排除' : '仅在「全部照片」中隐藏'} className="shrink-0 text-zinc-400"><EyeOff className="w-3 h-3" /></span>
          )}
          {!sealed && (
            <span className={`text-xs text-zinc-500 dark:text-zinc-400 tabular-nums ${opts.isRoot ? '' : 'mr-0.5'}`}>{opts.totalCount}</span>
          )}
          {(!sealed || isAdmin) && <SidebarMenu name={opts.name}>
            {!opts.isLocked && <PinAction identity={`folder:${key}`} />}
            {isAdmin && (
              <SidebarActionButton title="相册访问锁与显示范围" tone="amber" onClick={() => ov.openFolderPrivacy(opts.libraryId, opts.folderPath)}>
                <Lock className="w-3 h-3" />
              </SidebarActionButton>
            )}
            {!sealed && (
              <>
                {canEdit && (
                  <>
                    <SidebarActionButton title={opts.isRoot ? '在此图库下新建相册文件夹' : '新建子相册'} onClick={() => { setCreatingTarget(key); setNewFolderName(''); }}>
                      <FolderPlus className="w-3 h-3" />
                    </SidebarActionButton>
                    {!opts.isRoot && (
                      <SidebarActionButton title="重命名文件夹" onClick={() => { setRenamingKey(key); setRenameDraft(opts.name); }}>
                        <Pencil className="w-3 h-3" />
                      </SidebarActionButton>
                    )}
                  </>
                )}
                <SidebarActionButton title={opts.isRoot ? '导出整个图库' : '导出此相册'} onClick={() => ov.openExportFolder(opts.libraryId, opts.folderPath, opts.name)}>
                  <Download className="w-3 h-3" />
                </SidebarActionButton>
                {canEdit && !opts.isRoot && (
                  <>
                    {!opts.isLocked && (
                      <SidebarActionButton title="局域网分享此相册" onClick={() => ov.openShareFolder(opts.libraryId, opts.folderPath, opts.name)}>
                        <Share2 className="w-3 h-3" />
                      </SidebarActionButton>
                    )}
                    <SidebarActionButton title="删除相册文件夹" tone="danger" onClick={() => void sel.deleteFolderAlbum(opts.libraryId, opts.folderPath)}>
                      <Trash2 className="w-3 h-3" />
                    </SidebarActionButton>
                  </>
                )}
              </>
            )}
          </SidebarMenu>}
        </div>
        {creatingTarget === key && (
          <SidebarInlineForm
            value={newFolderName} onChange={setNewFolderName} accent="blue"
            placeholder="支持多级路径，如 旅行/日本/京都"
            className={opts.isRoot ? 'flex items-center gap-1 py-1 pl-4 pr-2' : undefined}
            style={opts.isRoot ? undefined : { paddingLeft: `${24 + depth * 14}px` }}
            onSubmit={(e) => void submitCreate(e, opts.libraryId, opts.folderPath)}
            onCancel={() => setCreatingTarget(null)}
          />
        )}
      </>
    );
  };

  const renderFolderNode = (node: FolderAlbumNode, depth: number): React.ReactNode => {
    const key = `${node.libraryId}::${node.folderPath}`;
    const hasChildren = node.children.length > 0;
    const isExpanded = expandedFolders.has(key);
    return (
      <div key={key}>
        {renderRow({
          libraryId: node.libraryId, folderPath: node.folderPath, name: node.name, isRoot: false,
          isLocked: node.effectiveLocked, isUnlocked: node.isUnlocked, isExcluded: node.effectiveExcluded,
          allPhotosOnly: node.effectiveAllPhotosOnly,
          totalCount: node.totalCount, hasChildren, isExpanded, depth,
        })}
        {hasChildren && isExpanded && node.children.map((child) => renderFolderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div>
      <div className="flex items-center justify-between px-2 mb-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">照片目录 · 同步硬盘</span>
        {canEdit && createRoot && (
          <button
            type="button" aria-label="新建相册文件夹" title="新建相册文件夹"
            onClick={() => { setCreatingTarget(`${createRoot.libraryId}::`); setNewFolderName(''); }}
            className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {folderTrees.length === 0 ? (
        <div className="px-3 py-2 text-xs text-zinc-400">添加图库目录后将显示真实文件夹树</div>
      ) : (
        <div className="space-y-2">
          {folderTrees.map((lib) => (
            <div key={lib.libraryId} className="space-y-0.5">
              {renderRow({
                libraryId: lib.libraryId, folderPath: '', name: lib.libraryName, isRoot: true,
                isLocked: lib.isLocked, isUnlocked: lib.isUnlocked, isExcluded: lib.isExcluded, totalCount: lib.totalCount,
                allPhotosOnly: lib.exclusionScope === 'allPhotos',
              })}
              {lib.children.map((child) => renderFolderNode(child, 1))}
            </div>
          ))}
        </div>
      )}
      {canEdit && (
        <div className="px-2 pt-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          从电脑拖入可复制导入。拖动相册内的照片会移动原文件。
        </div>
      )}
    </div>
  );
});

SidebarFolderTree.displayName = 'SidebarFolderTree';
