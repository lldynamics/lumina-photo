export const EXPORT_SELECTION_LIMIT = 100_000;

/** Keep the selected IDs and their order fixed even when the gallery changes. */
export function selectionBatch(ids: number[], requested: number) {
  const count = Math.max(1, Math.ceil(ids.length / EXPORT_SELECTION_LIMIT));
  const normalized = Number.isFinite(requested) ? Math.trunc(requested) : 0;
  const index = Math.min(count - 1, Math.max(0, normalized));
  const offset = index * EXPORT_SELECTION_LIMIT;
  return { count, index, offset, ids: count === 1 ? ids : ids.slice(offset, offset + EXPORT_SELECTION_LIMIT) };
}

export function localBatchDirectory(batch: ReturnType<typeof selectionBatch> | null) {
  return batch && batch.count > 1 ? `batch-${batch.index + 1}-of-${batch.count}` : '';
}

/** The server resolves forward slashes on both POSIX and Windows hosts. */
export function localExportDestination(base: string, subfolder: string, batchDirectory: string) {
  const sub = subfolder.trim();
  for (const component of [sub, batchDirectory]) {
    if (component === '.' || component === '..' || /[\\/\x00-\x1f\x7f]/.test(component)) {
      throw new Error('导出子目录必须是单个有效的文件夹名称');
    }
  }
  const suffix = [sub, batchDirectory].filter(Boolean).join('/');
  return suffix ? `${base.replace(/\/+$/, '')}/${suffix}` : base;
}
