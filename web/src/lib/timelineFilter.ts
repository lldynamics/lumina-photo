import type { MediaFilterParams, NavSection } from './types';

export function intersectToolbarFilter(
  saved: MediaFilterParams | undefined,
  toolbar: Pick<MediaFilterParams, 'mediaType' | 'minRating' | 'screenshotsOnly' | 'search'>,
  section?: NavSection,
): MediaFilterParams {
  const result = { ...saved };
  if (section === 'smartAlbum' && !saved) result.matchNone = true;
  if (toolbar.mediaType) {
    if (result.mediaType && result.mediaType !== toolbar.mediaType) result.matchNone = true;
    else result.mediaType = toolbar.mediaType;
  }
  if (toolbar.minRating) result.minRating = Math.max(result.minRating ?? 0, toolbar.minRating);
  if (toolbar.screenshotsOnly) result.screenshotsOnly = true;
  if (toolbar.search?.trim()) result.search = [result.search, toolbar.search.trim()].filter(Boolean).join(' ');
  if (section === 'all' && !result.search) result.allPhotosView = true;
  else delete result.allPhotosView;
  return result;
}
