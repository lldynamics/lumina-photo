import type { BatchActionType } from './types';

const metadata = ['stats', 'libraries', 'folders', 'albums', 'smartAlbums', 'tags', 'memories', 'ai'] as const;
const files = ['stats', 'libraries', 'folders', 'smartAlbums', 'memories', 'ai', 'timeline'] as const;
export type CatalogResource = (typeof metadata)[number] | 'timeline';

const changes = {
  initial: metadata,
  folderLocked: metadata,
  all: [...metadata, 'timeline'],
  files,
  edited: [...files, 'albums'],
  thumbnails: ['folders', 'memories', 'timeline'],
  marks: ['stats', 'smartAlbums', 'memories', 'timeline'],
  allPhotosVisibility: ['stats', 'memories', 'timeline'],
  tags: ['stats', 'tags', 'smartAlbums', 'memories', 'timeline'],
  albums: ['stats', 'albums', 'smartAlbums', 'memories', 'timeline'],
  dates: ['folders', 'smartAlbums', 'memories', 'timeline'],
  people: ['ai', 'smartAlbums', 'timeline'],
  timeline: ['timeline'],
} satisfies Record<string, readonly CatalogResource[]>;

export type CatalogChange = keyof typeof changes;

export interface CatalogRefreshOptions {
  timeline?: boolean;
  updated?: readonly CatalogResource[];
  invalidatePending?: boolean;
}

export function catalogResources(change: CatalogChange, options?: CatalogRefreshOptions): CatalogResource[] {
  const resources: readonly CatalogResource[] = changes[change];
  return resources.filter(resource =>
    (resource !== 'timeline' || options?.timeline !== false) && !options?.updated?.includes(resource),
  );
}

export function batchCatalogChange(action: BatchActionType): CatalogChange {
  switch (action) {
    case 'addTag':
    case 'removeTag':
      return 'tags';
    case 'addToAlbum':
    case 'removeFromAlbum':
      return 'albums';
    case 'favorite':
    case 'unfavorite':
    case 'rate':
    case 'markOrganized':
    case 'unmarkOrganized':
      return 'marks';
    default:
      return 'all';
  }
}
