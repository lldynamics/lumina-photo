import type { ActiveFolderSelection, NavSection } from './types';

export interface UrlNavTarget {
  section: NavSection;
  activeFolder: ActiveFolderSelection | null;
  activeAlbumId: number | null;
  activeSmartAlbumId: number | null;
  activePersonId: number | null;
  activeTagPath: string | null;
  activeTagId?: number | null;
}

const VALID_URL_SECTIONS = new Set<NavSection>([
  'all', 'inbox', 'favorites', 'folderAlbum', 'album', 'smartAlbum',
  'map', 'people', 'storage', 'tag', 'duplicates', 'trash', 'family', 'insights',
]);

function parsePositiveInt(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Encodes non-sensitive navigation state into a clean query string on `/`.
 * Locked or private folder paths are redacted so sensitive names never leak
 * into browser history or copied URLs.
 */
export function encodeNavToUrl(
  nav: UrlNavTarget,
  opts: { redactFolder?: boolean; currentPathname?: string } = {},
): string {
  const basePath = opts.currentPathname && opts.currentPathname !== '/' ? opts.currentPathname : '/';
  const params = new URLSearchParams();

  switch (nav.section) {
    case 'all':
    case 'semantic':
      return basePath;
    case 'album':
      params.set('view', 'album');
      if (nav.activeAlbumId) params.set('album', String(nav.activeAlbumId));
      break;
    case 'smartAlbum':
      params.set('view', 'smartAlbum');
      if (nav.activeSmartAlbumId) params.set('smart', String(nav.activeSmartAlbumId));
      break;
    case 'people':
      params.set('view', 'people');
      if (nav.activePersonId) params.set('person', String(nav.activePersonId));
      break;
    case 'tag':
      params.set('view', 'tag');
      // Never embed a personal or protected name in a copied URL.
      if (nav.activeTagId) params.set('tagId', String(nav.activeTagId));
      else if (nav.activeTagPath) params.set('tag', nav.activeTagPath);
      break;
    case 'folderAlbum':
      params.set('view', 'folderAlbum');
      if (nav.activeFolder && !opts.redactFolder) {
        params.set('lib', String(nav.activeFolder.libraryId));
        if (nav.activeFolder.folderPath) params.set('folder', nav.activeFolder.folderPath);
      }
      break;
    default:
      if (VALID_URL_SECTIONS.has(nav.section)) {
        params.set('view', nav.section);
      } else {
        return basePath;
      }
      break;
  }

  const qs = params.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/**
 * Decodes a deep-linked query string back into a navigation destination.
 * Returns `null` when the URL has no recognized view parameter.
 */
export function decodeNavFromSearch(search: string): UrlNavTarget | null {
  if (!search || search === '?') return null;
  const params = new URLSearchParams(search);
  const rawView = (params.get('view') ?? params.get('section') ?? '').trim();
  if (!rawView || !VALID_URL_SECTIONS.has(rawView as NavSection)) return null;
  const section = rawView as NavSection;

  const base: UrlNavTarget = {
    section,
    activeFolder: null,
    activeAlbumId: null,
    activeSmartAlbumId: null,
    activePersonId: null,
    activeTagPath: null,
  };

  if (section === 'album') {
    const id = parsePositiveInt(params.get('album'));
    if (!id) return null;
    return { ...base, activeAlbumId: id };
  }
  if (section === 'smartAlbum') {
    const id = parsePositiveInt(params.get('smart'));
    if (!id) return null;
    return { ...base, activeSmartAlbumId: id };
  }
  if (section === 'people') {
    return { ...base, activePersonId: parsePositiveInt(params.get('person')) };
  }
  if (section === 'tag') {
    if (params.has('tagId')) {
      const activeTagId = parsePositiveInt(params.get('tagId'));
      return activeTagId ? { ...base, activeTagId } : null;
    }
    const tag = params.get('tag')?.trim() ?? '';
    if (!tag) return null;
    return { ...base, activeTagPath: tag };
  }
  if (section === 'folderAlbum') {
    const lib = parsePositiveInt(params.get('lib'));
    if (!lib) return null;
    const folder = params.get('folder') ?? '';
    return { ...base, activeFolder: { libraryId: lib, folderPath: folder } };
  }
  return base;
}
