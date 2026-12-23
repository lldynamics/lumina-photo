import type { MediaItem, MediaMetadataPatch } from '../../lib/types';

// Serialize writes to one item, without holding up edits after navigating to another.
export function enqueueMediaEdit<T>(queue: Map<number, Promise<unknown>>, id: number, save: () => Promise<T>): Promise<T> {
  const previous = queue.get(id) ?? Promise.resolve();
  const current = previous.then(save, save);
  queue.set(id, current);
  return current.finally(() => {
    if (queue.get(id) === current) queue.delete(id);
  });
}

export type PendingEdit = { id: number; patch: MediaMetadataPatch };

export function pendingMarks(
  item: Pick<MediaItem, 'id' | 'isFavorite' | 'isOrganized' | 'rating'> | undefined,
  pending: readonly PendingEdit[],
) {
  let isFav = item?.isFavorite ?? false;
  let isOrg = item?.isOrganized ?? false;
  let rating = item?.rating ?? 0;
  let savingMeta = false;
  for (const { id, patch } of pending) {
    if (id !== item?.id) continue;
    savingMeta = true;
    isFav = patch.isFavorite ?? isFav;
    isOrg = patch.isOrganized ?? isOrg;
    rating = patch.rating ?? rating;
  }
  return { isFav, isOrg, rating, savingMeta };
}

// Keep the source order intact for overlapping deletes and out-of-order undos.
// A receipt from a closed viewer must never add an item to a different album.
export type ViewerTrash = { session: number; ids: Set<number> };

export function updateViewerTrash(state: ViewerTrash, session: number, id: number, trashed: boolean): ViewerTrash {
  if (state.session !== session || state.ids.has(id) === trashed) return state;
  const ids = new Set(state.ids);
  if (trashed) ids.add(id);
  else ids.delete(id);
  return { session, ids };
}

export function mergeViewerPage<T extends { id: number }>(
  prev: T[], page: T[], direction: 'prev' | 'next', edgeId: number, hidden: ReadonlySet<number>,
): T[] {
  // Undo needs the original order, but paging cursors refer to visible photos.
  const step = direction === 'prev' ? 1 : -1;
  let edge = step === 1 ? 0 : prev.length - 1;
  while (prev[edge] && hidden.has(prev[edge].id)) edge += step;
  if (prev[edge]?.id !== edgeId) return prev;
  const seen = new Set(prev.map((it) => it.id));
  const fresh = page.filter((it) => !seen.has(it.id));
  if (!fresh.length) return prev;
  return direction === 'prev' ? [...fresh, ...prev] : [...prev, ...fresh];
}
