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
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) setPopoverOpen(false);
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

  const activeMonthKey = /^\d{4}-\d{2}/.test(activeBucket) ? activeBucket.slice(0, 7) : activeBucket;
  const shown = visible || popoverOpen;
  const unit = activeBucket.includes('~') ? '本组' : isDayMode ? '本日' : '本月';
  const selectLabel = `${allGroupSelected ? '取消' : '全选'}${unit}`;
  const jumpAndClose = (bucket: string) => {
    onJumpToBucket(bucket);
    setPopoverOpen(false);
  };

  return (
    <div
      ref={rootRef}
      className={`absolute top-3 left-4 sm:left-6 z-25 flex max-h-[calc(100%-1.5rem)] max-w-[calc(100%-2rem)] flex-col items-start transition-[opacity,transform] duration-150 ${
        shown ? 'opacity-100 translate-y-0' : 'opacity-0 -translate-y-2 pointer-events-none'
      }`}
    >
      <div className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--lumina-surface)]/90 backdrop-blur-xl border border-[var(--lumina-border)] shadow-lg px-1.5 py-1">
        <button
          type="button"
          data-sticky-date-pill="true"
          aria-expanded={popoverOpen}
          aria-haspopup="dialog"
          onClick={() => setPopoverOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 min-h-9 sm:min-h-7 px-2.5 py-0.5 rounded-full hover:bg-[var(--lumina-surface-muted)] transition-colors text-xs sm:text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-100"
        >
          <Calendar className="w-3.5 h-3.5 text-[var(--lumina-accent-text)] shrink-0" />
          <span className="whitespace-nowrap">{formatMonthLabel(activeBucket)}</span>
          <span className="text-xs font-normal text-zinc-600 dark:text-zinc-300 tabular-nums whitespace-nowrap">
            {activeCount} 项
          </span>
          <ChevronDown className={`w-3.5 h-3.5 text-zinc-400 transition-transform ${popoverOpen ? 'rotate-180' : ''}`} />
        </button>

        {canSelectGroup && onToggleSelectGroup && (
          <button
            type="button"
            onClick={onToggleSelectGroup}
            className={`inline-flex items-center gap-1 min-h-9 sm:min-h-7 px-2.5 py-0.5 rounded-full text-[11px] font-medium transition-colors whitespace-nowrap ${
              allGroupSelected
                ? 'bg-[var(--lumina-accent)] text-white'
                : 'text-zinc-500 dark:text-zinc-400 hover:bg-[var(--lumina-surface-muted)] hover:text-zinc-800 dark:hover:text-zinc-100'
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
          className="lumina-popover-in mt-2 w-72 sm:w-80 max-w-full min-h-0 max-h-[60dvh] overflow-y-auto rounded-2xl bg-[var(--lumina-surface)]/95 backdrop-blur-xl border border-[var(--lumina-border)] shadow-2xl p-3 space-y-3"
        >
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">快速跳转年月</span>
            <span className="text-xs text-zinc-600 dark:text-zinc-300 tabular-nums">{quickJumpYears.length} 个年份分组</span>
          </div>

          <div className="space-y-2.5">
            {quickJumpYears.map((yg) => (
              <div key={yg.yearKey} className="space-y-1.5">
                <div className="flex items-center justify-between px-1">
                  <button
                    type="button"
                    onClick={() => yg.months[0] && jumpAndClose(yg.months[0].targetBucket)}
                    className="text-xs font-bold text-zinc-800 dark:text-zinc-100 hover:text-[var(--lumina-accent-text)] transition-colors"
                  >
                    {yg.label}
                  </button>
                  <span className="text-xs text-zinc-600 dark:text-zinc-300 tabular-nums">{yg.totalCount.toLocaleString()} 项</span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {yg.months.map((m) => {
                    const isCurrent = m.monthKey === activeMonthKey;
                    return (
                      <button
                        key={m.monthKey}
                        type="button"
                        onClick={() => jumpAndClose(m.targetBucket)}
                        className={`px-2 py-1.5 rounded-lg text-xs transition-colors flex flex-col items-center justify-center leading-tight ${
                          isCurrent
                            ? 'bg-[var(--lumina-accent)] text-white font-semibold shadow-xs'
                            : 'bg-zinc-100/85 dark:bg-zinc-800/85 hover:bg-[var(--lumina-accent-soft)] hover:text-[var(--lumina-accent-text)] text-zinc-700 dark:text-zinc-300'
                        }`}
                      >
                        <span className="truncate max-w-full">{m.shortLabel}</span>
                        <span className={`text-xs tabular-nums ${isCurrent ? 'text-white' : 'text-zinc-600 dark:text-zinc-300'}`}>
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
