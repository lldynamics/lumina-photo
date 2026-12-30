import { debugFallback } from './debug';
import { getAdaptiveClientBudgets } from './timelineScheduler';

export interface PersistedThumbRecord {
  id: number;
  mtimeMs: number;
  bytes: Uint8Array;
}

export interface PersistentThumbStore {
  ensureScope?(scopeKey: string): Promise<boolean | void>;
  getMany(scopeKey: string, ids: number[]): Promise<PersistedThumbRecord[]>;
  putMany(scopeKey: string, items: PersistedThumbRecord[]): Promise<void>;
  delete(scopeKey: string, id: number): Promise<void>;
  clear(): Promise<void>;
}

interface StoredThumbRow {
  storageKey: string;
  scopeKey: string;
  id: number;
  mtimeMs: number;
  bytes: ArrayBuffer;
  byteLength: number;
}

interface StoredThumbMetaRow {
  storageKey: string;
  scopeKey: string;
  byteLength: number;
  accessedAt: number;
}

const DB_NAME = 'lumina-thumb-cache-v1';
const STORE_NAME = 'thumbs';
const META_STORE_NAME = 'thumb_meta';
const SCOPE_META_KEY = '__active_scope__';
// Discard entries written before the server signalled whether a batch was public.
const DB_VERSION = 3;
const PRUNE_INTERVAL_WRITES = 256;
const LRU_TOUCH_INTERVAL_MS = 60_000;

function makeStorageKey(scopeKey: string, id: number): string {
  return `${scopeKey}::${id}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function createIndexedDbThumbStore(opts?: {
  maxBytes?: number;
  maxEntries?: number;
}): PersistentThumbStore | null {
  if (typeof indexedDB === 'undefined') return null;

  const budgets = getAdaptiveClientBudgets();
  // Mobile/low-RAM budgets return thumbMaxEntries = 1400; gate constrained storage at <= 1400.
  const isConstrained = budgets.thumbMaxEntries <= 1400;
  const maxBytes = opts?.maxBytes ?? (isConstrained ? 16 * 1024 * 1024 : 32 * 1024 * 1024);
  const maxEntries = opts?.maxEntries ?? (isConstrained ? 1000 : 2000);

  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let clearEpoch = 0;
  let writesSincePrune = 0;
  let pruning = false;
  const lastTouchByKey = new Map<string, number>();

  const openDb = (): Promise<IDBDatabase | null> => {
    if (dbPromise) return dbPromise;
    let req: IDBOpenDBRequest;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch { return Promise.resolve(null); }
    const opening = new Promise<IDBDatabase | null>((resolve) => {
      let blocked = false;
      req.onupgradeneeded = () => {
        const db = req.result;
        if (db.objectStoreNames.contains(STORE_NAME)) db.deleteObjectStore(STORE_NAME);
        if (db.objectStoreNames.contains(META_STORE_NAME)) db.deleteObjectStore(META_STORE_NAME);
        db.createObjectStore(STORE_NAME, { keyPath: 'storageKey' });
        const metaStore = db.createObjectStore(META_STORE_NAME, { keyPath: 'storageKey' });
        metaStore.createIndex('accessedAt', 'accessedAt', { unique: false });
      };
      req.onsuccess = () => {
        const db = req.result;
        if (blocked) { db.close(); return; }
        db.onclose = db.onversionchange = () => {
          db.close();
          if (dbPromise === opening) dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = req.onblocked = () => {
        blocked = true;
        if (dbPromise === opening) dbPromise = null;
        resolve(null);
      };
    });
    dbPromise = opening;
    return opening;
  };

  const pruneIfNeeded = async (db: IDBDatabase): Promise<void> => {
    if (pruning) return;
    pruning = true;
    try {
      // Phase 1: Scan ONLY lightweight metadata rows (no ArrayBuffer blobs) in readonly mode.
      const evictKeys = await new Promise<IDBValidKey[]>((resolve) => {
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const index = tx.objectStore(META_STORE_NAME).index('accessedAt');
        const rows: Array<{ key: IDBValidKey; byteLength: number }> = [];
        let totalBytes = 0;

        const cursorReq = index.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            const val = cursor.value as StoredThumbMetaRow;
            const len = typeof val.byteLength === 'number' ? val.byteLength : 0;
            rows.push({ key: cursor.primaryKey, byteLength: len });
            totalBytes += len;
            cursor.continue();
            return;
          }
          const toDelete: IDBValidKey[] = [];
          const targetBytes = Math.round(maxBytes * 0.85);
          const targetEntries = Math.round(maxEntries * 0.85);
          if (rows.length > maxEntries || totalBytes > maxBytes) {
            let count = rows.length;
            let bytes = totalBytes;
            for (const row of rows) {
              if (count <= targetEntries && bytes <= targetBytes) break;
              toDelete.push(row.key);
              count--;
              bytes = Math.max(0, bytes - row.byteLength);
            }
          }
          resolve(toDelete);
        };
        tx.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      });

      if (evictKeys.length === 0) return;

      // Phase 2: Short readwrite transaction deleting only the evicted keys.
      await new Promise<void>((resolve) => {
        const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const metaStore = tx.objectStore(META_STORE_NAME);
        for (const key of evictKeys) {
          store.delete(key);
          metaStore.delete(key);
          if (typeof key === 'string') lastTouchByKey.delete(key);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {
      // ignore pruning errors
      debugFallback('persistentThumbStore.prune');
    } finally {
      pruning = false;
    }
  };

  const schedulePrune = (db: IDBDatabase) => {
    const run = () => { void pruneIfNeeded(db); };
    const win = typeof window !== 'undefined' ? (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }) : undefined;
    if (typeof win?.requestIdleCallback === 'function') {
      win.requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 100);
    }
  };

  const pendingTouch = new Map<string, { db: IDBDatabase; scopeKey: string; accessedAt: number }>();
  let touchScheduled = false;

  const flushPendingTouches = () => {
    touchScheduled = false;
    if (pendingTouch.size === 0) return;
    const batch = Array.from(pendingTouch.entries());
    pendingTouch.clear();
    const byDb = new Map<IDBDatabase, Array<{ storageKey: string; scopeKey: string; accessedAt: number }>>();
    for (const [storageKey, info] of batch) {
      let list = byDb.get(info.db);
      if (!list) {
        list = [];
        byDb.set(info.db, list);
      }
      list.push({ storageKey, scopeKey: info.scopeKey, accessedAt: info.accessedAt });
    }
    for (const [db, items] of byDb) {
      try {
        const tx = db.transaction(META_STORE_NAME, 'readwrite');
        const metaStore = tx.objectStore(META_STORE_NAME);
        for (const h of items) {
          const req = metaStore.get(h.storageKey);
          req.onsuccess = () => {
            const row = req.result as StoredThumbMetaRow | undefined;
            if (row?.scopeKey === h.scopeKey) metaStore.put({ ...row, accessedAt: h.accessedAt });
          };
        }
      } catch { /* best-effort LRU touch */ debugFallback('persistentThumbStore.touch'); }
    }
  };

  const touchMetaKeys = (db: IDBDatabase, scopeKey: string, hits: Array<{ storageKey: string; byteLength: number }>) => {
    const now = Date.now();
    const stale = hits.filter((h) => now - (lastTouchByKey.get(h.storageKey) ?? 0) >= LRU_TOUCH_INTERVAL_MS);
    if (stale.length === 0) return;
    for (const h of stale) {
      lastTouchByKey.set(h.storageKey, now);
      pendingTouch.set(h.storageKey, { db, scopeKey, accessedAt: now });
    }
    if (lastTouchByKey.size > maxEntries * 2) lastTouchByKey.clear();
    if (touchScheduled) return;
    touchScheduled = true;
    const win = typeof window !== 'undefined' ? (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }) : undefined;
    if (typeof win?.requestIdleCallback === 'function') {
      win.requestIdleCallback(flushPendingTouches, { timeout: 2000 });
    } else {
      setTimeout(flushPendingTouches, 120);
    }
  };

  let activeClear: Promise<void> | null = null;
  const waitForClear = async (epoch: number): Promise<boolean> => {
    while (activeClear) {
      await activeClear;
      if (epoch !== clearEpoch) return false;
    }
    return epoch === clearEpoch;
  };

  return {
    async ensureScope(scopeKey) {
      if (!scopeKey) return false;
      const epoch = clearEpoch;
      if (!(await waitForClear(epoch))) return false;
      const db = await openDb();
      if (!db || !(await waitForClear(epoch))) return false;
      try {
        let committed = false;
        await new Promise<void>((resolve) => {
          const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const metaStore = tx.objectStore(META_STORE_NAME);
          const getReq = store.get(SCOPE_META_KEY);
          getReq.onsuccess = () => {
            if (epoch !== clearEpoch || activeClear) return;
            const existing = getReq.result as { scopeKey?: string } | undefined;
            if (existing?.scopeKey !== scopeKey) {
              store.clear();
              metaStore.clear();
              lastTouchByKey.clear();
              store.put({ storageKey: SCOPE_META_KEY, scopeKey });
            }
          };
          tx.oncomplete = () => { committed = epoch === clearEpoch && !activeClear; resolve(); };
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
        return committed;
      } catch {
        return false;
      }
    },

    async getMany(scopeKey, ids) {
      if (!scopeKey || ids.length === 0) return [];
      const epoch = clearEpoch;
      if (!(await waitForClear(epoch))) return [];
      const db = await openDb();
      if (!db || !(await waitForClear(epoch))) return [];
      try {
        const hits: Array<{ storageKey: string; byteLength: number }> = [];
        const out = await new Promise<PersistedThumbRecord[]>((resolve) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const records: PersistedThumbRecord[] = [];
          for (const id of ids) {
            const storageKey = makeStorageKey(scopeKey, id);
            const req = store.get(storageKey);
            req.onsuccess = () => {
              const row = req.result as StoredThumbRow | undefined;
              if (row && row.scopeKey === scopeKey && row.bytes instanceof ArrayBuffer && row.bytes.byteLength > 0) {
                records.push({ id: row.id, mtimeMs: row.mtimeMs, bytes: new Uint8Array(row.bytes) });
                hits.push({ storageKey, byteLength: row.bytes.byteLength });
              }
            };
          }
          tx.oncomplete = () => resolve(records);
          tx.onerror = () => resolve(records);
          tx.onabort = () => resolve([]);
        });
        if (epoch !== clearEpoch) return [];
        if (hits.length > 0) touchMetaKeys(db, scopeKey, hits);
        return out;
      } catch {
        return [];
      }
    },

    async putMany(scopeKey, items) {
      if (!scopeKey || items.length === 0) return;
      const epoch = clearEpoch;
      if (!(await waitForClear(epoch))) return;
      const db = await openDb();
      if (!db || !(await waitForClear(epoch))) return;
      try {
        const now = Date.now();
        await new Promise<void>((resolve) => {
          const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const metaStore = tx.objectStore(META_STORE_NAME);
          // A different tab may have switched account since this batch started.
          const scope = store.get(SCOPE_META_KEY);
          scope.onsuccess = () => {
            if (clearEpoch !== epoch || scope.result?.scopeKey !== scopeKey) return;
            for (const item of items) {
              if (!item.bytes || item.bytes.byteLength === 0) continue;
              const buf = toArrayBuffer(item.bytes);
              const storageKey = makeStorageKey(scopeKey, item.id);
              const row: StoredThumbRow = {
                storageKey,
                scopeKey,
                id: item.id,
                mtimeMs: item.mtimeMs,
                bytes: buf,
                byteLength: buf.byteLength,
              };
              store.put(row);
              metaStore.put({ storageKey, scopeKey, byteLength: buf.byteLength, accessedAt: now } satisfies StoredThumbMetaRow);
              lastTouchByKey.set(storageKey, now);
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
        writesSincePrune += items.length;
        if (writesSincePrune >= PRUNE_INTERVAL_WRITES) {
          writesSincePrune = 0;
          schedulePrune(db);
        }
      } catch {
        // ignore quota or storage errors
        debugFallback('persistentThumbStore.put');
      }
    },

    async delete(scopeKey, id) {
      if (!scopeKey) return;
      const epoch = clearEpoch;
      if (!(await waitForClear(epoch))) return;
      const db = await openDb();
      if (!db || !(await waitForClear(epoch))) return;
      try {
        const storageKey = makeStorageKey(scopeKey, id);
        lastTouchByKey.delete(storageKey);
        await new Promise<void>((resolve) => {
          const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
          tx.objectStore(STORE_NAME).delete(storageKey);
          tx.objectStore(META_STORE_NAME).delete(storageKey);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {
        // ignore delete errors
        debugFallback('persistentThumbStore.delete');
      }
    },

    async clear() {
      clearEpoch += 1;
      if (activeClear) {
        await activeClear;
        return;
      }
      const run = (async () => {
        while (true) {
          const targetEpoch = clearEpoch;
          const db = await openDb();
          if (!db) break;
          try {
            lastTouchByKey.clear();
            await new Promise<void>((resolve) => {
              const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
              tx.objectStore(STORE_NAME).clear();
              tx.objectStore(META_STORE_NAME).clear();
              tx.oncomplete = () => resolve();
              tx.onerror = () => resolve();
              tx.onabort = () => resolve();
            });
            writesSincePrune = 0;
          } catch {
            // ignore clear errors
            debugFallback('persistentThumbStore.clear');
          }
          if (clearEpoch === targetEpoch) break;
        }
      })();
      activeClear = run;
      try {
        await run;
      } finally {
        if (activeClear === run) activeClear = null;
      }
    },
  };
}
