import { compareDuplicateCandidates } from '../../../server/src/duplicateOrder';
import type { DuplicateGroup, MediaItem, SemanticSearchResponse } from './types';

export function updateDuplicateOrder(groups: DuplicateGroup[], id: number, patch: Partial<MediaItem>) {
  return groups.map(group => {
    if (!group.items.some(item => item.id === id)) return group;
    const items = group.items.map(item => item.id === id ? { ...item, ...patch } : item);
    items.sort(compareDuplicateCandidates);
    return { ...group, items };
  });
}

// Normal clicks while a batch is running are ignored. An accepted undo has
// a specific receipt and must run once, after earlier stats have been applied.
export function createBatchLock(busy: { current: boolean }, setBusy: (value: boolean) => void) {
  const waiting: Array<() => void> = [];
  return async function withBatchLock<T>(fn: () => Promise<T>, wait = false): Promise<T | undefined> {
    if (busy.current) {
      if (!wait) return undefined;
      await new Promise<void>(resolve => waiting.push(resolve));
    } else {
      busy.current = true;
      setBusy(true);
    }
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else {
        busy.current = false;
        setBusy(false);
      }
    }
  };
}

export function removeSemanticItems(result: SemanticSearchResponse, removed: ReadonlySet<number>) {
  if (!removed.size) return result;
  const items = result.items.filter(({ media }) => !removed.has(media.id));
  return items.length === result.items.length ? result : { ...result, items };
}
