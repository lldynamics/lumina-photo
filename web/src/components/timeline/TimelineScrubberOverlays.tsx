import React from 'react';
import { ChevronsUpDown } from 'lucide-react';
import { formatMonthLabel } from '../../lib/format';
import type { TimelineGranularity } from '../../lib/preferences';

export interface ScrubberLabelState {
  bucket: string;
  count: number;
  y: number;
}

interface TimelineScrubberOverlaysProps {
  showScrubberRail: boolean;
  railRef: React.RefObject<HTMLDivElement | null>;
  showMobileScrubber: boolean;
  mobileRailRef: React.RefObject<HTMLDivElement | null>;
  scrubberActiveRef: React.MutableRefObject<boolean>;
  scrubberActive: boolean;
  setScrubberActive: React.Dispatch<React.SetStateAction<boolean>>;
  scrubberLabel: ScrubberLabelState | null;
  setScrubberLabel: React.Dispatch<React.SetStateAction<ScrubberLabelState | null>>;
  railHoverLabel: ScrubberLabelState | null;
  setRailHoverLabel: React.Dispatch<React.SetStateAction<ScrubberLabelState | null>>;
  activeBubble: ScrubberLabelState | null;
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
}

export const TimelineScrubberOverlays: React.FC<TimelineScrubberOverlaysProps> = ({
  showScrubberRail,
  railRef,
  showMobileScrubber,
  mobileRailRef,
  scrubberActiveRef,
  scrubberActive,
  setScrubberActive,
  scrubberLabel,
  setScrubberLabel,
  railHoverLabel,
  setRailHoverLabel,
  activeBubble,
  scrollFraction,
  yearMarkers,
  mobileThumbVisible,
  setMobileThumbVisible,
  jumpToRailPosition,
  resolveRailLabel,
  showGranularityBar,
  activeGranularity,
  onSwitchGranularity,
}) => (
  <>
    {showScrubberRail && (
      <div
        ref={railRef}
        data-timeline-scrubber="desktop"
        className="hidden sm:flex w-11 shrink-0 relative flex-col justify-between py-4 select-none cursor-ns-resize border-l border-zinc-200/50 dark:border-zinc-800/50 bg-white/50 dark:bg-[#0f1115]/50"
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
            setRailHoverLabel(
              hovered
                ? { bucket: hovered.bucket, count: hovered.count, y: hovered.y }
                : null,
            );
          }
        }}
        onPointerLeave={() => {
          if (!scrubberActiveRef.current) setRailHoverLabel(null);
        }}
        onPointerUp={() => {
          scrubberActiveRef.current = false;
          setScrubberActive(false);
          setScrubberLabel(null);
        }}
        onPointerCancel={() => {
          scrubberActiveRef.current = false;
          setScrubberActive(false);
          setScrubberLabel(null);
        }}
      >
        {/* Live current scroll-position indicator pill */}
        <div
          data-scrubber-thumb="true"
          className={`absolute left-0.5 w-1.5 h-5 rounded-full transition-colors pointer-events-none ${
            scrubberActive
              ? 'bg-blue-600 shadow-sm shadow-blue-500/40 scale-y-110'
              : 'bg-blue-500/80 dark:bg-blue-400/80'
          }`}
          style={{
            top: `calc(${2 + scrollFraction * 94}% - 10px)`,
          }}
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
            style={{
              top: `calc(${Math.min(94, Math.max(2, ym.fraction * 100))}%)`,
            }}
          >
            {ym.year}
          </div>
        ))}

        {activeBubble && (
          <div
            data-scrubber-bubble="true"
            className="absolute right-13 z-40 px-3 py-1.5 rounded-xl bg-zinc-900/95 text-white dark:bg-zinc-100/95 dark:text-zinc-900 shadow-lg text-xs font-medium whitespace-nowrap pointer-events-none -translate-y-1/2"
            style={{ top: `${activeBubble.y}px` }}
          >
            {formatMonthLabel(activeBubble.bucket)} · {activeBubble.count} 项
          </div>
        )}
      </div>
    )}

    {/* Mobile auto-hiding edge touch scrubber */}
    {showMobileScrubber && (
      <div
        ref={mobileRailRef}
        data-timeline-scrubber="mobile"
        className="sm:hidden absolute top-3 bottom-18 right-0 w-10 z-20 pointer-events-none select-none"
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
            if (!scrubberActiveRef.current) return;
            jumpToRailPosition(e.clientY, mobileRailRef.current);
          }}
          onPointerUp={() => {
            scrubberActiveRef.current = false;
            setScrubberActive(false);
            setScrubberLabel(null);
          }}
          onPointerCancel={() => {
            scrubberActiveRef.current = false;
            setScrubberActive(false);
            setScrubberLabel(null);
          }}
          className={`absolute right-0 w-7 h-11 rounded-l-xl border border-r-0 border-zinc-200/90 dark:border-zinc-700/90 bg-white/92 dark:bg-zinc-900/92 backdrop-blur-md shadow-lg flex items-center justify-center text-zinc-600 dark:text-zinc-300 touch-none transition-opacity duration-200 -translate-y-1/2 ${
            scrubberActive || mobileThumbVisible
              ? 'opacity-100 pointer-events-auto'
              : 'opacity-0 pointer-events-none'
          }`}
          style={{
            top: `${Math.min(94, Math.max(6, scrollFraction * 100))}%`,
          }}
        >
          <ChevronsUpDown className="w-3.5 h-3.5" />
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

    {/* Floating bottom-centered glass Year / Month / Day segmented pill */}
    {showGranularityBar && (
      <div
        role="tablist"
        aria-label="时间轴分组粒度"
        data-timeline-granularity-bar="true"
        className="absolute bottom-16 md:bottom-5 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-0.5 p-1 rounded-full bg-white/88 dark:bg-zinc-900/88 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-700/80 shadow-lg"
      >
        {(
          [
            { id: 'year', label: '年' },
            { id: 'month', label: '月' },
            { id: 'day', label: '日' },
          ] as Array<{ id: TimelineGranularity; label: string }>
        ).map((opt) => {
          const active = activeGranularity === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSwitchGranularity(opt.id)}
              className={`px-3.5 py-1 rounded-full text-xs font-medium transition-all ${
                active
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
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
