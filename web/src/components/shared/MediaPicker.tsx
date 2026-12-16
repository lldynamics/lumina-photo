import { useEffect, useMemo, useState } from 'react';
import { Images, Search } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useAsyncAction } from '../../hooks/useAsync';
import type { MediaFilterParams, MediaItem } from '../../lib/types';
import { VirtualTimeline } from '../VirtualTimeline';
import { ToolModal } from './CollectionTools';
import { ErrorBanner } from './ModalShell';

type PickerProps = { title: string } & (
  | { onChoose: (item: MediaItem, items: MediaItem[]) => void; filter?: MediaFilterParams; onAdd?: never }
  | { onChoose?: never; onAdd: (ids: number[]) => Promise<void>; existing: number[]; filter?: never }
);

export function MediaPicker(props: PickerProps) {
  const { reloadToken } = useCatalog();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [type, setType] = useState<MediaFilterParams['mediaType']>();
  const [selected, setSelected] = useState(new Set<number>());
  const { busy, run, error, setError } = useAsyncAction();
  const ids = props.onAdd ? props.existing : undefined;
  const existing = useMemo(() => new Set(ids), [ids]);
  const allSelected = useMemo(() => new Set([...existing, ...selected]), [existing, selected]);
  const toAdd = [...selected].filter(id => !existing.has(id));
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [input]);
  const filter = useMemo(() => ({ ...props.filter, search: query, mediaType: type }), [props.filter, query, type]);

  function change(items: number[], add: boolean) {
    if (!props.onAdd || busy) return;
    const next = new Set(selected);
    for (const id of items) {
      if (existing.has(id)) continue;
      if (add) next.add(id); else next.delete(id);
      if (next.size > 1000) { setError('每次最多添加 1,000 项，请分批选择'); return; }
    }
    setError(items.length === 1 && existing.has(items[0]) ? '这项已在相册里' : null);
    setSelected(next);
  }

  return (
    <ToolModal title={props.title} large busy={busy} icon={<Images className="size-5 text-blue-500" />}
      footer={props.onAdd && <>
        <ErrorBanner message={error} className="mb-2" />
        <div className="flex items-center justify-between gap-2">
          <button type="button" className="tool-btn" disabled={busy || !selected.size}
            onClick={() => { setSelected(new Set()); setError(null); }}>清空</button>
          <span className="tool-muted text-center">{existing.size > 0 ? '已勾选相册中的项目' : '最多 1,000 项'}</span>
          <button type="button" className="tool-primary" disabled={busy || !toAdd.length}
            onClick={() => void run(() => props.onAdd(toAdd))}>{busy ? '添加中…' : '添加 ' + toAdd.length + ' 项'}</button>
        </div>
      </>}>
      <div className="flex items-center gap-2 p-2 sm:px-4">
        <label className="relative min-w-0 flex-1">
          <Search className="absolute left-3 top-3.5 size-4 text-zinc-500" />
          <input aria-label="搜索图库" type="search" className="tool-field w-full pl-9" placeholder="搜索照片或视频"
            value={input} onChange={e => setInput(e.target.value)} />
        </label>
        <select aria-label="媒体类型" value={type ?? ''} className="tool-field"
          onChange={e => setType((e.target.value || undefined) as typeof type)}>
          <option value="">全部</option><option value="photo">照片</option><option value="video">视频</option>
        </select>
      </div>
      <VirtualTimeline filter={filter} density="compact" reloadToken={reloadToken}
        selectedIds={allSelected} selectionModeOverride={!!props.onAdd} browseOnly={!!props.onChoose}
        onToggleSelect={id => change([id], !selected.has(id))} onSelectMultiple={change}
        onOpenLightbox={props.onChoose ?? (item => change([item.id], !selected.has(item.id)))}
        emptyTitle="没有符合条件的项目" emptySubtitle="试试其他关键词或媒体类型" />
    </ToolModal>
  );
}
