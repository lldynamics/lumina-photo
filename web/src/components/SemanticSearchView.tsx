import { useSessionProofVersion } from '../hooks/useSessionProofVersion';
import React from 'react';
import { Check, Cpu, Play, Sparkles, Video as VideoIcon, X } from 'lucide-react';
import { formatDuration, mediaThumbSmUrl } from '../lib/format';
import type { AiStatusResponse, MediaItem, SemanticSearchResponse } from '../lib/types';
import { AiSparkIllustration } from './shared/Illustrations';
import { Notice } from './shared/ui';

const SAMPLE_QUERIES = ['海边日落', '可爱猫咪', '美食聚餐', '夜景灯光', '雪山风景', '鲜花植物'];

export const SemanticSearchView: React.FC<{
  query: string;
  similarSourceItem: MediaItem | null;
  result: SemanticSearchResponse | null;
  loading: boolean;
  error: string | null;
  aiStatus: AiStatusResponse | null;
  selectedIds: Set<number>;
  selectionModeOverride?: boolean;
  onToggleSelect: (id: number, shiftKey: boolean, orderedIds: number[]) => void;
  onQuickQuery: (q: string) => void;
  onOpenLightbox: (item: MediaItem, list: MediaItem[]) => void;
  onContextMenuTile?: (e: React.MouseEvent, item: MediaItem, orderedItems: MediaItem[]) => void;
  onOpenAiModal?: () => void;
  onClear: () => void;
}> = ({
  query, similarSourceItem, result, loading, error, aiStatus, selectedIds, selectionModeOverride = false,
  onToggleSelect, onQuickQuery, onOpenLightbox, onContextMenuTile, onOpenAiModal, onClear,
}) => {
  useSessionProofVersion();
  const clipTask = aiStatus?.tasks.clip;
  const items = result?.items ?? [];
  const flatMedia = items.map((x) => x.media);
  const orderedIds = flatMedia.map((x) => x.id);
  const selectionMode = selectionModeOverride || selectedIds.size > 0;

  return (
    <div data-scroll-container="true" className="@container flex-1 overflow-y-auto p-4 sm:p-6 pb-8 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-purple-500" />
            <h2 className="text-base font-semibold wrap-anywhere">
              {similarSourceItem ? `与「${similarSourceItem.filename}」视觉相似的内容` : query ? `AI 语义搜图：${query}` : 'AI 自然语言语义搜图'}
            </h2>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            已建立语义向量：{result?.indexedCount ?? clipTask?.processed ?? 0} / {result?.totalPhotos ?? aiStatus?.totalPhotos ?? 0} 项照片/视频
            {result && result.elapsedMs > 0 && ` · 检索耗时 ${result.elapsedMs} ms`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {onOpenAiModal && <button type="button" onClick={onOpenAiModal} className="px-3 py-1.5 rounded-xl text-xs font-medium bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5 text-purple-500" />{aiStatus?.clipModel?.cached ? '本地 AI 管理' : '下载 SigLIP2 / AI 设置'}
          </button>}
          <button type="button" onClick={onClear} className="px-3 py-1.5 rounded-xl text-xs border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1">
            <X className="w-3.5 h-3.5" />返回相册
          </button>
        </div>
      </div>

      {!similarSourceItem && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-zinc-400 mr-1">试试这样搜：</span>
          {SAMPLE_QUERIES.map((sample) => (
            <button
              key={sample} type="button" onClick={() => onQuickQuery(sample)}
              className={`px-2.5 py-1 rounded-full border transition-colors ${
                query === sample ? 'bg-purple-600 text-white border-purple-600' : 'border-zinc-200 dark:border-zinc-700 hover:bg-purple-50 dark:hover:bg-purple-950/30 text-zinc-600 dark:text-zinc-300'
              }`}
            >
              {sample}
            </button>
          ))}
        </div>
      )}

      {onOpenAiModal && clipTask && clipTask.processed === 0 && (
        <Notice tone="purple" className="rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="text-sm font-medium">尚未生成本地 AI 语义索引</div>
            <div className="text-xs opacity-85">请先启动 SigLIP2 离线语义向量索引，即可用任意中英文描述词秒搜全图库照片与视频关键帧。</div>
          </div>
          <button type="button" onClick={onOpenAiModal} className="px-4 py-2 rounded-xl text-xs font-medium bg-purple-600 hover:bg-purple-700 text-white flex items-center gap-1.5">
            <Play className="w-3.5 h-3.5" />开启本地 AI 语义索引
          </button>
        </Notice>
      )}

      <Notice tone="error">{error}</Notice>

      {loading ? (
        <div className="py-16 text-center space-y-2 text-sm text-zinc-500">
          <Sparkles className="w-6 h-6 text-purple-500 mx-auto motion-safe:animate-pulse" />
          <div>{aiStatus?.vectorLoadProgress != null ? `正在准备语义索引 · ${aiStatus.vectorLoadProgress}%` : '正在使用本地 SigLIP2 模型检索匹配内容…'}</div>
          {clipTask?.downloadMessage && <div className="text-xs text-purple-500">{clipTask.downloadMessage}</div>}
        </div>
      ) : items.length === 0 ? (
        <div className="py-12 flex flex-col items-center justify-center text-center space-y-2.5 text-sm text-zinc-500 dark:text-zinc-400">
          <AiSparkIllustration className="w-28 h-24" />
          <div className="max-w-xl text-balance leading-relaxed">
            {query || similarSourceItem ? '暂未匹配到高相关度的内容，可换一个描述词或先完成更多媒体索引。' : '在顶部搜索框点击「AI 语义搜图」并输入画面描述，然后按回车开始搜索。'}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 @min-[29rem]:grid-cols-3 @min-[38rem]:grid-cols-4 @min-[48rem]:grid-cols-5 @min-[58rem]:grid-cols-6 gap-3">
          {items.map(({ media, score }) => {
            const isSelected = selectedIds.has(media.id);
            const pct = Math.max(0, Math.min(100, Math.round(score * 100)));
            return (
              <div
                key={media.id} onContextMenu={(e) => { if (onContextMenuTile) { e.preventDefault(); e.stopPropagation(); onContextMenuTile(e, media, flatMedia); } }}
                className={`group relative aspect-square rounded-[var(--lumina-tile-radius)] overflow-hidden bg-zinc-200 dark:bg-zinc-800 cursor-pointer transition-all ${
                  isSelected ? 'ring-2 ring-[var(--lumina-accent)] ring-offset-2 dark:ring-offset-zinc-950' : ''
                }`}
              >
                <button
                  type="button"
                  aria-label={`${selectionMode ? '选择' : '打开'} ${media.filename}`}
                  className="absolute inset-0"
                  onClick={(e) => {
                    if (selectionMode || e.metaKey || e.ctrlKey || e.shiftKey) onToggleSelect(media.id, e.shiftKey, orderedIds);
                    else onOpenLightbox(media, flatMedia);
                  }}
                >
                  <img src={mediaThumbSmUrl(media.id, undefined, media.mtimeMs)} alt={media.filename} loading="lazy" className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300 ease-out" />
                </button>
                <button
                  type="button" aria-label={`选择 ${media.filename}`} aria-pressed={isSelected}
                  onClick={(e) => { e.stopPropagation(); onToggleSelect(media.id, e.shiftKey, orderedIds); }}
                  className={`absolute top-2 left-2 w-6 h-6 rounded-full flex items-center justify-center border transition-all ${
                    isSelected
                      ? 'bg-[var(--lumina-accent)] border-[var(--lumina-accent)] text-white opacity-100'
                      : selectionMode
                        ? 'bg-black/40 border-white/85 text-transparent opacity-100'
                        : 'bg-black/40 border-white/70 text-transparent group-hover:text-white/80 opacity-0 group-hover:opacity-100'
                  }`}
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <div className="pointer-events-none absolute top-2 right-2 px-1.5 py-0.5 rounded-md bg-black/65 text-white text-[10px] font-medium tabular-nums backdrop-blur-xs">
                  匹配 {pct}%
                </div>
                {media.mediaType === 'video' && media.durationMs !== null && (
                  <div className="pointer-events-none absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/65 text-white text-[10px] flex items-center gap-0.5">
                    <VideoIcon className="w-2.5 h-2.5" />{formatDuration(media.durationMs)}
                  </div>
                )}
                <div className="pointer-events-none absolute inset-x-0 bottom-0 px-2 py-1.5 bg-gradient-to-t from-black/75 to-transparent text-[11px] text-white truncate opacity-0 group-hover:opacity-100 transition-opacity">
                  {media.filename}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
