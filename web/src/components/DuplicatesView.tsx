import React, { useLayoutEffect, useState } from 'react';
import { CheckCircle2, Columns2, CopyCheck, Sparkles, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { updateDuplicateOrder } from '../lib/batchActions';
import type { TimelineInlineMutation } from './VirtualTimeline';
import { formatBytes, formatCaptureDate, mediaThumbSmUrl } from '../lib/format';
import type { DuplicateGroup, DuplicateReview, MediaItem, SimilarGroup, SimilarSearchCoverage } from '../lib/types';
import { EmptyState, SegmentedControl } from './shared/ui';

function keeperReason(group: DuplicateGroup): string {
  const [keep, ...others] = group.items;
  let peers = others;
  const reasons: string[] = [];
  if (peers.some((item) => item.isFavorite !== keep.isFavorite)) {
    reasons.push('优先保留收藏');
    peers = peers.filter((item) => item.isFavorite === keep.isFavorite);
  }
  if (peers.some((item) => item.rating !== keep.rating)) {
    reasons.push(`星级最高（${keep.rating} 星）`);
    peers = peers.filter((item) => item.rating === keep.rating);
  }
  if (peers.some((item) => item.takenAtTs !== keep.takenAtTs)) {
    reasons.push('拍摄时间最早');
    peers = peers.filter((item) => item.takenAtTs === keep.takenAtTs);
  }
  if (peers.length) reasons.push('条件相同，保留最小记录编号');
  return reasons.join('，');
}

const DupGroupItemsGrid: React.FC<{
  items: DuplicateGroup['items'];
  keepLabel: string;
  showDimensions?: boolean;
  readOnly: boolean;
  trashing: boolean;
  onOpenLightbox: (item: MediaItem, list: MediaItem[]) => void;
  onTrash: (ids: number[]) => void;
}> = ({ items, keepLabel, showDimensions = false, readOnly, trashing, onOpenLightbox, onTrash }) => (
  <div className="grid grid-cols-2 @min-[29rem]:grid-cols-3 @min-[38rem]:grid-cols-4 @min-[58rem]:grid-cols-6 gap-3">
    {items.map((item, idx) => (
      <div key={item.id} className="group rounded-xl border border-[var(--lumina-border)] overflow-hidden bg-[var(--lumina-surface-muted)]/60">
        <button type="button" aria-label={'预览 ' + item.filename} onClick={() => onOpenLightbox(item, items)} className="block w-full aspect-square bg-zinc-200 dark:bg-zinc-800 cursor-pointer relative overflow-hidden">
          <img src={mediaThumbSmUrl(item.id, undefined, item.mtimeMs)} alt={item.filename} className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300" />
          {idx === 0 && <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-emerald-600/90 backdrop-blur-xs text-white text-[10px] font-medium">{keepLabel}</span>}
        </button>
        <div className="p-2 space-y-1">
          <div className="text-[11px] font-medium truncate">{item.filename}</div>
          {showDimensions && <div className="text-[10px] text-zinc-500 tabular-nums">{item.width}×{item.height} · {formatBytes(item.fileSize)}</div>}
          <div className="text-[10px] text-[var(--lumina-accent-text)] truncate font-mono" title={`[${item.libraryName}] ${item.relPath}`}>
            [{item.libraryName}] {item.relPath}
          </div>
          {!showDimensions && <div className="text-[10px] text-zinc-400 truncate">{formatCaptureDate(item)}</div>}
          {!readOnly && (
            <button
              type="button" disabled={trashing} onClick={() => onTrash([item.id])}
              className="w-full mt-1 min-h-9 sm:min-h-7 py-1 rounded-lg text-[11px] bg-rose-50 text-rose-600 hover:bg-rose-100 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-900/60 disabled:opacity-50 flex items-center justify-center gap-1 transition-colors"
            >
              <Trash2 className="w-3 h-3" />移入回收站
            </button>
          )}
        </div>
      </div>
    ))}
  </div>
);

export const DuplicatesView: React.FC<{
  reloadToken: number;
  inlineMutation: TimelineInlineMutation | null;
  onTrashIds: (ids: number[], shown: MediaItem[], groups?: DuplicateReview[]) => Promise<void>;
  onOpenLightbox: (item: MediaItem, list: MediaItem[]) => void;
  onCompareItems?: (items: MediaItem[]) => void;
  onExportIds: (ids: number[] | null) => void;
  onTotalCountChange?: (total: number) => void;
  readOnly?: boolean;
}> = ({ reloadToken, inlineMutation, onTrashIds, onOpenLightbox, onCompareItems, onExportIds, onTotalCountChange, readOnly = false }) => {
  const [tab, setTab] = useState<'exact' | 'similar'>('exact');
  const [exactGroups, setExactGroups] = useState<DuplicateGroup[]>([]);
  const [similarGroups, setSimilarGroups] = useState<SimilarGroup[]>([]);
  const [missingPhashCount, setMissingPhashCount] = useState(0);
  const [coverage, setCoverage] = useState<SimilarSearchCoverage | null>(null);
  const [preview, setPreview] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [retry, setRetry] = useState(0);
  const [maxDistance, setMaxDistance] = useState(8);
  const [loading, setLoading] = useState(true);
  const [trashing, setTrashing] = useState(false);

  const runTrash = async (ids: number[], groups?: DuplicateReview[]) => {
    if (ids.length === 0 || trashing) return;
    setTrashing(true);
    try {
      const shown = tab === 'exact' ? exactGroups : similarGroups;
      await onTrashIds(ids, shown.flatMap(group => group.items), groups);
    }
    catch { if (groups) setRetry(v => v + 1); }
    finally { setTrashing(false); }
  };

  const cleanExact = (groups: DuplicateGroup[]) => {
    setPreview(false);
    const plans = groups.map(g => ({ ids:g.items.map(item => item.id), contentKey:g.fullHash ?? '' }));
    void runTrash(plans.flatMap(plan => plan.ids.slice(1)), plans);
  };

  useLayoutEffect(() => {
    if (inlineMutation?.type !== 'patch' || !inlineMutation.patch) return;
    const {id, patch} = inlineMutation;
    setPreview(false);
    setExactGroups(groups => updateDuplicateOrder(groups, id, patch));
    // Similar groups keep their visual similarity order, independent of marks.
    setSimilarGroups(groups => groups.map(group => group.items.some(item => item.id === id)
      ? { ...group, items: group.items.map(item => item.id === id ? { ...item, ...patch } : item) }
      : group));
  }, [inlineMutation]);

  useLayoutEffect(() => {
    const ctrl = new AbortController();
    onExportIds(null);
    setLoading(true); setLoadError(''); setCoverage(null); setMissingPhashCount(0);
    setPreview(false); setExactGroups([]); setSimilarGroups([]);

    const task = tab === 'exact'
      ? api.getDuplicates(ctrl.signal).then((res) => {
          if (ctrl.signal.aborted) return;
          setExactGroups(res.groups);
          onExportIds(res.groups.flatMap((g) => g.items.map((i) => i.id)));
          onTotalCountChange?.(res.groups.reduce((acc, g) => acc + g.count, 0));
        })
      : api.getSimilar(maxDistance, ctrl.signal).then((res) => {
          if (ctrl.signal.aborted) return;
          setSimilarGroups(res.groups); setCoverage(res.coverage);
          setMissingPhashCount(res.missingPhashCount ?? 0);
          onExportIds(res.groups.flatMap((g) => g.items.map((i) => i.id)));
          onTotalCountChange?.(res.groups.reduce((acc, g) => acc + g.count, 0));
        });

    task
      .catch((error: Error) => {
        if (!ctrl.signal.aborted) { setLoadError(error.message || '读取查重结果失败'); onTotalCountChange?.(0); }
      })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => { ctrl.abort(); onExportIds(null); };
  }, [tab, maxDistance, reloadToken, retry, onExportIds, onTotalCountChange]);

  const totalReclaimable = exactGroups.reduce((acc, g) => acc + g.fileSize * (g.count - 1), 0);

  return (
    <div data-scroll-container="true" className="@container flex-1 overflow-y-auto p-4 sm:p-6 pb-8 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          size="sm"
          value={tab}
          onChange={setTab}
          className="bg-zinc-100 dark:bg-zinc-800/80 p-1"
          options={[
            { id: 'exact', label: <><CopyCheck className="w-3.5 h-3.5" />精确重复文件</> },
            { id: 'similar', label: <><Columns2 className="w-3.5 h-3.5" />相似连拍挑图</> },
          ]}
        />

        {tab === 'similar' && (
          <div className="flex items-center gap-1 text-xs">
            <span className="text-zinc-500 mr-1">相似度档位:</span>
            {[{ label: '严格 (≤4)', val: 4 }, { label: '标准 (≤8)', val: 8 }, { label: '宽松 (≤12)', val: 12 }].map((opt) => (
              <button
                key={opt.val} type="button" onClick={() => setMaxDistance(opt.val)}
                className={`px-2.5 py-1 rounded-lg border transition-colors ${
                  maxDistance === opt.val
                    ? 'bg-[var(--lumina-accent-soft)] border-[var(--lumina-accent-border)] text-[var(--lumina-accent-text)] font-medium'
                    : 'border-[var(--lumina-border)] text-zinc-500 hover:bg-[var(--lumina-surface-muted)]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {loadError ? (
        <div role="alert" className="p-4 text-sm">
          {loadError} <button className="text-[var(--lumina-accent-text)] hover:underline" onClick={() => setRetry((v) => v + 1)}>重试</button>
        </div>
      ) : tab === 'exact' ? (
        <>
          <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 flex flex-wrap items-center justify-between gap-3 shadow-2xs">
            <div>
              <div className="text-sm font-semibold">精确哈希重复检查 · 发现 {exactGroups.length} 组完全相同文件</div>
              <div className="text-xs text-zinc-500 mt-0.5">预计可清理重复占用空间 {formatBytes(totalReclaimable)}（先移入软件回收站，安全可撤销）</div>
            </div>
            {exactGroups.length > 0 && !readOnly && (
              <button type="button" disabled={trashing} onClick={() => setPreview((v) => !v)} className="px-3.5 py-2 rounded-xl text-xs font-medium bg-[var(--lumina-accent)] text-white hover:bg-[var(--lumina-accent-hover)] shadow-xs transition-colors disabled:opacity-50 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />{preview ? '收起清理预览' : '预览批量清理'}
              </button>
            )}
          </div>

          {preview && !loading && !readOnly && (
            <section className="space-y-2 p-4 text-sm border rounded-xl">
              <h3 className="font-semibold">批量清理预览</h3>
              <div className="max-h-64 overflow-auto space-y-2">
                {exactGroups.map((group) => (
                  <div key={group.items[0].id}>
                    <p className="break-all">保留　{group.items[0].libraryName} / {group.items[0].relPath}（{keeperReason(group)}）</p>
                    {group.items.slice(1).map((item) => (
                      <p key={item.id} className="break-all text-zinc-500">移入回收站　{item.libraryName} / {item.relPath}</p>
                    ))}
                  </div>
                ))}
              </div>
              <button
                disabled={trashing} className="text-rose-600 disabled:opacity-50"
                onClick={() => cleanExact(exactGroups)}
              >
                确认将 {exactGroups.reduce((sum, g) => sum + g.items.length - 1, 0)} 项移入回收站
              </button>
            </section>
          )}

          {loading ? (
            <div className="py-12 text-center text-xs text-zinc-400">正在比对文件指纹...</div>
          ) : exactGroups.length === 0 ? (
            <EmptyState className="py-20" icon={<CheckCircle2 className="w-10 h-10 text-emerald-500" />} title="没有发现完全重复的文件" />
          ) : (
            <div className="space-y-4">
              {exactGroups.map((g) => (
                <div key={g.fullHash || g.quickHash || g.items[0]?.id} className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 space-y-3 shadow-2xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium">{g.count} 份完全一致的文件 · 单份 {formatBytes(g.fileSize)}</span>
                    <div className="flex items-center gap-3">
                      {onCompareItems && g.items.length >= 2 && (
                        <button type="button" onClick={() => onCompareItems(g.items.slice(0, 4))} className="text-[var(--lumina-accent-text)] hover:underline font-medium flex items-center gap-1">
                          <Columns2 className="w-3.5 h-3.5" />并排对比
                        </button>
                      )}
                      {!readOnly && (
                        <button type="button" disabled={trashing} onClick={() => cleanExact([g])} className="text-rose-600 hover:underline font-medium disabled:opacity-50">
                          保留建议项，其余移入回收站
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-zinc-500 break-all">建议保留　{g.items[0].libraryName} / {g.items[0].relPath}（{keeperReason(g)}）</p>
                  <DupGroupItemsGrid items={g.items} keepLabel="建议保留" readOnly={readOnly} trashing={trashing} onOpenLightbox={onOpenLightbox} onTrash={(ids) => void runTrash(ids)} />
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 flex flex-wrap items-center justify-between gap-3 shadow-2xs">
            <div>
              <div className="text-sm font-semibold">相似连拍与接近照片 · 发现 {similarGroups.length} 组视觉相似照片</div>
              <div className="text-xs text-zinc-500 mt-0.5">
                {coverage && `有指纹的照片共 ${coverage.eligible} 张，候选 ${coverage.candidates} 张（按拍摄时间取最近 ${coverage.candidateLimit} 张），全局感知哈希聚类，最多显示 ${coverage.groupLimit} 组。`}
                {missingPhashCount > 0 && ` · 仍有 ${missingPhashCount} 张照片尚无可用感知指纹`}
              </div>
            </div>
          </div>

          {loading ? (
            <div className="py-12 text-center text-xs text-zinc-400">正在聚类相似照片...</div>
          ) : similarGroups.length === 0 ? (
            <EmptyState
              className="py-20" icon={<CheckCircle2 className="w-10 h-10 text-emerald-500" />}
              title="本次候选范围和阈值内未发现相似组" subtitle="可以尝试切换到「宽松 (≤12)」查看更广范围的相似照片"
            />
          ) : (
            <div className="space-y-4">
              {similarGroups.map((g) => (
                <div key={g.groupId} className="rounded-2xl border border-[var(--lumina-border)] bg-[var(--lumina-surface)] p-4 space-y-3 shadow-2xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium">{g.count} 张视觉相似照片 · 差异度 {g.maxDistance} / 64 bit</span>
                    <div className="flex items-center gap-2">
                      {onCompareItems && (
                        <button type="button" onClick={() => onCompareItems(g.items.slice(0, 4))} className="px-3 py-1.5 rounded-xl bg-[var(--lumina-accent)] text-white hover:bg-[var(--lumina-accent-hover)] font-medium flex items-center gap-1.5 shadow-xs transition-colors">
                          <Columns2 className="w-3.5 h-3.5" />并排放大对比挑图
                        </button>
                      )}
                      {!readOnly && (
                        <button type="button" disabled={trashing} onClick={() => void runTrash(g.items.slice(1).map((i) => i.id))} className="px-2.5 py-1.5 rounded-xl text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 font-medium disabled:opacity-50">
                          保留首张，其余移入回收站
                        </button>
                      )}
                    </div>
                  </div>
                  <DupGroupItemsGrid items={g.items} keepLabel="推荐保留" showDimensions readOnly={readOnly} trashing={trashing} onOpenLightbox={onOpenLightbox} onTrash={(ids) => void runTrash(ids)} />
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
};
