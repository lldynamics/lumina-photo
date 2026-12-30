import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronsUpDown } from 'lucide-react';
import { formatMonthLabel } from '../../lib/format';
import type { TimelineGranularity } from '../../lib/preferences';
import { observeViewportChanges } from '../../lib/viewport';

export interface ScrubberLabelState {
  bucket: string;
  count: number;
  y: number;
}

const GRANULARITIES: Array<{ id: TimelineGranularity; label: string }> = [
  { id: 'year', label: '年' },
  { id: 'month', label: '月' },
  { id: 'day', label: '日' },
];

export const TimelineScrubberOverlays: React.FC<{
  showScrubberRail: boolean;
  railRef: React.RefObject<HTMLDivElement | null>;
  showMobileScrubber: boolean;
  mobileRailRef: React.RefObject<HTMLDivElement | null>;
  scrubberActive: boolean;
  setScrubberActive: React.Dispatch<React.SetStateAction<boolean>>;
  scrubberLabel: ScrubberLabelState | null;
  setScrubberLabel: React.Dispatch<React.SetStateAction<ScrubberLabelState | null>>;
  scrollFraction: number;
  yearMarkers: Array<{ year: string; fraction: number }>;
  mobileThumbVisible: boolean;
  setMobileThumbVisible: React.Dispatch<React.SetStateAction<boolean>>;
  jumpToRailPosition: (clientY: number, railEl: HTMLDivElement | null) => void;
  resolveRailLabel: (
    clientY: number,
    railEl: HTMLDivElement | null,
  ) => { targetCanvasY: number; bucket: string; count: number; y: number } | null;
  showGranularityBar: boolean;
  activeGranularity: TimelineGranularity;
  onSwitchGranularity: (next: TimelineGranularity) => void;
}> = ({
  showScrubberRail,
  railRef,
  showMobileScrubber,
  mobileRailRef,
  scrubberActive,
  setScrubberActive,
  scrubberLabel,
  setScrubberLabel,
  scrollFraction,
  yearMarkers,
  mobileThumbVisible,
  setMobileThumbVisible,
  jumpToRailPosition,
  resolveRailLabel,
  showGranularityBar,
  activeGranularity,
  onSwitchGranularity,
}) => {
  const scrubberActiveRef = useRef(false);
  const [railHoverLabel, setRailHoverLabel] = useState<ScrubberLabelState | null>(null);
  const activeBubble = scrubberActive ? scrubberLabel : railHoverLabel;

  const endScrub = useCallback(() => {
    scrubberActiveRef.current = false;
    setScrubberActive(false);
    setScrubberLabel(null);
    setRailHoverLabel(null);
  }, [setScrubberActive, setScrubberLabel]);

  useEffect(() => observeViewportChanges(endScrub), [endScrub]);

  return (
    <>
      {showScrubberRail && (
        <div
          ref={railRef}
          data-timeline-scrubber="desktop"
          className="hidden sm:flex w-11 shrink-0 relative flex-col justify-between py-4 select-none touch-none cursor-ns-resize border-l border-[var(--lumina-border)] bg-[var(--lumina-bg)]/60 backdrop-blur-xs"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            scrubberActiveRef.current = true;
            setScrubberActive(true);
            jumpToRailPosition(e.clientY, railRef.current);
          }}
          onPointerMove={(e) => {
            if (scrubberActiveRef.current) {
              jumpToRailPosition(e.clientY, railRef.current);
            } else {
              const hovered = resolveRailLabel(e.clientY, railRef.current);
              setRailHoverLabel(hovered ? { bucket: hovered.bucket, count: hovered.count, y: hovered.y } : null);
            }
          }}
          onPointerLeave={() => {
            if (!scrubberActiveRef.current) setRailHoverLabel(null);
          }}
          onPointerUp={endScrub}
          onPointerCancel={endScrub}
          onLostPointerCapture={endScrub}
        >
          <div
            data-scrubber-thumb="true"
            className={`absolute left-0.5 w-1.5 h-5 rounded-full transition-[background-color,transform] duration-150 pointer-events-none ${
              scrubberActive ? 'bg-[var(--lumina-accent)] shadow-sm shadow-teal-500/40 scale-y-125' : 'bg-[var(--lumina-accent)]/80'
            }`}
            style={{ top: `calc(${2 + scrollFraction * 94}% - 10px)` }}
          />

          {!scrubberActive && railHoverLabel && (
            <div
              className="absolute left-0.5 w-1.5 h-1.5 rounded-full bg-zinc-400 dark:bg-zinc-500 pointer-events-none"
              style={{ top: `${railHoverLabel.y - 3}px` }}
            />
          )}

          {yearMarkers.map((ym) => (
            <div
              key={ym.year}
              className="absolute right-1.5 text-[10px] font-medium text-zinc-400 tabular-nums pointer-events-none"
              style={{ top: `calc(${Math.min(94, Math.max(2, ym.fraction * 100))}%)` }}
            >
              {ym.year}
            </div>
          ))}

          {activeBubble && (
            <div
              data-scrubber-bubble="true"
              className="absolute right-13 z-40 px-3 py-1.5 rounded-xl bg-zinc-900/92 text-white dark:bg-zinc-100/95 dark:text-zinc-900 backdrop-blur-md shadow-xl text-xs font-medium whitespace-nowrap pointer-events-none -translate-y-1/2"
              style={{ top: `${activeBubble.y}px` }}
            >
              {formatMonthLabel(activeBubble.bucket)} · {activeBubble.count} 项
            </div>
          )}
        </div>
      )}

      {showMobileScrubber && (
        <div
          ref={mobileRailRef}
          data-timeline-scrubber="mobile"
          className="sm:hidden absolute inset-y-5 right-0 w-10 z-20 pointer-events-none select-none"
        >
          <div
            role="slider"
            aria-label="快速时间轴滑块"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(scrollFraction * 100)}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              scrubberActiveRef.current = true;
              setScrubberActive(true);
              setMobileThumbVisible(true);
              jumpToRailPosition(e.clientY, mobileRailRef.current);
            }}
            onPointerMove={(e) => {
              if (scrubberActiveRef.current) jumpToRailPosition(e.clientY, mobileRailRef.current);
            }}
            onPointerUp={endScrub}
            onPointerCancel={endScrub}
            onLostPointerCapture={endScrub}
            className={`absolute right-1 w-11 h-11 flex items-center justify-end touch-none transition-opacity duration-200 -translate-y-1/2 ${
              scrubberActive || mobileThumbVisible ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
            }`}
            style={{ top: `${Math.min(94, Math.max(6, scrollFraction * 100))}%` }}
          >
            <span className="w-7 h-10 rounded-full border border-[var(--lumina-border)] bg-[var(--lumina-surface)]/92 backdrop-blur-md shadow-lg flex items-center justify-center text-zinc-600 dark:text-zinc-300">
              <ChevronsUpDown className="w-3.5 h-3.5" />
            </span>
          </div>

          {scrubberActive && scrubberLabel && (
            <div
              data-mobile-scrubber-bubble="true"
              className="absolute right-11 z-40 px-3 py-1.5 rounded-xl bg-zinc-900/95 text-white dark:bg-zinc-100/95 dark:text-zinc-900 shadow-lg text-xs font-semibold whitespace-nowrap pointer-events-none -translate-y-1/2"
              style={{ top: `${scrubberLabel.y}px` }}
            >
              {formatMonthLabel(scrubberLabel.bucket)} · {scrubberLabel.count} 项
            </div>
          )}
        </div>
      )}

      {showGranularityBar && (
        <div
          role="tablist"
          aria-label="时间轴分组粒度"
          data-timeline-granularity-bar="true"
          className="absolute bottom-3 md:bottom-5 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-0.5 p-1 rounded-full bg-[var(--lumina-surface)]/90 backdrop-blur-xl border border-[var(--lumina-border)] shadow-lg"
        >
          {GRANULARITIES.map((opt) => {
            const active = activeGranularity === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSwitchGranularity(opt.id)}
                className={`px-3.5 min-h-9 sm:min-h-7 py-1 rounded-full text-xs font-medium transition-all ${
                  active
                    ? 'bg-[var(--lumina-accent)] text-white shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-300 hover:bg-[var(--lumina-surface-muted)]'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
};
