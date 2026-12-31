import { useSessionProofVersion } from '../../hooks/useSessionProofVersion';
import { useConfirm } from '../shared/Confirmation';
import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Film, RefreshCw, Trophy, X } from 'lucide-react';
import { useAsyncAction } from '../../hooks/useAsync';
import { useRefreshOnReturn, useResource } from '../../hooks/useResource';
import { family, type FamilyAlbum } from '../../lib/family';
import {
  canSaveCut, currentCutVersion, familyWinners, moveCutItem, openCut, projectLimit, projectName, toggleCutItem,
  type Ballot, type FamilyCut,
} from '../../lib/familyPicks';
import { mediaThumbLgUrl, mediaThumbSmUrl } from '../../lib/format';
import { LoadNotice } from '../shared/CollectionTools';
import { ErrorBanner } from '../shared/ModalShell';

function Editor({cut, ballot, update, close, save, busy}: {
  cut: FamilyCut; ballot: Ballot; update: (value: FamilyCut) => void; close: () => void;
  save: () => void; busy: boolean;
}) {
  const [playing, play] = useState(false);
  const [position, go] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [limit, setLimit] = useState(48);
  const movie = cut.kind === 'movie';
  const visible = new Set(ballot.items.filter(item => !movie || !item.video).map(item => item.id));
  const stale = !currentCutVersion(ballot, cut);
  const id = cut.ids[position] ?? cut.ids[0];
  const patch = (value: Partial<FamilyCut>) => { update({...cut, ...value}); setConfirm(false); };
  useEffect(() => {
    if (!playing || !cut.ids.length) return;
    const timer = window.setInterval(() => go(p => (p + 1) % cut.ids.length), cut.seconds * 1000);
    return () => window.clearInterval(timer);
  }, [playing, cut.seconds, cut.ids.length]);
  if (ballot.restricted.includes(cut.kind) || cut.ids.some(key => !visible.has(key))) {
    return <div className="tool-muted">作品中有项目已不可用，未提交修改。<button className="tool-btn" onClick={close}>返回选片</button></div>;
  }
  return <section className="mb-4 rounded-2xl border border-zinc-500/20 p-4 space-y-3">
    <div className="flex gap-3 flex-wrap items-center justify-between">
      <h3 className="font-semibold">{projectName[cut.kind]} · {cut.ids.length}/{projectLimit(cut.kind)} 项</h3>
      <button className="tool-btn" disabled={busy} onClick={close}><X />关闭编辑</button>
    </div>
    {stale && <p role="alert" className="text-amber-700 dark:text-amber-300">
      已有新版本，当前修改未提交。请先核对照片顺序，再关闭编辑并打开最新版本。
    </p>}
    <fieldset className="space-y-3" disabled={!ballot.edit || busy || stale}>
      <input aria-label="作品名称" value={cut.title} className="tool-field px-3 w-full"
        onChange={e => patch({title:e.target.value})} />
      {movie && <div className="flex flex-wrap items-center gap-3 text-sm">
        <label>每张 <select className="tool-field px-2" value={cut.seconds} onChange={e => patch({seconds:Number(e.target.value)})}>
          {[2,3,4,5,6,7,8].map(n => <option key={n} value={n}>{n} 秒</option>)}
        </select></label>
        <label>配乐 <select className="tool-field px-2" value={cut.sound} onChange={e => patch({sound:e.target.value as FamilyCut['sound']})}>
          {['舒缓','轻快','无配乐'].map(s => <option key={s}>{s}</option>)}
        </select></label>
        <label><input type="checkbox" checked={cut.fade} onChange={e => patch({fade:e.target.checked})} /> 淡入淡出</label>
        <label><input type="checkbox" checked={cut.portrait} onChange={e => patch({portrait:e.target.checked})} /> 竖屏</label>
        <label><input type="checkbox" checked={cut.hd} onChange={e => patch({hd:e.target.checked})} /> 高清</label>
      </div>}
      <ol className="flex gap-2 overflow-x-auto pb-2">
        {cut.ids.map((photo,i) => <li key={photo} className="w-32 shrink-0">
          <img className="w-full aspect-square rounded-xl object-cover" src={mediaThumbSmUrl(photo)} loading="lazy" alt={'第 ' + (i+1) + ' 项'} />
          {ballot.edit && <div className="flex justify-between gap-1 mt-1">
            <button className="tool-icon" aria-label={'前移第 ' + (i+1) + ' 项'} disabled={!i} onClick={() => patch(moveCutItem(cut,i,-1))}><ArrowLeft /></button>
            <button className="tool-icon" aria-label={'从作品中移出第 ' + (i+1) + ' 项'} onClick={() => patch({ids:cut.ids.filter(key => key !== photo)})}><X /></button>
            <button className="tool-icon" aria-label={'后移第 ' + (i+1) + ' 项'} disabled={i+1 === cut.ids.length} onClick={() => patch(moveCutItem(cut,i,1))}><ArrowRight /></button>
          </div>}
        </li>)}
      </ol>
    </fieldset>
    {movie && id && <div className="flex flex-wrap gap-3 items-center">
      <button type="button" className="tool-btn" onClick={() => play(!playing)}><Film />{playing ? '暂停预览' : '预览顺序'}</button>
      <p className="tool-muted">此处静音预览。成员可在 iPhone 或 iPad 中继续编排、配乐和导出视频。</p>
      {playing && <div className="w-full rounded-xl bg-black">
        <img src={mediaThumbLgUrl(id)} alt="回忆视频画面预览" className={'mx-auto max-h-80 object-contain ' + (cut.portrait ? 'aspect-[9/16]' : 'aspect-video')} />
      </div>}
    </div>}
    {ballot.edit && !stale && <>
      <div className="flex items-center flex-wrap gap-3">
        {confirm ? <>
          <span className="text-sm">{cut.rebuildStamp
            ? '部分照片暂时不可用。重建将替换原有编排，照片恢复后也不会自动加回。'
            : '将更新全家的' + projectName[cut.kind] + '。'}共 {cut.ids.length} 项，保留所有原件。</span>
          <button className="tool-primary" disabled={busy || !canSaveCut(ballot, cut)} onClick={save}>确认{cut.rebuildStamp ? '重建' : '共享'}第 {cut.version+1} 版</button>
          <button className="tool-btn" onClick={() => setConfirm(false)}>取消</button>
        </> : <button className="tool-primary" disabled={busy || !canSaveCut(ballot, cut)} onClick={() => setConfirm(true)}>保存共享作品</button>}
      </div>
      <p className="tool-muted">选择下方项目增减作品内容，按票数排序。可用左右箭头调整已选顺序。</p>
      <div className="grid grid-cols-3 sm:grid-cols-6 lg:grid-cols-8 gap-2">
        {ballot.items.filter(item => visible.has(item.id)).slice(0,limit).map(item => {
          const selected = cut.ids.includes(item.id);
          return <button type="button" className="relative" key={item.id} aria-pressed={selected}
            disabled={busy || (!selected && cut.ids.length >= projectLimit(cut.kind))}
            onClick={() => patch(toggleCutItem(cut,item))}>
            <img src={mediaThumbSmUrl(item.id)} alt={'项目 ' + item.id + '，' + item.count + ' 票'} className="w-full aspect-square rounded-xl object-cover" loading="lazy" />
            {selected && <Check className="absolute top-1 right-1 bg-blue-600 text-white rounded-full p-1" />}
          </button>;
        })}
      </div>
      {visible.size > limit && <button className="tool-btn" onClick={() => setLimit(limit+48)}>显示更多</button>}
    </>}
  </section>;
}

export function useConfirmDiscardCut(albumId: number) {
  const ask = useConfirm(albumId);
  return () => ask('放弃尚未保存的编排？已保存的家庭作品会保留。', '放弃编排');
}

export function FamilyPicks({album, dirty, setDirty}: {
  album: FamilyAlbum; dirty: boolean; setDirty: (changed: boolean) => void;
}) {
  useSessionProofVersion();
  const confirmDiscardCut = useConfirmDiscardCut(album.id);
  const {data, loading, error, reload} = useResource('picks/' + album.id, async signal => {
    const ballot = await family.picks(album.id, signal);
    return { ballot, received: Date.now() };
  });
  useRefreshOnReturn(reload, 30000);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const [limit, setLimit] = useState(48);
  const [end, setEnd] = useState('');
  const [cut, update] = useState<FamilyCut | null>(null);
  const [notice, setNotice] = useState('');
  const {busy, error: issue, run, clearError} = useAsyncAction();
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => tick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (!data) return <LoadNotice error={error} retry={reload} />;
  const {ballot,received} = data;
  const winner = new Set(familyWinners(ballot.items));
  const poll = ballot.poll;
  const time = ballot.now + Math.max(0, now - received);
  const active = poll && poll.closes > time;
  const blocked = busy || loading;
  const act = (fn: () => Promise<unknown>, message: string) => {
    setNotice('');
    void run(async () => {
      try { await fn(); setNotice(message); } finally { reload(); }
    });
  };
  return <div className="space-y-4">
    <div className="flex items-center justify-between gap-2 flex-wrap">
      <h2 className="font-semibold">共同选片 · {ballot.participants} 人参与</h2>
      <button className="tool-btn" onClick={reload} disabled={blocked}><RefreshCw />刷新</button>
    </div>
    <p className="tool-muted">{!poll ? '尚未开始选片' : (active ? '截止时间 ' : '已截止于 ') + new Date(poll.closes).toLocaleString()}
      {ballot.edit ? ' · 每项限投一票，截止前可撤票。' : ' · 当前为只读。'}</p>
    {ballot.owner && !cut && <form className="flex flex-wrap gap-2" onSubmit={e => {
      e.preventDefault();
      const deadline = new Date(end).getTime();
      if (deadline > time && !blocked) act(() => family.deadline(album.id, deadline, poll?.closes ?? 0), '截止时间已更新');
    }}>
      <input className="tool-field px-2" type="datetime-local" aria-label="选片截止时间" value={end} onChange={e => setEnd(e.target.value)} />
      <button className="tool-btn" disabled={blocked || !(new Date(end).getTime() > time)}>{poll ? '修改截止时间' : '开始选片'}</button>
    </form>}
    {issue && <ErrorBanner message={issue} />}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {cut ? <Editor cut={cut} ballot={ballot} update={value => {setDirty(true); update(value);}} busy={blocked}
      close={async () => {
        if (dirty && !await confirmDiscardCut()) return;
        setDirty(false); update(null); clearError();
      }} save={() => act(async () => {
        await family.save(album.id,cut); setDirty(false); update(null);
      }, '共享作品已保存')} /> : <>
      <div className="flex flex-wrap items-center gap-2">
        {(['trip','movie'] as const).map(kind => {
          const project = openCut(ballot, kind, album.name);
          return <button type="button" key={kind} className="tool-btn" disabled={!project || blocked}
            onClick={() => {clearError(); setNotice(''); update(project);}}>
            {projectName[kind]}{!project ? ballot.restricted.includes(kind) ? ' · 项目不可用' : ' · 暂无作品' :
              project.rebuildStamp ? ' · 重新编排' : project.version ? ' · 第 ' + project.version + ' 版' : ' · 用选片新建'}
          </button>;
        })}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
        {ballot.items.slice(0, limit).map(item => <article key={item.id} className="relative">
          <img loading="lazy" className="rounded-xl object-cover w-full aspect-square" alt={'候选项目 ' + item.id} src={mediaThumbSmUrl(item.id)} />
          {winner.has(item.id) && <span className="absolute top-2 left-2 inline-flex gap-1 items-center text-xs bg-black/70 text-amber-200 px-2 py-1 rounded-full">
            <Trophy size={14} />{active ? '领先' : '最高票'}</span>}
          <div className="flex flex-wrap gap-1 items-center justify-between py-2">
            <span className="text-sm">{item.count} 票{item.video ? ' · 视频' : ''}</span>
            {ballot.edit && poll && <button className="tool-btn" disabled={!active || blocked} aria-pressed={item.mine}
              onClick={() => act(() => family.vote(album.id, poll.id, item.id, !item.mine), item.mine ? '已撤票' : '已投票')}>
              {item.mine ? '撤票' : '投票'}
            </button>}
          </div>
        </article>)}
      </div>
      {!ballot.items.length && <p className="tool-muted">先在家庭相册中添加照片</p>}
      {ballot.items.length > limit && <button className="tool-btn" onClick={() => setLimit(limit+48)}>显示更多</button>}
    </>}
  </div>;
}
