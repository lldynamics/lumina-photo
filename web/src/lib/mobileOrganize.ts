import type { FlatFolderOption } from './folderTree';

export const RECENT_FOLDERS_STORAGE_KEY = 'lumina.recentFolders.v1';
const MAX_RECENT_FOLDERS = 5;

export function makeFolderTargetKey(libraryId: number, folderPath: string): string {
  return `${libraryId}::${folderPath}`;
}

export function loadRecentFolderKeys(storage?: Pick<Storage, 'getItem'> | null): string[] {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return [];
    const raw = store.getItem(RECENT_FOLDERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.includes('::'))
      .slice(0, MAX_RECENT_FOLDERS);
  } catch {
    return [];
  }
}

export function recordRecentFolderKey(
  libraryId: number,
  folderPath: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): string[] {
  const key = makeFolderTargetKey(libraryId, folderPath);
  const existing = loadRecentFolderKeys(storage);
  const next = [key, ...existing.filter((k) => k !== key)].slice(
    0,
    MAX_RECENT_FOLDERS,
  );
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    store?.setItem(RECENT_FOLDERS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

export function resolveRecentFolders(
  recentKeys: string[],
  flatFolders: FlatFolderOption[],
): FlatFolderOption[] {
  if (recentKeys.length === 0 || flatFolders.length === 0) return [];
  const byKey = new Map<string, FlatFolderOption>();
  for (const f of flatFolders) {
    if (!f.isLockedSealed) {
      byKey.set(makeFolderTargetKey(f.libraryId, f.folderPath), f);
    }
  }
  const out: FlatFolderOption[] = [];
  for (const k of recentKeys) {
    const hit = byKey.get(k);
    if (hit) out.push(hit);
  }
  return out;
}

export type TriageSwipeIntent = 'organize' | 'skip' | 'trash' | null;

export function resolveTriageSwipe(
  dx: number,
  dy: number,
  thresholdX = 76,
  thresholdY = 84,
): TriageSwipeIntent {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (dy <= -thresholdY && absY > absX * 1.15) {
    return 'trash';
  }
  if (dx >= thresholdX && absX > absY * 1.15) {
    return 'organize';
  }
  if (dx <= -thresholdX && absX > absY * 1.15) {
    return 'skip';
  }
  return null;
}

export function isDoubleTap(
  prevTap: { time: number; x: number; y: number } | null,
  nextTap: { time: number; x: number; y: number },
  maxIntervalMs = 300,
  maxDistancePx = 36,
): boolean {
  if (!prevTap) return false;
  const dt = nextTap.time - prevTap.time;
  if (dt < 0 || dt > maxIntervalMs) return false;
  return Math.hypot(nextTap.x - prevTap.x, nextTap.y - prevTap.y) <= maxDistancePx;
}
