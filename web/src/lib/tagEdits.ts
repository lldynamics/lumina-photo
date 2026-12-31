import type { BatchActionRequest, MediaItem, MediaTagRef } from './types';

export type BatchEditOptions = Pick<BatchActionRequest, 'rating' | 'albumId' | 'tagPath' | 'tagId' | 'expectedTagPath'>;
export type TagEdit = { tagId: number; expectedTagPath: string } | { tagPath: string };

// Old servers understand a path only. Never downgrade a private identity to
// that format, even if the detail arrived before the catalogue's capabilities.
export function selectedTag(tag: MediaTagRef, spaces: boolean): TagEdit {
  return spaces || tag.space ? { tagId: tag.id, expectedTagPath: tag.path } : { tagPath: tag.path };
}

export function typedTag(raw: string, tags: readonly MediaTagRef[], spaces: boolean) {
  const tagPath = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  if (!tagPath) return {};
  const matching = tags.filter(tag => tag.path === tagPath);
  if (matching.length > 1) return { error: '有多个同名标签，请按范围选择具体标签。' };
  const edit = matching.length ? selectedTag(matching[0], spaces) : { tagPath };
  return { edit };
}

// A detail response may carry private labels. Timeline, compare and search
// caches only need the summary and must not inherit those labels.
export function mediaWithoutTags(item: MediaItem): MediaItem {
  if (!('tags' in item)) return item;
  const { tags: _tags, ...summary } = item;
  return summary;
}
