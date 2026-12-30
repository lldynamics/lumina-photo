import type { MediaItem } from '../../src/lib/types';

export function photo(id: number, patch: Partial<MediaItem> = {}): MediaItem {
  const takenAt = '2026-05-08T09:00:00.000Z';
  return {
    id,
    libraryId: 1,
    filename: 'photo-' + id + '.jpg',
    mediaType: 'photo',
    width: 800,
    height: 600,
    durationMs: null,
    takenAt,
    takenAtTs: Date.parse(takenAt) - id,
    monthBucket: '2026-05',
    dayBucket: '2026-05-08',
    thumbhash: null,
    thumbReady: true,
    hasLivePhoto: false,
    isFavorite: false,
    rating: 0,
    isOrganized: false,
    isScreenshot: false,
    fileSize: 4096,
    deletedAt: null,
    ...patch,
  };
}
