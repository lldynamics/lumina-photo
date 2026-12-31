import type { MediaFilterParams, NavSection } from './types';

export type AdvancedFilter = Pick<MediaFilterParams, 'dateFrom' | 'dateTo' | 'rawOnly' | 'hasLivePhotoOnly' |
  'city' | 'location' | 'groupPhotosOnly' | 'outsideAlbumsOnly' | 'personId' | 'tagPath' | 'tagId'>;

export function intersectToolbarFilter(
  saved: MediaFilterParams | undefined,
  toolbar: AdvancedFilter & Pick<MediaFilterParams, 'mediaType' | 'minRating' | 'screenshotsOnly' | 'search'>,
  section?: NavSection,
): MediaFilterParams {
  const result = { ...saved };
  if (section === 'smartAlbum' && !saved) result.matchNone = true;
  if (toolbar.mediaType) {
    if (result.mediaType && result.mediaType !== toolbar.mediaType) result.matchNone = true;
    else result.mediaType = toolbar.mediaType;
  }
  for (const flag of ['rawOnly', 'hasLivePhotoOnly', 'groupPhotosOnly', 'outsideAlbumsOnly'] as const) {
    if (toolbar[flag]) result[flag] = true;
  }
  if (toolbar.dateFrom && (!result.dateFrom || toolbar.dateFrom > result.dateFrom)) result.dateFrom = toolbar.dateFrom;
  if (toolbar.dateTo && (!result.dateTo || toolbar.dateTo < result.dateTo)) result.dateTo = toolbar.dateTo;
  if (result.dateFrom && result.dateTo && result.dateFrom > result.dateTo) result.matchNone = true;
  for (const field of ['city', 'location', 'tagPath'] as const) {
    const value = toolbar[field]?.trim();
    if (value && result[field] && result[field] !== value) result.matchNone = true;
    else if (value) result[field] = value;
  }
  if (toolbar.tagId !== undefined) {
    if (result.tagId !== undefined && result.tagId !== toolbar.tagId) result.matchNone = true;
    else result.tagId = toolbar.tagId;
  }
  if (toolbar.personId) {
    if (result.personId && result.personId !== toolbar.personId) result.matchNone = true;
    else result.personId = toolbar.personId;
  }
  if (toolbar.minRating) result.minRating = Math.max(result.minRating ?? 0, toolbar.minRating);
  if (toolbar.screenshotsOnly) result.screenshotsOnly = true;
  if (toolbar.search?.trim()) result.search = [result.search, toolbar.search.trim()].filter(Boolean).join(' ');
  if (section === 'all' && !result.search) result.allPhotosView = true;
  else delete result.allPhotosView;
  return result;
}
