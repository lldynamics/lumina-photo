import { compareDuplicateCandidates } from '../../../shared/duplicateOrder';
import type { DuplicateGroup, MediaItem, SemanticSearchResponse } from './types';

// A parent view includes descendants. Only remove links stored on this album.
export function directAlbumRemoval(ids: number[], buckets: Array<{ ids: number[] }>) {
  const selected = new Set(ids);
  const direct = new Set<number>();
  for (const bucket of buckets) {
    for (const id of bucket.ids) if (selected.has(id)) direct.add(id);
  }
  const mediaIds = [...selected].filter(id => direct.has(id));
  if (!mediaIds.length) throw new Error('所选项目没有直接加入当前精选集，请打开所属子精选集移除，或刷新后重试');
  const skipped = selected.size - mediaIds.length;
  const message = [`从当前精选集移除直接加入的 ${mediaIds.length} 项？原件和子精选集中的关联会保留。`];
  if (skipped) message.push(`另有 ${skipped} 项未直接加入，已跳过。`);
  return { request: { mediaIds, requireAll: true }, message: message.join('\n') };
}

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
