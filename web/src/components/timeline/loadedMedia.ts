import type { MediaItem } from '../../lib/types';

type LoadedPages = readonly { items: MediaItem[] | null }[];

export function orderedTimelineItems(
  index: ReadonlyMap<number, number> | null,
  items: ReadonlyMap<number, MediaItem>,
  pages: LoadedPages,
): MediaItem[] {
  if (!index) return pages.flatMap((page) => page.items ?? []);
  // Metadata pages may resolve out of order. Only sort the bounded loaded subset.
  return Array.from(items.values())
    .filter((item) => index.has(item.id))
    .sort((a, b) => index.get(a.id)! - index.get(b.id)!);
}

// The lightbox must stop at an unloaded page or item even when later pages
// have already arrived. Selection, in contrast, can use all loaded items.
export function contiguousTimelineItems(
  item: MediaItem,
  ids: Uint32Array | null,
  index: ReadonlyMap<number, number>,
  items: ReadonlyMap<number, MediaItem>,
  pages: LoadedPages,
): MediaItem[] {
  if (ids) {
    const at = index.get(item.id);
    if (at === undefined) return [item];
    let first = at;
    let last = at;
    while (first > 0 && items.has(ids[first - 1])) first--;
    while (last + 1 < ids.length && items.has(ids[last + 1])) last++;
    const result: MediaItem[] = [];
    for (let i = first; i <= last; i++) {
      const loaded = items.get(ids[i]);
      if (loaded) result.push(loaded);
    }
    return result.length ? result : [item];
  }

  const at = pages.findIndex((page) => page.items?.some((row) => row.id === item.id));
  if (at < 0) return [item];
  let first = at;
  let last = at;
  while (first > 0 && pages[first - 1].items) first--;
  while (last + 1 < pages.length && pages[last + 1].items) last++;
  return pages.slice(first, last + 1).flatMap((page) => page.items ?? []);
}
