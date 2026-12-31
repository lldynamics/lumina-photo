import { useRef, useState } from 'react';
import { MonitorSmartphone } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useOverlay } from '../../context/OverlayContext';
import { useAsyncAction } from '../../hooks/useAsync';
import { useResource } from '../../hooks/useResource';
import { ApiHttpError, apiPost, apiGet } from '../../lib/api';
import { formatDuration, mediaThumbLgUrl, mediaVideoUrl } from '../../lib/format';
import {
  encodeEntry, kindNames, reviewConflict, syncKey, validateReceipt, valueFor,
  type Receipt, type Replica, type Settings, type SyncKind,
} from '../../lib/mobileSync';
import type { MediaItem } from '../../lib/types';
import { ToolModal } from '../shared/CollectionTools';
import { ErrorBanner } from '../shared/ModalShell';
import { AdjustEditor, AdjustPreview } from './AdjustEditor';
import { LayoutEditor } from './LayoutEditor';

function initialValues(replica: Replica, item: MediaItem | null): Settings {
  const read = <K extends SyncKind>(kind: K) => valueFor(replica.records.get(syncKey(kind, item?.id)), kind);
  return {
    layout: valueFor(replica.records.get(syncKey('layout')), 'layout'),
    wall: read('wall'), progress: read('progress'), review: read('review'), adjust: read('adjust'),
  };
}

type EditorProps = {
  replica: Replica; item: MediaItem | null; initialKind: SyncKind; readonly: boolean; reload: () => void;
};

export function SyncEditor(props: EditorProps & { loading: boolean }) {
  const item = props.item;
  // A picker can finish while the replica refreshes. Wait for both reads
  // before mounting the draft, then preserve it across later refreshes.
  const [started, setStarted] = useState(false);
  const { data, error } = useResource(item ? 'version/' + item.id : null, async signal => {
    const { items } = await apiGet<{ items: MediaItem[] }>(`/api/timeline/items?ids=${item!.id}&contentKey=1`, signal);
    const current = items[0];
    if (!current?.sourceVersion || current.isMissing || current.id !== item!.id ||
        current.mtimeMs !== item!.mtimeMs || current.fileSize !== item!.fileSize ||
        (item!.sourceVersion && current.sourceVersion !== item!.sourceVersion) ||
        (item!.contentKey && current.contentKey !== item!.contentKey)) {
      throw new Error('原件已更改或尚未完成索引，请刷新后重新选择');
    }
    return current;
  });
  if (item && !data) return <ToolModal title="核对原件" busy={false}><p className="p-4">{error ?? '正在读取原件版本…'}</p></ToolModal>;
  if (!started && props.loading) return <ToolModal title="同步记录" busy={false}><p className="p-4">正在读取同步记录…</p></ToolModal>;
  if (!started) setStarted(true);
  return <Draft {...props} item={data ?? null} />;
}

function Draft({ replica, item, initialKind, readonly, reload }: EditorProps) {
  const { showToast } = useCatalog();
  const { setToolDialog } = useOverlay();
  // A background refresh must not rebase an open draft onto a new revision.
  const [base] = useState(replica);
  const [original] = useState(() => initialValues(base, item));
  const [values, setValues] = useState(original);
  const [kind, setKind] = useState(initialKind);
  const { busy, error, run, clearError } = useAsyncAction();
  const [stale, setStale] = useState(false);
  const [playbackError, setPlaybackError] = useState(false);
  const [duration, setDuration] = useState((item?.durationMs ?? 0) / 1000);
  const video = useRef<HTMLVideoElement>(null);
  const entry = base.records.get(syncKey(kind, item?.id));
  const tabs: SyncKind[] = ['wall', item?.mediaType === 'video' ? 'progress' : 'adjust', 'review'];
  const seconds = values.progress.seconds;
  const review = values.review;
  const incompatible = kind === 'review' && reviewConflict(review);
  const update = <K extends SyncKind>(field: K, value: Settings[K]) => setValues(prev => ({ ...prev, [field]: value }));
  const seek = (time: number) => {
    const position = Math.min(duration || 31536000, Math.max(0, time));
    update('progress', { seconds: position });
    if (video.current && video.current.readyState >= 1) video.current.currentTime = position;
  };
  const close = () => setToolDialog(null);
  const save = () => run(async () => {
    const value = kind === 'progress' && video.current?.readyState && !playbackError
      ? { seconds: video.current.currentTime } : values[kind];
    const change = encodeEntry(kind, value, item, entry?.revision ?? 0);
    try {
      const { result } = await apiPost<{ result: Receipt[] }>('/api/mobile/sync', { changes: [change] });
      if (validateReceipt(change, result).conflict) {
        setStale(true);
        throw new Error('其他设备已更新这条记录。你的修改尚未写入，请重新读取后再编辑。');
      }
      close();
      reload();
      showToast('已保存' + kindNames[kind]);
    } catch (err) {
      if (err instanceof ApiHttpError && [403, 404, 409].includes(err.status)) setStale(true);
      throw err;
    }
  });
  const unavailable = !!(item?.isMissing || (item && !Number.isFinite(item.mtimeMs)));
  return (
    <ToolModal large title={item ? item.filename : '相册布局'} busy={busy} icon={<MonitorSmartphone className="size-5 shrink-0 text-blue-500" />}
      footer={<>
        <ErrorBanner message={error} className="mb-1" />
        <div className="flex items-center justify-between gap-2">
          <span className="tool-muted">{readonly ? '当前账号只读' : unavailable ? '当前文件不可用' :
            entry ? '版本 ' + entry.revision + ' · 仅保存当前项' : '仅保存当前项'}</span>
          {stale ? (
            <button type="button" className="tool-btn" onClick={() => { close(); reload(); }}>放弃草稿并刷新</button>
          ) : readonly || unavailable ? (
            <button type="button" className="tool-btn" onClick={close}>完成</button>
          ) : (
            <button type="button" className="tool-primary" onClick={() => void save()} disabled={busy || incompatible}>
              {busy ? '正在保存…' : '保存' + kindNames[kind]}
            </button>
          )}
        </div>
      </>}>
      {!item ? (
        <div className="flex-1 min-h-0 overflow-y-auto p-4">
          <fieldset disabled={readonly || busy || stale} className="min-w-0">
            <LayoutEditor value={values.layout} onChange={next => update('layout', next)} />
          </fieldset>
        </div>
      ) : <>
        <div className="tool-tabs mx-2 my-1.5 shrink-0">
          {tabs.map(tab => <button type="button" key={tab} aria-pressed={kind === tab} disabled={busy || stale}
            onClick={() => { clearError(); setKind(tab); }}>{kindNames[tab]}</button>)}
        </div>
        <div className="flex-1 min-h-0 flex flex-col @min-[31rem]:flex-row">
          <div className="bg-zinc-950 flex items-center justify-center min-h-0 h-[min(29dvh,16rem)] @min-[31rem]:h-full @min-[31rem]:w-2/5 @min-[38rem]:w-1/2 shrink-0">
            {kind === 'adjust' ? <AdjustPreview item={item} value={values.adjust} /> :
              kind === 'progress' && !playbackError ? (
                <video className="w-full h-full object-contain" controls playsInline preload="metadata" ref={video}
                  aria-label="接续播放" src={mediaVideoUrl(item.id)} poster={mediaThumbLgUrl(item.id)}
                  onError={() => setPlaybackError(true)}
                  onLoadedMetadata={e => {
                    const player = e.currentTarget;
                    if (Number.isFinite(player.duration)) setDuration(player.duration);
                    player.currentTime = Math.min(seconds, player.duration || seconds);
                  }}
                  onTimeUpdate={e => {
                    if (!readonly && !busy && e.currentTarget.readyState) update('progress', { seconds: e.currentTarget.currentTime });
                  }} />
              ) : <img src={mediaThumbLgUrl(item.id, undefined, item.mtimeMs)} className="max-h-full object-contain" alt={item.filename} />}
          </div>
          <div key={kind} className="flex-1 min-h-0 min-w-0 overflow-y-auto p-4">
            <fieldset disabled={readonly || busy || unavailable || stale} className="space-y-3 min-w-0 text-sm">
              {kind === 'wall' && <>
                <legend className="font-semibold mb-2">在手机上接着浏览</legend>
                <p className="tool-muted">将这项设为下次浏览的位置。每个账号只保留一个位置。</p>
                <div className="tool-tabs">
                  <button type="button" aria-pressed={values.wall.source === 'nas'} onClick={() => update('wall', { source: 'nas' })}>NAS 图库</button>
                  <button type="button" aria-pressed={values.wall.source === 'all'} onClick={() => update('wall', { source: 'all' })}>全部照片</button>
                </div>
              </>}
              {kind === 'review' && <>
                <legend className="font-semibold mb-2">手机挑片</legend>
                <label className="flex items-center gap-2 min-h-11">
                  <input type="checkbox" className="size-5 accent-blue-600" checked={review.pending}
                    onChange={e => update('review', { ...review, pending: e.target.checked })} />标为待复核
                </label>
                {incompatible && <p role="alert" className="text-sm text-amber-800 dark:text-amber-300">
                  手机会优先保留此项。要加入待复核，请先取消下方的保留标记。
                </p>}
                {(['kept', 'ignored'] as const).map(group => {
                  const count = original.review[group].length;
                  if (!count) return null;
                  const label = group === 'kept' ? '保留' : '忽略';
                  const active = review[group].length > 0;
                  return (
                    <div key={group} className="flex flex-wrap items-center justify-between gap-1">
                      <span>{count} 组 · {active ? '已' : '将取消'}{label}</span>
                      <button type="button" className="tool-btn"
                        onClick={() => update('review', { ...review, [group]: active ? [] : original.review[group] })}>
                        {active ? '取消' : '恢复'}{label}标记
                      </button>
                    </div>
                  );
                })}
                <p className="tool-muted">手机匹配到同一份原件和分组后会应用记录。修改标记不会删除照片。</p>
              </>}
              {kind === 'progress' && <>
                <legend className="font-semibold mb-2">播放到 {formatDuration(seconds * 1000)}{duration > 0 && ' / ' + formatDuration(duration * 1000)}</legend>
                {playbackError && <p className="tool-muted">浏览器无法直接播放此视频，可以手动设置秒数。</p>}
                {duration > 0 ?
                  <input aria-label="播放位置" type="range" className="w-full h-11 accent-blue-600" min={0} max={duration} step={0.1} value={seconds}
                    onChange={e => seek(Number(e.target.value))} /> :
                  <input aria-label="播放秒数" type="number" className="tool-field w-full" min={0} max={31536000} value={seconds}
                    onChange={e => seek(Number(e.target.value))} />}
                <button type="button" className="tool-btn" onClick={() => { video.current?.pause(); seek(0); }}>从头开始</button>
              </>}
              {kind === 'adjust' && <AdjustEditor value={values.adjust} onChange={next => update('adjust', next)} />}
            </fieldset>
          </div>
        </div>
      </>}
    </ToolModal>
  );
}
