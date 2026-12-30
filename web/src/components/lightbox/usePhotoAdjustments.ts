import { apiGet } from '../../lib/api';
import { useResource } from '../../hooks/useResource';
import { valueFor, type Entry } from '../../lib/mobileSync';
import type { MediaItem } from '../../lib/types';

export type AdjustmentSnapshot = { photo: MediaItem; entry?: Entry; readonly: boolean };

export function usePhotoAdjustments(item?: MediaItem) {
  const key = item?.mediaType === 'photo' && !item.isMissing
    ? [item.id, item.mtimeMs, item.fileSize, item.sourceVersion, item.contentKey].join('/') : null;
  return useResource(key, async signal => {
    const snapshot = await apiGet<AdjustmentSnapshot>('/api/mobile/adjust/' + item!.id, signal);
    const { photo, entry } = snapshot;
    if (!photo.sourceVersion || photo.id !== item!.id || photo.mtimeMs !== item!.mtimeMs ||
        photo.fileSize !== item!.fileSize || (item!.sourceVersion && item!.sourceVersion !== photo.sourceVersion) ||
        (item!.contentKey && photo.contentKey !== item!.contentKey) ||
        (entry && (entry.item !== photo.id || entry.kind !== 'adjust'))) {
      throw new Error('原件已变化，请刷新后再编辑');
    }
    return { ...snapshot, value: valueFor(entry, 'adjust') };
  });
}
