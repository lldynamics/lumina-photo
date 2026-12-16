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
