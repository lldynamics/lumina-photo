import { sourceKey } from './fileDrop';
import { classifyClientMedia, extractRelativeDir } from './mediaFormats';

export const CHUNK_THRESHOLD_BYTES = 8 * 1024 * 1024;

export interface UploadUnit {
  id: string;
  kind: 'regular' | 'chunked' | 'live';
  files: File[];
  totalBytes: number;
  relativeDir: string | null;
}

export function isLargeOrVideoFile(f: File): boolean {
  return (
    f.size >= CHUNK_THRESHOLD_BYTES ||
    f.type.startsWith('video/') ||
    classifyClientMedia(f.name) === 'video'
  );
}

export function planUploadItems(
  files: readonly File[],
  keyFn: (f: File) => string = sourceKey,
): {
  regularUnits: UploadUnit[];
  chunkUnits: UploadUnit[];
  unsupportedFiles: string[];
} {
  const unsupportedFiles: string[] = [];
  const supported: File[] = [];
  for (const file of files) {
    if (!classifyClientMedia(file.name)) {
      unsupportedFiles.push(keyFn(file) || file.name);
      continue;
    }
    supported.push(file);
  }

  const byStem = new Map<string, File[]>();
  for (const file of supported) {
    const key = keyFn(file);
    const split = key.lastIndexOf('/') + 1;
    const stem = key.slice(0, split) + key.slice(split).replace(/\.[^./]+$/, '').toLowerCase();
    const group = byStem.get(stem) ?? [];
    group.push(file);
    byStem.set(stem, group);
  }

  const regularUnits: UploadUnit[] = [];
  const chunkUnits: UploadUnit[] = [];
  let seq = 0;

  for (const group of byStem.values()) {
    const photos = group.filter((f) => classifyClientMedia(f.name) === 'photo');
    const movies = group.filter((f) => /\.mov$/i.test(f.name));
    const pair = photos.length === 1 && movies.length === 1 ? [photos[0], movies[0]] : null;
    if (pair) {
      chunkUnits.push({
        id: `live-${++seq}`,
        kind: 'live',
        files: pair,
        totalBytes: pair[0].size + pair[1].size,
        relativeDir: extractRelativeDir(keyFn(pair[0])),
      });
    }
    for (const file of group) {
      if (pair && pair.includes(file)) continue;
      const relDir = extractRelativeDir(keyFn(file));
      if (isLargeOrVideoFile(file)) {
        chunkUnits.push({
          id: `chunk-${++seq}`,
          kind: 'chunked',
          files: [file],
          totalBytes: file.size,
          relativeDir: relDir,
        });
      } else {
        regularUnits.push({
          id: `reg-${++seq}`,
          kind: 'regular',
          files: [file],
          totalBytes: file.size,
          relativeDir: relDir,
        });
      }
    }
  }

  return { regularUnits, chunkUnits, unsupportedFiles };
}

// Adding a file (or removing an ambiguous third file) can form a new Live
// Photo. Apply a hold or retry to the whole pair without mutating React state.
export function withLiveCompanions(files: readonly File[], selected: Set<File>): Set<File> {
  if (!selected.size || selected.size === files.length) return selected;
  let result = selected;
  for (const unit of planUploadItems(files).chunkUnits) {
    if (unit.kind !== 'live') continue;
    const [photo, motion] = unit.files;
    if (selected.has(photo) === selected.has(motion)) continue;
    if (result === selected) result = new Set(selected);
    result.add(photo).add(motion);
  }
  return result;
}
