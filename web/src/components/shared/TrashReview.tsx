import { useSessionProofVersion } from '../../hooks/useSessionProofVersion';
import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Heart, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { formatBytes, mediaThumbSmUrl } from '../../lib/format';
import { reviewedVersions } from '../../lib/trashReview';
import type { BatchActionResult, MediaFilterParams, MediaItem } from '../../lib/types';
import { ModalShell } from './ModalShell';

export const TrashReview: React.FC<{
  items: MediaItem[];
  filter: MediaFilterParams;
  keeper?: MediaItem;
  initialExclusions?: ReadonlySet<number>;
  onCancel: (excluded: ReadonlySet<number>) => void;
  onDiscard?: () => void;
  morePending?: boolean;
  onApplied: (result: BatchActionResult) => void;
  backHandler: React.MutableRefObject<(() => boolean) | null>;
}> = ({ items, filter, keeper, initialExclusions, onCancel, onDiscard, morePending, onApplied, backHandler }) => {
  useSessionProofVersion();
  const [selected, setSelected] = useState(() => new Set(items.filter(item => !initialExclusions?.has(item.id)).map(item => item.id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const cancel = React.useCallback(() => {
    if (!request.current) onCancel(new Set(items.filter(i => !selected.has(i.id)).map(i => i.id)));
  }, [items, selected, onCancel]);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const previous = backHandler.current;
    backHandler.current = () => { cancel(); return true; };
    return () => { backHandler.current = previous; };
  }, [backHandler, cancel]);

  const chosen = items.filter(item => selected.has(item.id));
  const favorites = chosen.filter(item => item.isFavorite).length;
  const confirm = async () => {
    if (request.current || !chosen.length) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError('');
    try {
      const shown = keeper ? [...chosen, keeper] : chosen;
      const ids = shown.map(item => item.id);
      const indexed = await api.getTimelineItemsByIds(ids, filter, signal, '1');
      const expected = reviewedVersions(shown, indexed.items);
      // An index without a digest needs a single-original read. Never downgrade
      // to an unchecked batch on a missing, changed or inaccessible file.
      for (const [i, row] of expected.entries()) {
        if (row.contentKey) continue;
        const verified = await api.getTimelineItemsByIds([row.id], filter, signal, 'verify');
        expected[i] = reviewedVersions([shown[i]], verified.items)[0];
        if (!expected[i].contentKey) throw new Error(`无法核验「${row.filename}」，请检查原件后再试`);
      }
      if (signal.aborted) return;
      const retained = keeper ? expected.pop() : undefined;
      const result = await api.trashChecked(expected, retained);
      if (!signal.aborted) onApplied(result);
    } catch (err) {
      if (!signal.aborted) setError((err as Error).message || '核验失败，请重试');
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  };

  return (
    <ModalShell open onClose={cancel} onEscape={cancel} disableClose={busy} backdropClass="z-[75]"
      cardClassName="text-zinc-900 dark:text-zinc-100" ariaLabel="复核待删项目" icon={<Trash2 className="size-5 text-rose-500" />}
      title={`复核待删项目 · ${chosen.length} / ${items.length}`} subtitle={morePending ? "只处理本批。其他待删标记保存在挑片进度中。确认后勾选项移入相册回收站，未勾选项计为跳过。" : onDiscard ? "确认后结束本轮，勾选项移入相册回收站，可恢复。返回挑片时，未勾选项计为跳过。" : "勾选的项目将移入相册回收站，可以恢复。未勾选的项目保持原样。"}
      footer={<div className="shrink-0 border-t border-zinc-200 dark:border-zinc-800 p-3 space-y-2 text-sm">
        {error && <p role="alert" className="text-rose-600 dark:text-rose-300 max-h-24 overflow-y-auto break-words">{error}</p>}
        {favorites > 0 && <p className="flex gap-1 items-center text-amber-700 dark:text-amber-300"><AlertCircle className="size-4" />包含 {favorites} 项收藏，请确认</p>}
        <div className="flex items-center flex-wrap justify-end gap-2">
          {onDiscard && <button type="button" disabled={busy} onClick={onDiscard} className="mr-auto px-2 min-h-11 rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800">{morePending ? "放弃本批标记并退出" : "放弃待删标记并退出"}</button>}
          <button type="button" disabled={busy} onClick={cancel} className="px-3 min-h-11 rounded-xl border border-zinc-300 dark:border-zinc-600">{onDiscard ? '返回挑片' : '返回'}</button>
          <button type="button" disabled={busy || !chosen.length} onClick={() => void confirm()} className="px-4 min-h-11 rounded-xl bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50">{busy ? '正在核验原件…' : `确认移入回收站（${chosen.length} 项）`}</button>
        </div>
      </div>}>
      <div className="p-4 overflow-y-auto min-h-0 space-y-3">
        {keeper && <p className="text-sm font-medium break-all">保留首选 · {keeper.filename}</p>}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {items.map(item => <label key={item.id} className={`min-w-0 p-2 rounded-xl cursor-pointer border-2 ${selected.has(item.id) ? 'border-rose-500' : 'border-zinc-200 dark:border-zinc-700'}`}>
            <div className="relative">
              <img className="rounded-lg w-full aspect-[4/3] object-contain bg-zinc-950" src={mediaThumbSmUrl(item.id, undefined, item.mtimeMs)} alt="" loading="lazy" />
              <input aria-label={`待删 ${item.filename}`} type="checkbox" className="absolute top-2 left-2 size-5 accent-rose-600" disabled={busy} checked={selected.has(item.id)}
                onChange={() => { setError(''); setSelected(prev => {
                  const next = new Set(prev);
                  if (next.has(item.id)) next.delete(item.id); else next.add(item.id);
                  return next;
                }); }} />
              {item.isFavorite && <Heart className="absolute top-2 right-2 size-5 text-rose-400 fill-current" aria-label="已收藏" />}
            </div>
            <p className="text-xs break-all mt-1">{item.filename}</p>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">{item.hasLivePhoto ? '实况 · ' : ''}{formatBytes(item.fileSize)}</p>
          </label>)}
        </div>
      </div>
    </ModalShell>
  );
};
