import React from 'react';
import { formatMonthLabel } from '../../lib/format';

interface TimelineBucketHeaderProps {
  bucket: string;
  count: number;
  headerHeight: number;
  top?: number;
  itemStart?: number;
  itemEnd?: number;
  showSelectButton: boolean;
  allSelected: boolean;
  selectionMode: boolean;
  isDayGranularity: boolean;
  onToggleSelect: (bucket: string, allSelected: boolean, itemStart?: number, itemEnd?: number) => void;
}

export const TimelineBucketHeader: React.FC<TimelineBucketHeaderProps> = React.memo(
  ({
    bucket,
    count,
    headerHeight,
    top,
    itemStart,
    itemEnd,
    showSelectButton,
    allSelected,
    selectionMode,
    isDayGranularity,
    onToggleSelect,
  }) => {
    const label = bucket.includes('~')
      ? allSelected
        ? '取消全选'
        : '全选本组'
      : isDayGranularity
        ? allSelected
          ? '取消本日全选'
          : '全选本日'
        : allSelected
          ? '取消本月全选'
          : '全选本月';

    return (
      <div
        className={
          top !== undefined
            ? 'absolute left-0 right-0 flex items-center justify-between group'
            : 'flex items-center justify-between group'
        }
        style={
          top !== undefined
            ? { top: `${top}px`, height: `${headerHeight}px` }
            : { height: `${headerHeight}px` }
        }
      >
        <div className="flex items-center gap-2.5">
          <h2 className="text-[15px] sm:text-[17px] font-semibold tracking-tight">
            {formatMonthLabel(bucket)}
          </h2>
          <span className="text-[12px] px-2 py-0.5 rounded-full bg-[var(--lumina-surface-muted)] text-zinc-600 dark:text-zinc-300 tabular-nums">{count} 项</span>
        </div>

        {showSelectButton && (
          <button
            type="button"
            onClick={() => onToggleSelect(bucket, allSelected, itemStart, itemEnd)}
            className={`text-xs px-2.5 py-1 [@media(hover:none)]:min-h-10 [@media(hover:none)]:px-3 rounded-lg transition-all ${
              allSelected
                ? 'opacity-100 bg-[var(--lumina-accent-soft)] text-[var(--lumina-accent-text)] font-medium'
                : selectionMode
                  ? 'opacity-100 bg-[var(--lumina-surface-muted)] text-zinc-600 dark:text-zinc-300'
                  : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-[var(--lumina-surface-muted)] text-zinc-500 dark:text-zinc-400'
            }`}
          >
            {label}
          </button>
        )}
      </div>
    );
  },
);

TimelineBucketHeader.displayName = 'TimelineBucketHeader';
