import { useSessionProofVersion } from '../../hooks/useSessionProofVersion';
import { useEffect, useRef, useState } from 'react';
import { Heart, Image, MessageCircle, Send } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useOverlay } from '../../context/OverlayContext';
import { useAsyncAction } from '../../hooks/useAsync';
import { useRefreshOnReturn, useResource } from '../../hooks/useResource';
import { family, type Activity, type FamilyAlbum, type FamilyEvent } from '../../lib/family';
import { mediaThumbLgUrl, mediaThumbSmUrl } from '../../lib/format';
import { LoadNotice, ToolModal } from '../shared/CollectionTools';
import { ErrorBanner } from '../shared/ModalShell';

const labels = { add: '添加了照片或视频', cover: '设置了相册封面', like: '赞了这一项', comment: '评论了这一项' };

function Feed({ first, albumId, mediaId }: { first: Activity; albumId: number; mediaId?: number }) {
  useSessionProofVersion();
  const { setToolDialog } = useOverlay();
  const [older, setOlder] = useState<FamilyEvent[]>([]);
  const [more, setMore] = useState(first.more);
  const { busy, run, error } = useAsyncAction();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const events = first.events.concat(older);
  const load = () => run(async () => {
    const controller = new AbortController();
    request.current = controller;
    const page = await family.activity(albumId, controller.signal, mediaId, events.at(-1)?.id);
    setOlder(prev => [...prev, ...page.events]);
    setMore(page.more);
  });
  if (!events.length) return <p className="tool-muted py-6 text-center">还没有动态</p>;
  return (
    <div className="min-w-0">
      <ol className="divide-y divide-zinc-100 dark:divide-zinc-800">
        {events.map(event => (
          <li key={event.id} className="flex gap-3 py-3 text-sm">
            {!mediaId && (
              <button type="button" className="shrink-0 self-start" aria-label="查看这项动态"
                onClick={() => setToolDialog({ kind: 'discussion', mediaId: event.mediaId })}>
                <img className="size-14 rounded-xl bg-zinc-200 object-cover" src={mediaThumbSmUrl(event.mediaId)} loading="lazy" alt="" />
              </button>
            )}
            <div className="min-w-0">
              <div className="break-all"><b className="mr-1 font-medium">{event.mine ? '我' : event.author}</b>
                <span className="tool-muted">{labels[event.kind]}</span></div>
              {event.message && <p className="whitespace-pre-wrap break-words py-1">{event.message}</p>}
              <time className="tool-muted" dateTime={new Date(event.created).toISOString()}>{new Date(event.created).toLocaleString('zh-CN')}</time>
            </div>
          </li>
        ))}
      </ol>
      <ErrorBanner message={error} />
      {more && <button type="button" className="tool-btn w-full" disabled={busy} onClick={() => void load()}>更早的动态</button>}
    </div>
  );
}

export function FamilyActivity({ album, mediaId, reload }: { album: FamilyAlbum; mediaId?: number; reload: () => void }) {
  const { showToast } = useCatalog();
  const { data, loading, error, reload: refresh } = useResource(album.id + '/' + (mediaId ?? ''),
    signal => family.activity(album.id, signal, mediaId));
  useRefreshOnReturn(refresh, 45000);
  const { run, busy, error: failure } = useAsyncAction();
  const [comment, setComment] = useState('');
  const visible = album.role !== 'read';
  const feed = data
    ? <Feed key={data.events.map(e => e.id).join(',')} first={data} albumId={album.id} mediaId={mediaId} />
    : <LoadNotice error={error} retry={refresh} />;
  if (!mediaId) return (
    <div className="mx-auto max-w-2xl px-1">
      <div className="flex items-center justify-between"><h2 className="font-semibold">相册动态</h2>
        <button type="button" disabled={loading} className="tool-btn" onClick={refresh}>刷新动态</button></div>
      {feed}
    </div>
  );

  const send = (kind: 'like' | 'unlike' | 'cover' | 'comment') => run(async () => {
    await family.react(album.id, mediaId, kind, kind === 'comment' ? comment.trim() : undefined);
    if (kind === 'comment') setComment('');
    if (kind === 'cover') { showToast('已更新相册封面'); reload(); }
    refresh();
  });
  const disabled = busy || loading || !data;
  return (
    <ToolModal title="照片动态" large busy={busy} icon={<MessageCircle className="size-5 text-blue-500" />}
      footer={visible ? <>
        <ErrorBanner message={failure} />
        <form onSubmit={e => { e.preventDefault(); if (!disabled && comment.trim()) void send('comment'); }} className="flex items-center gap-2">
          <input aria-label="评论内容" value={comment} onChange={e => setComment(e.target.value)}
            maxLength={500} placeholder="写下评论…" className="tool-field flex-1" disabled={busy} />
          <button className="tool-primary" disabled={disabled || !comment.trim()}><Send />发送</button>
        </form>
      </> : <p className="tool-muted text-center">你可以查看此相册的照片和动态</p>}>
      <div className="grid min-h-0 flex-1 overflow-y-auto @min-[38rem]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] @min-[38rem]:grid-rows-[minmax(0,1fr)]">
        {data && <div className="bg-zinc-950 flex items-center justify-center">
          <img src={mediaThumbLgUrl(mediaId)} alt="动态对应的照片或视频封面"
            className="w-full object-contain max-h-[36dvh] @min-[38rem]:max-h-full" />
        </div>}
        <div className="min-w-0 px-4 py-2 @min-[38rem]:overflow-y-auto">
          {data && <div className="flex flex-wrap gap-2 items-center justify-between">
            <button type="button" aria-label={data.liked ? '取消点赞' : '点赞'} aria-pressed={data.liked} disabled={!visible || disabled}
              className="tool-btn aria-pressed:text-rose-500" onClick={() => void send(data.liked ? 'unlike' : 'like')}>
              <Heart fill={data.liked ? 'currentColor' : 'none'} />{data.likes} 赞
            </button>
            {album.role === 'owner' &&
              <button type="button" className="tool-btn" disabled={disabled} onClick={() => void send('cover')}>
                <Image />{album.coverId === mediaId ? '固定此封面' : '设为封面'}
              </button>}
          </div>}
          {feed}
        </div>
      </div>
    </ToolModal>
  );
}
