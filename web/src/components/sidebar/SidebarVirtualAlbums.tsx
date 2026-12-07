import React, { useState } from 'react';
import {
  Album,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  Share2,
  Trash2,
} from 'lucide-react';
import type { AlbumNode, NavSection } from '../../lib/types';
import { SidebarInlineForm } from './SidebarInlineForm';

interface SidebarVirtualAlbumsProps {
  section: NavSection;
  activeAlbumId: number | null;
  albums: AlbumNode[];
  canEdit: boolean;
  canShareAlbum: boolean;
  onCloseMobile: () => void;
  onSelectAlbum: (albumId: number) => void;
  onCreateAlbum: (name: string, parentId?: number | null) => Promise<void>;
  onRenameAlbum: (albumId: number, name: string) => Promise<void>;
  onDeleteAlbum: (albumId: number) => Promise<void>;
  onAddMediaToAlbum: (albumId: number, mediaIds: number[]) => Promise<void>;
  onShareAlbum: (albumId: number, title: string) => void;
}

export const SidebarVirtualAlbums: React.FC<SidebarVirtualAlbumsProps> = React.memo(
  ({
    section,
    activeAlbumId,
    albums,
    canEdit,
    canShareAlbum,
    onCloseMobile,
    onSelectAlbum,
    onCreateAlbum,
    onRenameAlbum,
    onDeleteAlbum,
    onAddMediaToAlbum,
    onShareAlbum,
  }) => {
    const [expandedAlbums, setExpandedAlbums] = useState<Set<number>>(new Set());
    const [creatingAlbumParent, setCreatingAlbumParent] = useState<
      number | 'root' | null
    >(null);
    const [newAlbumName, setNewAlbumName] = useState('');
    const [renamingAlbumId, setRenamingAlbumId] = useState<number | null>(null);
    const [albumRenameDraft, setAlbumRenameDraft] = useState('');
    const [dragOverKey, setDragOverKey] = useState<string | null>(null);

    const toggleAlbumExpand = (id: number) => {
      setExpandedAlbums((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    const handleDropOnVirtualAlbum = async (
      e: React.DragEvent,
      albumId: number,
    ) => {
      e.preventDefault();
      setDragOverKey(null);
      const raw = e.dataTransfer.getData('application/x-lumina-media-ids');
      if (!raw) return;
      try {
        const ids = JSON.parse(raw) as number[];
        if (Array.isArray(ids) && ids.length > 0) {
          await onAddMediaToAlbum(albumId, ids);
        }
      } catch {
        // ignore
      }
    };

    const submitCreateAlbum = async (
      e: React.FormEvent,
      parentId: number | null,
    ) => {
      e.preventDefault();
      const name = newAlbumName.trim();
      if (!name) return;
      await onCreateAlbum(name, parentId);
      if (parentId !== null) {
        setExpandedAlbums((prev) => new Set(prev).add(parentId));
      }
      setNewAlbumName('');
      setCreatingAlbumParent(null);
    };

    const renderAlbumNode = (node: AlbumNode, depth = 0) => {
      const dropKey = `album::${node.id}`;
      const isSelected = section === 'album' && activeAlbumId === node.id;
      const hasChildren = node.children.length > 0;
      const isExpanded = expandedAlbums.has(node.id);
      const isDragTarget = dragOverKey === dropKey;

      return (
        <div key={node.id}>
          {renamingAlbumId === node.id ? (
            <SidebarInlineForm
              value={albumRenameDraft}
              onChange={setAlbumRenameDraft}
              onSubmit={async (e) => {
                e.preventDefault();
                if (albumRenameDraft.trim()) {
                  await onRenameAlbum(node.id, albumRenameDraft.trim());
                }
                setRenamingAlbumId(null);
              }}
              onCancel={() => setRenamingAlbumId(null)}
              accent="indigo"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
            />
          ) : (
            <div
              onDragOver={(e) => {
                if (
                  canEdit &&
                  e.dataTransfer.types.includes('application/x-lumina-media-ids')
                ) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                  if (dragOverKey !== dropKey) setDragOverKey(dropKey);
                }
              }}
              onDragLeave={() => {
                if (dragOverKey === dropKey) setDragOverKey(null);
              }}
              onDrop={(e) => void handleDropOnVirtualAlbum(e, node.id)}
              className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs cursor-pointer transition-colors ${
                isDragTarget
                  ? 'bg-indigo-100 ring-2 ring-indigo-500 text-indigo-800 dark:bg-indigo-500/30 dark:text-indigo-200'
                  : isSelected
                    ? 'bg-indigo-50 text-indigo-700 font-medium dark:bg-indigo-500/15 dark:text-indigo-300'
                    : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
              }`}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => {
                onSelectAlbum(node.id);
                onCloseMobile();
              }}
            >
              <button
                type="button"
                className={`p-0.5 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-700 ${
                  hasChildren ? 'opacity-80' : 'opacity-0 pointer-events-none'
                }`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleAlbumExpand(node.id);
                }}
              >
                {isExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </button>
              <Album className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <span className="truncate flex-1">{node.name}</span>
              <span className="text-[11px] text-zinc-400 tabular-nums mr-0.5">
                {node.itemCount}
              </span>

              {canEdit && (
                <div className="flex items-center gap-0.5 shrink-0 w-0 overflow-hidden opacity-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-focus-within:w-auto group-focus-within:overflow-visible group-focus-within:opacity-100 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100">
                  <button
                    type="button"
                    title="新建子精选集"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCreatingAlbumParent(node.id);
                      setNewAlbumName('');
                    }}
                    className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    title="重命名精选集"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenamingAlbumId(node.id);
                      setAlbumRenameDraft(node.name);
                    }}
                    className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  {canShareAlbum && (
                    <button
                      type="button"
                      title="分享此精选集"
                      onClick={(e) => {
                        e.stopPropagation();
                        onShareAlbum(node.id, node.name);
                      }}
                      className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                    >
                      <Share2 className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    title="删除精选集（不删任何照片）"
                    onClick={(e) => {
                      e.stopPropagation();
                      void onDeleteAlbum(node.id);
                    }}
                    className="p-0.5 rounded hover:bg-red-100 dark:hover:bg-red-900/40 text-zinc-400 hover:text-red-500"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              )}
            </div>
          )}

          {creatingAlbumParent === node.id && (
            <SidebarInlineForm
              value={newAlbumName}
              onChange={setNewAlbumName}
              onSubmit={(e) => void submitCreateAlbum(e, node.id)}
              onCancel={() => setCreatingAlbumParent(null)}
              placeholder="子精选集名称..."
              accent="indigo"
              style={{ paddingLeft: `${22 + depth * 14}px` }}
            />
          )}

          {hasChildren &&
            isExpanded &&
            node.children.map((child) => renderAlbumNode(child, depth + 1))}
        </div>
      );
    };

    return (
      <div>
        <div className="flex items-center justify-between px-2 mb-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            虚拟精选集（不移动原文件）
          </span>
          {canEdit && (
            <button
              type="button"
              onClick={() => {
                setCreatingAlbumParent('root');
                setNewAlbumName('');
              }}
              className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
              title="新建跨目录虚拟精选集"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {creatingAlbumParent === 'root' && (
          <SidebarInlineForm
            value={newAlbumName}
            onChange={setNewAlbumName}
            onSubmit={(e) => void submitCreateAlbum(e, null)}
            onCancel={() => setCreatingAlbumParent(null)}
            placeholder="如：年度最佳十张、宝宝成长"
            accent="indigo"
            className="flex items-center gap-1 px-2 mb-1.5"
            inputClassName="w-full text-xs px-2.5 py-1.5 rounded-lg border"
          />
        )}

        {albums.length === 0 ? (
          <div className="px-3 py-1.5 text-xs text-zinc-400">
            跨文件夹自由组合主题影集，不改动磁盘位置
          </div>
        ) : (
          <div className="space-y-0.5">
            {albums.map((a) => renderAlbumNode(a, 0))}
          </div>
        )}
      </div>
    );
  },
);

SidebarVirtualAlbums.displayName = 'SidebarVirtualAlbums';
