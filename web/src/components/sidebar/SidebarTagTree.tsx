import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  Tag,
  Trash2,
} from 'lucide-react';
import type { NavSection, TagItem } from '../../lib/types';
import { SidebarInlineForm } from './SidebarInlineForm';

interface TagTreeNode {
  segment: string;
  fullPath: string;
  tag?: TagItem;
  children: TagTreeNode[];
}

function buildTagTree(tags: TagItem[]): TagTreeNode[] {
  const roots: TagTreeNode[] = [];
  const map = new Map<string, TagTreeNode>();

  for (const tag of tags) {
    const parts = tag.path.split('/').filter(Boolean);
    let currentPath = '';
    let parentList = roots;

    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      let node = map.get(currentPath);
      if (!node) {
        node = {
          segment: seg,
          fullPath: currentPath,
          children: [],
        };
        map.set(currentPath, node);
        parentList.push(node);
      }
      if (i === parts.length - 1) {
        node.tag = tag;
      }
      parentList = node.children;
    }
  }
  return roots;
}

interface SidebarTagTreeProps {
  section: NavSection;
  activeTagPath: string | null;
  tags: TagItem[];
  canEdit: boolean;
  onCloseMobile: () => void;
  onSelectTag: (tagPath: string) => void;
  onCreateTag: (path: string) => Promise<void>;
  onRenameTag: (tagId: number, newPath: string) => Promise<void>;
  onDeleteTag: (tagId: number) => Promise<void>;
}

export const SidebarTagTree: React.FC<SidebarTagTreeProps> = React.memo(
  ({
    section,
    activeTagPath,
    tags,
    canEdit,
    onCloseMobile,
    onSelectTag,
    onCreateTag,
    onRenameTag,
    onDeleteTag,
  }) => {
    const [expandedTags, setExpandedTags] = useState<Set<string>>(new Set());
    const [newTagName, setNewTagName] = useState('');
    const [creatingTag, setCreatingTag] = useState(false);
    const [renamingTagId, setRenamingTagId] = useState<number | null>(null);
    const [tagRenameDraft, setTagRenameDraft] = useState('');

    const tagTree = useMemo(() => buildTagTree(tags), [tags]);

    const toggleTagExpand = (fullPath: string) => {
      setExpandedTags((prev) => {
        const next = new Set(prev);
        if (next.has(fullPath)) next.delete(fullPath);
        else next.add(fullPath);
        return next;
      });
    };

    const submitNewTag = async (e: React.FormEvent) => {
      e.preventDefault();
      const p = newTagName.trim();
      if (!p) return;
      await onCreateTag(p);
      setNewTagName('');
      setCreatingTag(false);
    };

    const renderTagNode = (node: TagTreeNode, depth = 0) => {
      const isSelected = section === 'tag' && activeTagPath === node.fullPath;
      const hasChildren = node.children.length > 0;
      const isExpanded = expandedTags.has(node.fullPath);
      const isRenaming = Boolean(node.tag && renamingTagId === node.tag.id);

      return (
        <div key={node.fullPath}>
          {isRenaming && node.tag ? (
            <SidebarInlineForm
              value={tagRenameDraft}
              onChange={setTagRenameDraft}
              onSubmit={async (e) => {
                e.preventDefault();
                if (tagRenameDraft.trim()) {
                  await onRenameTag(node.tag!.id, tagRenameDraft.trim());
                }
                setRenamingTagId(null);
              }}
              onCancel={() => setRenamingTagId(null)}
              accent="emerald"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
            />
          ) : (
            <div
              className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs cursor-pointer transition-colors ${
                isSelected
                  ? 'bg-emerald-50 text-emerald-700 font-medium dark:bg-emerald-500/15 dark:text-emerald-300'
                  : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
              }`}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => {
                onSelectTag(node.fullPath);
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
                  toggleTagExpand(node.fullPath);
                }}
              >
                {isExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </button>
              <Tag className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
              <span className="truncate flex-1">{node.segment}</span>
              {node.tag && node.tag.itemCount > 0 && (
                <span className="text-[11px] text-zinc-400 tabular-nums mr-1">
                  {node.tag.itemCount}
                </span>
              )}
              {node.tag && canEdit && (
                <div className="flex items-center gap-0.5 shrink-0 w-0 overflow-hidden opacity-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-focus-within:w-auto group-focus-within:overflow-visible group-focus-within:opacity-100 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100">
                  <button
                    type="button"
                    title="编辑标签路径"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenamingTagId(node.tag!.id);
                      setTagRenameDraft(node.tag!.path);
                    }}
                    className="p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    title="删除标签"
                    onClick={(e) => {
                      e.stopPropagation();
                      void onDeleteTag(node.tag!.id);
                    }}
                    className="p-0.5 rounded hover:bg-red-100 dark:hover:bg-red-900/40 text-zinc-400 hover:text-red-500"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              )}
            </div>
          )}
          {hasChildren &&
            isExpanded &&
            node.children.map((child) => renderTagNode(child, depth + 1))}
        </div>
      );
    };

    return (
      <div>
        <div className="flex items-center justify-between px-2 mb-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            层级标签
          </span>
          {canEdit && (
            <button
              type="button"
              onClick={() => {
                setCreatingTag(true);
                setNewTagName('');
              }}
              className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
              title="新建标签（支持 旅行/日本/京都）"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {creatingTag && (
          <SidebarInlineForm
            value={newTagName}
            onChange={setNewTagName}
            onSubmit={submitNewTag}
            onCancel={() => setCreatingTag(false)}
            placeholder="如：旅行/京都"
            accent="emerald"
            className="flex items-center gap-1 px-2 mb-1.5"
            inputClassName="w-full text-xs px-2.5 py-1.5 rounded-lg border"
          />
        )}

        {tagTree.length === 0 ? (
          <div className="px-3 py-2 text-xs text-zinc-400">
            支持用 / 建层级，如 旅行/日本
          </div>
        ) : (
          <div className="space-y-0.5">
            {tagTree.map((t) => renderTagNode(t, 0))}
          </div>
        )}
      </div>
    );
  },
);

SidebarTagTree.displayName = 'SidebarTagTree';
