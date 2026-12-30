import React, { useEffect } from 'react';
import { Calendar, Film, Image as ImageIcon } from 'lucide-react';
import { mediaThumbSmUrl } from '../lib/format';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import type { YearOverviewGroup } from '../lib/timelineNavigation';
import { useCachedSmallThumb } from './timeline/MediaTile';

const YearCoverImage: React.FC<{
  mediaId: number;
  useBatchThumbCache: boolean;
  shareToken?: string;
  className?: string;
}> = React.memo(({ mediaId, useBatchThumbCache, shareToken, className = '' }) => {
  const { cachedBlobUrl, pendingFallback } = useCachedSmallThumb(mediaId, useBatchThumbCache);
  const src =
    cachedBlobUrl ?? (pendingFallback || !useBatchThumbCache ? mediaThumbSmUrl(mediaId, shareToken) : null);

  return (
    <div className={`relative overflow-hidden bg-zinc-200 dark:bg-zinc-800 ${className}`}>
      {src && (
        <img
          src={src}
          alt=""
          decoding="async"
          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
        />
      )}
    </div>
  );
});

YearCoverImage.displayName = 'YearCoverImage';

export interface TimelineYearOverviewProps {
  groups: YearOverviewGroup[];
  useBatchThumbCache: boolean;
  shareToken?: string;
  onOpenYear: (group: YearOverviewGroup) => void;
  onOpenMonth: (bucket: string, firstMediaId: number) => void;
}

export const TimelineYearOverview: React.FC<TimelineYearOverviewProps> = ({
  groups,
  useBatchThumbCache,
  shareToken,
  onOpenYear,
  onOpenMonth,
}) => {
  useEffect(() => {
    if (!useBatchThumbCache || groups.length === 0) return;
    let idx = 0;
    const reqs = groups.flatMap((g) => g.coverIds.map((id) => ({ id, timelineIndex: idx++ })));
    if (reqs.length > 0) sharedSmallThumbCache.requestBatch(reqs, { persist: !shareToken });
  }, [groups, useBatchThumbCache, shareToken]);

  return (
    <div data-timeline-year-overview="true" className="py-4 pb-24 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
      {groups.map((group) => {
        const covers = group.coverIds.slice(0, 4);
        const gridCls =
          covers.length === 1
            ? 'grid-cols-1'
            : covers.length === 2
              ? 'grid-cols-2'
              : covers.length === 3
                ? 'grid-cols-3 grid-rows-2'
                : 'grid-cols-2 grid-rows-2';

        return (
          <article
            key={group.yearKey}
            className="group relative rounded-2xl overflow-hidden border border-[var(--lumina-border)] bg-[var(--lumina-surface)] shadow-xs hover:shadow-xl hover:-translate-y-0.5 hover:border-teal-500/50 transition-all duration-200 flex flex-col"
          >
            <div className="relative aspect-[16/10] w-full overflow-hidden bg-zinc-200 dark:bg-zinc-800">
              {covers.length === 0 ? (
                <div className="w-full h-full flex items-center justify-center text-zinc-400">
                  <Calendar className="w-8 h-8 opacity-50" />
                </div>
              ) : (
                <div className={`w-full h-full grid gap-0.5 bg-white/30 dark:bg-black/40 ${gridCls}`}>
                  {covers.map((id, idx) => (
                    <YearCoverImage
                      key={id}
                      mediaId={id}
                      useBatchThumbCache={useBatchThumbCache}
                      shareToken={shareToken}
                      className={covers.length === 3 && idx === 0 ? 'col-span-2 row-span-2 w-full h-full' : 'w-full h-full'}
                    />
                  ))}
                </div>
              )}

              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent px-4 pt-8 pb-3 flex items-end justify-between text-white pointer-events-none">
                <div>
                  <h3 className="text-xl font-bold tracking-tight drop-shadow-xs">{group.label}</h3>
                  <div className="flex items-center gap-2.5 text-[11px] text-white/85 mt-0.5 tabular-nums">
                    {group.photoCount > 0 && (
                      <span className="flex items-center gap-1">
                        <ImageIcon className="w-3 h-3" />
                        {group.photoCount.toLocaleString()} 张照片
                      </span>
                    )}
                    {group.videoCount > 0 && (
                      <span className="flex items-center gap-1">
                        <Film className="w-3 h-3" />
                        {group.videoCount.toLocaleString()} 个视频
                      </span>
                    )}
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-white/20 backdrop-blur-xs text-xs font-medium tabular-nums">
                  {group.totalCount.toLocaleString()} 项
                </span>
              </div>
            </div>

            <button
              type="button"
              aria-label={`查看 ${group.label}（${group.totalCount} 项）`}
              className="absolute inset-0 rounded-2xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--lumina-accent)]"
              onClick={() => onOpenYear(group)}
            />
            {group.months.length > 0 && (
              <div className="px-3 py-2.5 flex flex-wrap gap-1.5 border-t border-[var(--lumina-border)]">
                {group.months.map((m) => (
                  <button
                    key={m.bucket}
                    type="button"
                    onClick={() => onOpenMonth(m.bucket, m.firstMediaId)}
                    className="relative px-2 py-0.5 rounded-lg text-[11px] font-medium bg-[var(--lumina-surface-muted)] hover:bg-[var(--lumina-accent-soft)] hover:text-[var(--lumina-accent-text)] text-zinc-700 dark:text-zinc-300 transition-colors tabular-nums flex items-center gap-1"
                    title={`跳转到 ${m.label}（${m.count} 项）`}
                  >
                    <span>{m.shortLabel}</span>
                    <span className="text-xs text-zinc-600 dark:text-zinc-300">{m.count}</span>
                  </button>
                ))}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
};
