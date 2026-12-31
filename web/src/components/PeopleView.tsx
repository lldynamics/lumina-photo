import { useSessionProofVersion } from '../hooks/useSessionProofVersion';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, Check, Eye, EyeOff, Merge, Pencil, Play, RefreshCw, ScanFace, SlidersHorizontal, User, Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { useOverlay } from '../context/OverlayContext';
import { useCatalog } from '../context/CatalogContext';
import { FaceCorrectionModal } from './FaceCorrectionModal';
import { faceThumbUrl } from '../lib/format';
import type { AiStatusResponse, GridDensity, MediaFilterParams, MediaItem, PersonSummary } from '../lib/types';
import { EmptyState, Notice } from './shared/ui';
import { TimelineEmptyState } from './TimelineEmptyState';
import { VirtualTimeline, type TimelineInlineMutation, type VirtualTimelineProps } from './VirtualTimeline';

export const PeopleView: React.FC<{
  aiStatus: AiStatusResponse | null;
  activePersonId: number | null;
  onSelectPerson: (personId: number | null) => void;
  baseFilter: MediaFilterParams;
  density: GridDensity;
  reloadToken: number;
  inlineMutation?: TimelineInlineMutation | null;
  selectedIds: Set<number>;
  selectionModeOverride?: boolean;
  keyboardSelectionEnabled?: boolean;
  onSelectionKey?: (key: string, items: MediaItem[], run: MediaItem[]) => void;
  onToggleSelect: (id: number, shiftKey: boolean, orderedIds: number[]) => void;
  onSelectMultiple: (ids: number[], selected: boolean) => void;
  onReplaceSelection: (ids: Set<number>) => void;
  onClearSelection?: () => void;
  onLoadedItemsChange?: (items: MediaItem[]) => void;
  onOrderedIdsChange?: (ids: ArrayLike<number>) => void;
  onBucketsLoaded?: VirtualTimelineProps['onBucketsLoaded'];
  onOpenLightbox: (item: MediaItem, list: MediaItem[]) => void;
  onContextMenuTile?: (e: React.MouseEvent, item: MediaItem, orderedItems: MediaItem[]) => void;
  onTotalCountChange: (total: number) => void;
  onOpenAiModal: () => void;
  onNotify: (msg: string) => void;
  onRefreshAiStatus: () => void;
  readOnly?: boolean;
  isAdmin?: boolean;
}> = ({
  aiStatus, activePersonId, onSelectPerson, baseFilter, density, reloadToken,
  inlineMutation, selectedIds, selectionModeOverride = false, keyboardSelectionEnabled = true, onSelectionKey, onToggleSelect,
  onSelectMultiple, onReplaceSelection, onClearSelection, onLoadedItemsChange, onOrderedIdsChange,
  onOpenLightbox, onBucketsLoaded, onContextMenuTile, onTotalCountChange,
  onOpenAiModal, onNotify, onRefreshAiStatus, readOnly = false, isAdmin = true,
}) => {
  useSessionProofVersion();
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const { toolDialog, setToolDialog } = useOverlay();
  const { triggerReload } = useCatalog();
  const [loading, setLoading] = useState(true);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeIds, setMergeIds] = useState<number[]>([]);
  const [query, setQuery] = useState('');
  const [names, setNames] = useState('all');
  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return people.filter(p => (includeHidden || !p.isHidden)
      && (names === 'all' || (names === 'named') === Boolean(p.name?.trim()))
      && p.displayName.toLocaleLowerCase().includes(term));
  }, [people, includeHidden, query, names]);
  const visiblePeople = useMemo(() => new Set(filtered.map(p => p.id)), [filtered]);
  useEffect(() => {
    setMergeIds(ids => ids.every(id => visiblePeople.has(id)) ? ids : ids.filter(id => visiblePeople.has(id)));
  }, [visiblePeople]);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);
  const activePersonIdRef = useRef(activePersonId);
  activePersonIdRef.current = activePersonId;

  const loadPeople = useCallback(async () => {
    loadAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const res = await api.getPeople(includeHidden, ctrl.signal);
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return;
      setPeople(res.people);
      if (activePersonIdRef.current === null) onTotalCountChange(res.people.length);
    } catch (err) {
      if (ctrl.signal.aborted || (err as Error).name === 'AbortError') return;
      onNotify((err as Error).message);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [includeHidden, onTotalCountChange, onNotify]);

  useEffect(() => () => { loadAbortRef.current?.abort(); }, []);

  useEffect(() => {
    void loadPeople();
  }, [loadPeople, reloadToken]);

  const aiCountsKey = `${aiStatus?.facesCount ?? ''}:${aiStatus?.peopleCount ?? ''}`;
  const prevAiCountsKeyRef = useRef(aiCountsKey);
  useEffect(() => {
    if (prevAiCountsKeyRef.current === aiCountsKey) return;
    prevAiCountsKeyRef.current = aiCountsKey;
    // Avoid overlapping reload storms while viewing one person, merging, or renaming.
    if (activePersonId !== null || mergeMode || renamingId !== null) return;
    const timer = window.setTimeout(() => { void loadPeople(); }, 1200);
    return () => window.clearTimeout(timer);
  }, [aiCountsKey, activePersonId, mergeMode, renamingId, loadPeople]);

  const activePerson = useMemo(() => people.find((p) => p.id === activePersonId) ?? null, [people, activePersonId]);

  const withNotify = async (fn: () => Promise<void>, fallback?: string) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try { await fn(); }
    catch (err) { onNotify((err as Error).message || fallback || '操作失败'); }
    finally { pending.current = false; setBusy(false); }
  };

  const saveRename = (personId: number) => withNotify(async () => {
    const clean = renameDraft.trim();
    await api.updatePerson(personId, { name: clean || null });
    setRenamingId(null);
    await loadPeople();
    onRefreshAiStatus();
    onNotify(clean ? `已将人物命名为「${clean}」` : '已清除人物名称');
  });

  if (activePersonId !== null) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        <div className="px-2 sm:px-4 py-1.5 border-b border-[var(--lumina-border)] bg-[var(--lumina-sidebar)]/80 flex flex-wrap items-center justify-between gap-1 max-h-[36dvh] overflow-y-auto shrink-0">
          <div className="flex flex-1 items-center gap-2 min-w-[min(100%,13rem)]">
            <button type="button" onClick={() => onSelectPerson(null)} className="tool-icon" title="返回人物列表" aria-label="返回人物列表">
              <ArrowLeft />
            </button>
            <div className="w-10 h-10 rounded-full overflow-hidden bg-zinc-200 dark:bg-zinc-800 shrink-0 flex items-center justify-center border border-zinc-300 dark:border-zinc-700">
              {activePerson?.coverFaceId ? <img src={faceThumbUrl(activePerson.coverFaceId)} alt={activePerson.displayName} className="w-full h-full object-cover" /> : <User className="w-5 h-5 text-zinc-400" />}
            </div>
            <div className="min-w-0 flex-1">
              {renamingId === activePersonId ? (
                <form onSubmit={(e) => { e.preventDefault(); void saveRename(activePersonId); }} className="flex flex-wrap items-center gap-1.5 [&_button]:min-h-11">
                  <input autoFocus disabled={busy} value={renameDraft} onChange={(e) => setRenameDraft(e.target.value)} placeholder="输入姓名" className="tool-field flex-1 basis-28" />
                  <button type="submit" disabled={busy} className="px-2.5 py-1 rounded-lg text-xs bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white transition-colors">保存</button>
                  <button type="button" disabled={busy} onClick={() => setRenamingId(null)} className="px-2 py-1 rounded-lg text-xs text-zinc-500">取消</button>
                </form>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold truncate">{activePerson?.displayName ?? `人物 #${activePersonId}`}</span>
                  {!readOnly && (
                    <button type="button" disabled={busy} onClick={() => { setRenamingId(activePersonId); setRenameDraft(activePerson?.name ?? ''); }} className="tool-icon" aria-label="修改姓名" title="修改姓名">
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}
              {activePerson && <div className="tool-muted">{activePerson.mediaCount} 张照片 · {activePerson.faceCount} 张人脸</div>}
            </div>
          </div>

          {activePerson && !readOnly && (
            <div className="ml-auto flex items-center gap-2">
              <button type="button" className="tool-primary" disabled={busy}
                onClick={() => setToolDialog({ kind: 'correctFaces' })}><ScanFace />人物纠错</button>
              <button
                type="button"
                onClick={() => void withNotify(async () => {
                  await api.updatePerson(activePerson.id, { isHidden: !activePerson.isHidden });
                  await loadPeople();
                  onRefreshAiStatus();
                  if (!activePerson.isHidden) { onSelectPerson(null); onNotify('已隐藏该人物'); }
                }, '更新人物失败')}
                className="tool-btn" disabled={busy}
              >
                {activePerson.isHidden ? <><Eye className="w-3.5 h-3.5" /> 取消隐藏</> : <><EyeOff className="w-3.5 h-3.5" /> 隐藏人物</>}
              </button>
            </div>
          )}
        </div>

        {activePerson && !readOnly && toolDialog?.kind === 'correctFaces' && (
          <FaceCorrectionModal key={activePerson.id} person={activePerson} onSaved={(message, emptied) => {
            setToolDialog(null);
            onClearSelection?.();
            if (emptied) onSelectPerson(null);
            triggerReload();
            onRefreshAiStatus();
            onNotify(message);
          }} />
        )}

        <VirtualTimeline
          emptyState={<TimelineEmptyState />}
          filter={{ ...baseFilter, personId: activePersonId }} density={density} reloadToken={reloadToken}
          inlineMutation={inlineMutation} selectedIds={selectedIds} selectionModeOverride={selectionModeOverride} onSelectionKey={onSelectionKey} keyboardSelectionEnabled={keyboardSelectionEnabled}
          onToggleSelect={onToggleSelect} onSelectMultiple={onSelectMultiple} onReplaceSelection={onReplaceSelection}
          onClearSelection={onClearSelection} onLoadedItemsChange={onLoadedItemsChange} onOrderedIdsChange={onOrderedIdsChange}
          onOpenLightbox={onOpenLightbox} onBucketsLoaded={onBucketsLoaded}
          onContextMenuTile={onContextMenuTile} onTotalCountChange={onTotalCountChange}
        />
      </div>
    );
  }

  const faceTask = aiStatus?.tasks.face;
  const waitingForGroups = faceTask?.pendingClustering ?? 0;

  return (
    <div data-scroll-container="true" className="@container flex-1 overflow-y-auto p-4 sm:p-6 pb-8 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold flex items-center gap-2"><Users className="w-4 h-4 text-[var(--lumina-accent-text)]" />人物相册（离线人脸聚类）</h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            {faceTask && `已检测 ${faceTask.processed + waitingForGroups} / ${faceTask.total} 张照片 · `}
            {waitingForGroups > 0 && `${waitingForGroups} 张待分组 · `}共 {people.length} 组人物
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {faceTask?.running ? (
            <button type="button" onClick={onOpenAiModal} className="px-3 py-1.5 rounded-xl text-xs font-medium bg-[var(--lumina-accent-soft)] border border-[var(--lumina-accent-border)] text-[var(--lumina-accent-text)] flex items-center gap-1.5">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />处理中 ({faceTask.processed}/{faceTask.total})
            </button>
          ) : isAdmin ? (
            <button
              type="button" disabled={busy}
              onClick={() => void withNotify(async () => {
                const st = await api.startAiTask('face');
                onRefreshAiStatus();
                onNotify(st.tasks.face.pending > 0 ? '已开始人脸检测与分组' : '已完成人脸检测与分组');
              }, '启动人脸识别失败')}
              className="px-3 py-1.5 rounded-xl text-xs font-medium bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white shadow-xs transition-colors flex items-center gap-1.5"
            >
              <Play className="w-3.5 h-3.5" />{waitingForGroups ? '继续检测与分组' : faceTask && faceTask.pending > 0 ? '扫描新增人脸' : '检测新照片人脸'}
            </button>
          ) : null}

          {!readOnly && (
            <>
              {people.length >= 2 && (mergeMode ? (
                <>
                  <button
                    type="button" disabled={busy || mergeIds.length < 2 || !mergeIds.every(id => visiblePeople.has(id))}
                    onClick={() => {
                      if (mergeIds.length < 2 || !mergeIds.every(id => visiblePeople.has(id))) { onNotify('请至少选择 2 个人物进行合并'); return; }
                      const [targetId, ...sources] = mergeIds;
                      void withNotify(async () => {
                        const res = await api.mergePeople(sources, targetId);
                        setPeople(includeHidden ? res.people : res.people.filter((p) => !p.isHidden));
                        setMergeMode(false); setMergeIds([]);
                        onRefreshAiStatus();
                        onNotify(`已将 ${mergeIds.length} 组人物合并为一个相册`);
                      });
                    }}
                    className="px-3 py-1.5 rounded-xl text-xs font-medium bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-50 flex items-center gap-1"
                  >
                    <Merge className="w-3.5 h-3.5" />合并已选 ({mergeIds.length})
                  </button>
                  <button type="button" disabled={busy} onClick={() => { setMergeMode(false); setMergeIds([]); }} className="px-2.5 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700">取消合并</button>
                </>
              ) : (
                <button type="button" disabled={busy} onClick={() => { setMergeMode(true); setMergeIds([]); }} className="px-3 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1">
                  <Merge className="w-3.5 h-3.5" />合并重复人物
                </button>
              ))}

              {isAdmin && people.length > 0 && (
                <button
                  type="button" disabled={busy} title="重新归类未命名人脸，保留已隐藏和已命名人物的归属"
                  onClick={() => void withNotify(async () => { await api.reclusterPeople(); await loadPeople(); onRefreshAiStatus(); onNotify('重新聚类完成，已保留隐藏和已命名人物'); }, '重新聚类失败')}
                  className="px-3 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />重新聚类
                </button>
              )}
            </>
          )}

          <button
            type="button" onClick={() => setIncludeHidden((v) => !v)}
            className={`px-3 py-1.5 rounded-xl text-xs border flex items-center gap-1 ${
              includeHidden ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900' : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
            }`}
          >
            {includeHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}显示隐藏人物
          </button>
        </div>
      </div>

      {mergeMode && (
        <Notice tone="info">请点击选择同属一人的 2 个及以上头像（第一个选中的人物将作为保留名称和主人物），然后点击「合并已选」。</Notice>
      )}

      {people.length > 0 && <div className="flex flex-wrap items-center gap-2">
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label="搜索人物姓名"
          placeholder="搜索人物姓名" className="tool-field flex-1 min-w-36 max-w-sm" />
        <select className="tool-field" aria-label="命名状态" value={names} onChange={e => setNames(e.target.value)}>
          <option value="all">全部人物</option><option value="named">已命名</option><option value="unnamed">未命名</option>
        </select>
        <span role="status" className="text-sm">{filtered.length} 组</span>
      </div>}
      {loading && people.length === 0 ? (
        <div className="py-16 text-center text-sm text-zinc-400">加载人物列表中...</div>
      ) : people.length === 0 ? (
        <EmptyState
          className="py-16 max-w-md mx-auto"
          icon={<div className="w-16 h-16 rounded-2xl bg-[var(--lumina-accent-soft)] mx-auto flex items-center justify-center text-[var(--lumina-accent-text)]"><Users className="w-8 h-8" /></div>}
          title="暂无人物识别记录"
          subtitle={isAdmin
            ? '点击上方「扫描新增人脸」即可使用内置离线 AI 引擎自动识别照片里的人脸并整理成人物相册，支持按人名直接搜索。'
            : '管理员在 AI 中心开启本地人脸识别后，照片中的人物会自动汇总在此处并支持按姓名搜索。'}
          action={isAdmin && <button type="button" onClick={onOpenAiModal} className="px-4 py-2 rounded-xl text-xs font-medium bg-[var(--lumina-accent)] hover:bg-[var(--lumina-accent-hover)] text-white shadow-xs transition-colors">打开本地 AI 管理中心</button>}
        />
      ) : (
        <div className="grid grid-cols-2 @min-[29rem]:grid-cols-3 @min-[38rem]:grid-cols-4 @min-[58rem]:grid-cols-6 gap-5">
          {filtered.length === 0 && <p className="col-span-full py-8 text-center">没有符合条件的人物</p>}
          {filtered.map((person) => {
            const isSelected = mergeIds.includes(person.id);
            const mergeOrder = mergeIds.indexOf(person.id);
            return (
              <div
                key={person.id}
                className={`group flex flex-col items-center text-center space-y-2 p-2.5 rounded-2xl border transition-all ${
                  isSelected ? 'border-[var(--lumina-accent)] bg-[var(--lumina-accent-soft)]' : 'border-transparent hover:bg-[var(--lumina-surface-muted)]/75'
                } ${person.isHidden ? 'opacity-60' : ''}`}
              >
                <button
                  type="button"
                  disabled={busy && mergeMode}
                  onClick={() => mergeMode ? setMergeIds((prev) => prev.includes(person.id) ? prev.filter((x) => x !== person.id) : [...prev, person.id]) : onSelectPerson(person.id)}
                  className="relative w-24 @min-[29rem]:w-28 max-w-full aspect-square rounded-full overflow-hidden bg-zinc-200 dark:bg-zinc-800 ring-2 ring-white dark:ring-zinc-800 shadow-md group-hover:shadow-lg group-hover:scale-[1.04] transition-all duration-200"
                >
                  {person.coverFaceId ? (
                    <img src={faceThumbUrl(person.coverFaceId)} alt={person.displayName} loading="lazy" className="w-full h-full object-cover" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-zinc-400"><User className="w-8 h-8" /></div>
                  )}
                  {mergeMode && (
                    <div className={`absolute inset-0 flex items-center justify-center ${isSelected ? 'bg-teal-600/35' : 'bg-black/15'}`}>
                      <span className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold ${isSelected ? 'bg-[var(--lumina-accent)] text-white' : 'bg-white/85 text-zinc-700'}`}>
                        {isSelected ? (mergeOrder === 0 ? '主' : <Check className="w-4 h-4" />) : '+'}
                      </span>
                    </div>
                  )}
                </button>

                {renamingId === person.id ? (
                  <form onSubmit={(e) => { e.preventDefault(); void saveRename(person.id); }} className="w-full flex flex-col gap-1">
                    <input autoFocus disabled={busy} value={renameDraft} onChange={(e) => setRenameDraft(e.target.value)} placeholder="输入姓名" className="w-full text-center px-2 py-1 rounded-lg text-xs bg-[var(--lumina-surface)] border border-[var(--lumina-accent)] outline-none" />
                    <div className="flex justify-center gap-1">
                      <button type="submit" disabled={busy} className="px-2 py-0.5 rounded text-[11px] bg-[var(--lumina-accent)] text-white">确定</button>
                      <button type="button" disabled={busy} onClick={() => setRenamingId(null)} className="px-2 py-0.5 rounded text-[11px] text-zinc-500">取消</button>
                    </div>
                  </form>
                ) : (
                  <div className="w-full">
                    <div className="flex items-center justify-center gap-1">
                      <button type="button" onClick={() => onSelectPerson(person.id)} className="text-xs font-medium truncate max-w-[120px] hover:text-[var(--lumina-accent-text)] transition-colors">{person.displayName}</button>
                      {!readOnly && (
                        <button type="button" disabled={busy} onClick={() => { setRenamingId(person.id); setRenameDraft(person.name ?? ''); }} className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 [@media(hover:none)]:p-2 p-0.5 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-500 transition-opacity" aria-label={`为${person.displayName}命名`} title="点击命名">
                          <Pencil className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                    <div className="text-[11px] text-zinc-400">{person.mediaCount} 张照片</div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
