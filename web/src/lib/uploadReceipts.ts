import { CHECKPOINT_KEY, UPLOAD_RESET_EVENT } from './uploadRecovery';

export const RECEIPT_PREFIX = 'lumina.upload.v2.';

/** Wipe all persisted chunked-upload receipts (e.g. on logout, account switch, or folder relock). */
export function clearAllUploadReceipts(storage?: Storage | null): void {
  const targets: Storage[] = [];
  if (storage !== undefined) {
    if (storage) targets.push(storage);
  } else {
    try { if (typeof localStorage !== 'undefined') targets.push(localStorage); } catch { /* ignore */ }
    try { if (typeof sessionStorage !== 'undefined') targets.push(sessionStorage); } catch { /* ignore */ }
  }
  for (const store of targets) {
    try {
      for (let i = store.length - 1; i >= 0; i--) {
        const k = store.key(i);
        if (k && (k.startsWith(RECEIPT_PREFIX) || k === CHECKPOINT_KEY)) store.removeItem(k);
      }
    } catch { /* ignore */ }
  }
  if (storage === undefined && typeof window !== 'undefined') window.dispatchEvent(new Event(UPLOAD_RESET_EVENT));
}
