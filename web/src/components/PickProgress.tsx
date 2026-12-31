import { useSessionProofVersion } from '../hooks/useSessionProofVersion';
import { debugFallback } from '../lib/debug';
import React, { useEffect, useState } from 'react';
import { BookmarkCheck, CheckCircle2, Cloud, Loader2, Play, Star } from 'lucide-react';
import type { PickSession } from '../hooks/usePickDraft';
import { api } from '../lib/api';
import { mediaThumbSmUrl } from '../lib/format';
import { pickCounts, requireRemotePickVersions } from '../lib/triageDraft';
import { REVIEW_LIMIT } from '../lib/trashReview';
import type { TriageExchange } from '../lib/types';

const primary = 'flex min-h-11 items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 font-medium disabled:opacity-50';
const secondary = 'px-3 min-h-11 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-50';
type Confirm = 'clear' | 'new' | 'pull' | 'push' | 'remove';

interface Props {
  session: PickSession;
  busy: boolean;
  setBusy: (flag: boolean) => void;
  onExit: () => void;
  onContinue: () => void;
  onReview: () => void;
  onChanged: () => void;
}

export const PickProgress: React.FC<Props> = ({ session, busy, setBusy, onExit, onContinue, onReview, onChanged }) => {
  useSessionProofVersion();
  const {draft, saved, preferred, pending, favorites} = session;
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [message, setMessage] = useState('');
  const [remote, setRemote] = useState<TriageExchange>();
  const syncKey = 'lumina.picks.sync.' + session.key;
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(syncKey) === '1'; } catch { return false; }
  });
  const [refresh, setRefresh] = useState(0);
  const [fetching, setFetching] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const request = new AbortController();
    setFetching(true);
    setRemote(undefined);
    setMessage('');
    api.getTriageProgress(request.signal, true).then(result => {
      if (!request.signal.aborted) setRemote(result);
    }).catch(error => {
      if (!request.signal.aborted) setMessage(error.message || '无法读取 NAS 进度');
    }).finally(() => { if (!request.signal.aborted) setFetching(false); });
    return () => request.abort();
  },[enabled,refresh]);

  const range = saved?.draft ?? draft;
  const viewed = range.marks.length;
  const left = range.ids.length - viewed;
  const counts = pickCounts(range);
  const waiting = counts.t + counts.f;
  const batchDone = draft.batchSize && draft.marks.length - draft.batchStart >= draft.batchSize;
  const first = saved || !draft.ids.length;
  const title = saved ? '继续上次挑片' : !range.ids.length ? '暂无挑片进度' : !left ? '这批已看完' : batchDone ? '这一批已看完' : '挑片进度';
  const questions: Record<Confirm,string> = {
    clear: '清除本浏览器的进度与待复核标记？这不会更改照片或 NAS 上的草稿。',
    new: '用当前筛选重新开始？这会替换本浏览器上次的进度与待复核标记。',
    pull: '用 NAS 进度替换本浏览器的挑片草稿？待复核标记不会自动应用。',
    push: '用本浏览器的进度替换此账号在 NAS 上的草稿？',
    remove: '清除 NAS 上的挑片草稿？其他设备已经保存在本机的进度不会改变。',
  };

  const perform = async (action: Confirm) => {
    if (busy) return;
    setConfirm(null);
    setBusy(true);
    setMessage('');
    try {
      if (action === 'clear') {
        if (await session.discard()) onExit();
      } else if (action === 'new') {
        await session.load();
      } else if (action === 'pull' && remote?.revision) {
        const latest = await api.getTriageProgress();
        if (latest.revision !== remote.revision) {
          setRemote(latest);
          throw new Error('NAS 进度已变化，请重新确认要接续的版本。');
        }
        if (!latest.draft) {
          setRemote(latest);
          throw new Error('之前的原件均已失效或不可访问，本机进度已保留。');
        }
        await session.resume(latest.draft, latest.removed);
      } else if (remote && (action === 'push' || action === 'remove')) {
        if (action === 'push') requireRemotePickVersions(draft);
        const result = await api.saveTriageProgress(action === 'push' ? draft : null,remote.revision);
        setRemote(result);
        setMessage(action === 'push' ? '已保存到 NAS。' : '已清除 NAS 进度。');
      }
    } catch (error) { setMessage((error as Error).message || '更新进度失败'); }
    finally { setBusy(false); }
  };

  const applyFavorites = async () => {
    const items = favorites.slice(0,REVIEW_LIMIT);
    if (busy || !items.length) return;
    setBusy(true);
    setMessage('');
    try {
      const mediaIds = items.map(item=>item.id);
      requireRemotePickVersions(draft, mediaIds);
      await api.batchMedia({action:'favorite',mediaIds,requireAll:true,
        expectedSourceVersions:Object.fromEntries(mediaIds.map(id=>[id,draft.versions[id]]))});
      session.revise(new Set(mediaIds),'k');
      onChanged();
    } catch (error) { setMessage((error as Error).message || '收藏失败'); }
    finally { setBusy(false); }
  };

  if (confirm) return <div className="p-5 space-y-5 max-w-sm" role="alertdialog" aria-label="确认挑片操作">
    <p className="leading-relaxed">{questions[confirm]}</p>
    <div className="flex justify-end gap-3">
      <button type="button" className={secondary} onClick={() => setConfirm(null)}>取消</button>
      <button type="button" className={primary} onClick={() => void perform(confirm)}>确认</button>
    </div>
  </div>;

  return <div className="w-full h-full overflow-y-auto overscroll-contain">
    <fieldset disabled={busy || session.loading} className="max-w-lg min-w-0 mx-auto px-3 pt-4 pb-[max(2rem,env(safe-area-inset-bottom))] text-sm space-y-5">
      <section className="space-y-4 rounded-3xl bg-zinc-900 p-5">
        <div className="flex items-center gap-3">
          <div className="rounded-2xl bg-teal-400/10 p-3 text-teal-300">
            {!left && !saved ? <CheckCircle2 /> : <BookmarkCheck />}
          </div>
          <div className="min-w-0">
            <h2 className="text-xl font-semibold">{title}</h2>
            <p className="text-xs text-zinc-400 truncate mt-1">{saved?.label || session.label}
              {saved && ' · ' + new Date(saved.savedAt).toLocaleString()}</p>
          </div>
        </div>
        <div className="space-y-2">
          <div className="flex flex-wrap gap-x-3 justify-between text-zinc-300 tabular-nums">
            <span>已看 {viewed} / {range.ids.length}</span>
            <span>跳过 {counts.s} · 待复核 {waiting}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-700">
            <div className="h-full bg-teal-400 rounded-full" style={{width: (100 * viewed / Math.max(1,range.ids.length)) + '%'}} />
          </div>
        </div>
        {saved ? <>
          <p className="text-sm text-zinc-300">按上次的顺序继续，跳过已失效或无权查看的照片。不会自动收藏或删除。</p>
          <button type="button" className={primary + ' w-full'} onClick={() => void session.load(saved)}><Play className="size-4" />继续上次挑片</button>
          <button type="button" className={secondary + ' w-full'} onClick={() => setConfirm('new')}>从当前筛选重新开始</button>
        </> : <>
          {preferred && <div className="flex gap-3 items-center">
            <img src={mediaThumbSmUrl(preferred.id, undefined, preferred.mtimeMs)} className="size-14 object-cover rounded-lg" alt="" />
            <div className="flex-1 min-w-0"><span className="text-amber-300 flex items-center gap-1"><Star className="size-3.5 fill-current" />首选</span><p className="truncate">{preferred.filename}</p></div>
            <button type="button" className="min-h-11 text-zinc-300" onClick={() => session.update(d => ({...d,preferred:undefined}))}>取消</button>
          </div>}
          {left > 0 && <button type="button" className={primary + ' w-full'} onClick={onContinue}>
            {batchDone ? '继续下一批（' + Math.min(20,left) + ' 项）' : '继续挑片'}
          </button>}
          {pending.length > 0 && <button type="button" onClick={onReview} className={secondary + ' w-full text-rose-200'}>
            复核待删（{Math.min(pending.length, REVIEW_LIMIT)} 项）{counts.t > REVIEW_LIMIT && ' · 分批核对'}
          </button>}
          {favorites.length > 0 && <div className="space-y-3">
            <p>来自其他设备的待收藏项目{counts.f > REVIEW_LIMIT && ' · 分批核对'}</p>
            <div className="grid grid-cols-5 gap-2 max-h-48 overflow-y-auto">
              {favorites.slice(0,REVIEW_LIMIT).map(item => <img key={item.id} alt={item.filename} loading="lazy"
                className="w-full aspect-square object-contain rounded-lg" src={mediaThumbSmUrl(item.id, undefined, item.mtimeMs)} />)}
            </div>
            <div className="flex gap-3 flex-wrap">
              <button type="button" className={secondary} onClick={() => void applyFavorites()}>应用 {Math.min(REVIEW_LIMIT,favorites.length)} 项收藏</button>
              <button type="button" className={secondary} onClick={() => session.revise(new Set(favorites.slice(0,REVIEW_LIMIT).map(i=>i.id)),'s')}>跳过这些收藏</button>
            </div>
          </div>}
          {draft.ids.length > 0 && <button type="button" className={secondary + ' w-full'} onClick={async () => { if (await session.save()) onExit(); }}>保存进度并退出</button>}
          {left > 0 && <div className="flex items-center justify-between gap-2">
            <span>每批浏览</span>
            <div className="p-1 rounded-xl bg-black/50">
              {([20,0] as const).map(size => <button type="button" key={size} aria-pressed={draft.batchSize===size}
                className={'px-3 min-h-10 rounded-lg ' + (draft.batchSize===size ? 'bg-zinc-700' : 'text-zinc-300')}
                onClick={() => session.update(d => d.batchSize===size ? d : {...d,batchSize:size,batchStart:d.marks.length})}>
                {size ? '20 张' : '连续浏览'}</button>)}
            </div>
          </div>}
        </>}
      </section>

      <section className="space-y-3 px-1">
        <label className="min-h-11 flex items-center justify-between gap-3 font-medium">
          <span className="inline-flex items-center gap-2"><Cloud className="size-5 text-blue-300" />同步挑片草稿</span>
          <input type="checkbox" role="switch" className="size-5" checked={enabled} onChange={event => {
            setEnabled(event.target.checked);
            setMessage(''); setRemote(undefined);
            try { localStorage.setItem(syncKey,event.target.checked ? '1' : '0'); } catch { /* Per-session only. */ debugFallback('PickProgress.saveProgress'); }
          }} />
        </label>
        <p className="text-xs text-zinc-400 leading-relaxed">默认只保存在本浏览器。开启后可手动读写本账号在 NAS 上的一份进度，仅同步照片编号、版本和挑片标记。关闭不会删除已上传的草稿。</p>
        {enabled && (fetching ? <Loader2 className="animate-spin size-5" /> : <>
          {remote && <p className="text-zinc-300">
            {remote.summary ? 'NAS 上次同步时已看 ' + remote.summary.viewed + ' / ' + remote.summary.count :
              remote.draft ? 'NAS 已看 ' + remote.draft.marks.length + ' / ' + remote.draft.ids.length : 'NAS 暂无可接续进度'}
            {remote.savedAt && ' · ' + new Date(remote.savedAt).toLocaleString()}
            {remote.removed > 0 && ' · 已排除 ' + remote.removed + ' 项'}
          </p>}
          <div className="flex flex-wrap gap-2">
            {(remote?.summary || remote?.draft) && <button type="button" className={secondary} onClick={() => setConfirm('pull')}>从 NAS 接续</button>}
            {!first && remote && <button type="button" className={secondary} onClick={() => setConfirm('push')}>将进度写入 NAS</button>}
            <button type="button" className={secondary} onClick={() => setRefresh(n=>n+1)}>重新读取</button>
            {remote?.revision && <button type="button" className="px-2 text-rose-300 min-h-11" onClick={() => setConfirm('remove')}>清除 NAS 进度</button>}
          </div>
        </>)}
        {message && <p role="status" className="text-amber-200">{message}</p>}
      </section>
      {(saved || session.started) && <button type="button" className="text-rose-300 px-2 min-h-11" onClick={() => setConfirm('clear')}>清除本机草稿</button>}
    </fieldset>
  </div>;
};
