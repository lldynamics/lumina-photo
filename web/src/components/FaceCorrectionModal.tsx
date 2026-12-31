import { useSessionProofVersion } from '../hooks/useSessionProofVersion';
import { useState } from 'react';
import { ArrowLeft, Check, Image, ScanFace, User, UserPlus, Users } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { useResource } from '../hooks/useResource';
import { api } from '../lib/api';
import { faceThumbUrl, mediaThumbLgUrl } from '../lib/format';
import type { PersonSummary } from '../lib/types';
import { LoadNotice, ToolModal } from './shared/CollectionTools';
import { ErrorBanner } from './shared/ModalShell';

type Face = { id: number; mediaId: number };

function Destination({ source, selected, busy, move }: {
  source: PersonSummary; selected: number[]; busy: boolean; move: (target: PersonSummary | string) => void;
}) {
  const { data, error, reload } = useResource('people', signal => api.getPeople(true, signal));
  const [mode, setMode] = useState<'move' | 'split'>('move');
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [target, setTarget] = useState<number | null>(null);
  const [limit, setLimit] = useState(40);
  const choices = data?.people.filter(p => p.id !== source.id &&
    p.displayName.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) ?? [];
  const resolved = mode === 'move' ? choices.find(p => p.id === target) : name.trim();
  const label = typeof resolved === 'string' ? resolved : resolved?.displayName;
  return (
    <>
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
        <div className="flex items-center gap-3 text-sm">
          <div className="flex -space-x-2 shrink-0">
            {selected.slice(0, 3).map(id => <img key={id} className="size-10 rounded-full object-cover ring-2 ring-white dark:ring-zinc-900" src={faceThumbUrl(id)} alt="" />)}
          </div>
          <p className="min-w-0 break-all">从「{source.displayName}」移出 {selected.length} 张人脸</p>
        </div>
        {selected.length === source.faceCount && (
          <p className="rounded-xl bg-amber-50 dark:bg-amber-950 p-3 text-xs text-amber-800 dark:text-amber-200">
            已选中全部人脸。移出后，空的人物分组会自动移除，照片会保留。
          </p>
        )}
        <div className="tool-tabs">
          <button type="button" aria-pressed={mode === 'move'} onClick={() => setMode('move')}><Users className="size-4" />已有的人物</button>
          <button type="button" aria-pressed={mode === 'split'} onClick={() => setMode('split')}><UserPlus className="size-4" />新建人物</button>
        </div>
        {mode === 'split' ? (
          <input className="tool-field w-full" maxLength={80} aria-label="新人物姓名" placeholder="输入新人物姓名"
            value={name} onChange={e => setName(e.target.value)} />
        ) : !data ? <LoadNotice error={error} retry={reload} /> : <>
          <input type="search" className="tool-field w-full" placeholder="搜索人物" aria-label="搜索人物" value={query}
            onChange={e => { setQuery(e.target.value); setLimit(40); setTarget(null); }} />
          <div className="grid gap-2 @min-[32rem]:grid-cols-2 @min-[46rem]:grid-cols-3">
            {choices.slice(0, limit).map(p => (
              <button type="button" key={p.id} aria-pressed={target === p.id} onClick={() => setTarget(p.id)}
                className="flex items-center gap-3 min-w-0 text-left rounded-xl p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 aria-pressed:bg-blue-50 dark:aria-pressed:bg-blue-950 aria-pressed:ring-2 ring-blue-500">
                {p.coverFaceId ? <img className="size-12 rounded-full object-cover" loading="lazy" src={faceThumbUrl(p.coverFaceId)} alt="" /> : <User />}
                <span className="flex-1 min-w-0">
                  <span className="block truncate text-sm">{p.displayName}</span>
                  <span className="tool-muted">{p.faceCount} 张人脸{p.isHidden && ' · 已隐藏'}</span>
                </span>
                {target === p.id && <Check className="size-5 text-blue-500" />}
              </button>
            ))}
          </div>
          {!choices.length && <p className="tool-muted">没有匹配的人物，可选择「新建人物」。</p>}
          {choices.length > limit && <button type="button" className="tool-btn w-full" onClick={() => setLimit(n => n + 40)}>更多人物</button>}
        </>}
      </div>
      <div className="border-t border-zinc-200 dark:border-zinc-800 px-4 py-2">
        <button type="button" className="tool-primary w-full" disabled={busy || !resolved} onClick={() => resolved && move(resolved)}>
          <span className="truncate">{mode === 'move' ? '确认移至' : '创建并移至'}{label && '「' + label + '」'}</span>
        </button>
      </div>
    </>
  );
}

export function FaceCorrectionModal({ person, onSaved }: {
  person: PersonSummary; onSaved: (message: string, emptied: boolean) => void;
}) {
  useSessionProofVersion();
  const [cursors, setCursors] = useState([0]);
  const after = cursors.at(-1)!;
  const { data, error, reload } = useResource(person.id + '/' + after, signal => api.personFaces(person.id, after, signal));
  const [selected, setSelected] = useState<Face[]>([]);
  const [choosing, setChoosing] = useState(false);
  const [preview, setPreview] = useState<Face | null>(null);
  const { busy, run, error: failure, clearError, setError } = useAsyncAction();
  const faceIds = selected.map(f => f.id);
  const toggle = (face: Face) => {
    clearError();
    if (faceIds.includes(face.id)) setSelected(selected.filter(f => f.id !== face.id));
    else if (selected.length >= 500) setError('每次最多移动 500 张人脸，请分批操作');
    else setSelected([...selected, face]);
    setPreview(face);
  };
  const cover = () => run(async () => {
    await api.updatePerson(person.id, { coverFaceId: faceIds[0] });
    onSaved('人物封面已更新', false);
  });
  const move = (target: PersonSummary | string) => run(async () => {
    const destination = typeof target === 'string' ? { newPersonName: target } : { targetPersonId: target.id };
    const { moved } = await api.moveFaces(person.id, faceIds, destination);
    onSaved('已移动 ' + moved + ' 张人脸到「' + (typeof target === 'string' ? target : target.displayName) + '」', moved >= person.faceCount);
  });
  const reset = () => {
    setChoosing(false);
    setCursors([0]);
    setSelected([]);
    setPreview(null);
    clearError();
    reload();
  };
  return (
    <ToolModal large title={choosing ? '选择目标人物' : '人物纠错'} busy={busy} icon={<ScanFace className="size-5 text-blue-500" />}
      headerExtra={choosing && <button type="button" className="tool-icon" aria-label="返回选择人脸" disabled={busy}
        onClick={() => { clearError(); setChoosing(false); }}><ArrowLeft /></button>}
      footer={!choosing && <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="tool-btn mr-auto" onClick={() => { setSelected([]); setPreview(null); clearError(); }}
          disabled={busy || !selected.length}>{selected.length ? '清空 ' + selected.length : '未选择'}</button>
        <button type="button" className="tool-btn px-2" disabled={busy || selected.length !== 1} onClick={() => void cover()}>
          <Image className="hidden @min-[22rem]:block" />设为封面
        </button>
        <button type="button" className="tool-primary px-2" disabled={busy || !selected.length}
          onClick={() => { clearError(); setChoosing(true); }}>移动到…</button>
      </div>}>
      {failure && <div role="alert" className="flex items-center gap-2 px-3 py-1 max-h-[30%] overflow-y-auto">
        <ErrorBanner message={failure} className="flex-1" />
        <button type="button" className="tool-btn" onClick={reset}>重新读取</button>
      </div>}
      {choosing ? <Destination source={person} selected={faceIds} busy={busy} move={move} /> :
        !data ? <LoadNotice error={error} retry={reload} /> : (
          <div className="flex flex-col min-h-0 flex-1 @min-[38rem]:flex-row-reverse">
            {preview && <div className="flex items-center justify-center gap-2 bg-zinc-950 h-[min(21dvh,9rem)] shrink-0 @min-[38rem]:flex-col @min-[38rem]:h-full @min-[38rem]:w-2/5">
              <img src={faceThumbUrl(preview.id)} alt="当前人脸" className="rounded-full size-14 object-cover @min-[38rem]:size-24" />
              <img src={mediaThumbLgUrl(preview.mediaId)} alt="对应照片" className="object-contain h-full max-w-[72%] @min-[38rem]:max-w-full @min-[38rem]:h-1/2" />
            </div>}
            <div key={after} className="min-h-0 min-w-0 flex-1 overflow-y-auto p-3 space-y-3">
              <p className="tool-muted break-all">「{person.displayName}」共 {person.faceCount} 张人脸。选择分错的人脸，或单选一张设为封面。</p>
              {!data.faces.length && <p className="text-sm text-center">当前没有可见的人脸</p>}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] gap-2">
                {data.faces.map((face, i) => (
                  <button key={face.id} type="button" aria-label={'选择人脸 ' + ((cursors.length - 1) * 120 + i + 1)}
                    className="relative rounded-xl overflow-hidden bg-zinc-100 dark:bg-zinc-800 aspect-square aria-pressed:ring-2 ring-blue-500"
                    disabled={busy} aria-pressed={faceIds.includes(face.id)} onClick={() => toggle(face)}>
                    <img className="w-full h-full object-cover" src={faceThumbUrl(face.id)} loading="lazy" alt="" />
                    {faceIds.includes(face.id) && <Check className="absolute top-1 right-1 size-5 p-0.5 bg-blue-600 rounded-full text-white" />}
                    {person.coverFaceId === face.id && <span className="absolute bottom-0 left-0 text-xs px-1.5 py-0.5 text-white bg-black/65 rounded-tr-lg">封面</span>}
                  </button>
                ))}
              </div>
              {(after > 0 || data.more) && (() => {
                const nextCursor = data.faces.at(-1)?.id;
                return (
                  <div className="flex justify-between items-center">
                    <button type="button" className="tool-btn" disabled={!after} onClick={() => setCursors(cursors.slice(0, -1))}>上一页</button>
                    <span className="tool-muted">第 {cursors.length} 页</span>
                    <button type="button" className="tool-btn" disabled={!data.more || nextCursor === undefined} onClick={() => { if (nextCursor !== undefined) setCursors([...cursors, nextCursor]); }}>下一页</button>
                  </div>
                );
              })()}
            </div>
          </div>
        )}
    </ToolModal>
  );
}
