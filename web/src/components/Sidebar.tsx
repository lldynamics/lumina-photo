import React, { useEffect, useState } from 'react';
import {
  Camera,
  ChevronDown,
  ChevronRight,
  Clock,
  CopyCheck,
  Download,
  Film,
  Heart,
  Image as ImageIcon,
  Inbox,
  MapPin,
  Pencil,
  PieChart,
  Plus,
  Smartphone,
  Sparkles,
  Star,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { getUserPermissions } from '../lib/permissions';
import type { SettingsTab } from './SettingsModal';
import { SidebarFolderTree } from './sidebar/SidebarFolderTree';
import { SidebarFooter } from './sidebar/SidebarFooter';
import { SidebarTagTree } from './sidebar/SidebarTagTree';
import { SidebarVirtualAlbums } from './sidebar/SidebarVirtualAlbums';
import type {
  ActiveFolderSelection,
  AiStatusResponse,
  AlbumNode,
  AuthStatusResponse,
  LibraryFolderTree,
  LibraryStats,
  NavSection,
  ScanProgressEvent,
  SmartAlbum,
  TagItem,
} from '../lib/types';

function renderSmartIcon(icon: string) {
  switch (icon) {
    case 'star':
      return <Star className="w-3.5 h-3.5 text-amber-500 shrink-0" />;
    case 'heart':
      return <Heart className="w-3.5 h-3.5 text-rose-500 shrink-0" />;
    case 'film':
      return <Film className="w-3.5 h-3.5 text-indigo-500 shrink-0" />;
    case 'camera':
      return <Camera className="w-3.5 h-3.5 text-blue-500 shrink-0" />;
    case 'smartphone':
      return <Smartphone className="w-3.5 h-3.5 text-purple-500 shrink-0" />;
    case 'map-pin':
      return <MapPin className="w-3.5 h-3.5 text-emerald-500 shrink-0" />;
    case 'clock':
      return <Clock className="w-3.5 h-3.5 text-sky-500 shrink-0" />;
    default:
      return <Sparkles className="w-3.5 h-3.5 text-indigo-500 shrink-0" />;
  }
}

interface SidebarProps {
  openMobile: boolean;
  onCloseMobile: () => void;
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activeTagPath: string | null;
  stats: LibraryStats | null;
  folderTrees: LibraryFolderTree[];
  albums: AlbumNode[];
  smartAlbums: SmartAlbum[];
  tags: TagItem[];
  scan: ScanProgressEvent;
  aiStatus?: AiStatusResponse | null;
  authStatus: AuthStatusResponse | null;
  darkMode: boolean;
  onToggleDark: () => void;
  onSelectSection: (section: NavSection) => void;
  onSelectSmartAlbum: (id: number) => void;
  onCreateSmartAlbum: () => void;
  onEditSmartAlbum: (sa: SmartAlbum) => void;
  onDeleteSmartAlbum: (id: number) => Promise<void>;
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
  onSelectAlbum: (albumId: number) => void;
  onCreateAlbum: (name: string, parentId?: number | null) => Promise<void>;
  onRenameAlbum: (albumId: number, name: string) => Promise<void>;
  onDeleteAlbum: (albumId: number) => Promise<void>;
  onAddMediaToAlbum: (albumId: number, mediaIds: number[]) => Promise<void>;
  onShareAlbum: (albumId: number, title: string) => void;
  onSelectTag: (tagPath: string) => void;
  onCreateTag: (path: string) => Promise<void>;
  onRenameTag: (tagId: number, newPath: string) => Promise<void>;
  onDeleteTag: (tagId: number) => Promise<void>;
  onOpenImport: () => void;
  onOpenExport: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenFolderPrivacy?: (libraryId: number, folderPath: string) => void;
  onLogout?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  openMobile,
  onCloseMobile,
  section,
  activeFolder,
  activeAlbumId,
  activeSmartAlbumId,
  activeTagPath,
  stats,
  folderTrees,
  albums,
  smartAlbums,
  tags,
  scan,
  aiStatus,
  authStatus,
  darkMode,
  onToggleDark,
  onSelectSection,
  onSelectSmartAlbum,
  onCreateSmartAlbum,
  onEditSmartAlbum,
  onDeleteSmartAlbum,
  onSelectFolderAlbum,
  onCreateFolderAlbum,
  onRenameFolderAlbum,
  onMoveFolderAlbum,
  onDeleteFolderAlbum,
  onMoveMediaToFolder,
  onShareFolderAlbum,
  onExportFolderAlbum,
  onContextMenuFolder,
  externalCreateTarget,
  externalRenameTarget,
  onSelectAlbum,
  onCreateAlbum,
  onRenameAlbum,
  onDeleteAlbum,
  onAddMediaToAlbum,
  onShareAlbum,
  onSelectTag,
  onCreateTag,
  onRenameTag,
  onDeleteTag,
  onOpenImport,
  onOpenExport,
  onOpenSettings,
  onOpenFolderPrivacy,
  onLogout,
}) => {
  const {
    canEdit,
    isGlobalAdmin: isAdmin,
    canShareAlbum,
  } = getUserPermissions(authStatus);

  const [toolsExpanded, setToolsExpanded] = useState(() =>
    ['map', 'people', 'duplicates', 'storage'].includes(section),
  );
  useEffect(() => {
    if (['map', 'people', 'duplicates', 'storage'].includes(section)) {
      setToolsExpanded(true);
    }
  }, [section]);

  const [smartAlbumsExpanded, setSmartAlbumsExpanded] = useState(() => {
    if (section === 'smartAlbum') return true;
    try {
      const saved = localStorage.getItem('lumina_sidebar_smart_expanded');
      if (saved !== null) return saved === '1';
    } catch {
      // ignore storage errors
    }
    return false;
  });
  useEffect(() => {
    if (section === 'smartAlbum') setSmartAlbumsExpanded(true);
  }, [section]);

  useEffect(() => {
    if (!openMobile) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseMobile();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openMobile, onCloseMobile]);

  const toggleSmartAlbums = () => {
    setSmartAlbumsExpanded((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('lumina_sidebar_smart_expanded', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const navItemClass = (active: boolean) =>
    `flex items-center justify-between w-full px-3 py-2 rounded-xl text-sm transition-colors ${
      active
        ? 'bg-blue-600 text-white font-medium shadow-sm'
        : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
    }`;

  const content = (
    <div className="flex flex-col h-full bg-zinc-50/90 dark:bg-[#14171d] border-r border-zinc-200/80 dark:border-zinc-800/80 w-68 select-none">
      {/* Brand */}
      <div className="flex items-center justify-between px-4 py-3.5 border-b border-zinc-200/70 dark:border-zinc-800/70">
        <div className="flex items-center gap-2.5">
          <img
            src="/icon.svg?v=2"
            alt="自己用的一个相册"
            className="w-8 h-8 rounded-xl shadow-sm shrink-0"
          />
          <div>
            <div className="font-semibold text-sm leading-tight">
              自己用的一个相册
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
              纯本地隐私相册
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          className="md:hidden p-1.5 rounded-lg hover:bg-zinc-200 dark:hover:bg-zinc-800"
          aria-label="关闭侧边栏"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Quick Import / Export CTA */}
      <div className="px-3 pt-3 flex gap-2">
        {canEdit && (
          <button
            type="button"
            onClick={() => {
              onOpenImport();
              onCloseMobile();
            }}
            className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 shadow-xs transition-colors"
          >
            <Upload className="w-3.5 h-3.5" />
            导入照片(查重)
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onOpenExport();
            onCloseMobile();
          }}
          className={`${
            canEdit ? 'px-3' : 'flex-1 justify-center'
          } py-2 rounded-xl text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 flex items-center gap-1 transition-colors`}
        >
          <Download className="w-3.5 h-3.5" />
          导出
        </button>
      </div>

      {/* Scrollable Navigation */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-5">
        <div className="space-y-1">
          <button
            type="button"
            className={navItemClass(section === 'all')}
            onClick={() => {
              onSelectSection('all');
              onCloseMobile();
            }}
          >
            <span className="flex items-center gap-2.5">
              <ImageIcon className="w-4 h-4" />
              全部照片
            </span>
            {stats && (
              <span
                className={`text-xs tabular-nums ${
                  section === 'all' ? 'text-blue-100' : 'text-zinc-400'
                }`}
              >
                {stats.totalMedia.toLocaleString()}
              </span>
            )}
          </button>

          <button
            type="button"
            className={navItemClass(section === 'inbox')}
            onClick={() => {
              onSelectSection('inbox');
              onCloseMobile();
            }}
          >
            <span className="flex items-center gap-2.5">
              <Inbox className="w-4 h-4" />
              待整理收件箱
            </span>
            {stats && stats.inboxCount > 0 && (
              <span
                className={`text-xs px-1.5 py-0.5 rounded-full tabular-nums ${
                  section === 'inbox'
                    ? 'bg-white/20 text-white'
                    : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                }`}
              >
                {stats.inboxCount.toLocaleString()}
              </span>
            )}
          </button>

          <button
            type="button"
            className={navItemClass(section === 'favorites')}
            onClick={() => {
              onSelectSection('favorites');
              onCloseMobile();
            }}
          >
            <span className="flex items-center gap-2.5">
              <Heart className="w-4 h-4" />
              我的收藏
            </span>
            {stats && stats.favoriteCount > 0 && (
              <span
                className={`text-xs tabular-nums ${
                  section === 'favorites' ? 'text-blue-100' : 'text-zinc-400'
                }`}
              >
                {stats.favoriteCount}
              </span>
            )}
          </button>

          <button
            type="button"
            aria-expanded={toolsExpanded}
            onClick={() => setToolsExpanded((value) => !value)}
            className="w-full flex items-center justify-between px-2 py-2 text-xs font-medium text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
          >
            探索与整理工具
            {toolsExpanded ? (
              <ChevronDown className="w-4 h-4" />
            ) : (
              <ChevronRight className="w-4 h-4" />
            )}
          </button>
          {toolsExpanded && (
            <div className="space-y-1">
              <button
                type="button"
                className={navItemClass(section === 'map')}
                onClick={() => {
                  onSelectSection('map');
                  onCloseMobile();
                }}
              >
                <span className="flex items-center gap-2.5">
                  <MapPin className="w-4 h-4" />
                  足迹地图
                </span>
              </button>

              <button
                type="button"
                className={navItemClass(section === 'people')}
                onClick={() => {
                  onSelectSection('people');
                  onCloseMobile();
                }}
              >
                <span className="flex items-center gap-2.5">
                  <Users className="w-4 h-4" />
                  人物相册
                </span>
                {aiStatus && aiStatus.peopleCount > 0 && (
                  <span
                    className={`text-xs tabular-nums ${
                      section === 'people' ? 'text-blue-100' : 'text-zinc-400'
                    }`}
                  >
                    {aiStatus.peopleCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                className={navItemClass(section === 'duplicates')}
                onClick={() => {
                  onSelectSection('duplicates');
                  onCloseMobile();
                }}
              >
                <span className="flex items-center gap-2.5">
                  <CopyCheck className="w-4 h-4" />
                  重复与相似挑片
                </span>
              </button>

              <button
                type="button"
                className={navItemClass(section === 'storage')}
                onClick={() => {
                  onSelectSection('storage');
                  onCloseMobile();
                }}
              >
                <span className="flex items-center gap-2.5">
                  <PieChart className="w-4 h-4" />
                  空间与大文件
                </span>
              </button>
            </div>
          )}

          <button
            type="button"
            className={navItemClass(section === 'trash')}
            onClick={() => {
              onSelectSection('trash');
              onCloseMobile();
            }}
          >
            <span className="flex items-center gap-2.5">
              <Trash2 className="w-4 h-4" />
              回收站
            </span>
            {stats && stats.trashCount > 0 && (
              <span
                className={`text-xs tabular-nums ${
                  section === 'trash' ? 'text-blue-100' : 'text-zinc-400'
                }`}
              >
                {stats.trashCount}
              </span>
            )}
          </button>
        </div>

        {/* Dynamic Smart Albums */}
        <div>
          <div className="flex items-center justify-between px-2 mb-1.5">
            <button
              type="button"
              aria-expanded={smartAlbumsExpanded}
              onClick={toggleSmartAlbums}
              className="flex-1 flex items-center gap-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors"
            >
              {smartAlbumsExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              )}
              <span>动态智能相册</span>
              {!smartAlbumsExpanded && smartAlbums.length > 0 && (
                <span className="text-[10px] font-normal tabular-nums text-zinc-400/80">
                  ({smartAlbums.length})
                </span>
              )}
            </button>
            {canEdit && (
              <button
                type="button"
                onClick={onCreateSmartAlbum}
                className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
                title="新建智能相册规则"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {smartAlbumsExpanded && (
            <div className="space-y-0.5">
              {smartAlbums.map((sa) => {
                const isSelected =
                  section === 'smartAlbum' && activeSmartAlbumId === sa.id;
                return (
                  <div
                    key={sa.id}
                    onClick={() => {
                      onSelectSmartAlbum(sa.id);
                      onCloseMobile();
                    }}
                    className={`group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-indigo-50 text-indigo-700 font-medium dark:bg-indigo-500/15 dark:text-indigo-300'
                        : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
                    }`}
                  >
                    {renderSmartIcon(sa.icon)}
                    <span className="truncate flex-1">{sa.name}</span>
                    <span className="text-[11px] text-zinc-400 tabular-nums">
                      {sa.itemCount}
                    </span>
                    {canEdit && (
                      <div className="flex items-center gap-0.5 shrink-0 w-0 overflow-hidden opacity-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-focus-within:w-auto group-focus-within:overflow-visible group-focus-within:opacity-100 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100">
                        <button
                          type="button"
                          title="编辑规则"
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditSmartAlbum(sa);
                          }}
                          className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="删除智能相册"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onDeleteSmartAlbum(sa.id);
                          }}
                          className="p-0.5 rounded hover:bg-red-100 dark:hover:bg-red-900/40 text-zinc-400 hover:text-red-500"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <SidebarFolderTree
          section={section}
          activeFolder={activeFolder}
          folderTrees={folderTrees}
          canEdit={canEdit}
          isAdmin={isAdmin}
          onCloseMobile={onCloseMobile}
          onSelectFolderAlbum={onSelectFolderAlbum}
          onCreateFolderAlbum={onCreateFolderAlbum}
          onRenameFolderAlbum={onRenameFolderAlbum}
          onMoveFolderAlbum={onMoveFolderAlbum}
          onDeleteFolderAlbum={onDeleteFolderAlbum}
          onMoveMediaToFolder={onMoveMediaToFolder}
          onShareFolderAlbum={onShareFolderAlbum}
          onExportFolderAlbum={onExportFolderAlbum}
          onContextMenuFolder={onContextMenuFolder}
          onOpenFolderPrivacy={onOpenFolderPrivacy}
          externalCreateTarget={externalCreateTarget}
          externalRenameTarget={externalRenameTarget}
        />

        <SidebarVirtualAlbums
          section={section}
          activeAlbumId={activeAlbumId}
          albums={albums}
          canEdit={canEdit}
          canShareAlbum={canShareAlbum}
          onCloseMobile={onCloseMobile}
          onSelectAlbum={onSelectAlbum}
          onCreateAlbum={onCreateAlbum}
          onRenameAlbum={onRenameAlbum}
          onDeleteAlbum={onDeleteAlbum}
          onAddMediaToAlbum={onAddMediaToAlbum}
          onShareAlbum={onShareAlbum}
        />

        <SidebarTagTree
          section={section}
          activeTagPath={activeTagPath}
          tags={tags}
          canEdit={canEdit}
          onCloseMobile={onCloseMobile}
          onSelectTag={onSelectTag}
          onCreateTag={onCreateTag}
          onRenameTag={onRenameTag}
          onDeleteTag={onDeleteTag}
        />
      </div>

      <SidebarFooter
        scan={scan}
        aiStatus={aiStatus}
        authStatus={authStatus}
        isAdmin={isAdmin}
        darkMode={darkMode}
        onToggleDark={onToggleDark}
        onOpenSettings={onOpenSettings}
        onLogout={onLogout}
      />
    </div>
  );

  return (
    <>
      {!openMobile && (
        <aside className="hidden md:block shrink-0 h-full">{content}</aside>
      )}
      {openMobile && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="导航菜单"
          className="fixed inset-0 z-40 md:hidden flex"
        >
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            onClick={onCloseMobile}
          />
          <div className="relative z-10 h-full">{content}</div>
        </div>
      )}
    </>
  );
};
