import { useState } from 'react';
import { Check, HeartHandshake, Plus } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigationState } from '../../context/NavigationContext';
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
  const { handleClearSelection, selectedIdsRef } = useSelectionActions();
  const { isViewingLockedFolder } = useNavigationState();
  const { showToast, canEdit } = useCatalog();
  const allowed = canEdit && !isViewingLockedFolder;
  const { setToolDialog } = useOverlay();
  const { data, error, reload } = useResource(allowed ? 'albums' : null, family.albums);
  const { busy, error: failure, run } = useAsyncAction();
  const [target, setTarget] = useState<number | 'new' | null>(null);
  const [name, setName] = useState('');
  const albums = data?.albums.filter(a => a.role !== 'read') ?? [];
  const album = albums.find(a => a.id === target);
  const create = !!data?.canCreate && (target === 'new' || !albums.length);
  const existing = useResource(album ? 'items/' + album.id : null, signal => family.itemIds(album!, signal));
  const ids = pendingItems(selectedIds, existing.data ?? []);
  const invalid = !allowed || (create ? !name.trim() || !data?.createWithItems : !album || !existing.data);
  const duplicate = selectedIds.size - ids.length;

  const submit = () => run(async () => {
    if (invalid || !ids.length || ids.length > 1000) return;
    if (create) await family.create(name, ids);
    else await family.add(album!.id, ids);
    setToolDialog(null);
    if (selectedIdsRef.current === selectedIds) handleClearSelection();
    showToast('已将 ' + ids.length + ' 项加入「' + (album?.name ?? name.trim()) + '」');
  });

  return (
    <ToolModal title="加入家庭相册" busy={busy} icon={<HeartHandshake className="size-5 text-rose-500" />}
      footer={<>
        <ErrorBanner message={failure || existing.error ||
          (!allowed ? '当前选择不可加入家庭相册' : create && !data?.createWithItems ? '请先升级相册服务以支持创建并加入' : null) ||
          (ids.length > 1000 ? '新增项目超过 1,000 项，请分批添加' : null)} />
        <div className="flex items-center justify-between gap-2">
          <span className="tool-muted">已选 {selectedIds.size} 项{duplicate > 0 && ' · 已有 ' + duplicate + ' 项'}</span>
          <button type="button" className="tool-primary" disabled={busy || invalid || !ids.length || ids.length > 1000}
            onClick={() => void submit()}>{create ? '创建并加入' : ids.length ? '加入 ' + ids.length + ' 项' : '已全部加入'}</button>
        </div>
      </>}>
      <div className="min-h-0 overflow-y-auto p-4 space-y-2">
        {!allowed ? <p className="tool-muted">当前选择不可加入家庭相册。</p> : !data ? <LoadNotice error={error} retry={reload} /> : <>
          <p className="tool-muted">只加入所选项目，原文件保持在原位置。成员仍需拥有对应图库的访问权限。</p>
          {albums.map(a => (
            <button type="button" key={a.id} disabled={busy} aria-pressed={target === a.id}
              className="flex w-full items-center gap-3 p-2 rounded-xl text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 aria-pressed:bg-blue-50 dark:aria-pressed:bg-blue-950"
              onClick={() => setTarget(a.id)}>
              {a.coverId ? <img src={mediaThumbSmUrl(a.coverId)} alt="" className="size-12 object-cover rounded-lg" /> :
                <HeartHandshake className="size-12 p-3 rounded-lg bg-rose-50 text-rose-500" />}
              <span className="min-w-0 flex-1"><span className="block truncate font-medium text-sm">{a.name}</span>
                <span className="tool-muted">{a.itemCount ?? a.ids.length} 项 · {roleLabels[a.role]}</span></span>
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
