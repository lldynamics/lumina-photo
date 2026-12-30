import { useEffect, useState, useSyncExternalStore } from 'react';
import { HeartHandshake, Images, MessageCircle, MessagesSquare, Play, Plus, Users } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useNavigation } from '../../context/NavigationContext';
import { useOverlay } from '../../context/OverlayContext';
import { useAsyncAction } from '../../hooks/useAsync';
import { useRefreshOnReturn, useResource } from '../../hooks/useResource';
import { api } from '../../lib/api';
import { family, gridPageSize, familyReadKey, lastSeen, markSeen, roleLabels, type FamilyAlbum } from '../../lib/family';
import { formatDuration, mediaThumbLgUrl, mediaThumbSmUrl } from '../../lib/format';
import { getSessionProofVersion, subscribeSessionProofVersion } from '../../lib/gallerySession';
import { CollectionHeader, LoadNotice, ToolModal } from '../shared/CollectionTools';
import { MediaPicker } from '../shared/MediaPicker';
import { ErrorBanner } from '../shared/ModalShell';
import { FamilyActivity } from './FamilyActivity';
import { MemberModal } from './MemberModal';
import { useConfirmDiscardCut, FamilyPicks } from './FamilyPicks';
import { familyNotice } from '../../lib/familyPicks';

function CreateModal({ created }: { created: (id: number) => void }) {
  const [name, setName] = useState('');
  const { busy, run, error } = useAsyncAction();
  return (
    <ToolModal title="新建家庭相册" icon={<HeartHandshake className="size-5 text-rose-500" />} busy={busy}>
      <form className="space-y-3 p-4 overflow-y-auto" onSubmit={e => {
        e.preventDefault();
        if (name.trim() && !busy) void run(async () => created((await family.create(name)).id));
      }}>
        <input className="tool-field w-full" placeholder="相册名称" aria-label="相册名称" maxLength={100}
          value={name} disabled={busy} onChange={e => setName(e.target.value)} />
        <p className="tool-muted">创建后可以从图库添加照片，邀请已有账号一起查看。</p>
        <ErrorBanner message={error} />
        <button className="tool-primary w-full" disabled={busy || !name.trim()}>创建相册</button>
      </form>
    </ToolModal>
  );
}

function AlbumGrid({ album, refresh }: { album: FamilyAlbum; refresh: number }) {
  const { openLightbox, setToolDialog } = useOverlay();
  const [index, setIndex] = useState(0);
  const count = Math.ceil((album.itemCount ?? album.ids.length) / gridPageSize);
  const page = Math.max(0, Math.min(index, count - 1));
  const { data, error, reload } = useResource(count ? [album.id, refresh, page, count, album.itemCount, album.itemVersion ??
    album.ids.slice(page * gridPageSize, (page + 1) * gridPageSize).join(',')].join('/') : null,
    async signal => {
      const ids = await family.pageIds(album, page, signal);
      return ids.length ? api.getTimelineItemsByIds(ids, {}, signal) : { items: [] };
    });
  useRefreshOnReturn(() => { if (!album.itemVersion) reload(); }, 45000);
  if (!count || data?.items.length === 0) return (
    <div className="flex flex-col items-center py-10 gap-3 text-center">
      <Images className="size-12 text-zinc-400" />
      <p className="text-sm text-zinc-500">这个相册还没有可见的照片或视频</p>
      {album.role !== 'read' && <button type="button" className="tool-btn" onClick={() => setToolDialog({ kind: 'addPhotos' })}><Plus />从图库添加</button>}
    </div>
  );
  const pages = count > 1 && (
    <div className="flex items-center justify-between py-2">
      <button type="button" disabled={page === 0} onClick={() => setIndex(page - 1)} className="tool-btn">上一页</button>
      <label className="flex gap-1 items-center text-sm">
        <input type="number" min={1} max={count} aria-label="跳至页码" className="tool-field w-20" key={page} defaultValue={page + 1}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          onBlur={e => {
            const value = Math.min(count, Math.max(1, Math.floor(Number(e.target.value) || 1)));
            e.target.value = String(value);
            setIndex(value - 1);
          }} /> / {count}
      </label>
      <button type="button" disabled={page + 1 >= count} onClick={() => setIndex(page + 1)} className="tool-btn">下一页</button>
    </div>
  );
  return (
    <>
      {pages}
      {!data ? <LoadNotice error={error} retry={reload} /> : (
        <div className="grid grid-cols-2 @min-[22rem]:grid-cols-3 @min-[36rem]:grid-cols-4 @min-[52rem]:grid-cols-5 gap-1.5 sm:gap-2">
          {data.items.map(item => (
            <div className="relative rounded-xl overflow-hidden aspect-square bg-zinc-200 dark:bg-zinc-800" key={item.id}>
              <button type="button" className="group block w-full h-full focus-visible:outline-offset-[-3px]"
                onClick={() => openLightbox(item, data.items, { boundary: false })} aria-label={'打开 ' + item.filename}>
                <img alt="" loading="lazy" src={mediaThumbSmUrl(item.id, undefined, item.mtimeMs)}
                  className="w-full h-full object-cover motion-safe:transition-transform group-hover:scale-105" />
                {item.mediaType === 'video' && <span className="absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-black/60 py-1 px-1.5 text-xs text-white">
                  <Play className="size-3" fill="currentColor" />{formatDuration(item.durationMs)}</span>}
              </button>
              <button type="button" aria-label={'查看动态与评论 ' + item.filename} onClick={() => setToolDialog({ kind: 'discussion', mediaId: item.id })}
                className="absolute bottom-0 right-0 size-11 grid place-items-center text-white">
                <span className="bg-black/55 backdrop-blur rounded-full p-2"><MessageCircle className="size-4" /></span>
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function AnnualAlbums({album, refresh}: {album: FamilyAlbum; refresh: number}) {
  const {data, error, reload} = useResource('years/' + album.id + '/' + refresh, signal => family.years(album.id, signal));
  useRefreshOnReturn(reload, 45000);
  const [selected, select] = useState(0);
  if (!data) return <LoadNotice error={error} retry={reload} />;
  const year = data.years.find(y => y.year === selected) ?? data.years[0];
  if (!year) return <p className="tool-muted py-6 text-center">暂无带拍摄年份的照片</p>;
  return <>
    <div className="flex gap-2 mb-3 overflow-x-auto">
      {data.years.map(y => <button type="button" key={y.year} aria-pressed={year.year === y.year}
        className={year.year === y.year ? 'tool-primary shrink-0' : 'tool-btn shrink-0'}
        onClick={() => select(y.year)}>{y.year} 年 · {y.ids.length} 项</button>)}
    </div>
    <p className="tool-muted mb-3">按可见项目的拍摄年份自动更新。无需复制或移动照片。</p>
    <AlbumGrid key={year.year} album={{...album, ids: year.ids, itemCount: undefined, itemVersion: undefined}} refresh={refresh} />
  </>;
}

function AlbumDetail({ album, reload, dirty, setDirty }: {
  album: FamilyAlbum; reload: () => void; dirty: boolean; setDirty: (changed: boolean) => void;
}) {
  const [tab, setTab] = useState<'photos' | 'activity' | 'picks' | 'years'>('photos');
  const confirmDiscardCut = useConfirmDiscardCut(album.id);
  const switchTab = async (next: typeof tab) => {
    if (next === tab || (dirty && !await confirmDiscardCut())) return;
    setDirty(false);
    setTab(next);
  };
  const { reloadToken, showToast } = useCatalog();
  const { toolDialog, setToolDialog } = useOverlay();
  const owner = album.role === 'owner';
  const edit = album.role !== 'read';
  const existing = useResource(edit && toolDialog?.kind === 'addPhotos' ? 'add/' + album.id + '/' + album.itemVersion : null,
    signal => family.itemIds(album, signal));
  const mediaId = toolDialog?.kind === 'discussion' ? toolDialog.mediaId : null;
  useEffect(() => {
    if ((!owner && toolDialog?.kind === 'members') ||
        (!edit && toolDialog?.kind === 'addPhotos')) setToolDialog(null);
  }, [edit, owner, toolDialog, setToolDialog]);

  return (
    <>
      <div className="mx-auto max-w-6xl px-3 pb-5 sm:px-5">
        <div className="flex items-center justify-between py-2 gap-2">
          <div className="tool-muted">{(album.itemCount ?? album.ids.length).toLocaleString()} 项 · {roleLabels[album.role]}</div>
          {owner && <button type="button" className="tool-icon px-2 text-sm" onClick={() => setToolDialog({ kind: 'members' })}>
            <Users />成员 ({album.members.length})</button>}
        </div>
        <div className="tool-tabs mb-3 max-w-xl flex-wrap">
          <button type="button" aria-pressed={tab === 'photos'} onClick={() => switchTab('photos')}><Images className="size-4" />照片</button>
          {album.annual && <button type="button" aria-pressed={tab === 'years'} onClick={() => switchTab('years')}>年度相册</button>}
          {album.picks && <button type="button" aria-pressed={tab === 'picks'} onClick={() => switchTab('picks')}>共同选片</button>}
          <button type="button" aria-pressed={tab === 'activity'} onClick={() => switchTab('activity')}><MessagesSquare className="size-4" />动态</button>
        </div>
        {tab === 'activity' ? <FamilyActivity album={album} reload={reload} /> :
          tab === 'years' && album.annual ? <AnnualAlbums album={album} refresh={reloadToken} /> :
          tab === 'picks' && album.picks ? <FamilyPicks album={album} dirty={dirty} setDirty={setDirty} /> : <AlbumGrid album={album} refresh={reloadToken} />}
      </div>
      {toolDialog?.kind === 'members' && owner && <MemberModal album={album} reload={reload} />}
      {toolDialog?.kind === 'addPhotos' && edit && !existing.data && <ToolModal title="添加照片或视频">
        <LoadNotice error={existing.error} retry={existing.reload} />
      </ToolModal>}
      {toolDialog?.kind === 'addPhotos' && edit && existing.data && <MediaPicker title="添加照片或视频" existing={existing.data}
        onAdd={async ids => {
          await family.add(album.id, ids);
          setToolDialog(null);
          if (!dirty) setTab('photos');
          reload();
          showToast('已添加 ' + ids.length + ' 项');
        }} />}
      {mediaId && <FamilyActivity key={mediaId} album={album} mediaId={mediaId} reload={reload} />}
    </>
  );
}

export default function FamilyView() {
  const { authStatus, reloadToken } = useCatalog();
  const { activeAlbumId, selectFamily } = useNavigation();
  const confirmDiscardCut = useConfirmDiscardCut(activeAlbumId ?? 0);
  const { toolDialog, setToolDialog } = useOverlay();
  // Re-sign private lazy thumbnail URLs when the session proof rotates in place.
  useSyncExternalStore(subscribeSessionProofVersion, getSessionProofVersion, getSessionProofVersion);
  const user = authStatus?.currentUser?.id;
  const [dirty, setDirty] = useState(false);
  useEffect(() => { setDirty(false); }, [activeAlbumId, user]);
  const { data, error, loading, reload } = useResource('family/' + user + '/' + (activeAlbumId ?? 'list'), async signal => {
    // Read the notification cursor first so additions made during the album
    // request cannot be acknowledged before the photo list contains them.
    const { updates } = await family.updates(signal);
    const result = await family.albums(signal);
    return { ...result, updates: new Map(updates.map(u => [u.album, u])) };
  });
  useRefreshOnReturn(reload, 45000);
  useEffect(() => { if (reloadToken) reload(); }, [reloadToken, reload]);
  const album = data?.albums.find(a => a.id === activeAlbumId);
  useEffect(() => {
    if (album && data) markSeen(familyReadKey(user, album.id), data.updates.get(album.id)?.latest ?? 0);
    if ((!loading && activeAlbumId && !album) || (error && !data)) setToolDialog(null);
  }, [album, user, data, activeAlbumId, setToolDialog, error, loading]);

  return (
    <>
      <CollectionHeader title={album?.name ?? '家庭相册'} busy={loading} reload={reload}
        back={activeAlbumId ? async () => { if (!dirty || await confirmDiscardCut()) selectFamily(null); } : undefined}>
        {album && album.role !== 'read' ? (
          <button type="button" className="tool-primary" onClick={() => setToolDialog({ kind: 'addPhotos' })}><Plus />添加</button>
        ) : !activeAlbumId && data?.canCreate && (
          <button type="button" className="tool-primary" onClick={() => setToolDialog({ kind: 'createFamily' })}><Plus />新建</button>
        )}
      </CollectionHeader>
      <section key={activeAlbumId ?? 'list'} data-scroll-container="true" aria-label="家庭相册内容" className="@container flex-1 min-h-0 overflow-y-auto">
        {!data ? <LoadNotice error={error} retry={reload} /> : activeAlbumId ? (
          album ? <AlbumDetail key={String(user) + "/" + album.id} album={album} reload={reload} dirty={dirty} setDirty={setDirty} /> :
            <div className="text-center p-6"><p className="text-sm mb-4">相册已不可用或你已不再是成员</p>
              <button type="button" className="tool-btn" onClick={() => selectFamily(null)}>查看其他相册</button></div>
        ) : data.albums.length ? (
          <div className="grid grid-cols-1 @min-[22rem]:grid-cols-2 @min-[38rem]:grid-cols-3 @min-[56rem]:grid-cols-4 @min-[76rem]:grid-cols-5 gap-x-3 gap-y-5 p-4 sm:p-5">
            {data.albums.map(a => (
              <button type="button" key={a.id} className="group min-w-0 text-left" onClick={() => selectFamily(a.id)}>
                <div className="relative grid place-items-center rounded-2xl overflow-hidden aspect-[5/4] bg-gradient-to-br from-rose-100 to-amber-50 dark:from-rose-950 dark:to-zinc-800">
                  {a.coverId ? <img className="w-full h-full object-cover motion-safe:transition-transform group-hover:scale-105"
                    loading="lazy" src={mediaThumbLgUrl(a.coverId)} alt="" /> : <HeartHandshake className="size-10 text-rose-400" />}
                  {familyNotice(data.updates.get(a.id), lastSeen(familyReadKey(user, a.id))) &&
                    <span className="absolute top-2 left-2 rounded-full px-2 py-1 bg-blue-600 text-white text-xs">{familyNotice(data.updates.get(a.id), lastSeen(familyReadKey(user, a.id)))}</span>}
                </div>
                <span className="block truncate text-sm font-semibold mt-2">{a.name}</span>
                <span className="tool-muted">{(a.itemCount ?? a.ids.length).toLocaleString()} 项 · {roleLabels[a.role]}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="max-w-sm mx-auto px-6 py-10 text-center space-y-3">
            <HeartHandshake className="size-16 p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950 text-rose-500 mx-auto" />
            <h2 className="font-semibold">还没有家庭相册</h2>
            <p className="tool-muted">{data.canCreate ? '把旅途和日常放进同一个相册，邀请家人一起添加照片、点赞和评论。' : '家人邀请你加入后，相册会显示在这里。'}</p>
            {data.canCreate && <button type="button" onClick={() => setToolDialog({ kind: 'createFamily' })} className="tool-primary"><Plus />新建家庭相册</button>}
          </div>
        )}
      </section>
      {toolDialog?.kind === 'createFamily' && data?.canCreate && <CreateModal created={id => {
        setToolDialog(null);
        selectFamily(id);
      }} />}
    </>
  );
}
