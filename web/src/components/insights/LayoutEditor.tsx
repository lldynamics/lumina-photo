import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff, Pin, PinOff, RotateCcw } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { flattenAlbumOptions } from '../../lib/folderTree';
import { orderedSections, pinDigest, sections, type Layout } from '../../lib/mobileSync';
import type { FolderAlbumNode } from '../../lib/types';

function useLinks() {
  const { albums, folderTrees } = useCatalog();
  return useMemo(() => {
    const links = [{ id: 'favorites', title: 'NAS 收藏' }];
    for (const album of flattenAlbumOptions(albums)) links.push({ id: 'a' + album.id, title: album.label.trim() });
    const append = (library: string, nodes: FolderAlbumNode[]) => {
      for (const node of nodes) {
        if (node.isExcluded || node.effectiveExcluded || node.effectiveLocked || node.isLocked) continue;
        links.push({ id: 'f' + node.libraryId + ':' + node.folderPath, title: library + ' / ' + node.folderPath });
        append(library, node.children);
      }
    };
    for (const root of folderTrees) {
      if (root.isLocked || root.isExcluded) continue;
      links.push({ id: 'f' + root.libraryId + ':', title: root.libraryName });
      append(root.libraryName, root.children);
    }
    return links.map(({ id, title }) => ({ key: pinDigest(id), title }));
  }, [albums, folderTrees]);
}

export function LayoutEditor({ value, onChange }: { value: Layout; onChange: (next: Layout) => void }) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  const links = useLinks();
  const order = orderedSections(value.order);
  const hidden = new Set(value.hidden.split('|').filter(Boolean));
  const visibleCount = sections.filter(s => !hidden.has(s)).length;
  const pins = new Set(value.pins);
  const filtered = links.filter(link => link.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const available = [...filtered.filter(l => pins.has(l.key)), ...filtered.filter(l => !pins.has(l.key))];
  const move = (index: number, step: number) => {
    const next = [...order];
    next.splice(index + step, 0, ...next.splice(index, 1));
    onChange({ ...value, order: next.join('|') });
  };
  const toggle = (name: string) => {
    if (hidden.has(name)) hidden.delete(name); else hidden.add(name);
    onChange({ ...value, hidden: Array.from(hidden).sort().join('|') });
  };
  return (
    <div className="grid gap-5 @min-[41rem]:grid-cols-2 items-start">
      <div>
        <h3 className="text-sm font-semibold mb-2">手机相册分区</h3>
        <p className="tool-muted mb-2">用箭头调整顺序，至少保留一个可见分区。</p>
        {order.map((name, i) => (
          <div className="flex items-center border-b border-zinc-100 dark:border-zinc-800 py-0.5" key={name}>
            <span className={'text-sm flex-1 min-w-0 break-all ' + (hidden.has(name) ? 'text-zinc-500 line-through' : '')}>{name}</span>
            <button type="button" className="tool-icon" aria-label={'上移' + name} disabled={!i} onClick={() => move(i, -1)}><ArrowUp /></button>
            <button type="button" className="tool-icon" aria-label={'下移' + name} disabled={i === order.length - 1} onClick={() => move(i, 1)}><ArrowDown /></button>
            <button type="button" className="tool-icon" aria-label={(hidden.has(name) ? '显示' : '隐藏') + name}
              disabled={!hidden.has(name) && sections.includes(name) && visibleCount < 2} onClick={() => toggle(name)}>
              {hidden.has(name) ? <EyeOff /> : <Eye />}
            </button>
          </div>
        ))}
        <button type="button" className="tool-btn mt-3" onClick={() => onChange({ ...value, order: '', hidden: '' })}>
          <RotateCcw />恢复分区默认布局
        </button>
      </div>
      <div className="min-w-0">
        <h3 className="text-sm font-semibold mb-2">置顶 NAS 相册</h3>
        <p className="tool-muted mb-2">当前无法访问的置顶项会保留。{hidden.has('置顶相册') && '「置顶相册」分区已隐藏。'}</p>
        <input aria-label="查找可置顶相册" placeholder="搜索相册或文件夹" className="tool-field w-full" type="search"
          value={query} onChange={e => { setQuery(e.target.value); setLimit(30); }} />
        {available.slice(0, limit).map(link => (
          <button type="button" className="w-full min-h-11 flex gap-2 py-2 items-center text-left text-sm aria-pressed:text-blue-600 dark:aria-pressed:text-blue-300"
            aria-pressed={pins.has(link.key)} key={link.key} onClick={() => {
              const next = pins.has(link.key) ? value.pins.filter(pin => pin !== link.key) : [...value.pins, link.key];
              onChange({ ...value, pins: next });
            }}>
            <span className="min-w-0 flex-1 break-all">{link.title}</span>
            {pins.has(link.key) ? <Pin className="size-4 shrink-0" /> : <PinOff className="size-4 shrink-0 text-zinc-400" />}
          </button>
        ))}
        {!available.length && <p className="tool-muted py-3">未找到相册</p>}
        {available.length > limit && <button type="button" className="tool-btn w-full" onClick={() => setLimit(n => n + 30)}>更多相册</button>}
      </div>
    </div>
  );
}
