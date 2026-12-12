export const EXPORT_SELECTION_LIMIT = 100_000;

/** Keep the selected IDs and their order fixed even when the gallery changes. */
export function selectionBatch(ids: number[], requested: number) {
  const count = Math.max(1, Math.ceil(ids.length / EXPORT_SELECTION_LIMIT));
  const index = Math.min(count - 1, Math.max(0, requested));
  const offset = index * EXPORT_SELECTION_LIMIT;
  return { count, index, offset, ids: count === 1 ? ids : ids.slice(offset, offset + EXPORT_SELECTION_LIMIT) };
}
