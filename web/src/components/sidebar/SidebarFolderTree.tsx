import React, { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Lock,
  Pencil,
  Plus,
  Share2,
  Trash2,
  Unlock,
} from 'lucide-react';
import type {
  ActiveFolderSelection,
  FolderAlbumNode,
  LibraryFolderTree,
  NavSection,
} from '../../lib/types';
import { SidebarInlineForm } from './SidebarInlineForm';

interface SidebarFolderTreeProps {
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  folderTrees: LibraryFolderTree[];
  canEdit: boolean;
  isAdmin: boolean;
  onCloseMobile: () => void;
  onSelectFolderAlbum: (libraryId: number, folderPath: string) => void;
  onCreateFolderAlbum: (
    libraryId: number,
    parentPath: string,
    name: string,
  ) => Promise<string | null>;
  onRenameFolderAlbum: (
    libraryId: number,
    folderPath: string,
    newName: string,
  ) => Promise<void>;
  onMoveFolderAlbum: (
    srcLibraryId: number,
    srcFolderPath: string,
    targetLibraryId: number,
    targetParentPath: string,
  ) => Promise<void>;
  onDeleteFolderAlbum: (libraryId: number, folderPath: string) => Promise<void>;
  onMoveMediaToFolder: (
    mediaIds: number[],
    targetLibraryId: number,
    targetFolderPath: string,
  ) => Promise<void>;
  onShareFolderAlbum: (
    libraryId: number,
    folderPath: string,
    title: string,
  ) => void;
  onExportFolderAlbum: (
    libraryId: number,
    folderPath: string,
    title: string,
  ) => void;
  onContextMenuFolder?: (
    e: React.MouseEvent,
    target: {
      libraryId: number;
      folderPath: string;
      name: string;
      isRoot: boolean;
    },
  ) => void;
  onOpenFolderPrivacy?: (libraryId: number, folderPath: string) => void;
  externalCreateTarget?: {
    libraryId: number;
    parentPath: string;
    nonce: number;
  } | null;
  externalRenameTarget?: {
    libraryId: number;
    folderPath: string;
    currentName: string;
    nonce: number;
  } | null;
}

export const SidebarFolderTree: React.FC<SidebarFolderTreeProps> = React.memo(
  ({
    section,
    activeFolder,
    folderTrees,
    canEdit,
    isAdmin,
    onCloseMobile,
    onSelectFolderAlbum,
    onCreateFolderAlbum,
    onRenameFolderAlbum,
    onMoveFolderAlbum,
    onDeleteFolderAlbum,
    onMoveMediaToFolder,
    onShareFolderAlbum,
    onExportFolderAlbum,
    onContextMenuFolder,
    onOpenFolderPrivacy,
    externalCreateTarget,
    externalRenameTarget,
  }) => {
    const [expandedFolders, setExpandedFolders] = useState<Set<string>>(
      new Set(),
    );
    const [creatingTarget, setCreatingTarget] = useState<string | null>(null);
    const [newFolderName, setNewFolderName] = useState('');
    const [renamingKey, setRenamingKey] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState('');
    const [dragOverKey, setDragOverKey] = useState<string | null>(null);

    useEffect(() => {
      if (!externalCreateTarget) return;
      const { libraryId, parentPath } = externalCreateTarget;
      setCreatingTarget(`${libraryId}::${parentPath}`);
      setNewFolderName('');
      setRenamingKey(null);
      if (parentPath) {
        setExpandedFolders((prev) => {
          const next = new Set(prev);
          const parts = parentPath.split('/');
          for (let i = 1; i <= parts.length; i++) {
            next.add(`${libraryId}::${parts.slice(0, i).join('/')}`);
          }
          return next;
        });
      }
    }, [externalCreateTarget]);

    useEffect(() => {
      if (!externalRenameTarget) return;
      const { libraryId, folderPath, currentName } = externalRenameTarget;
      setRenamingKey(`${libraryId}::${folderPath}`);
      setRenameDraft(currentName);
      setCreatingTarget(null);
    }, [externalRenameTarget]);

    const toggleFolderExpand = (key: string) => {
      setExpandedFolders((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    };

    const isAcceptingFolderDrop = (e: React.DragEvent) =>
      canEdit &&
      (e.dataTransfer.types.includes('application/x-lumina-media-ids') ||
        e.dataTransfer.types.includes('application/x-lumina-folder'));

    const handleDropOnFolder = async (
      e: React.DragEvent,
      libraryId: number,
      folderPath: string,
    ) => {
      e.preventDefault();
      setDragOverKey(null);

      const folderPayload = e.dataTransfer.getData('application/x-lumina-folder');
      if (folderPayload) {
        try {
          const src = JSON.parse(folderPayload) as {
            libraryId: number;
            folderPath: string;
          };
          if (
            src.libraryId &&
            src.folderPath &&
            !(src.libraryId === libraryId && src.folderPath === folderPath)
          ) {
            await onMoveFolderAlbum(
              src.libraryId,
              src.folderPath,
              libraryId,
              folderPath,
            );
            setExpandedFolders((prev) =>
              new Set(prev).add(`${libraryId}::${folderPath}`),
            );
          }
        } catch {
          // ignore
        }
        return;
      }

      const raw = e.dataTransfer.getData('application/x-lumina-media-ids');
      if (!raw) return;
      try {
        const ids = JSON.parse(raw) as number[];
        if (Array.isArray(ids) && ids.length > 0) {
          await onMoveMediaToFolder(ids, libraryId, folderPath);
        }
      } catch {
        // ignore
      }
    };

    const submitCreateFolder = async (
      e: React.FormEvent,
      libraryId: number,
      parentPath: string,
    ) => {
      e.preventDefault();
      const name = newFolderName.trim();
      if (!name) return;
      const createdPath = await onCreateFolderAlbum(libraryId, parentPath, name);
      if (createdPath) {
        setExpandedFolders((prev) => {
          const next = new Set(prev);
          next.add(`${libraryId}::${parentPath}`);
          const parts = createdPath.split('/');
          for (let i = 1; i < parts.length; i++) {
            next.add(`${libraryId}::${parts.slice(0, i).join('/')}`);
          }
          return next;
        });
      }
      setNewFolderName('');
      setCreatingTarget(null);
    };

    const submitRenameFolder = async (
      e: React.FormEvent,
      libraryId: number,
      folderPath: string,
    ) => {
      e.preventDefault();
      const name = renameDraft.trim();
      if (!name) return;
      await onRenameFolderAlbum(libraryId, folderPath, name);
      setRenamingKey(null);
    };

    const renderFolderNode = (node: FolderAlbumNode, depth: number) => {
      const nodeKey = `${node.libraryId}::${node.folderPath}`;
      const isSelected =
        section === 'folderAlbum' &&
        activeFolder?.libraryId === node.libraryId &&
        activeFolder?.folderPath === node.folderPath;
      const hasChildren = node.children.length > 0;
      const isExpanded = expandedFolders.has(nodeKey);
      const isDragTarget = dragOverKey === nodeKey;
      const isRenaming = renamingKey === nodeKey;

      return (
        <div key={nodeKey}>
          {isRenaming ? (
            <SidebarInlineForm
              value={renameDraft}
              onChange={setRenameDraft}
              onSubmit={(e) =>
                void submitRenameFolder(e, node.libraryId, node.folderPath)
              }
              onCancel={() => setRenamingKey(null)}
              accent="blue"
              style={{ paddingLeft: `${10 + depth * 14}px` }}
            />
          ) : (
            <div
              draggable={canEdit && !(node.effectiveLocked && !node.isUnlocked)}
              onDragStart={(e) => {
                if (!canEdit || (node.effectiveLocked && !node.isUnlocked)) {
                  e.preventDefault();
                  return;
                }
                e.stopPropagation();
                e.dataTransfer.setData(
                  'application/x-lumina-folder',
                  JSON.stringify({
                    libraryId: node.libraryId,
                    folderPath: node.folderPath,
                  }),
                );
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                if (
                  !(node.effectiveLocked && !node.isUnlocked) &&
                  isAcceptingFolderDrop(e)
                ) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverKey !== nodeKey) setDragOverKey(nodeKey);
                }
              }}
              onContextMenu={
                onContextMenuFolder
                  ? (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onContextMenuFolder(e, {
                        libraryId: node.libraryId,
                        folderPath: node.folderPath,
                        name: node.name,
                        isRoot: false,
                      });
                    }
                  : undefined
              }
              onDragLeave={() => {
                if (dragOverKey === nodeKey) setDragOverKey(null);
              }}
              onDrop={(e) => {
                if (node.effectiveLocked && !node.isUnlocked) return;
                void handleDropOnFolder(e, node.libraryId, node.folderPath);
              }}
              className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs cursor-pointer transition-colors ${
                isDragTarget
                  ? 'bg-blue-100 ring-2 ring-blue-500 text-blue-800 dark:bg-blue-500/30 dark:text-blue-200'
                  : isSelected
                    ? 'bg-blue-50 text-blue-700 font-medium dark:bg-blue-500/15 dark:text-blue-300'
                    : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
              }`}
              style={{ paddingLeft: `${6 + depth * 14}px` }}
              onClick={() => {
                onSelectFolderAlbum(node.libraryId, node.folderPath);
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
                  toggleFolderExpand(nodeKey);
                }}
                aria-label="展开子文件夹"
              >
                {isExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </button>
              {node.effectiveLocked ? (
                node.isUnlocked ? (
                  <Unlock
                    className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                    aria-label="已解锁隐私文件夹"
                  />
                ) : (
                  <Lock
                    className="w-3.5 h-3.5 text-amber-500 shrink-0"
                    aria-label="已加密文件夹"
                  />
                )
              ) : isSelected || isExpanded ? (
                <FolderOpen className="w-3.5 h-3.5 text-blue-500 shrink-0" />
              ) : (
                <Folder className="w-3.5 h-3.5 text-blue-500/80 shrink-0" />
              )}
              <span className="truncate flex-1">{node.name}</span>
              {node.effectiveExcluded && !node.effectiveLocked && (
                <span title="已从全部相册与搜索排除" className="shrink-0 text-zinc-400">
                  <EyeOff className="w-3 h-3" />
                </span>
              )}
              {!(node.effectiveLocked && !node.isUnlocked) && (
                <span className="text-[11px] text-zinc-400 tabular-nums mr-0.5">
                  {node.totalCount}
                </span>
              )}

              <div className="flex items-center gap-0.5 shrink-0 w-0 overflow-hidden opacity-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-focus-within:w-auto group-focus-within:overflow-visible group-focus-within:opacity-100 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100">
                {isAdmin && onOpenFolderPrivacy && (
                  <button
                    type="button"
                    title="隐私加密 / 排除显示设置"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenFolderPrivacy(node.libraryId, node.folderPath);
                    }}
                    className="p-0.5 rounded hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-600 dark:text-amber-400"
                  >
                    <Lock className="w-3 h-3" />
                  </button>
                )}
                {!(node.effectiveLocked && !node.isUnlocked) && (
                  <>
                    {canEdit && (
                      <>
                        <button
                          type="button"
                          title="新建子相册"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCreatingTarget(nodeKey);
                            setNewFolderName('');
                          }}
                          className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                        >
                          <FolderPlus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="重命名文件夹"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingKey(nodeKey);
                            setRenameDraft(node.name);
                          }}
                          className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      title="导出此相册"
                      onClick={(e) => {
                        e.stopPropagation();
                        onExportFolderAlbum(
                          node.libraryId,
                          node.folderPath,
                          node.name,
                        );
                      }}
                      className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                    >
                      <Download className="w-3 h-3" />
                    </button>
                    {canEdit && (
                      <>
                        {!node.effectiveLocked && (
                          <button
                            type="button"
                            title="局域网分享此相册"
                            onClick={(e) => {
                              e.stopPropagation();
                              onShareFolderAlbum(
                                node.libraryId,
                                node.folderPath,
                                node.name,
                              );
                            }}
                            className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                          >
                            <Share2 className="w-3 h-3" />
                          </button>
                        )}
                        <button
                          type="button"
                          title="删除相册文件夹"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onDeleteFolderAlbum(node.libraryId, node.folderPath);
                          }}
                          className="p-0.5 rounded hover:bg-red-100 dark:hover:bg-red-900/40 text-zinc-400 hover:text-red-500"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          )}

          {creatingTarget === nodeKey && (
            <SidebarInlineForm
              value={newFolderName}
              onChange={setNewFolderName}
              onSubmit={(e) =>
                void submitCreateFolder(e, node.libraryId, node.folderPath)
              }
              onCancel={() => setCreatingTarget(null)}
              placeholder="支持多级路径，如 旅行/日本/京都"
              accent="blue"
              style={{ paddingLeft: `${24 + depth * 14}px` }}
            />
          )}

          {hasChildren &&
            isExpanded &&
            node.children.map((child) => renderFolderNode(child, depth + 1))}
        </div>
      );
    };

    return (
      <div>
        <div className="flex items-center justify-between px-2 mb-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            相册目录树（同步硬盘文件夹）
          </span>
          {canEdit && folderTrees[0] && (
            <button
              type="button"
              onClick={() => {
                setCreatingTarget(`${folderTrees[0].libraryId}::`);
                setNewFolderName('');
              }}
              className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
              title="新建相册文件夹"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {folderTrees.length === 0 ? (
          <div className="px-3 py-2 text-xs text-zinc-400">
            添加图库目录后将显示真实文件夹树
          </div>
        ) : (
          <div className="space-y-2">
            {folderTrees.map((lib) => {
              const rootKey = `${lib.libraryId}::`;
              const isRootSelected =
                section === 'folderAlbum' &&
                activeFolder?.libraryId === lib.libraryId &&
                activeFolder?.folderPath === '';
              const isRootDragTarget = dragOverKey === rootKey;

              return (
                <div key={lib.libraryId} className="space-y-0.5">
                  <div
                    onDragOver={(e) => {
                      if (
                        !(lib.isLocked && !lib.isUnlocked) &&
                        isAcceptingFolderDrop(e)
                      ) {
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        if (dragOverKey !== rootKey) setDragOverKey(rootKey);
                      }
                    }}
                    onContextMenu={
                      onContextMenuFolder
                        ? (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onContextMenuFolder(e, {
                              libraryId: lib.libraryId,
                              folderPath: '',
                              name: lib.libraryName,
                              isRoot: true,
                            });
                          }
                        : undefined
                    }
                    onDragLeave={() => {
                      if (dragOverKey === rootKey) setDragOverKey(null);
                    }}
                    onDrop={(e) => {
                      if (lib.isLocked && !lib.isUnlocked) return;
                      void handleDropOnFolder(e, lib.libraryId, '');
                    }}
                    onClick={() => {
                      onSelectFolderAlbum(lib.libraryId, '');
                      onCloseMobile();
                    }}
                    className={`group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                      isRootDragTarget
                        ? 'bg-blue-100 ring-2 ring-blue-500 text-blue-800 dark:bg-blue-500/30 dark:text-blue-200'
                        : isRootSelected
                          ? 'bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300'
                          : 'text-zinc-800 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800/70'
                    }`}
                  >
                    {lib.isLocked ? (
                      lib.isUnlocked ? (
                        <Unlock className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                      ) : (
                        <Lock className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      )
                    ) : (
                      <HardDrive className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                    )}
                    <span className="truncate flex-1">{lib.libraryName}</span>
                    {lib.isExcluded && !lib.isLocked && (
                      <span title="已从全部相册与搜索排除" className="shrink-0 text-zinc-400">
                        <EyeOff className="w-3 h-3" />
                      </span>
                    )}
                    {!(lib.isLocked && !lib.isUnlocked) && (
                      <span className="text-[11px] text-zinc-400 tabular-nums">
                        {lib.totalCount}
                      </span>
                    )}
                    <div className="flex items-center gap-0.5 shrink-0 w-0 overflow-hidden opacity-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-focus-within:w-auto group-focus-within:overflow-visible group-focus-within:opacity-100 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100">
                      {isAdmin && onOpenFolderPrivacy && (
                        <button
                          type="button"
                          title="隐私加密 / 排除显示设置"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenFolderPrivacy(lib.libraryId, '');
                          }}
                          className="p-0.5 rounded hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-600 dark:text-amber-400"
                        >
                          <Lock className="w-3 h-3" />
                        </button>
                      )}
                      {!(lib.isLocked && !lib.isUnlocked) && (
                        <>
                          {canEdit && (
                            <button
                              type="button"
                              title="在此图库下新建相册文件夹"
                              onClick={(e) => {
                                e.stopPropagation();
                                setCreatingTarget(rootKey);
                                setNewFolderName('');
                              }}
                              className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                            >
                              <FolderPlus className="w-3 h-3" />
                            </button>
                          )}
                          <button
                            type="button"
                            title="导出整个图库"
                            onClick={(e) => {
                              e.stopPropagation();
                              onExportFolderAlbum(
                                lib.libraryId,
                                '',
                                lib.libraryName,
                              );
                            }}
                            className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                          >
                            <Download className="w-3 h-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {creatingTarget === rootKey && (
                    <SidebarInlineForm
                      value={newFolderName}
                      onChange={setNewFolderName}
                      onSubmit={(e) =>
                        void submitCreateFolder(e, lib.libraryId, '')
                      }
                      onCancel={() => setCreatingTarget(null)}
                      placeholder="支持多级路径，如 旅行/日本/京都"
                      accent="blue"
                      className="flex items-center gap-1 py-1 pl-4 pr-2"
                    />
                  )}

                  {lib.children.map((child) => renderFolderNode(child, 1))}
                </div>
              );
            })}
          </div>
        )}
        <div className="px-2 pt-1.5 text-[10px] text-zinc-400">
          提示：拖拽照片到文件夹将物理移动原文件
        </div>
      </div>
    );
  },
);

SidebarFolderTree.displayName = 'SidebarFolderTree';
