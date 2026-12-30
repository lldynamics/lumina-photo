import { boundedShareBlob, SHARE_FILE_LIMIT } from './shareFile';
import { debugFallback } from './debug';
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

export function clearRecentFolders(): void {
  try { localStorage.removeItem(RECENT_FOLDERS_STORAGE_KEY); } catch { /* storage unavailable */ debugFallback('mobileOrganize.clearRecentFolders'); }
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
    debugFallback('mobileOrganize.saveRecentFolder');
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
    if (!f.isLockedSealed && !f.isEffectiveLocked) {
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

// The first request can move an original on disk. A lost response to the
// second must never invite a retry of that move or count an unconfirmed mark.
export async function moveAndMarkOrganized(
  move: () => Promise<void>,
  mark: () => Promise<{ affected: number }>,
): Promise<'organized' | 'unconfirmed'> {
  await move();
  try {
    return (await mark()).affected === 1 ? 'organized' : 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

export type TriageSwipeIntent = 'organize' | 'favorite' | 'pending' | null;

export function resolveTriageSwipe(
  dx: number,
  dy: number,
  thresholdX = 76,
  thresholdY = 84,
): TriageSwipeIntent {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (dy <= -thresholdY && absY > absX * 1.15) {
    return 'favorite';
  }
  if (dx >= thresholdX && absX > absY * 1.15) {
    return 'organize';
  }
  if (dx <= -thresholdX && absX > absY * 1.15) {
    return 'pending';
  }
  return null;
}

export function triageKeyIntent(key: string): TriageSwipeIntent | 'skip' | 'undo' {
  switch (key.toLowerCase()) {
    case 'arrowright': return 'organize';
    case 'arrowup': case 'f': return 'favorite';
    case 'arrowleft': case 'x': case 'delete': return 'pending';
    case 's': return 'skip';
    case 'z': return 'undo';
    default: return null;
  }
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

export function clampPanOffset(
  pan: { x: number; y: number },
  scale: number,
  stageWidth: number,
  stageHeight: number,
): { x: number; y: number } {
  if (scale <= 1) return { x: 0, y: 0 };
  const maxX = Math.max(0, ((scale - 1) * stageWidth) / 2);
  const maxY = Math.max(0, ((scale - 1) * stageHeight) / 2);
  return {
    x: Math.max(-maxX, Math.min(maxX, pan.x)),
    y: Math.max(-maxY, Math.min(maxY, pan.y)),
  };
}

type Size = { width: number; height: number };

/** Preserve the point at the center of a zoomed photo as its fitted size changes. */
export function resizePanOffset(
  pan: { x: number; y: number },
  scale: number,
  previous: Size,
  next: Size,
  viewport: Size = next,
) {
  const project = (offset: number, from: number, to: number, visible: number) => {
    if (scale <= 1 || from <= 0 || to <= 0) return 0;
    const limit = (to * scale - visible) / 2;
    if (limit <= 0) return 0;
    return Math.max(-limit, Math.min(limit, offset * to / from));
  };
  return {
    x: project(pan.x, previous.width, next.width, viewport.width),
    y: project(pan.y, previous.height, next.height, viewport.height),
  };
}

/**
 * Computes the next pan offset so that the image point under (focalOffsetX, focalOffsetY)
 * (measured relative to the stage center) remains stationary when zooming from prevScale to nextScale.
 */
export function computeFocalZoomPan(params: {
  prevScale: number;
  nextScale: number;
  prevPan: { x: number; y: number };
  focalOffsetX: number;
  focalOffsetY: number;
  stageWidth: number;
  stageHeight: number;
}): { x: number; y: number } {
  const { prevScale, nextScale, prevPan, focalOffsetX, focalOffsetY, stageWidth, stageHeight } = params;
  if (nextScale <= 1 || prevScale <= 0) return { x: 0, y: 0 };
  const ratio = nextScale / prevScale;
  const rawX = focalOffsetX - (focalOffsetX - prevPan.x) * ratio;
  const rawY = focalOffsetY - (focalOffsetY - prevPan.y) * ratio;
  return clampPanOffset({ x: rawX, y: rawY }, nextScale, stageWidth, stageHeight);
}

export function supportsWebFileShare(
  nav: { share?: unknown; canShare?: (data?: { files?: File[] }) => boolean } | undefined =
    typeof navigator !== 'undefined' ? (navigator as Navigator) : undefined,
): boolean {
  if (!nav || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return false;
  try {
    const probe = typeof File !== 'undefined' ? new File([''], 'probe.jpg', { type: 'image/jpeg' }) : null;
    return probe ? Boolean(nav.canShare({ files: [probe] })) : false;
  } catch {
    return false;
  }
}

export type SelectionOrderLoader = (signal: AbortSignal, selected: ReadonlySet<number>) => Promise<ArrayLike<number>>;

export async function completeSelectionRange(
  ordered: ArrayLike<number>, selected: ReadonlySet<number>, signal: AbortSignal, load?: SelectionOrderLoader,
) {
  if (selected.size < 2) return [];
  signal.throwIfAborted();
  const ids = load ? await load(signal,selected) : ordered;
  signal.throwIfAborted();
  const range = expandSelectionRange(ids,selected);
  const found = new Set(range);
  if (found.size !== range.length || [...selected].some(id => !found.has(id))) {
    throw new Error('照片范围已变化，请刷新后重新选择');
  }
  return range;
}

/** Expand the inclusive range in a complete timeline, never just a cache of visible pages. */
export function expandSelectionRange(
  orderedIds: ArrayLike<number>,
  selectedIds: ReadonlySet<number>,
): number[] {
  if (selectedIds.size < 2 || orderedIds.length < 2) return [];
  let minIdx = -1;
  let maxIdx = -1;
  for (let i = 0; i < orderedIds.length; i++) {
    if (selectedIds.has(orderedIds[i])) {
      if (minIdx === -1) minIdx = i;
      maxIdx = i;
    }
  }
  if (minIdx === -1 || maxIdx <= minIdx) return [];
  const range: number[] = [];
  for (let i = minIdx; i <= maxIdx; i++) {
    range.push(orderedIds[i]);
  }
  return range;
}

export interface PwaLaunchAction {
  section: 'all' | 'inbox' | 'favorites' | 'folderAlbum' | null;
  action: 'import' | 'triage' | 'share-target' | 'updates' | null;
}

const ALLOWED_LAUNCH_SECTIONS = new Set(['all', 'inbox', 'favorites', 'folderAlbum']);
export const SHARE_TARGET_CACHE_NAME = 'lumina-share-target-v1';
const handoffPattern = /^(\d{13})-[a-f0-9-]{36}$/;

export function parsePwaLaunchAction(search: string): PwaLaunchAction {
  if (!search || !search.includes('=')) return { section: null, action: null };
  try {
    const params = new URLSearchParams(search);
    const rawSection = params.get('section')?.trim() ?? '';
    const rawAction = params.get('action')?.trim() ?? '';
    const section = ALLOWED_LAUNCH_SECTIONS.has(rawSection)
      ? (rawSection as PwaLaunchAction['section'])
      : null;
    const action =
      rawAction === 'import' || rawAction === 'triage' || rawAction === 'share-target' || rawAction === 'updates'
        ? rawAction
        : null;
    return { section, action };
  } catch {
    return { section: null, action: null };
  }
}

export function transferLaunchFolder(search: string, folders: FlatFolderOption[]) {
  const params = new URLSearchParams(search);
  if (params.get('section') !== 'folderAlbum' || !params.has('libraryId')) return null;
  const id = Number(params.get('libraryId'));
  const path = params.get('folderPath') ?? '';
  return folders.find(f => !f.isLockedSealed && f.libraryId === id && f.folderPath === path) ?? null;
}

export async function consumeSharedTargetFiles(handoff: string | null = null): Promise<File[]> {
  if (typeof caches === 'undefined') return [];
  // An old worker can still hand off through the original single cache.
  const match = handoff !== null ? handoffPattern.exec(handoff) : null;
  if (handoff !== null && !match) return [];
  const name = handoff === null ? SHARE_TARGET_CACHE_NAME : SHARE_TARGET_CACHE_NAME + '-' + handoff;
  try {
    if (match && Date.now() - Number(match[1]) > 3600_000) return [];
    const cache = await caches.open(name);
    const manifestRes = await cache.match('/__lumina_shared_manifest__');
    if (!manifestRes) return [];
    const entries = (await manifestRes.json()) as Array<{
      key: string;
      name: string;
      type?: string;
      lastModified?: number;
    }>;
    const files: File[] = [];
    let remaining = SHARE_FILE_LIMIT;
    if (Array.isArray(entries) && entries.length <= 100) {
      for (const entry of entries) {
        if (!entry || typeof entry.key !== 'string') return [];
        const fileRes = await cache.match(entry.key);
        if (!fileRes) return [];
        const blob = await boundedShareBlob(fileRes, remaining);
        remaining -= blob.size;
        files.push(
          new File([blob], entry.name || 'shared_media', {
            type: entry.type || blob.type || 'application/octet-stream',
            lastModified: typeof entry.lastModified === 'number' ? entry.lastModified : Date.now(),
          }),
        );
      }
    }
    return files;
  } catch {
    return [];
  } finally {
    await caches.delete(name).catch(() => debugFallback('mobileOrganize.removeHandoff'));
  }
}

export function resolveSelectionFavoriteAction(
  selectedIds: ReadonlySet<number>,
  loadedItems: ReadonlyMap<number, { isFavorite?: boolean }>,
  section: string,
): 'favorite' | 'unfavorite' {
  if (selectedIds.size === 0) return 'favorite';
  if (section === 'favorites') return 'unfavorite';
  for (const id of selectedIds) {
    const item = loadedItems.get(id);
    if (!item || !item.isFavorite) return 'favorite';
  }
  return 'unfavorite';
}

export function shouldShowTriageGestureHint(processedCount: number): boolean {
  return processedCount < 2;
}

export async function clearSharedTargetCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const prefix = SHARE_TARGET_CACHE_NAME + '-';
    const keys = await caches.keys();
    const batches = keys.filter(key => key.startsWith(prefix) && handoffPattern.test(key.slice(prefix.length)));
    await Promise.allSettled([SHARE_TARGET_CACHE_NAME, ...batches].map(name => caches.delete(name)));
  } catch { debugFallback('mobileOrganize.clearHandoffs'); }
}
