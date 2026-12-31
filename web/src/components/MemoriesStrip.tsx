import { useSessionProofVersion } from '../hooks/useSessionProofVersion';
import { debugFallback } from '../lib/debug';
import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Sparkles } from 'lucide-react';
import { api } from '../lib/api';
import { mediaThumbSmUrl } from '../lib/format';
import { scrollBehavior } from '../lib/viewport';
import type { MediaItem, MemoryYearGroup } from '../lib/types';
import { useCachedSmallThumb } from './timeline/MediaTile';

const COLLAPSE_KEY = 'lumina.memories.collapsed.v1';

const MemoryCoverImg: React.FC<{ cover: MediaItem; year: number }> = React.memo(({ cover, year }) => {
  useSessionProofVersion();
  const { cachedBlobUrl } = useCachedSmallThumb(cover.id, true, cover.mtimeMs);
  const src = cachedBlobUrl ?? mediaThumbSmUrl(cover.id, undefined, cover.mtimeMs);
  return (
    <img
      src={src}
      alt={`${year}年回忆`}
      loading="lazy"
      decoding="async"
      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500 ease-out"
    />
  );
});
MemoryCoverImg.displayName = 'MemoryCoverImg';

interface MemoriesStripProps {
  memories?: MemoryYearGroup[];
  isNearbyFallback?: boolean;
  reloadToken?: number;
  onOpenLightbox: (item: MediaItem, list: MediaItem[]) => void;
}

export const MemoriesStrip: React.FC<MemoriesStripProps> = ({
  memories: externalMemories,
  isNearbyFallback: externalFallback,
  reloadToken = 0,
  onOpenLightbox,
}) => {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [fetchedMemories, setFetchedMemories] = useState<MemoryYearGroup[]>([]);
  const [fetchedFallback, setFetchedFallback] = useState(false);
  const stripRef = useRef<HTMLDivElement>(null);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); }
      catch { debugFallback('MemoriesStrip.saveCollapsed'); }
      return next;
    });
  };

  useEffect(() => {
    if (externalMemories !== undefined) return;
    let cancelled = false;
    api
      .getMemories()
      .then((res) => {
        if (cancelled) return;
        setFetchedMemories(res.memories ?? []);
        setFetchedFallback(Boolean(res.isNearbyFallback));
      })
      .catch(() => debugFallback('MemoriesStrip.loadMemories'));
    return () => {
      cancelled = true;
    };
  }, [externalMemories, reloadToken]);

  const memories = externalMemories ?? fetchedMemories;
  const isNearbyFallback = externalFallback ?? fetchedFallback;

  if (memories.length === 0) return null;

  const allMemoryItems = memories.flatMap((m) => m.items);
  const scrollStrip = (dir: -1 | 1) => {
    stripRef.current?.scrollBy({ left: dir * 320, behavior: scrollBehavior() });
  };

  return (
    <div className="pt-4 pb-2 [@media(max-height:30rem)]:pt-2">
      <div className="relative overflow-hidden rounded-2xl border border-amber-200/60 dark:border-amber-500/20 bg-gradient-to-br from-amber-50/65 via-[var(--lumina-surface)] to-teal-50/55 dark:from-amber-950/20 dark:via-[var(--lumina-surface)] dark:to-teal-950/25 p-3.5 sm:p-4 space-y-3 shadow-2xs [@media(max-height:30rem)]:p-2 [@media(max-height:30rem)]:space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
            className="flex items-center gap-2 text-xs font-semibold text-zinc-900 dark:text-zinc-100 tracking-tight"
          >
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <Sparkles className="w-3.5 h-3.5" />
            </span>
            <span>
              {isNearbyFallback ? '那年本周回忆' : '那年今日回忆'}
            </span>
            <span className="text-[11px] font-normal px-2 py-0.5 rounded-full bg-black/5 dark:bg-white/8 text-zinc-600 dark:text-zinc-300 tabular-nums">
              {memories.length} 个往年片段
            </span>
            {collapsed ? (
              <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />
            )}
          </button>

          {!collapsed && memories.length > 2 && (
            <div className="hidden sm:flex items-center gap-1">
              <button
                type="button"
                aria-label="向左滚动回忆"
                onClick={() => scrollStrip(-1)}
                className="size-7 rounded-full border border-[var(--lumina-border)] bg-[var(--lumina-surface)]/80 hover:bg-[var(--lumina-surface)] grid place-items-center text-zinc-600 dark:text-zinc-300 transition-colors"
              >
                <ChevronLeft className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="向右滚动回忆"
                onClick={() => scrollStrip(1)}
                className="size-7 rounded-full border border-[var(--lumina-border)] bg-[var(--lumina-surface)]/80 hover:bg-[var(--lumina-surface)] grid place-items-center text-zinc-600 dark:text-zinc-300 transition-colors"
              >
                <ChevronRight className="size-3.5" />
              </button>
            </div>
          )}
        </div>

        {!collapsed && (
          <div ref={stripRef} className="flex gap-3.5 overflow-x-auto pb-1 pt-0.5 scroll-smooth">
            {memories.map((group) => {
              const cover = group.items[0];
              if (!cover) return null;
              return (
                <button
                  key={group.year}
                  type="button"
                  onClick={() => onOpenLightbox(cover, allMemoryItems)}
                  className="group relative w-44 sm:w-52 aspect-[4/3] [@media(max-height:30rem)]:aspect-[5/2] rounded-2xl overflow-hidden shrink-0 border border-black/8 dark:border-white/12 shadow-sm hover:shadow-lg transition-all duration-300 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--lumina-accent)]"
                >
                  <MemoryCoverImg cover={cover} year={group.year} />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/22 to-black/5" />
                  <div className="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/50 border border-white/15 text-[10px] font-medium text-white/95 tabular-nums">
                    {group.count} 张
                  </div>
                  <div className="absolute bottom-2.5 inset-x-3 text-white">
                    <div className="text-sm font-bold tracking-tight drop-shadow-xs">
                      {group.yearsAgo} 年前
                    </div>
                    <div className="text-[11px] text-amber-200/90 font-medium tabular-nums">
                      {group.year} 年的此刻
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
