import type { MediaFilterParams } from './types';

export function intersectToolbarFilter(
  saved: MediaFilterParams | undefined,
  toolbar: Pick<MediaFilterParams, 'mediaType' | 'minRating' | 'screenshotsOnly' | 'search'>,
): MediaFilterParams {
  const result = { ...saved };
  if (toolbar.mediaType) {
    if (result.mediaType && result.mediaType !== toolbar.mediaType) result.matchNone = true;
    else result.mediaType = toolbar.mediaType;
  }
  if (toolbar.minRating) result.minRating = Math.max(result.minRating ?? 0, toolbar.minRating);
  if (toolbar.screenshotsOnly) result.screenshotsOnly = true;
  if (toolbar.search?.trim()) result.search = [result.search, toolbar.search.trim()].filter(Boolean).join(' ');
  return result;
}
