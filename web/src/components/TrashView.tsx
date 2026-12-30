import { TimelineEmptyState } from './TimelineEmptyState';
import React from 'react';
import { AlertTriangle, RotateCcw, Trash2 } from 'lucide-react';
import { useAsyncAction } from '../hooks/useAsync';
import { useResource } from '../hooks/useResource';
import { api } from '../lib/api';
import { formatBytes } from '../lib/format';
import type { GridDensity, LibraryStats, MediaFilterParams, MediaItem, UserRole } from '../lib/types';
import { ModalShell } from './shared/ModalShell';
import { BTN_DANGER, BTN_SECONDARY, Notice } from './shared/ui';
import { VirtualTimeline, type TimelineInlineMutation, type VirtualTimelineProps } from './VirtualTimeline';

export const TrashView: React.FC<{
  stats: LibraryStats | null;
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
  onReplaceSelection?: (ids: Set<number>) => void;
  onClearSelection?: () => void;
  onLoadedItemsChange?: (items: MediaItem[]) => void;
  onOrderedIdsChange?: (ids: ArrayLike<number>) => void;
  onBucketsLoaded?: VirtualTimelineProps['onBucketsLoaded'];
  onOpenLightbox: (item: MediaItem, orderedItems: MediaItem[]) => void;
  onContextMenuTile?: (e: React.MouseEvent, item: MediaItem, orderedItems: MediaItem[]) => void;
  onTotalCountChange?: (total: number) => void;
  onRestoreAll: () => Promise<void>;
  onPurgeConfirm: (target: number[] | 'all_trashed', planId: string) => Promise<void>;
  onTrashChanged: () => void;
  purgeTarget: number[] | 'all_trashed' | null;
  onSetPurgeTarget: (target: number[] | 'all_trashed' | null) => void;
  userRole?: UserRole;
  isAdmin?: boolean;
}> = ({
  stats, baseFilter, density, reloadToken, inlineMutation, selectedIds, selectionModeOverride = false,
  keyboardSelectionEnabled = true, onSelectionKey, onToggleSelect, onSelectMultiple, onReplaceSelection,
  onClearSelection, onLoadedItemsChange, onOrderedIdsChange, onOpenLightbox, onBucketsLoaded,
  onContextMenuTile, onTotalCountChange, onRestoreAll, onPurgeConfirm, onTrashChanged,
  purgeTarget, onSetPurgeTarget, userRole = 'admin', isAdmin: isAdminProp,
}) => {
  const act = useAsyncAction('操作失败');
  const trashCount = stats?.trashCount ?? 0;
  const trashBytes = stats?.trashBytes ?? 0;
  const canEdit = userRole !== 'viewer';
  const isAdmin = isAdminProp ?? userRole === 'admin';
  const closeConfirm = () => { if (!act.busy) { act.clearError(); onSetPurgeTarget(null); } };
  const preview = useResource(purgeTarget === null ? null : JSON.stringify(purgeTarget), async signal => {
    const checked = await api.previewPurge(purgeTarget!, signal);
    if (!signal.aborted && purgeTarget === 'all_trashed' &&
        (checked.count !== trashCount || checked.bytes !== trashBytes)) onTrashChanged();
    return checked;
  });
  const plan = preview.loading || act.error ? undefined : preview.data;

  return (
    <>
      <VirtualTimeline
        filter={{ ...baseFilter, trashedOnly: true }} density={density} reloadToken={reloadToken}
        inlineMutation={inlineMutation} selectedIds={selectedIds} selectionModeOverride={selectionModeOverride}
        onSelectionKey={onSelectionKey} keyboardSelectionEnabled={keyboardSelectionEnabled && purgeTarget === null}
        onToggleSelect={onToggleSelect} onSelectMultiple={onSelectMultiple} onReplaceSelection={onReplaceSelection}
        onClearSelection={onClearSelection} onLoadedItemsChange={onLoadedItemsChange} onOrderedIdsChange={onOrderedIdsChange}
        onOpenLightbox={onOpenLightbox} onBucketsLoaded={onBucketsLoaded}
        onContextMenuTile={onContextMenuTile} onTotalCountChange={onTotalCountChange}
        emptyState={<TimelineEmptyState />}
        headerSlot={
          <div className="pt-4 pb-2">
            <div className="rounded-2xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-sm font-medium text-amber-950 dark:text-amber-200">
                  回收站共 {trashCount} 项（文件大小 {formatBytes(trashBytes)}）
                </div>
                <div className="text-xs text-amber-800/80 dark:text-amber-300/75">
                  日常删除只做软件内标记；点击「彻底移入系统废纸篓」并二次确认后，才会把原文件移入系统废纸篓（Mac 废纸篓 / Linux 回收站）。
                </div>
              </div>
              {trashCount > 0 && canEdit && (
                <div className="flex items-center gap-2">
                  <button type="button" disabled={act.busy} onClick={() => void act.run(onRestoreAll, '恢复回收站失败')} className="min-h-10 sm:min-h-8 px-3 py-1.5 rounded-xl text-xs font-medium bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-700 flex items-center gap-1.5 transition-colors">
                    <RotateCcw className="w-3.5 h-3.5" />全部恢复
                  </button>
                  {isAdmin && (
                    <button type="button" disabled={act.busy} onClick={() => onSetPurgeTarget('all_trashed')} className="min-h-10 sm:min-h-8 px-3 py-1.5 rounded-xl text-xs font-medium bg-red-600 text-white hover:bg-red-700 flex items-center gap-1.5 shadow-xs transition-colors">
                      <Trash2 className="w-3.5 h-3.5" />清空回收站
                    </button>
                  )}
                </div>
              )}
              {purgeTarget === null && <Notice tone="error" className="w-full">{act.error}</Notice>}
            </div>
          </div>
        }
      />

      <ModalShell
        open={purgeTarget !== null}
        onClose={closeConfirm}
        onEscape={closeConfirm}
        disableClose={act.busy}
        ariaLabel="确认移入系统废纸篓"
        title="二次确认：移入系统废纸篓"
        icon={
          <div className="w-9 h-9 rounded-full bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
        }
        maxWidthClass="max-w-md"
        footer={
          <div className="px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-end gap-2">
            <button type="button" disabled={act.busy} onClick={closeConfirm} className={BTN_SECONDARY}>取消</button>
            {(preview.error || act.error) && <button type="button" disabled={act.busy}
              onClick={() => { act.clearError(); preview.reload(); }} className={BTN_SECONDARY}>重新核对</button>}
            <button type="button" disabled={act.busy || !plan?.count || !plan.planId} onClick={() => {
              if (purgeTarget !== null && plan?.count && plan.planId) void act.run(() => onPurgeConfirm(purgeTarget, plan.planId), '彻底清理失败');
            }} className={BTN_DANGER}>
              {act.busy ? '正在移入系统废纸篓...' : '确认移入系统废纸篓'}
            </button>
          </div>
        }
      >
        <div className="p-5 space-y-3 text-xs">
          {preview.loading ? <p>正在核对清理范围…</p> : preview.error ? <Notice tone="error">{preview.error}</Notice> :
          act.error ? null : !plan?.count ? <p>没有可清理的项目。</p> : <p className="text-zinc-600 dark:text-zinc-300 leading-relaxed">
            即将把 <strong className="text-zinc-900 dark:text-white">{plan.count} 个项目</strong>
            （共 <strong className="text-zinc-900 dark:text-white">{formatBytes(plan.bytes)}</strong>）
            的磁盘原文件（含关联实况视频）移入系统废纸篓，并从相册索引中移除。
          </p>}
          <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/70 p-3 text-zinc-600 dark:text-zinc-300">
            如果您只是想从软件里隐藏、不想动硬盘原文件，请取消并在图库里调整相册或标签。移入系统废纸篓后，可在清倒系统废纸篓前从桌面废纸篓找回。
          </div>
          <Notice tone="error">{act.error}</Notice>
        </div>
      </ModalShell>
    </>
  );
};
