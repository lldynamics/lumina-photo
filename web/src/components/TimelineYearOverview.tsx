import React, { useCallback, useEffect, useSyncExternalStore } from 'react';
import { Calendar, Film, Image as ImageIcon } from 'lucide-react';
import { mediaThumbSmUrl } from '../lib/format';
import { sharedSmallThumbCache } from '../lib/thumbCache';
import type { YearOverviewGroup } from '../lib/timelineNavigation';

interface YearCoverImageProps {
  mediaId: number;
  useBatchThumbCache: boolean;
  shareToken?: string;
  className?: string;
}

const YearCoverImage: React.FC<YearCoverImageProps> = React.memo(
  ({ mediaId, useBatchThumbCache, shareToken, className = '' }) => {
    const subscribe = useCallback(
      (cb: () => void) =>
        useBatchThumbCache ? sharedSmallThumbCache.subscribe(mediaId, cb) : () => {},
      [useBatchThumbCache, mediaId],
    );

    const blobUrl = useSyncExternalStore(
      subscribe,
      () =>
        useBatchThumbCache ? sharedSmallThumbCache.getObjectUrl(mediaId) : null,
      () => null,
    );

    const pendingFallback = useSyncExternalStore(
      subscribe,
      () =>
        useBatchThumbCache
          ? sharedSmallThumbCache.isPendingFallback(mediaId)
          : true,
      () => false,
    );

    const src =
      blobUrl ??
      (pendingFallback || !useBatchThumbCache
        ? mediaThumbSmUrl(mediaId, shareToken)
        : null);

    return (
      <div
        className={`relative overflow-hidden bg-zinc-200 dark:bg-zinc-800 ${className}`}
      >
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
  },
);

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
    const reqs: Array<{ id: number; timelineIndex: number }> = [];
    let idx = 0;
    for (const g of groups) {
      for (const id of g.coverIds) {
        reqs.push({ id, timelineIndex: idx++ });
      }
    }
    if (reqs.length > 0) {
      sharedSmallThumbCache.requestBatch(reqs);
    }
  }, [groups, useBatchThumbCache]);

  return (
    <div
      data-timeline-year-overview="true"
      className="py-4 pb-24 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
    >
      {groups.map((group) => {
        const covers = group.coverIds;
        return (
          <article
            key={group.yearKey}
            onClick={() => onOpenYear(group)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenYear(group);
              }
            }}
            className="group rounded-2xl overflow-hidden border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 shadow-xs hover:shadow-md hover:border-blue-400/70 dark:hover:border-blue-500/50 transition-all cursor-pointer flex flex-col focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
          >
            <div className="relative aspect-[16/10] w-full overflow-hidden bg-zinc-200 dark:bg-zinc-800">
              {covers.length === 0 ? (
                <div className="w-full h-full flex items-center justify-center text-zinc-400">
                  <Calendar className="w-8 h-8 opacity-50" />
                </div>
              ) : covers.length === 1 ? (
                <YearCoverImage
                  mediaId={covers[0]}
                  useBatchThumbCache={useBatchThumbCache}
                  shareToken={shareToken}
                  className="w-full h-full"
                />
              ) : covers.length === 2 ? (
                <div className="w-full h-full grid grid-cols-2 gap-0.5 bg-white/30 dark:bg-black/40">
                  {covers.map((id) => (
                    <YearCoverImage
                      key={id}
                      mediaId={id}
                      useBatchThumbCache={useBatchThumbCache}
                      shareToken={shareToken}
                      className="w-full h-full"
                    />
                  ))}
                </div>
              ) : covers.length === 3 ? (
                <div className="w-full h-full grid grid-cols-3 grid-rows-2 gap-0.5 bg-white/30 dark:bg-black/40">
                  <YearCoverImage
                    mediaId={covers[0]}
                    useBatchThumbCache={useBatchThumbCache}
                    shareToken={shareToken}
                    className="col-span-2 row-span-2 w-full h-full"
                  />
                  <YearCoverImage
                    mediaId={covers[1]}
                    useBatchThumbCache={useBatchThumbCache}
                    shareToken={shareToken}
                    className="w-full h-full"
                  />
                  <YearCoverImage
                    mediaId={covers[2]}
                    useBatchThumbCache={useBatchThumbCache}
                    shareToken={shareToken}
                    className="w-full h-full"
                  />
                </div>
              ) : (
                <div className="w-full h-full grid grid-cols-2 grid-rows-2 gap-0.5 bg-white/30 dark:bg-black/40">
                  {covers.slice(0, 4).map((id) => (
                    <YearCoverImage
                      key={id}
                      mediaId={id}
                      useBatchThumbCache={useBatchThumbCache}
                      shareToken={shareToken}
                      className="w-full h-full"
                    />
                  ))}
                </div>
              )}

              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent px-4 pt-8 pb-3 flex items-end justify-between text-white pointer-events-none">
                <div>
                  <h3 className="text-xl font-bold tracking-tight drop-shadow-xs">
                    {group.label}
                  </h3>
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

            {group.months.length > 0 && (
              <div className="px-3 py-2.5 flex flex-wrap gap-1.5 border-t border-zinc-100 dark:border-zinc-800/80">
                {group.months.map((m) => (
                  <button
                    key={m.bucket}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenMonth(m.bucket, m.firstMediaId);
                    }}
                    className="px-2 py-0.5 rounded-lg text-[11px] font-medium bg-zinc-100 dark:bg-zinc-800 hover:bg-blue-50 hover:text-blue-600 dark:hover:bg-blue-500/20 dark:hover:text-blue-300 text-zinc-700 dark:text-zinc-300 transition-colors tabular-nums flex items-center gap-1"
                    title={`跳转到 ${m.label}（${m.count} 项）`}
                  >
                    <span>{m.shortLabel}</span>
                    <span className="text-[10px] text-zinc-400 dark:text-zinc-500">
                      {m.count}
                    </span>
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
