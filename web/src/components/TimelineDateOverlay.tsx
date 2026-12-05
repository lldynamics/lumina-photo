import React, { useEffect, useRef, useState } from 'react';
import { Calendar, Check, ChevronDown } from 'lucide-react';
import { formatMonthLabel } from '../lib/format';
import type { QuickJumpYearGroup } from '../lib/timelineNavigation';

export interface TimelineDateOverlayProps {
  visible: boolean;
  activeBucket: string | null;
  activeCount: number;
  isDayMode: boolean;
  canSelectGroup: boolean;
  allGroupSelected: boolean;
  onToggleSelectGroup?: () => void;
  quickJumpYears: QuickJumpYearGroup[];
  onJumpToBucket: (bucket: string) => void;
}

export const TimelineDateOverlay: React.FC<TimelineDateOverlayProps> = ({
  visible,
  activeBucket,
  activeCount,
  isDayMode,
  canSelectGroup,
  allGroupSelected,
  onToggleSelectGroup,
  quickJumpYears,
  onJumpToBucket,
}) => {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    const onMouseDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [popoverOpen]);

  if (!activeBucket) return null;

  const activeMonthKey = /^\d{4}-\d{2}/.test(activeBucket)
    ? activeBucket.slice(0, 7)
    : activeBucket;
  const shown = visible || popoverOpen;
  const selectLabel = activeBucket.includes('~')
    ? allGroupSelected
      ? '取消全选'
      : '全选本组'
    : isDayMode
      ? allGroupSelected
        ? '取消本日'
        : '全选本日'
      : allGroupSelected
        ? '取消本月'
        : '全选本月';

  return (
    <div
      ref={rootRef}
      className={`absolute top-3 left-4 sm:left-6 z-20 transition-all duration-150 ${
        shown
          ? 'opacity-100 translate-y-0'
          : 'opacity-0 -translate-y-2 pointer-events-none'
      }`}
    >
      <div className="inline-flex items-center gap-1 rounded-full bg-white/88 dark:bg-zinc-900/88 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-700/80 shadow-md px-1.5 py-1">
        <button
          type="button"
          data-sticky-date-pill="true"
          aria-expanded={popoverOpen}
          aria-haspopup="dialog"
          onClick={() => setPopoverOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full hover:bg-zinc-100/90 dark:hover:bg-zinc-800/90 transition-colors text-xs sm:text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-100"
        >
          <Calendar className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
          <span className="whitespace-nowrap">
            {formatMonthLabel(activeBucket)}
          </span>
          <span className="text-[11px] font-normal text-zinc-500 dark:text-zinc-400 tabular-nums whitespace-nowrap">
            {activeCount} 项
          </span>
          <ChevronDown
            className={`w-3.5 h-3.5 text-zinc-400 transition-transform ${
              popoverOpen ? 'rotate-180' : ''
            }`}
          />
        </button>

        {canSelectGroup && onToggleSelectGroup && (
          <button
            type="button"
            onClick={onToggleSelectGroup}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium transition-colors whitespace-nowrap ${
              allGroupSelected
                ? 'bg-blue-600 text-white'
                : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-800 dark:hover:text-zinc-100'
            }`}
          >
            {allGroupSelected && <Check className="w-3 h-3 stroke-[2.5]" />}
            {selectLabel}
          </button>
        )}
      </div>

      {popoverOpen && quickJumpYears.length > 0 && (
        <div
          role="dialog"
          aria-label="年月快速跳转"
          data-quick-jump-popover="true"
          className="mt-2 w-72 sm:w-80 max-h-[60vh] overflow-y-auto rounded-2xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-700/80 shadow-2xl p-3 space-y-3"
        >
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
              快速跳转年月
            </span>
            <span className="text-[11px] text-zinc-400 tabular-nums">
              {quickJumpYears.length} 个年份分组
            </span>
          </div>

          <div className="space-y-2.5">
            {quickJumpYears.map((yg) => (
              <div key={yg.yearKey} className="space-y-1.5">
                <div className="flex items-center justify-between px-1">
                  <button
                    type="button"
                    onClick={() => {
                      if (yg.months[0]) {
                        onJumpToBucket(yg.months[0].targetBucket);
                        setPopoverOpen(false);
                      }
                    }}
                    className="text-xs font-bold text-zinc-800 dark:text-zinc-100 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                  >
                    {yg.label}
                  </button>
                  <span className="text-[10px] text-zinc-400 tabular-nums">
                    {yg.totalCount.toLocaleString()} 项
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {yg.months.map((m) => {
                    const isCurrent = m.monthKey === activeMonthKey;
                    return (
                      <button
                        key={m.monthKey}
                        type="button"
                        onClick={() => {
                          onJumpToBucket(m.targetBucket);
                          setPopoverOpen(false);
                        }}
                        className={`px-2 py-1.5 rounded-lg text-xs transition-colors flex flex-col items-center justify-center leading-tight ${
                          isCurrent
                            ? 'bg-blue-600 text-white font-semibold shadow-xs'
                            : 'bg-zinc-100/85 dark:bg-zinc-800/85 hover:bg-blue-50 hover:text-blue-600 dark:hover:bg-blue-500/20 dark:hover:text-blue-300 text-zinc-700 dark:text-zinc-300'
                        }`}
                      >
                        <span className="truncate max-w-full">{m.shortLabel}</span>
                        <span
                          className={`text-[10px] tabular-nums ${
                            isCurrent
                              ? 'text-blue-100'
                              : 'text-zinc-400 dark:text-zinc-500'
                          }`}
                        >
                          {m.count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
