import React from 'react';
import { formatMonthLabel } from '../../lib/format';

interface TimelineBucketHeaderProps {
  bucket: string;
  count: number;
  headerHeight: number;
  top?: number;
  showSelectButton: boolean;
  allSelected: boolean;
  selectionMode: boolean;
  isDayGranularity: boolean;
  onToggleSelect: () => void;
}

export const TimelineBucketHeader: React.FC<TimelineBucketHeaderProps> = React.memo(
  ({
    bucket,
    count,
    headerHeight,
    top,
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
          <span className="text-[13px] text-zinc-600 dark:text-zinc-300 tabular-nums">{count} 项</span>
        </div>

        {showSelectButton && (
          <button
            type="button"
            onClick={onToggleSelect}
            className={`text-xs px-2.5 py-1 rounded-lg transition-opacity ${
              allSelected
                ? 'opacity-100 bg-blue-50 text-blue-600 dark:bg-blue-500/20 dark:text-blue-300'
                : selectionMode
                  ? 'opacity-100 bg-zinc-100/80 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300'
                  : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500'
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
