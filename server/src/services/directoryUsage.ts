import type { DatabaseSync } from 'node:sqlite';
import { catalogRevision } from '../db/catalogRevisions.js';
import { computeDirectorySize } from '../media/folderAlbums.js';

type Entry = { until: number; size: Promise<number> };
const sizes = new WeakMap<DatabaseSync, { revision: string; entries: Map<string, Entry> }>();

export function invalidateDirectorySize(db: DatabaseSync, directory: string) {
  sizes.get(db)?.entries.delete(directory);
}

// Cache only diagnostic estimates. Space admission always uses the live volume.
export function cachedDirectorySize(db: DatabaseSync, directory: string, refresh = false) {
  const revision = catalogRevision(db, ['libraries']);
  let cached = sizes.get(db);
  if (cached?.revision !== revision) {
    cached = { revision, entries: new Map() };
    sizes.set(db, cached);
  }
  const { entries } = cached;
  const prior = entries.get(directory);
  if (prior && (prior.until === Infinity || (!refresh && prior.until > Date.now()))) return prior.size;
  const entry = { until: Infinity, size: computeDirectorySize(directory) };
  entries.set(directory, entry);
  entry.size.then(() => { entry.until = Date.now() + 30_000; }, () => {
    if (entries.get(directory) === entry) entries.delete(directory);
  });
  return entry.size;
}
