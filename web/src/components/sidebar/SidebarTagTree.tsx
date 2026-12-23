import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Pencil, Plus, Tag, Trash2 } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import type { TagItem } from '../../lib/types';
import { SidebarMenu, SidebarActionButton, SidebarInlineForm } from './SidebarInlineForm';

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
    let currentPath = '';
    let parentList = roots;
    const parts = tag.path.split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      currentPath = currentPath ? `${currentPath}/${parts[i]}` : parts[i];
      let node = map.get(currentPath);
      if (!node) {
        node = { segment: parts[i], fullPath: currentPath, children: [] };
        map.set(currentPath, node);
        parentList.push(node);
      }
      if (i === parts.length - 1) node.tag = tag;
      parentList = node.children;
    }
  }
  return roots;
}

export const SidebarTagTree: React.FC = React.memo(() => {
  const { tags, canEdit, createTag } = useCatalog();
  const nav = useNavigation();

  const [expandedTags, setExpandedTags] = useState<Set<string>>(new Set());
  const [newTagName, setNewTagName] = useState('');
  const [creatingTag, setCreatingTag] = useState(false);
  const [renamingTagId, setRenamingTagId] = useState<number | null>(null);
  const [tagRenameDraft, setTagRenameDraft] = useState('');

  const tagTree = useMemo(() => buildTagTree(tags), [tags]);

  const toggleExpand = (path: string) =>
    setExpandedTags((prev) => {
      const next = new Set(prev);
      next.has(path) ? next.delete(path) : next.add(path);
      return next;
    });

  const renderNode = (node: TagTreeNode, depth = 0): React.ReactNode => {
    const isSelected = nav.section === 'tag' && nav.activeTagPath === node.fullPath;
    const hasChildren = node.children.length > 0;
    const isExpanded = expandedTags.has(node.fullPath);

    return (
      <div key={node.fullPath}>
        {node.tag && renamingTagId === node.tag.id ? (
          <SidebarInlineForm
            value={tagRenameDraft} onChange={setTagRenameDraft} accent="emerald"
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (tagRenameDraft.trim()) await nav.renameTag(node.tag!.id, tagRenameDraft.trim());
              setRenamingTagId(null);
            }}
            onCancel={() => setRenamingTagId(null)}
          />
        ) : (
          <div
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onClick={() => { nav.selectTag(node.fullPath); nav.setMobileMenuOpen(false); }}
            className={`flex items-center gap-1 rounded-lg pl-2 pr-1 py-0.5 text-[13px] cursor-pointer transition-colors ${
              isSelected
                ? 'bg-emerald-50 text-emerald-700 font-medium dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
            }`}
          >
            <button
              type="button" disabled={!hasChildren} aria-hidden={!hasChildren}
              aria-label={`${isExpanded ? '收起' : '展开'} ${node.segment}`} aria-expanded={isExpanded}
              className={`p-0.5 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-700 ${hasChildren ? 'opacity-80' : 'opacity-0 pointer-events-none'}`}
              onClick={(e) => { e.stopPropagation(); toggleExpand(node.fullPath); }}
            >
              {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
            <Tag className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            <button type="button" className="truncate flex-1 text-left" aria-current={isSelected ? 'page' : undefined}>{node.segment}</button>
            {node.tag && node.tag.itemCount > 0 && (
              <span className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums mr-1">{node.tag.itemCount}</span>
            )}
            {node.tag && canEdit && (
              <SidebarMenu name={node.fullPath}>
                <SidebarActionButton title="编辑标签路径" onClick={() => { setRenamingTagId(node.tag!.id); setTagRenameDraft(node.tag!.path); }}>
                  <Pencil className="w-3 h-3" />
                </SidebarActionButton>
                <SidebarActionButton title="删除标签" tone="danger" onClick={() => void nav.deleteTag(node.tag!.id)}>
                  <Trash2 className="w-3 h-3" />
                </SidebarActionButton>
              </SidebarMenu>
            )}
          </div>
        )}
        {hasChildren && isExpanded && node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div>
      <div className="flex items-center justify-between px-2 mb-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">层级标签</span>
        {canEdit && (
          <button
            type="button" aria-label="新建标签" title="新建标签（支持 旅行/日本/京都）"
            onClick={() => { setCreatingTag(true); setNewTagName(''); }}
            className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {creatingTag && (
        <SidebarInlineForm
          value={newTagName} onChange={setNewTagName} accent="emerald" placeholder="如：旅行/京都"
          className="flex items-center gap-1 px-2 mb-1.5" inputClassName="w-full text-xs px-2.5 py-1.5 rounded-lg border"
          onSubmit={async (e) => {
            e.preventDefault();
            const p = newTagName.trim();
            if (!p) return;
            await createTag(p);
            setNewTagName('');
            setCreatingTag(false);
          }}
          onCancel={() => setCreatingTag(false)}
        />
      )}

      {tagTree.length === 0 ? (
        <div className="px-3 py-2 text-xs text-zinc-400">支持用 / 建层级，如 旅行/日本</div>
      ) : (
        <div className="space-y-0.5">{tagTree.map((t) => renderNode(t, 0))}</div>
      )}
    </div>
  );
});

SidebarTagTree.displayName = 'SidebarTagTree';
