import type { MediaFilterParams } from './types';
import { parseFolderKey } from './folderTree';

export function inheritedScope(seed?: MediaFilterParams): MediaFilterParams {
  const scope: MediaFilterParams = {};
  if (!seed) return scope;
  if (seed.matchNone) scope.matchNone = true;
  if (seed.personId) scope.personId = seed.personId;
  if (seed.inboxOnly) scope.inboxOnly = true;
  if (seed.libraryId !== undefined) scope.libraryId = seed.libraryId;
  if (seed.folderPath !== undefined) {
    if (!Number.isSafeInteger(seed.libraryId) || (seed.libraryId ?? 0) <= 0) return { matchNone: true };
    scope.folderPath = seed.folderPath;
    scope.includeSubfolders = Boolean(seed.includeSubfolders);
  }
  if (seed.albumId !== undefined) {
    scope.albumId = seed.albumId;
    scope.includeSubAlbums = seed.includeSubAlbums !== false;
  }
  if (seed.namedLocationOnly) scope.namedLocationOnly = true;
  if (seed.overviewBucket) scope.overviewBucket = seed.overviewBucket;
  return scope;
}

export function ruleScope(value: string, seed: MediaFilterParams | undefined, includeSubfolders: boolean): MediaFilterParams {
  if (value === 'all') return {};
  if (value === 'current') {
    const original = inheritedScope(seed);
    if (original.folderPath !== undefined) original.includeSubfolders = includeSubfolders;
    return original;
  }
  if (value.startsWith('library:')) {
    const id = Number(value.slice('library:'.length));
    if (Number.isSafeInteger(id) && id > 0) return { libraryId: id };
  }
  const folder = parseFolderKey(value);
  if (folder && Number.isSafeInteger(folder.libraryId) && folder.libraryId > 0) return { ...folder, includeSubfolders };
  return { matchNone: true };
}

export function ruleLabels(f: MediaFilterParams, libraryName?: string, albumName?: string): string[] {
  const parts: string[] = [];
  if (f.matchNone) parts.push('范围不可用或条件冲突');
  if (f.libraryId !== undefined) parts.push(libraryName || `图库 #${f.libraryId}`);
  if (f.folderPath !== undefined) parts.push(f.folderPath || '根目录', f.includeSubfolders ? '含子相册' : '仅当前目录');
  if (f.albumId !== undefined) parts.push(`精选集 · ${albumName || '#' + f.albumId}`, f.includeSubAlbums === false ? '仅本集' : '含子集');
  if (f.personId) parts.push(`人物 #${f.personId}`);
  if (f.inboxOnly) parts.push('待整理');
  if (f.overviewBucket) parts.push(f.overviewBucket);
  if (f.namedLocationOnly) parts.push('已标记地点');
  if (f.search) parts.push(`“${f.search}”`);
  if (f.mediaType) parts.push(f.mediaType === 'photo' ? '照片' : '视频');
  if (f.minRating) parts.push(`${f.minRating} 星及以上`);
  if (f.favoriteOnly) parts.push('已收藏');
  if (f.screenshotsOnly) parts.push('截屏');
  if (f.groupPhotosOnly) parts.push('合照');
  if (f.outsideAlbumsOnly) parts.push('未入精选集');
  if (f.city) parts.push(`城市 · ${f.city}`);
  if (f.rawOnly) parts.push('RAW');
  if (f.hasLivePhotoOnly) parts.push('实况照片');
  if (f.minFileSizeBytes) parts.push(`≥ ${Number((f.minFileSizeBytes / 1048576).toPrecision(4))} MB`);
  if (f.maxFileSizeBytes) parts.push(`≤ ${Number((f.maxFileSizeBytes / 1048576).toPrecision(4))} MB`);
  if (f.recentDays) parts.push(`近 ${f.recentDays} 天`);
  if (f.dateFrom) parts.push(`从 ${f.dateFrom}`);
  if (f.dateTo) parts.push(`至 ${f.dateTo}`);
  if (f.tagPath) parts.push(`#${f.tagPath}`);
  if (f.location) parts.push(f.location);
  return parts;
}
