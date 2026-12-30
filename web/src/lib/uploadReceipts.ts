import { debugFallback } from './debug';
import { CHECKPOINT_KEY, UPLOAD_RESET_EVENT } from './uploadRecovery';

export const RECEIPT_PREFIX = 'lumina.upload.v2.';

/** Wipe all persisted chunked-upload receipts (e.g. on logout, account switch, or folder relock). */
export function clearAllUploadReceipts(storage?: Storage | null): void {
  const targets: Storage[] = [];
  if (storage !== undefined) {
    if (storage) targets.push(storage);
  } else {
    try { if (typeof localStorage !== 'undefined') targets.push(localStorage); } catch { debugFallback('uploadReceipts.clearLocalStorage'); }
    try { if (typeof sessionStorage !== 'undefined') targets.push(sessionStorage); } catch { debugFallback('uploadReceipts.clearSessionStorage'); }
  }
  for (const store of targets) {
    try {
      for (let i = store.length - 1; i >= 0; i--) {
        const k = store.key(i);
        if (k && (k.startsWith(RECEIPT_PREFIX) || k === CHECKPOINT_KEY)) store.removeItem(k);
      }
    } catch { debugFallback('uploadReceipts.removeReceipt'); }
  }
  if (storage === undefined && typeof window !== 'undefined') window.dispatchEvent(new Event(UPLOAD_RESET_EVENT));
}

const RECEIPT_TTL_MS = 48 * 3600_000;

interface StoredUploadReceipt {
  sessions: string[];
  operationId: string;
  savedAt?: number;
}

function getReceiptStore(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch { debugFallback('uploadReceipts.readLocalStorage'); }
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch { debugFallback('uploadReceipts.readSessionStorage'); }
  return null;
}

export function loadUploadReceipt(key: string): StoredUploadReceipt | null {
  const store = getReceiptStore();
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredUploadReceipt | null;
    if (!parsed || !Array.isArray(parsed.sessions) || typeof parsed.operationId !== 'string') return null;
    if (typeof parsed.savedAt === 'number' && Date.now() - parsed.savedAt > RECEIPT_TTL_MS) {
      store.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveUploadReceipt(key: string, receipt: StoredUploadReceipt): void {
  const store = getReceiptStore();
  if (!store) return;
  try {
    const now = Date.now();
    for (let i = store.length - 1; i >= 0; i--) {
      const k = store.key(i);
      if (!k?.startsWith(RECEIPT_PREFIX)) continue;
      try {
        const rec = JSON.parse(store.getItem(k) ?? 'null') as StoredUploadReceipt | null;
        if (rec?.savedAt && now - rec.savedAt > RECEIPT_TTL_MS) store.removeItem(k);
      } catch {
        store.removeItem(k);
      }
    }
    store.setItem(key, JSON.stringify({ ...receipt, savedAt: now }));
  } catch { /* Optional browser storage. */ debugFallback('uploadReceipts.saveReceipt'); }
}

export function removeUploadReceipt(key: string): void {
  try { getReceiptStore()?.removeItem(key); } catch { debugFallback('uploadReceipts.removeReceipt'); }
}
