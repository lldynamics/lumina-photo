import type { ActiveFolderSelection, IngestStructureMode } from './types';
import { ensureSelectionHash, fileIdentitySignature, selectionHash } from './mediaFormats';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

// This checkpoint stores the last unfinished selection, never file bytes or browser handles.
// Metadata is only for reconnecting picks. Resume always goes through fresh content checks.
export const CHECKPOINT_KEY = 'lumina.pendingUpload.v1';
export const UPLOAD_RESET_EVENT = 'lumina:reset-upload';
export const SCOPE_KEY = 'lumina.uploadScope.v1';
const MAX_AGE_MS = 24 * 3600_000;
const encoded = new WeakMap<File, string>();
const utf8 = new TextEncoder();

// A compact selection key bounds large directory checkpoints even for long nested paths.
function compactKey(file: File) {
  let key = encoded.get(file);
  if (key === undefined) {
    key = bytesToHex(sha256(utf8.encode(fileIdentitySignature(file))).subarray(0, 16));
    encoded.set(file, key);
  }
  return key;
}

export interface UploadSettings {
  target: ActiveFolderSelection;
  structureMode: IngestStructureMode;
  holdNameConflicts: boolean;
  skipDuplicates: boolean;
  autoIndexAi: boolean;
  albumId: number | null;
  tagPaths: string[];
}

export interface UploadCheckpoint extends UploadSettings {
  scope: string;
  savedAt: number;
  keys: string[];
  hashes?: Record<number, string>;
  held: number[];
  compact: boolean;
}

export function readUploadCheckpoint(scope: string, store?: Storage): UploadCheckpoint | null {
  try {
    const storage = store ?? localStorage;
    const raw = storage.getItem(CHECKPOINT_KEY);
    if (!raw) return null;
    const value: UploadCheckpoint = JSON.parse(raw);
    if (!value || value.scope !== scope) return null;
    if (!Number.isFinite(value.savedAt) || Date.now() - value.savedAt > MAX_AGE_MS || value.savedAt > Date.now() + 60_000) {
      storage.removeItem(CHECKPOINT_KEY);
      return null;
    }
    if (
        !Number.isSafeInteger(value.target?.libraryId) || value.target.libraryId <= 0 ||
        typeof value.target.folderPath !== 'string' ||
        !['flat', 'preserve', 'by_month'].includes(value.structureMode) ||
        typeof value.holdNameConflicts !== 'boolean' || typeof value.skipDuplicates !== 'boolean' ||
        typeof value.autoIndexAi !== 'boolean' || !(value.albumId === null || Number.isSafeInteger(value.albumId)) ||
        !Array.isArray(value.tagPaths) || !value.tagPaths.every(v => typeof v === 'string') ||
        typeof value.compact !== 'boolean' || !Array.isArray(value.keys) || !value.keys.length || !value.keys.every(v => typeof v === 'string') ||
        (value.hashes !== undefined && (!value.hashes || typeof value.hashes !== 'object' ||
          !Object.entries(value.hashes).every(([i, hash]) => Number.isInteger(+i) && +i >= 0 && +i < value.keys.length &&
            typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))) ||
        !Array.isArray(value.held) || !value.held.every(i => Number.isInteger(i) && i >= 0 && i < value.keys.length)) return null;
    return value;
  } catch { return null; }
}

export function saveUploadCheckpoint(
  scope: string,
  settings: UploadSettings,
  files: readonly File[],
  store?: Storage,
  held?: ReadonlySet<File>,
): boolean {
  try {
    const storage = store ?? localStorage;
    if (!files.length) storage.removeItem(CHECKPOINT_KEY);
    else {
      const compact = files.length > 20_000;
      const hashes: Record<number, string> = {};
      const keys = files.map((file, i) => {
        const hash = selectionHash(file);
        if (hash) hashes[i] = hash;
        return compact ? compactKey(file) : fileIdentitySignature(file);
      });
      const checkpoint: UploadCheckpoint = {
        ...settings, scope, savedAt: Date.now(), compact,
        keys, ...(Object.keys(hashes).length && { hashes }),
        held: held?.size ? files.flatMap((file, i) => held.has(file) ? [i] : []) : [],
      };
      storage.setItem(CHECKPOINT_KEY, JSON.stringify(checkpoint));
    }
    return true;
  } catch {
    try { (store ?? localStorage).removeItem(CHECKPOINT_KEY); } catch { /* unavailable */ }
    return false;
  }
}

function hashedKeys(saved: UploadCheckpoint) {
  return new Set(Object.keys(saved.hashes ?? {}).map(i => saved.keys[Number(i)]));
}

export async function prepareUploadRecovery(saved: UploadCheckpoint, selected: readonly File[], signal: AbortSignal) {
  if (!saved.hashes) return;
  const needed = hashedKeys(saved);
  for (const file of selected) {
    const key = saved.compact ? compactKey(file) : fileIdentitySignature(file);
    if (needed.has(key)) await ensureSelectionHash(file, signal);
  }
}

export function matchUploadCheckpoint(saved: UploadCheckpoint, selected: readonly File[]) {
  const buckets = new Map<string, File[]>();
  const hashed = hashedKeys(saved);
  for (let i = selected.length - 1; i >= 0; i--) {
    const file = selected[i];
    const base = saved.compact ? compactKey(file) : fileIdentitySignature(file);
    const digest = hashed.has(base) && selectionHash(file);
    const key = digest ? base + '\0' + digest : base;
    const list = buckets.get(key) ?? [];
    list.push(file);
    buckets.set(key, list);
  }
  const files: File[] = [];
  const missing: string[] = [];
  const heldIndices = new Set(saved.held);
  const held = new Set<File>();
  const matchedKeys = new Set<string>();
  for (const [i, base] of saved.keys.entries()) {
    const hash = saved.hashes?.[i];
    const key = hash ? base + '\0' + hash : base;
    const item = buckets.get(key)?.pop();
    if (item) {
      files.push(item);
      matchedKeys.add(key);
      if (heldIndices.has(i)) held.add(item);
    } else {
      missing.push(saved.compact ? '' : base.split('\0')[0]);
    }
  }
  // Older checkpoints can lack fingerprints for files with identical metadata.
  const ambiguous = [...matchedKeys].some(key => buckets.get(key)?.length);
  return { files, held, missing, ambiguous, unrelated: selected.length - files.length };
}
