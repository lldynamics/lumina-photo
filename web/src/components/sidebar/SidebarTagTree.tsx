import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Pencil, Plus, Tag, Trash2 } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import { tagSpaceLabel } from '../../lib/tagSpaces';
import type { TagItem } from '../../lib/types';
import { SidebarMenu, SidebarActionButton, SidebarInlineForm } from './SidebarInlineForm';

interface TagTreeNode {
  segment: string;
  fullPath: string;
  tag?: TagItem;
  peers?: TagItem[];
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
      if (i === parts.length - 1) {
        if (node.tag) {
          node.peers ??= [node.tag];
          node.peers.push(tag);
        } else node.tag = tag;
      }
      parentList = node.children;
    }
  }
  return roots;
}

export const SidebarTagTree: React.FC = React.memo(() => {
  const { tags, canEdit, createTag, tagSpacesSupported } = useCatalog();
  const nav = useNavigation();

  const [expandedTags, setExpandedTags] = useState<Set<string>>(new Set());
  const [newTagName, setNewTagName] = useState('');
  const [creatingTag, setCreatingTag] = useState(false);
  const [space, setSpace] = useState<'shared' | 'personal'>('shared');
  const submitting = React.useRef(false);
  const [renamingTagId, setRenamingTagId] = useState<number | null>(null);
  const [tagRenameDraft, setTagRenameDraft] = useState('');

  const trees = useMemo(() => (['shared', 'personal', 'protected'] as const)
    .map(space => ({ space, nodes: buildTagTree(tags.filter(tag => (tag.space ?? 'shared') === space)) }))
    .filter(tree => tree.nodes.length), [tags]);

  const toggleExpand = (path: string) =>
    setExpandedTags((prev) => {
      const next = new Set(prev);
      next.has(path) ? next.delete(path) : next.add(path);
      return next;
    });

  const renderNode = (node: TagTreeNode, group: NonNullable<TagItem['space']>, depth = 0, duplicate = false): React.ReactNode => {
    const key = group + '/' + node.fullPath;
    if (node.peers) {
      // The path cannot determine which identically named root owns a
      // descendant. Keep descendants in a separate, non-selectable group.
      const { fullPath, segment, children } = node;
      return <React.Fragment key={key}>
        {node.peers.map(tag => renderNode({ fullPath, segment, tag, children: [] }, group, depth, true))}
        {children.length > 0 && renderNode({ fullPath, segment: segment + ' · 子标签', children }, group, depth)}
      </React.Fragment>;
    }
    const isSelected = nav.section === 'tag' && (nav.activeTagId !== null
      ? nav.activeTagId === node.tag?.id : !duplicate && group === 'shared' && nav.activeTagPath === node.fullPath);
    const hasChildren = node.children.length > 0;
    const isExpanded = expandedTags.has(key);
    const suffix = duplicate ? ' #' + node.tag!.id : node.tag ? '' : ' · 子标签';
    const label = (tagSpacesSupported ? tagSpaceLabel(group) + ' · ' : '') + node.fullPath + suffix;

    return (
      <div key={node.tag?.id ?? key}>
        {node.tag && renamingTagId === node.tag.id ? (
          <SidebarInlineForm
            value={tagRenameDraft} onChange={setTagRenameDraft} accent="emerald"
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (submitting.current || !tagRenameDraft.trim()) return;
              submitting.current = true;
              try {
                if (await nav.renameTag(node.tag!.id, tagRenameDraft.trim())) setRenamingTagId(null);
              } finally { submitting.current = false; }
            }}
            onCancel={() => setRenamingTagId(null)}
          />
        ) : (
          <div
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onClick={() => {
              if (!node.tag && tagSpacesSupported) { toggleExpand(key); return; }
              nav.selectTag(node.fullPath, tagSpacesSupported ? node.tag?.id : undefined);
              nav.setMobileMenuOpen(false);
            }}
            className={`flex items-center gap-1 rounded-lg pl-2 pr-1 py-0.5 text-[13px] cursor-pointer transition-colors ${
              isSelected
                ? 'bg-emerald-50 text-emerald-700 font-medium dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
            }`}
          >
            <button
              type="button" disabled={!hasChildren} aria-hidden={!hasChildren}
              aria-label={`${isExpanded ? '收起' : '展开'} ${label}`} aria-expanded={isExpanded}
              className={`p-0.5 rounded hover:bg-zinc-200/70 dark:hover:bg-zinc-700 ${hasChildren ? 'opacity-80' : 'opacity-0 pointer-events-none'}`}
              onClick={(e) => { e.stopPropagation(); toggleExpand(key); }}
            >
              {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
            <Tag className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            <button type="button" className="truncate flex-1 text-left" aria-label={label} title={label}
              aria-current={isSelected ? 'page' : undefined}>
              <span className="flex items-center gap-1">
                <span className="truncate">{node.segment}</span>
                {duplicate && <span className="shrink-0 text-xs tabular-nums">{suffix}</span>}
              </span>
            </button>
            {node.tag && node.tag.itemCount > 0 && (
              <span className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums mr-1">{node.tag.itemCount}</span>
            )}
            {node.tag && canEdit && (
              <SidebarMenu name={label}>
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
        {hasChildren && isExpanded && node.children.map((child) => renderNode(child, group, depth + 1))}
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
            onClick={() => { setCreatingTag(true); setNewTagName(''); setSpace('shared'); }}
            className="p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {creatingTag && (
        <div>
        {tagSpacesSupported && <label className="flex flex-col gap-1 px-2 pb-1.5 text-xs">
          标签范围
          <select className="w-full min-w-0 rounded-lg border border-[var(--lumina-border)] bg-[var(--lumina-surface)] px-1 py-1.5"
            value={space} onChange={e => setSpace(e.target.value === 'personal' ? 'personal' : 'shared')}>
            <option value="shared">共享标签</option>
            <option value="personal">个人标签 · 仅本人在图库中可见</option>
          </select>
        </label>}
        <SidebarInlineForm
          value={newTagName} onChange={setNewTagName} accent="emerald" placeholder="如：旅行/京都"
          className="flex items-center gap-1 px-2 mb-1.5" inputClassName="w-full text-xs px-2.5 py-1.5 rounded-lg border"
          onSubmit={async (e) => {
            e.preventDefault();
            const p = newTagName.trim();
            if (!p || submitting.current) return;
            submitting.current = true;
            try {
              if (await createTag(p, space)) {
                setNewTagName('');
                setCreatingTag(false);
              }
            } finally { submitting.current = false; }
          }}
          onCancel={() => setCreatingTag(false)}
        />
        </div>
      )}

      {trees.length === 0 ? (
        <div className="px-3 py-2 text-xs text-zinc-400">支持用 / 建层级，如 旅行/日本</div>
      ) : trees.map(({space, nodes}) => (
        <div key={space} className="space-y-0.5">
          {tagSpacesSupported && <div className="px-2 pt-2 pb-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">{tagSpaceLabel(space)}标签</div>}
          {space === 'protected' && <p className="px-2 pb-1 text-[11px] text-zinc-500">随可见照片显示，管理时需有全部关联照片的权限。</p>}
          {nodes.map(node => renderNode(node, space))}
        </div>
      ))}
    </div>
  );
});

SidebarTagTree.displayName = 'SidebarTagTree';
