import { useState } from 'react';
import { apiGet, apiPost } from '../../lib/api';
import { useResource } from '../../hooks/useResource';
import { encodeEntry, initialAdjustments, validateReceipt, valueFor, type Entry, type Receipt } from '../../lib/mobileSync';
import type { MediaItem } from '../../lib/types';
import { AdjustEditor, AdjustPreview } from '../insights/AdjustEditor';

type Snapshot = { photo: MediaItem; entry?: Entry; readonly: boolean };

export function usePhotoAdjustments(item?: MediaItem) {
  const key = item?.mediaType === 'photo' && !item.isMissing
    ? [item.id, item.mtimeMs, item.fileSize, item.sourceVersion, item.contentKey].join('/') : null;
  return useResource(key, async signal => {
    const snapshot = await apiGet<Snapshot>('/api/mobile/adjust/' + item!.id, signal);
    const { photo, entry } = snapshot;
    if (!photo.sourceVersion || photo.id !== item!.id || photo.mtimeMs !== item!.mtimeMs ||
        photo.fileSize !== item!.fileSize || (item!.sourceVersion && item!.sourceVersion !== photo.sourceVersion) ||
        (item!.contentKey && photo.contentKey !== item!.contentKey) ||
        (entry && (entry.item !== photo.id || entry.kind !== 'adjust'))) {
      throw new Error('原件已变化，请刷新后再编辑');
    }
    return { ...snapshot, value: valueFor(entry, 'adjust') };
  });
}

type EditActions = { busy: boolean; setBusy: (saving: boolean) => void; cancel: () => void; saved: () => void };

export function LightboxAdjust({ resource, ...actions }: EditActions & { resource: ReturnType<typeof usePhotoAdjustments> }) {
  const { data, error, reload } = resource;
  if (!data) return <div className="p-5 text-sm text-white">
    <p>{error || '正在核对原件与同步记录…'}</p>
    {error && <button type="button" className="p-3" onClick={reload}>重试</button>}
    <button type="button" className="p-3" onClick={actions.cancel} disabled={actions.busy}>取消</button>
  </div>;
  return <Draft key={data.photo.id} snapshot={data} {...actions} />;
}

function Draft({ snapshot, cancel, saved, busy, setBusy }: { snapshot: Snapshot } & EditActions) {
  const [base] = useState(snapshot);
  const [value, setValue] = useState(() => valueFor(base.entry, 'adjust'));
  const [comparing, compare] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (busy || base.readonly) return;
    setBusy(true);
    try {
      const change = encodeEntry('adjust', value, base.photo, base.entry?.revision ?? 0);
      const { result } = await apiPost<{ result: Receipt[] }>('/api/mobile/sync', { changes: [change] });
      if (validateReceipt(change, result).conflict) throw new Error('其他设备已更新。未覆盖其调整，请关闭编辑器并重新打开照片。');
      saved();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };
  return <div className="min-h-0 flex-1 flex flex-col md:flex-row text-white"
    onKeyDownCapture={e => { if (busy && e.key === 'Escape') e.preventDefault(); }}>
    <div className="relative flex-1 flex items-center justify-center min-h-0 min-w-0">
      <AdjustPreview item={base.photo} value={comparing ? initialAdjustments : value} />
      <button type="button" className="absolute bottom-2 rounded-full px-4 py-2 text-xs bg-black/70 touch-none"
        onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); compare(true); }}
        onPointerUp={() => compare(false)} onLostPointerCapture={() => compare(false)}
        onKeyDown={e => { if (e.key === ' ') compare(true); }} onKeyUp={() => compare(false)}
        onBlur={() => compare(false)}>{comparing ? '原图' : '按住对比原图'}</button>
    </div>
    <div className="flex flex-col h-[46%] md:h-auto md:w-80 bg-white text-zinc-900 dark:bg-zinc-900 dark:text-white">
      <fieldset disabled={busy || base.readonly} className="flex-1 min-h-0 overflow-y-auto p-4">
        <AdjustEditor value={value} onChange={setValue} />
      </fieldset>
      {error && <p role="alert" className="px-4 text-sm text-red-600 dark:text-red-300">{error}</p>}
      <div className="flex gap-3 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-zinc-500/20">
        <button type="button" disabled={busy} onClick={cancel} className="px-3">取消</button>
        <button type="button" disabled={busy || base.readonly} onClick={save} className="flex-1 bg-blue-600 text-white rounded-xl min-h-11">
          {busy ? '保存中…' : '保存无损调整'}
        </button>
      </div>
    </div>
  </div>;
}
