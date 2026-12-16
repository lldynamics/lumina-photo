import { useState } from 'react';
import { Check, HeartHandshake, Plus } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useOverlay } from '../../context/OverlayContext';
import { useSelection, useSelectionActions } from '../../context/SelectionContext';
import { useAsyncAction } from '../../hooks/useAsync';
import { useResource } from '../../hooks/useResource';
import { family, pendingItems, roleLabels } from '../../lib/family';
import { mediaThumbSmUrl } from '../../lib/format';
import { ErrorBanner } from '../shared/ModalShell';
import { LoadNotice, ToolModal } from '../shared/CollectionTools';

export default function AddSelectionModal() {
  const { selectedIds } = useSelection();
  const { handleClearSelection } = useSelectionActions();
  const { showToast } = useCatalog();
  const { setToolDialog } = useOverlay();
  const { data, error, reload } = useResource('albums', family.albums);
  const { busy, error: failure, run } = useAsyncAction();
  const [target, setTarget] = useState<number | 'new' | null>(null);
  const [name, setName] = useState('');
  const albums = data?.albums.filter(a => a.role !== 'read') ?? [];
  const album = albums.find(a => a.id === target);
  const create = !!data?.canCreate && (target === 'new' || !albums.length);
  const ids = pendingItems(selectedIds, album?.ids ?? []);
  const invalid = create ? !name.trim() : !album;
  const duplicate = selectedIds.size - ids.length;

  const submit = () => run(async () => {
    const id = create ? (await family.create(name)).id : album!.id;
    // Creation and adding photos are separate operations. Retry the latter
    // against the created album if the second request fails.
    if (create) { setTarget(id); reload(); }
    await family.add(id, ids);
    setToolDialog(null);
    handleClearSelection();
    showToast('已将 ' + ids.length + ' 项加入「' + (album?.name ?? name.trim()) + '」');
  });

  return (
    <ToolModal title="加入家庭相册" busy={busy} icon={<HeartHandshake className="size-5 text-rose-500" />}
      footer={<>
        <ErrorBanner message={failure || (ids.length > 1000 ? '新增项目超过 1,000 项，请分批添加' : null)} />
        <div className="flex items-center justify-between gap-2">
          <span className="tool-muted">已选 {selectedIds.size} 项{duplicate > 0 && ' · 已有 ' + duplicate + ' 项'}</span>
          <button type="button" className="tool-primary" disabled={busy || invalid || !ids.length || ids.length > 1000}
            onClick={() => void submit()}>{create ? '创建并加入' : ids.length ? '加入 ' + ids.length + ' 项' : '已全部加入'}</button>
        </div>
      </>}>
      <div className="min-h-0 overflow-y-auto p-4 space-y-2">
        {!data ? <LoadNotice error={error} retry={reload} /> : <>
          <p className="tool-muted">只加入所选项目，原文件保持在原位置。成员仍需拥有对应图库的访问权限。</p>
          {albums.map(a => (
            <button type="button" key={a.id} disabled={busy} aria-pressed={target === a.id}
              className="flex w-full items-center gap-3 p-2 rounded-xl text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 aria-pressed:bg-blue-50 dark:aria-pressed:bg-blue-950"
              onClick={() => setTarget(a.id)}>
              {a.coverId ? <img src={mediaThumbSmUrl(a.coverId)} alt="" className="size-12 object-cover rounded-lg" /> :
                <HeartHandshake className="size-12 p-3 rounded-lg bg-rose-50 text-rose-500" />}
              <span className="min-w-0 flex-1"><span className="block truncate font-medium text-sm">{a.name}</span>
                <span className="tool-muted">{a.ids.length} 项 · {roleLabels[a.role]}</span></span>
              {target === a.id && <Check className="size-5 text-blue-600" />}
            </button>
          ))}
          {data.canCreate && (create ? (
            <input aria-label="相册名称" placeholder="新家庭相册名称" value={name} maxLength={100}
              className="tool-field w-full" disabled={busy} onChange={e => setName(e.target.value)} />
          ) : <button type="button" className="tool-btn w-full" disabled={busy} onClick={() => setTarget('new')}><Plus />新建家庭相册</button>)}
          {!albums.length && !data.canCreate && <p className="tool-muted">没有可添加的家庭相册</p>}
        </>}
      </div>
    </ToolModal>
  );
}
