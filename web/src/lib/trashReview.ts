import type { MediaItem } from './types';

// The checked trash endpoint validates at most 128 originals atomically.
export const REVIEW_LIMIT = 128;
export type ReviewedVersion = ReturnType<typeof reviewedVersions>[number];

export function reviewedVersions(shown: MediaItem[], indexed: MediaItem[], restore = false) {
  if (!shown.length || shown.length > REVIEW_LIMIT || new Set(shown.map(i => i.id)).size !== shown.length) {
    throw new Error('请重新选择要复核的项目');
  }
  const rows = new Map(indexed.map(item => [item.id, item]));
  return shown.map(item => {
    const row = rows.get(item.id);
    if (!row || row.isMissing || (restore ? !row.deletedAt || row.deletedAt !== item.deletedAt : row.deletedAt || item.deletedAt) ||
        row.libraryId !== item.libraryId ||
        row.filename !== item.filename || row.fileSize !== item.fileSize || row.mediaType !== item.mediaType ||
        row.hasLivePhoto !== item.hasLivePhoto || row.isFavorite !== item.isFavorite ||
        !Number.isFinite(row.mtimeMs) || (item.mtimeMs !== undefined && row.mtimeMs !== item.mtimeMs) ||
        (item.sourceVersion && item.sourceVersion !== row.sourceVersion) ||
        (item.contentKey && item.contentKey !== row.contentKey)) {
      throw new Error(`「${item.filename}」的内容、标记或可访问范围已变化，请返回刷新后再复核`);
    }
    const { id, libraryId, filename, mediaType, fileSize, mtimeMs, contentKey, sourceVersion } = row;
    return { id, libraryId, filename, mediaType, fileSize, mtimeMs, contentKey, sourceVersion,
      ...(restore && { deletedAt: row.deletedAt }), expectedFavorite: item.isFavorite };
  });
}
