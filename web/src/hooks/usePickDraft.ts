import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { REVIEW_LIMIT } from '../lib/trashReview';
import { PickDisk } from '../lib/triageDisk';
import {
  changeMarks, newTriage, pickAdvance, pickCounts, pickKey, pickPending, pickUndo, pruneTriage, resolvePicks, scopeLabel,
  type LocalPick, type PickBoard, type PickMark,
} from '../lib/triageDraft';
import type { MediaFilterParams, MediaItem, TriageSnapshot } from '../lib/types';

const empty = (): PickBoard => ({draft:newTriage([]),rows:new Map()});

export function usePickDraft(open: boolean, account: string, filter: MediaFilterParams, privateSession = false) {
  const key = useMemo(() => pickKey(account),[account]);
  const disk = useMemo(() => new PickDisk(key),[key]);
  const session = useRef<AbortController | null>(null);
  const initialFilter = useRef(filter);
  const [saved, setSaved] = useState<LocalPick | null>(null);
  const [board, setBoard] = useState<PickBoard>(empty);
  const version = useRef(0);
  const active = useRef(board);
  const [label, setLabel] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const [removed, setRemoved] = useState(0);
  const [started, setStarted] = useState(false);
  const [generation, setGeneration] = useState(0);

  const persist = useCallback(async (current: PickBoard | null, title: string) => {
    if (privateSession) {
      setProblem('隐私目录已解锁，本次进度仅保留在当前页面。');
      return false;
    }
    try {
      await disk.save(current ? {draft:current.draft,label:title,savedAt:Date.now()} : null);
      setProblem('');
      return true;
    } catch (e) {
      setProblem('进度未保存。' + (e instanceof Error ? e.message : '请检查浏览器存储。'));
      return false;
    }
  },[disk,privateSession]);

  const load = useCallback(async (from?: LocalPick, existing?: PickBoard, fromNAS?: number) => {
    const signal = session.current?.signal;
    if (!signal || signal.aborted) return;
    const request = ++version.current;
    setLoading(true);
    setError('');
    try {
      const initial = initialFilter.current;
      const title = from?.label ?? scopeLabel(initial);
      let source = from?.draft;
      if (!source) {
        const selection = await api.getPickSelection(initial,signal);
        source = newTriage(selection.buckets.flatMap(b => b.ids),selection.selectionRevision);
      }
      const {selectionRevision} = source;
      const result = await resolvePicks(source,
        async ids => (await api.getTimelineItemsByIds(ids,{},signal,'1',selectionRevision)).items, existing,
        from && !existing && fromNAS === undefined
          ? (ids, versions) => api.checkTimelineItems(ids, versions, signal, selectionRevision) : undefined,
        fromNAS !== undefined);
      if (signal.aborted || request !== version.current) return;
      if (!existing && from && !result.board.draft.ids.length) {
        setError('之前的原件均已失效或不可访问，可稍后重试或清除本机草稿。');
        return;
      }
      active.current = result.board;
      setBoard(result.board);
      setLabel(title);
      setRemoved(n => (existing ? n : fromNAS ?? 0) + result.removed);
      if (!existing) {
        setGeneration(n => n + 1);
        setStarted(!!from);
        setSaved(null);
      }
      if (from && result.board.draft.ids.length) void persist(result.board,title);
    } catch (e) {
      if (!signal.aborted && request === version.current) setError((e as Error).message || '加载挑片照片失败');
    } finally {
      if (!signal.aborted && request === version.current) setLoading(false);
    }
  },[persist]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    session.current = controller;
    setLoading(true);
    active.current = empty();
    setBoard(active.current);
    setStarted(false);
    setRemoved(0);
    setProblem('');
    setSaved(null);
    const request = ++version.current;
    (privateSession ? Promise.resolve(null) : disk.read()).then(previous => {
      if (controller.signal.aborted || request !== version.current) return;
      if (previous) { setSaved(previous); setLoading(false); }
      else void load();
    }).catch(() => {
      if (controller.signal.aborted || request !== version.current) return;
      setProblem('无法读取本机进度，请检查浏览器存储。');
      void load();
    });
    return () => { controller.abort(); session.current = null; };
  }, [open,disk,load,privateSession]);

  const {draft,rows} = board;
  const cursor = draft.marks.length;
  const current = rows.get(draft.ids[cursor]);
  const counts = useMemo(() => pickCounts(draft),[draft]);
  const pending = useMemo(() => pickPending(board,'t'),[board]);
  const favorites = useMemo(() => pickPending(board,'f'),[board]);
  const needsPage = (!current && cursor < draft.ids.length) || pending.length < Math.min(counts.t, REVIEW_LIMIT) ||
    favorites.length < Math.min(counts.f, REVIEW_LIMIT);
  useEffect(() => {
    if (!open || saved || loading || error || !needsPage) return;
    void load({draft,label,savedAt:Date.now()},board);
  },[open,saved,loading,error,needsPage,draft,board,label,load]);

  const update = useCallback((make: (old: TriageSnapshot) => TriageSnapshot) => {
    version.current++;
    setLoading(false);
    const prev = active.current;
    const next = { ...prev, draft: make(prev.draft) };
    active.current = next;
    setBoard(next);
    setStarted(true);
    void persist(next.draft.ids.length ? next : null,label);
  },[persist,label]);
  const mark = useCallback((item: MediaItem, decision: PickMark) => {
    update(d => pickAdvance(d,item,decision));
  },[update]);
  const undo = useCallback(() => update(pickUndo),[update]);
  const revise = useCallback((ids: ReadonlySet<number>, value: PickMark) => {
    update(d => changeMarks(d,ids,value));
  },[update]);

  return {
    key, saved, label, started, loading, error, problem, removed, generation,
    draft, current, next1:rows.get(draft.ids[cursor+1]), next2:rows.get(draft.ids[cursor+2]),
    preferred:draft.preferred ? rows.get(draft.preferred) : undefined,
    counts, pending, favorites,
    load, update, mark, undo, revise,
    finishReview: (batch: MediaItem[], trashed: number[]) => {
      const reviewed = new Set(batch.map(row => row.id));
      const removed = new Set(trashed.filter(id => reviewed.has(id)));
      update(d => pruneTriage(changeMarks(d, reviewed, 's'), removed));
    },
    save: () => persist(active.current,label),
    discard: () => persist(null,label),
    resume: (snapshot:TriageSnapshot, removed:number) => load({draft:snapshot,label:'从 NAS 接续',savedAt:Date.now()},undefined,removed),
    retry: () => saved ? load(saved) : draft.ids.length ? load({draft,label,savedAt:Date.now()},board) : load(),
  };
}

export type PickSession = ReturnType<typeof usePickDraft>;
