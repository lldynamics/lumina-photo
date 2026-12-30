import { debugFallback } from '../../lib/debug';
import React, { useState } from 'react';
import { Album, ChevronDown, ChevronRight, Pencil, Plus, Share2, Trash2 } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import { useOverlayActions } from '../../context/OverlayContext';
import { useSelectionActions } from '../../context/SelectionContext';
import type { AlbumNode } from '../../lib/types';
import { PinAction } from './SidebarPins';
import { SidebarMenu, SidebarActionButton, SidebarInlineForm } from './SidebarInlineForm';

export const SidebarVirtualAlbums: React.FC = React.memo(() => {
  const { albums, canEdit, canShareAlbum, createAlbum, renameAlbum } = useCatalog();
  const nav = useNavigation();
  const sel = useSelectionActions();
  const ov = useOverlayActions();

  const [expandedAlbums, setExpandedAlbums] = useState<Set<number>>(new Set());
  const [creatingParent, setCreatingParent] = useState<number | 'root' | null>(null);
  const [newName, setNewName] = useState('');
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const toggleExpand = (id: number) =>
    setExpandedAlbums((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const handleDrop = async (e: React.DragEvent, albumId: number) => {
    e.preventDefault();
    setDragOverKey(null);
    const raw = e.dataTransfer.getData('application/x-lumina-media-ids');
    if (!raw) return;
    try {
      const ids = JSON.parse(raw) as number[];
      if (Array.isArray(ids) && ids.length > 0) await sel.addMediaToAlbum(albumId, ids);
    } catch { debugFallback('SidebarVirtualAlbums.dropMedia'); }
  };

  const submitCreate = async (e: React.FormEvent, parentId: number | null) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    await createAlbum(name, parentId);
    if (parentId !== null) setExpandedAlbums((prev) => new Set(prev).add(parentId));
    setNewName('');
    setCreatingParent(null);
  };

  const renderNode = (node: AlbumNode, depth = 0): React.ReactNode => {
    const dropKey = `album::${node.id}`;
    const isSelected = nav.section === 'album' && nav.activeAlbumId === node.id;
    const hasChildren = node.children.length > 0;
    const isExpanded = expandedAlbums.has(node.id);

    return (
      <div key={node.id}>
        {renamingId === node.id ? (
          <SidebarInlineForm
            value={renameDraft} onChange={setRenameDraft} accent="indigo"
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (renameDraft.trim()) await renameAlbum(node.id, renameDraft.trim());
              setRenamingId(null);
            }}
            onCancel={() => setRenamingId(null)}
          />
        ) : (
          <div
            onDragOver={(e) => {
              if (canEdit && e.dataTransfer.types.includes('application/x-lumina-media-ids')) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                if (dragOverKey !== dropKey) setDragOverKey(dropKey);
              }
            }}
            onDragLeave={() => { if (dragOverKey === dropKey) setDragOverKey(null); }}
            onDrop={(e) => void handleDrop(e, node.id)}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onClick={() => { nav.selectAlbum(node.id); nav.setMobileMenuOpen(false); }}
            className={`flex items-center gap-1 rounded-lg pl-2 pr-1 py-0.5 text-[13px] cursor-pointer transition-colors ${
              dragOverKey === dropKey
                ? 'bg-indigo-100 ring-2 ring-indigo-500 text-indigo-800 dark:bg-indigo-500/30 dark:text-indigo-200'
                : isSelected
                  ? 'bg-indigo-50 text-indigo-700 font-medium dark:bg-indigo-500/15 dark:text-indigo-300'
                  : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
            }`}
          >
            <button
              type="button" disabled={!hasChildren} aria-hidden={!hasChildren}
              aria-label={`${isExpanded ? '收起' : '展开'} ${node.name}`} aria-expanded={isExpanded}
              className={`p-0.5 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-700 ${hasChildren ? 'opacity-80' : 'opacity-0 pointer-events-none'}`}
              onClick={(e) => { e.stopPropagation(); toggleExpand(node.id); }}
            >
              {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
            <Album className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
            <button type="button" className="truncate flex-1 text-left" aria-current={isSelected ? 'page' : undefined}>{node.name}</button>
            <span className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums mr-0.5">{node.itemCount}</span>
            <SidebarMenu name={node.name}>
              <PinAction identity={`album:${node.id}`} />
              {canEdit && (<>
                <SidebarActionButton title="新建子精选集" onClick={() => { setCreatingParent(node.id); setNewName(''); }}>
                  <Plus className="w-3 h-3" />
                </SidebarActionButton>
                <SidebarActionButton title="重命名精选集" onClick={() => { setRenamingId(node.id); setRenameDraft(node.name); }}>
                  <Pencil className="w-3 h-3" />
                </SidebarActionButton>
                {canShareAlbum && (
                  <SidebarActionButton title="分享此精选集" onClick={() => ov.openShareAlbum(node.id, node.name)}>
                    <Share2 className="w-3 h-3" />
                  </SidebarActionButton>
                )}
                <SidebarActionButton title="删除精选集（不删任何照片）" tone="danger" onClick={() => void nav.deleteAlbum(node.id)}>
                  <Trash2 className="w-3 h-3" />
                </SidebarActionButton>
              </>)}
            </SidebarMenu>
          </div>
        )}
        {creatingParent === node.id && (
          <SidebarInlineForm
            value={newName} onChange={setNewName} accent="indigo" placeholder="子精选集名称..."
            style={{ paddingLeft: `${22 + depth * 14}px` }}
            onSubmit={(e) => void submitCreate(e, node.id)} onCancel={() => setCreatingParent(null)}
          />
        )}
        {hasChildren && isExpanded && node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div>
      <div className="flex items-center justify-between px-2 mb-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">虚拟精选集（不移动原文件）</span>
        {canEdit && (
          <button
            type="button" aria-label="新建跨目录虚拟精选集" title="新建跨目录虚拟精选集"
            onClick={() => { setCreatingParent('root'); setNewName(''); }}
            className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {creatingParent === 'root' && (
        <SidebarInlineForm
          value={newName} onChange={setNewName} accent="indigo" placeholder="如：年度最佳十张、宝宝成长"
          className="flex items-center gap-1 px-2 mb-1.5" inputClassName="w-full text-xs px-2.5 py-1.5 rounded-lg border"
          onSubmit={(e) => void submitCreate(e, null)} onCancel={() => setCreatingParent(null)}
        />
      )}

      {albums.length === 0 ? (
        <div className="px-3 py-1.5 text-xs text-zinc-400">跨文件夹自由组合主题影集，不改动磁盘位置</div>
      ) : (
        <div className="space-y-0.5">{albums.map((a) => renderNode(a, 0))}</div>
      )}
    </div>
  );
});

SidebarVirtualAlbums.displayName = 'SidebarVirtualAlbums';
